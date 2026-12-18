import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_GLOBAL_SETTINGS,
  applyExtractionBatch,
  applyFactUpdate,
  applyRpgPatch,
  createEmptyLedger,
  detectRecommendedModeFromCard,
  editAuthority,
  effectiveParallelTags,
  getActiveFactsAtTurn,
  getRelationTimeline,
  mergeGlobalSettings,
  normalizeLedger,
  registerAlias,
  resolveCanonicalName,
  rollbackLedgerToTurn,
  undoConsolidationRun,
} from '../src/core/state.js';
import { applyConsolidationProposals, buildConsolidationCandidates } from '../src/core/consolidation.js';
import { splitTextIntoChunks } from '../src/core/chunker.js';
import { buildRecallQuery } from '../src/recall/recall-engine.js';
import { buildExtractionMessages } from '../src/ai/extractor.js';
import {
  OWNED_HIDE_FLAG,
  adoptHiddenFloorsInRange,
  isEpisodeManuallyHidden,
  reconcileAutoHide,
  releaseAllManagedHideFlags,
  restoreAllAutoHidden,
  visibleModelState,
} from '../src/core/hide-manager.js';
import { collectEligibleTurnsInRange } from '../src/ai/extractor.js';
import { assembleMemoryInjection, assembleStablePrefix, estimateTokens, formatEpisodesBlock } from '../src/core/prompt-assembler.js';
import { polishChapterWithLlm, syncLocalChapters } from '../src/core/chapters.js';
import { buildTriviumNamespace, fnv1aHex } from '../src/host/tt-host.js';

test('v5 migrates only legacy logistics caps and preserves explicit v4 limits', () => {
  const load = (settingsVersion, maxTokens, reasoningEffort) => mergeGlobalSettings({
    settingsVersion, logisticsApi: { maxTokens, reasoningEffort },
  });
  for (const cap of [2800, 8192]) {
    const migrated = load(3, cap, 'low');
    assert.equal(migrated.settingsVersion, 5);
    assert.equal(migrated.logisticsApi.maxTokens, 0);
    assert.equal(migrated.logisticsApi.reasoningEffort, 'low');
    assert.equal(load(4, cap).logisticsApi.maxTokens, cap);
  }
  assert.equal(load(3, 16384).logisticsApi.maxTokens, 16384);
  assert.equal(load(4, '70000', 'medium').logisticsApi.maxTokens, 65536);
  for (const invalid of [-1, 1.5, true, 'auto']) {
    const api = load(4, invalid, invalid).logisticsApi;
    assert.equal(api.maxTokens, 0);
    assert.equal(api.reasoningEffort, '');
  }
});

test('ignore tags normalize bounded literal names and distinguish a blank setting from a legacy save', () => {
  const tags = ignoreTags => mergeGlobalSettings({ ignoreTags }).ignoreTags;
  assert.deepEqual(mergeGlobalSettings({ settingsVersion: 3 }).ignoreTags, ['平行世界']);
  assert.deepEqual(tags('  幕后剧场， parallel_world,\n幕后剧场\r\nParallel_World, a.b '), ['幕后剧场', 'parallel_world', 'a.b']);
  assert.deepEqual(tags(' ,，\n'), []);
  assert.deepEqual(tags([]), []);
  const longest = '界'.repeat(32);
  assert.deepEqual(tags([null, {}, 12, '', '__proto__', 'constructor', 'prototype', '---', '<剧场>', 'a b', '.*',
    'x" onclick="x', `${longest}界`, longest, ' 小剧场 ', '小剧场']), [longest, '小剧场']);
  const many = Array.from({ length: 25 }, (_, i) => `tag${i}`);
  assert.deepEqual(tags(many), many.slice(0, 20));
});

test('parallel settings migrate opt-in without widening the archive exclusion list', () => {
  const saved = { settingsVersion: 4, ignoreTags: ['Side'] };
  const legacy = mergeGlobalSettings(saved);
  assert.deepEqual(legacy.parallelMemory, { enabled: false, tags: ['平行世界'], injectionEnabled: false, maxTokens: 240 });
  assert.deepEqual(effectiveParallelTags(legacy), []);
  for (const [value, expected] of [['999', 400], [-1, 60], [72.8, 72], [' ', 240], [null, 240], ['x', 240]]) {
    const config = mergeGlobalSettings({ ...saved, parallelMemory: { enabled: 1, injectionEnabled: 0, tags: 'SIDE,side,幕后,<x>', maxTokens: value } });
    assert.deepEqual(config.parallelMemory, { enabled: true, injectionEnabled: false, tags: ['SIDE', '幕后'], maxTokens: expected });
    assert.deepEqual(effectiveParallelTags(config), ['SIDE']);
    assert.deepEqual(config.ignoreTags, ['Side']);
  }
});

test('parallel history is not checkpointed and follows the actual replay cut, even beyond the main watermark', () => {
  const ledger = createEmptyLedger();
  ledger.parallelRecords = [1, 2, 4, 5].map(endTurn => ({ id: `p-${endTurn}`, tag: '平行世界', startTurn: endTurn, endTurn,
    entities: [], location: '', summary: '异地', knownBy: [], sourceHash: `h${endTurn}` }));
  applyExtractionBatch(ledger, {}, { startTurn: 0, endTurn: 1 });
  applyExtractionBatch(ledger, {}, { startTurn: 2, endTurn: 3 });
  const restored = normalizeLedger(structuredClone(ledger));
  assert.equal(restored.nextSeq, 1);
  assert.deepEqual(restored.parallelRecords, ledger.parallelRecords);
  assert.ok(ledger.undoLog.every(frame => !('parallelRecords' in frame.snapshot) && !('parallelRev' in frame.snapshot)));
  restored.indexMeta.dirty = false;
  rollbackLedgerToTurn(restored, 4);
  assert.deepEqual(restored.parallelRecords.map(r => r.endTurn), [1, 2, 4]);
  assert.equal(restored.indexMeta.dirty, false);
  rollbackLedgerToTurn(restored, 2);
  assert.equal(restored.lastExtractedTurn, 1);
  assert.deepEqual(restored.parallelRecords.map(r => r.endTurn), [1]);
  assert.equal(restored.parallelRev, 2);
});

test('parallel provenance must enclose its event and survives only a complete replay cut', () => {
  const row = { id: 'early', tag: '平行世界', startTurn: 1, endTurn: 2, summary: '渡口', sourceHash: 'batch', sourceStartTurn: 0, sourceEndTurn: 4 };
  const ledger = normalizeLedger({ ...createEmptyLedger(), parallelRecords: [row,
    { ...row, id: 'late', sourceStartTurn: 2 }, { ...row, id: 'short', sourceEndTurn: 1 },
    { ...row, id: 'missing', sourceEndTurn: undefined }] });
  assert.deepEqual(ledger.parallelRecords.map(r => r.id), ['early']);
  assert.equal(rollbackLedgerToTurn(ledger, 4).rolledBack, false);
  assert.equal(rollbackLedgerToTurn(ledger, 3).parallelOnly, true);
  assert.deepEqual(ledger.parallelRecords, []);
});

test('bi-temporal facts preserve evolution history instead of overwriting', () => {
  const ledger = createEmptyLedger('story');
  registerAlias(ledger, '沈师兄', '沈清秋');
  // Generic titles must be rejected
  assert.equal(registerAlias(ledger, '老婆', '沈清秋'), false);

  applyExtractionBatch(ledger, {
    facts: [
      { subject: '沈师兄', target: '洛冰河', isRelation: true, predicate: '态度', object: '戒备疏远', trend: '反感' },
    ],
    episodes: [
      { title: '破庙借伞', summary: '暴雨夜在城外破庙将油纸伞留给对方', quotes: ['这把伞你拿着，别回头。'], entities: ['沈师兄', '洛冰河'], importance: 'milestone' },
    ],
  }, { startTurn: 0, endTurn: 3, sliceText: '这把伞你拿着，别回头。' });

  applyExtractionBatch(ledger, {
    facts: [
      { subject: '沈清秋', target: '洛冰河', isRelation: true, predicate: '态度', object: '暗中护持、生死相托', trend: '亲密' },
    ],
  }, { startTurn: 4, endTurn: 7 });

  assert.equal(resolveCanonicalName(ledger.aliases, '沈师兄'), '沈清秋');
  assert.equal(ledger.facts.length, 2);

  // At turn 3, relationship was still '戒备疏远'
  const atTurn3 = getActiveFactsAtTurn(ledger, 3);
  assert.equal(atTurn3.length, 1);
  assert.equal(atTurn3[0].object, '戒备疏远');

  // At turn 7, current relationship is '暗中护持、生死相托' while full history remains intact
  const atTurn7 = getActiveFactsAtTurn(ledger, 7);
  assert.equal(atTurn7.length, 1);
  assert.equal(atTurn7[0].object, '暗中护持、生死相托');

  const timeline = getRelationTimeline(ledger, '沈清秋', '洛冰河', 7);
  assert.equal(timeline.length, 2);
  assert.equal(timeline[0].validUntilTurn, 7);
  assert.equal(timeline[1].validFromTurn, 7);
});

test('rollbackLedgerToTurn cleanly rewinds episodes, bi-temporal facts, scene and RPG state on swipe/delete', () => {
  const ledger = createEmptyLedger('rpg');

  applyExtractionBatch(ledger, {
    scene: { timeAndPlace: '第一章·青石镇客栈', presentRoster: [{ name: '艾莉亚', attire: '斗篷', status: '完好' }] },
    facts: [{ subject: '艾莉亚', predicate: '身份', object: '流浪游侠' }],
    episodes: [{ title: '初遇', summary: '在客栈换取情报', startTurn: 0, endTurn: 1 }],
    rpgPatch: { worldLabel: '西幻跑团', resources: { 金币: 50 }, inventoryChanges: [{ name: '铁剑', op: 'set', qty: 1 }] },
  }, { startTurn: 0, endTurn: 1 });

  applyExtractionBatch(ledger, {
    scene: { timeAndPlace: '第二章·地下迷宫', presentRoster: [{ name: '艾莉亚', attire: '破损斗篷', status: '轻伤' }] },
    facts: [{ subject: '艾莉亚', predicate: '身份', object: '王室遗孤' }],
    episodes: [{ title: '身世揭晓', summary: '在祭坛发现纹章戒指', startTurn: 2, endTurn: 3 }],
    rpgPatch: { resources: { 金币: 10 }, inventoryChanges: [{ name: '纹章戒指', op: 'set', qty: 1 }] },
  }, { startTurn: 2, endTurn: 3 });

  assert.equal(ledger.lastExtractedTurn, 3);
  assert.equal(ledger.rpg.resources['金币'], 10);

  // User deletes floors 2..3 -> rollback to turn 1
  const res = rollbackLedgerToTurn(ledger, 1);
  assert.equal(res.rolledBack, true);
  assert.equal(ledger.lastExtractedTurn, 1);
  assert.equal(ledger.episodes.length, 1);
  assert.equal(ledger.scene.timeAndPlace, '第一章·青石镇客栈');
  assert.equal(ledger.rpg.resources['金币'], 50);
  assert.equal(ledger.rpg.inventory.some((i) => i.name === '纹章戒指'), false);

  const activeFacts = getActiveFactsAtTurn(ledger, 1);
  assert.equal(activeFacts.length, 1);
  assert.equal(activeFacts[0].object, '流浪游侠');
});

test('reconcileAutoHide hides old floors without touching user manual /hide floors', () => {
  const chat = Array.from({ length: 10 }, (_, idx) => ({
    mes: `floor ${idx}`,
    is_system: idx === 2 || idx === 8, // user manually hid floors 2 and 8!
  }));

  const res = reconcileAutoHide(chat, {
    enabled: true,
    lastExtractedTurn: 7,
    keepVisibleTurns: 3, // hideThrough = 7 - 3 = 4 -> floors 0,1,3,4 auto-hidden; floor 2 untouched
  });

  assert.equal(res.hideThroughTurn, 4);
  assert.equal(chat[0].is_system, true);
  assert.equal(chat[0][OWNED_HIDE_FLAG], true);
  assert.equal(chat[2].is_system, true);
  assert.equal(chat[2][OWNED_HIDE_FLAG], undefined); // User manual hide preserved!
  assert.equal(chat[5].is_system, false);

  // Restore all auto-hidden: floors 2 and 8 must remain hidden!
  restoreAllAutoHidden(chat);
  assert.equal(chat[0].is_system, false);
  assert.equal(chat[2].is_system, true);
  assert.equal(chat[8].is_system, true);
});

test('dual-mode prompt assembly hides RPG stats in story mode without deleting RPG data', () => {
  const ledger = createEmptyLedger('rpg');
  applyExtractionBatch(ledger, {
    scene: { timeAndPlace: '长安夜雨', atmosphere: '暗流涌动', immediateHooks: ['等人送信'],
      presentRoster: [{ name: '李星云', attire: '蓑衣', status: '持剑' }] },
    facts: [{ subject: '李星云', target: '姬如雪', isRelation: true, predicate: '羁绊', object: '彼此信任' }],
    episodes: [{ title: '雨夜赠剑', summary: '在桥头立下三月之约', quotes: ['三月之后，不见不散。'] }],
    rpgPatch: { worldLabel: '江湖录', resources: { 银两: 120 }, inventoryChanges: [{ name: '龙泉剑', op: 'set', qty: 1 }] },
  }, { startTurn: 0, endTurn: 2, sliceText: '三月之后，不见不散。' });

  const rpgPrompt = assembleMemoryInjection({
    ledger,
    recalledEpisodes: ledger.episodes,
    currentTurn: 3,
    settings: DEFAULT_GLOBAL_SETTINGS,
  });
  assert.match(rpgPrompt.text, /江湖录·状态栏/);
  assert.match(rpgPrompt.text, /银两: 120/);
  assert.match(rpgPrompt.text, /三月之后，不见不散/);
  assert.match(rpgPrompt.text, /时空现场：长安夜雨/);
  assert.match(rpgPrompt.text, /进行中：等人送信/);
  assert.doesNotMatch(rpgPrompt.text, /暗流涌动/);
  assert.equal(ledger.scene.atmosphere, '暗流涌动');

  // Switch mode to story: RPG block disappears from prompt, but ledger.rpg data stays intact!
  ledger.mode = 'story';
  const storyPrompt = assembleMemoryInjection({
    ledger,
    recalledEpisodes: ledger.episodes,
    currentTurn: 3,
    settings: DEFAULT_GLOBAL_SETTINGS,
  });
  assert.doesNotMatch(storyPrompt.text, /江湖录·状态栏/);
  assert.doesNotMatch(storyPrompt.text, /银两: 120/);
  assert.equal(ledger.rpg.resources['银两'], 120);
});

test('detectRecommendedModeFromCard & TriviumDB namespace sanitization', () => {
  assert.equal(detectRecommendedModeFromCard('这是一个都市日常恋爱故事，两人相识在咖啡馆。'), 'story');
  assert.equal(detectRecommendedModeFromCard('【属性面板】HP: 100 | 金币: 50\n【背包】新手铁剑\n【主线任务】讨伐魔王'), 'rpg');

  const ns = buildTriviumNamespace('角色:沈清秋/存档 2026-12-09.jsonl', 1024, 'openai:bge-m3');
  assert.match(ns, /^[a-z0-9_-]{1,128}$/);
});
test('manual pinned episodes from manually hidden floors are not injected', () => {
  const ledger = createEmptyLedger();
  ledger.episodes.push({ id: 'hidden', startTurn: 0, endTurn: 1, pinned: true, summary: 'private hidden memory' });
  const result = assembleMemoryInjection({ ledger, recalledEpisodes: [], currentTurn: 1,
    chat: [{ is_system: true }, { is_system: true, tt_memory_hidden: true }],
    settings: { ...DEFAULT_GLOBAL_SETTINGS, enabled: true } });
  assert.doesNotMatch(result.text, /private hidden memory/);
});

test('rollback discards an entire affected batch and rebuilds stale graph indexes', () => {
  const ledger = createEmptyLedger('rpg');
  applyExtractionBatch(ledger, { scene: { timeAndPlace: '初始' }, episodes: [
    { summary: '由第二至第四楼才可理解的事件', startTurn: 1, endTurn: 4 },
  ], facts: [{ subject: '甲', predicate: '身份', object: '客人' }] }, { startTurn: 1, endTurn: 4 });
  rollbackLedgerToTurn(ledger, 2);
  assert.equal(ledger.episodes.length, 0);
  assert.equal(ledger.facts.length, 0);
  assert.equal(ledger.lastExtractedTurn, -1);
  assert.equal(ledger.indexMeta.dirty, true);
  assert.equal(ledger.indexMeta.rebuild, false);
});

test('rollback handles future manual memories and clears state when checkpoints expired', () => {
  const ledger = createEmptyLedger();
  ledger.episodes.push({ id: 'manual', startTurn: 5, endTurn: 5, summary: 'manual' });
  ledger.facts.push({ id: 'manual-fact', validFromTurn: 5, validUntilTurn: null });
  assert.equal(rollbackLedgerToTurn(ledger, 4).rolledBack, true);
  assert.equal(ledger.episodes.length, 0);
  assert.equal(ledger.facts.length, 0);

  const aged = createEmptyLedger();
  aged.lastExtractedTurn = 100;
  aged.scene.timeAndPlace = '无法安全恢复';
  aged.undoLog = [{ endTurn: 100, prevLastExtractedTurn: 99, snapshot: {} }];
  rollbackLedgerToTurn(aged, 1);
  assert.equal(aged.lastExtractedTurn, -1);
  assert.equal(aged.scene.timeAndPlace, '');
  assert.equal(aged.indexMeta.dirty, true);
  assert.equal(aged.indexMeta.rebuild, false);
});

test('legacy backfill includeHidden extracts and adopts floors hidden by old plugins while ignoring tool artifacts', () => {
  const chat = [
    { mes: '第一楼旧对话', is_user: true, is_system: true, xb_summary_hidden: true },
    { mes: '工具返回结果', role: 'tool', tool_call_id: 'call_1', is_system: true },
    { mes: '第三楼旧回复', is_user: false, is_system: true, xb_summary_hidden: true },
    { mes: '系统内部文本', role: 'system', is_system: true },
    { mes: '  ', is_system: true },
    { is_system: true },
    { mes: 42, is_system: true },
  ];

  // Without includeHidden, legacy hidden dialogue is skipped
  assert.equal(collectEligibleTurnsInRange(chat, 0, chat.length - 1, { includeHidden: false }).length, 0);

  // With includeHidden, legacy hidden dialogue is extracted while role="tool" stays excluded
  const eligible = collectEligibleTurnsInRange(chat, 0, chat.length - 1, { includeHidden: true });
  assert.equal(eligible.length, 2);
  assert.deepEqual(eligible.map((x) => x.turn), [0, 2]);

  const adopted = adoptHiddenFloorsInRange(chat, 0, chat.length - 1);
  assert.equal(adopted, 2);
  assert.equal(chat[0][OWNED_HIDE_FLAG], true);
  assert.equal(chat[1][OWNED_HIDE_FLAG], undefined);
  assert.ok(chat.slice(3).every(msg => !Object.hasOwn(msg, OWNED_HIDE_FLAG)));

  // Episode spanning turns 0..2 (including intermediate tool floor 1) is NOT marked manually hidden
  assert.equal(isEpisodeManuallyHidden({ startTurn: 0, endTurn: 2 }, chat), false);
});

test('mid-range historical repair recovers episodes without overwriting latest scene or RPG state', () => {
  const ledger = createEmptyLedger('rpg');
  applyExtractionBatch(ledger, {
    scene: { timeAndPlace: '终章·皇城之巅' },
    episodes: [{ title: '终章决战', summary: '在皇城决战', startTurn: 18, endTurn: 19 }],
    rpgPatch: { resources: { 灵石: 999 } },
  }, { startTurn: 0, endTurn: 19 });

  const undoLenBefore = ledger.undoLog.length;
  applyExtractionBatch(ledger, {
    scene: { timeAndPlace: '序章·新手村' },
    episodes: [{ title: '补回的序章契约', summary: '在新手村签下契约', startTurn: 2, endTurn: 4 }],
    rpgPatch: { resources: { 灵石: 5 } },
  }, { startTurn: 2, endTurn: 4, isMidRangeRepair: true });

  assert.equal(ledger.lastExtractedTurn, 19);
  assert.equal(ledger.scene.timeAndPlace, '终章·皇城之巅');
  assert.equal(ledger.rpg.resources['灵石'], 999);
  assert.equal(ledger.undoLog.length, undoLenBefore);
  assert.equal(ledger.episodes.some((e) => e.title === '补回的序章契约'), true);
});

test('adopted legacy-hidden floors remain hidden on restoreAllAutoHidden & missingCheckpoint preserves historical episodes/facts', () => {
  const chat = [
    { mes: '旧插件隐藏楼层', is_system: true, xb_summary_hidden: true },
    { mes: '普通可见老楼层', is_system: false },
    { mes: '近期新楼层1', is_system: false },
    { mes: '近期新楼层2', is_system: false },
  ];
  adoptHiddenFloorsInRange(chat, 0, 0);
  reconcileAutoHide(chat, { enabled: true, lastExtractedTurn: 3, keepVisibleTurns: 2 });
  assert.equal(chat[0].is_system, true);
  assert.equal(chat[1].is_system, true); // auto-hidden by tt-memory

  restoreAllAutoHidden(chat);
  assert.equal(chat[0].is_system, true); // adopted legacy-hidden floor stays hidden!
  assert.equal(chat[1].is_system, false); // tt-memory's own hidden floor is restored!

  // Missing undo checkpoint (>60 batches old) preserves episodes & facts <= targetTurn
  const deep = createEmptyLedger('story');
  applyExtractionBatch(deep, {
    dossiers: [{ name: '沈清秋', summary: '第100楼最新画像' }],
    episodes: [
      { title: '第10楼旧事', summary: '早期关键伏笔', startTurn: 9, endTurn: 10 },
      { title: '第99楼近事', summary: '近期事件', startTurn: 98, endTurn: 99 },
    ],
    facts: [{ subject: '沈清秋', predicate: '身份', object: '峰主' }],
  }, { startTurn: 0, endTurn: 99 });
  deep.undoLog = [{ endTurn: 99, prevLastExtractedTurn: 95, snapshot: {} }];

  // Mid-range repair at turn 12 must not overwrite turn 99 dossier summary
  applyExtractionBatch(deep, {
    dossiers: [{ name: '沈清秋', summary: '第12楼过时画像' }],
    episodes: [{ title: '补回第12楼', summary: '补回细节', startTurn: 11, endTurn: 12 }],
  }, { startTurn: 11, endTurn: 12, isMidRangeRepair: true });
  assert.equal(deep.dossiers['沈清秋'].summary, '第100楼最新画像');

  rollbackLedgerToTurn(deep, 20);
  assert.equal(deep.episodes.some((e) => e.title === '第10楼旧事'), true);
  assert.equal(deep.episodes.some((e) => e.title === '第99楼近事'), false);
  assert.equal(deep.lastExtractedTurn, 20);

  // Full 64-bit entropy on same-length ASCII IDs (both halves differ)
  const hA = fnv1aHex('chat_alpha_0001');
  const hB = fnv1aHex('chat_bravo_0001');
  assert.notEqual(hA.slice(8), hB.slice(8));
});

test('formatEpisodesBlock strictly respects small token budgets even on a single 10x-oversized episode', () => {
  const hugeSummary = '在漫长暴雨夜里记录了大量机密线索与前朝遗物清单。'.repeat(25);
  const block = formatEpisodesBlock([
    { id: 'ep-1', title: '长卷密档', summary: hugeSummary, startTurn: 0, endTurn: 0 },
  ], 10, 30);
  const bodyLine = block.split('\n')[1] || '';
  assert.ok(bodyLine.length > 0);
  assert.ok(estimateTokens(bodyLine) <= 30, `expected <= 30 tokens, got ${estimateTokens(bodyLine)}`);
});

test('v1.6.0 core hardening: prototype keys rejected, negative inventory blocked, hook resolution rolls back, manual-hide facts filtered, and releaseAllManagedHideFlags preserves legacy hides', () => {
  const ledger = createEmptyLedger('rpg');
  applyExtractionBatch(ledger, {
    episodes: [
      { title: '破庙伏笔', summary: '发现一封密信', hook: '密信落款人身份', startTurn: 0, endTurn: 1 },
    ],
    facts: [
      { subject: '密探', predicate: '身份', object: '内鬼', isRelation: false },
    ],
    dossiers: [
      { name: '__proto__', summary: 'polluted', tags: ['bad'] },
      { name: '密探', summary: '隐藏楼层里的角色', tags: ['危险'] },
    ],
    rpgPatch: {
      stats: { __proto__: 'bad', constructor: 'bad', 境界: '筑基' },
      resources: { prototype: 'bad', 灵石: 50 },
      inventoryChanges: [
        { name: '不存在的丹药', op: 'delta', qty: -5, desc: '不应生成负数库存' },
        { name: '青铜钥匙', op: 'delta', qty: 1, desc: '刻着符文' },
      ],
    },
  }, { startTurn: 0, endTurn: 1 });

  assert.equal(({}).polluted, undefined);
  assert.equal(Object.hasOwn(ledger.dossiers, '__proto__'), false);
  assert.equal(Object.hasOwn(ledger.rpg.stats, 'constructor'), false);
  assert.equal(ledger.rpg.stats['境界'], '筑基');
  assert.equal(ledger.rpg.inventory.some((i) => i.name === '不存在的丹药'), false);
  assert.equal(ledger.rpg.inventory.some((i) => i.name === '青铜钥匙' && i.qty === 1), true);

  // Batch 2 resolves hook at turn 3; rolling back to turn 1 must reopen hook
  applyExtractionBatch(ledger, {
    episodes: [
      { title: '拆穿身份', summary: '揭开落款人真相', startTurn: 2, endTurn: 3 },
    ],
    resolvedHooks: ['密信落款人身份'],
  }, { startTurn: 2, endTurn: 3 });
  assert.equal(ledger.episodes[0].hookResolved, true);
  assert.equal(ledger.episodes[0].hookResolvedAtTurn, 3);

  rollbackLedgerToTurn(ledger, 1);
  assert.equal(ledger.episodes[0].hookResolved, false);
  assert.equal(ledger.episodes[0].hookResolvedAtTurn, null);

  // Facts & dossiers originating on a user-manually-hidden floor must NOT leak into prompt injection
  const chat = [
    { is_user: true, mes: '私密楼层0', is_system: true }, // manually hidden
    { is_user: false, mes: '私密楼层1', is_system: true }, // manually hidden
    { is_user: true, mes: '普通楼层2', is_system: false },
  ];
  const assembled = assembleMemoryInjection({
    ledger,
    recalledEpisodes: [],
    focusEntities: ['密探'],
    currentTurn: 2,
    settings: { ...DEFAULT_GLOBAL_SETTINGS, budget: { ...DEFAULT_GLOBAL_SETTINGS.budget, scene: 0 } },
    chat,
  });
  assert.equal(assembled.text.includes('内鬼'), false);
  assert.equal(assembled.text.includes('隐藏楼层里的角色'), false);
  assert.equal(assembled.text.includes('【即时现场】'), false);

  // releaseAllManagedHideFlags preserves adopted legacy hides as hidden while restoring plugin-hidden floors
  const mixedChat = [
    { mes: 'legacy', is_system: true, tt_memory_hidden: true, tt_memory_adopted: true },
    { mes: 'plugin', is_system: true, tt_memory_hidden: true },
    { mes: 'manual', is_system: true },
  ];
  const rel = releaseAllManagedHideFlags(mixedChat);
  assert.equal(rel.changedCount, 1);
  assert.equal(rel.releasedAdopted, 1);
  assert.equal(mixedChat[0].is_system, true);
  assert.equal(mixedChat[0].tt_memory_hidden, undefined);
  assert.equal(mixedChat[0].tt_memory_adopted, undefined);
  assert.equal(mixedChat[1].is_system, false);
  assert.equal(mixedChat[2].is_system, true);

  // normalizeLedger reserves explicit IDs before generating IDs for ID-less entries
  const normalized = normalizeLedger({
    nextSeq: 1,
    episodes: [
      { title: '无ID事件', summary: '第一条无ID事件' },
      { id: 'ep-1', title: '显式ID事件', summary: '第二条显式ID事件' },
    ],
    facts: [
      { subject: '甲', predicate: '身份', object: '无ID事实' },
      { id: 'f-1', subject: '乙', predicate: '身份', object: '显式ID事实' },
    ],
  });
  assert.equal(normalized.episodes.length, 2);
  assert.equal(normalized.episodes.some((e) => e.id === 'ep-1' && e.title === '显式ID事件'), true);
  assert.equal(normalized.facts.length, 2);
  assert.equal(normalized.facts.some((f) => f.id === 'f-1' && f.subject === '乙'), true);

  // Oversized numeric suffixes never stall nextUniqueId and >6 manual quotes survive reload
  const hugeQuotes = Array.from({ length: 8 }, (_, i) => `原话${i + 1}`);
  const safeNorm = normalizeLedger({
    nextSeq: Number.MAX_SAFE_INTEGER + 100,
    episodes: [
      { id: 'ep-999999999999999999999', title: '超大ID', summary: '不死循环', quotes: hugeQuotes },
      { title: '后续无ID', summary: '正常分配安全序号' },
    ],
  });
  assert.equal(safeNorm.episodes.length, 2);
  assert.equal(safeNorm.episodes[0].quotes.length, 8);
  assert.equal(safeNorm.episodes[1].id, 'ep-1');
});

test('v2.0 Stage 1-2: autoHide hysteresis, RPG per-item truncation + lastChangedTurn, dossier 45% cap & recalledFactIds', () => {
  // 1. Auto-hide hysteresis establishes initial frontier, then batches subsequent advances
  const chat = Array.from({ length: 35 }, (_, i) => ({ is_user: i % 2 === 0, mes: `第${i + 1}楼`, is_system: false }));
  const r1 = reconcileAutoHide(chat, { enabled: true, keepVisibleTurns: 20, lastExtractedTurn: 30, hysteresis: 12 });
  assert.equal(r1.changedCount, 11, 'initial pass establishes frontier through turn 10');
  // Advance 5 floors (< hysteresis 12): frontier must stay frozen to preserve prompt cache
  for (let i = 35; i < 40; i++) chat.push({ is_user: i % 2 === 0, mes: `第${i + 1}楼`, is_system: false });
  const r2 = reconcileAutoHide(chat, { enabled: true, keepVisibleTurns: 20, lastExtractedTurn: 35, hysteresis: 12 });
  assert.equal(r2.changedCount, 0, '5 new floors < hysteresis 12 should freeze frontier');
  // Advance past hysteresis (12+ floors past turn 10 -> hideThroughTurn = 43 - 20 = 23): advances cleanly
  for (let i = 40; i < 45; i++) chat.push({ is_user: i % 2 === 0, mes: `第${i + 1}楼`, is_system: false });
  const r3 = reconcileAutoHide(chat, { enabled: true, keepVisibleTurns: 20, lastExtractedTurn: 43, hysteresis: 12 });
  assert.equal(r3.changedCount, 13, 'once excess reaches hysteresis, frontier advances in one batch');

  // 2. RPG inventory stamps lastChangedTurn, prioritizes mentioned & recent items, and never drops active quests
  const ledger = createEmptyLedger('rpg');
  for (let i = 0; i < 15; i++) {
    applyExtractionBatch(ledger, {
      rpgPatch: {
        worldLabel: '玄幻行囊',
        inventoryChanges: [{ name: `杂物${i}`, op: 'set', qty: 1, desc: '一长段用来占满行囊预算的冗余描述文字内容'.repeat(3) }],
      },
    }, { startTurn: i, endTurn: i });
  }
  applyExtractionBatch(ledger, {
    rpgPatch: {
      inventoryChanges: [{ name: '玄铁令牌', op: 'set', qty: 1, desc: '师门信物' }],
      questChanges: [{ name: '寻找失落剑鞘', status: 'active', desc: '线索指向落霞谷' }],
    },
  }, { startTurn: 20, endTurn: 20 });
  const tokenItem = ledger.rpg.inventory.find((x) => x.name === '玄铁令牌');
  assert.equal(tokenItem.lastChangedTurn, 20);

  // Also test dossier 45% cap & recalledFactIds priority
  for (let i = 0; i < 6; i++) {
    ledger.dossiers[`角色${i}`] = {
      name: `角色${i}`,
      identity: `超级长的一段身份档案背景说明用来尝试挤爆人物档案预算${i}`.repeat(2),
      tags: ['标签甲', '标签乙', '标签丙'],
      status: '活跃',
      lastSeenTurn: 20,
    };
  }
  applyExtractionBatch(ledger, {
    facts: [
      { subject: '冷门角色', predicate: '秘密', object: '藏着青铜钥匙', isRelation: false },
      { subject: '角色0', predicate: '位置', object: '客栈二楼', isRelation: false },
    ],
  }, { startTurn: 21, endTurn: 21 });
  const targetFact = ledger.facts.find((f) => f.object === '藏着青铜钥匙');

  const assembled = assembleMemoryInjection({
    ledger,
    recalledEpisodes: [],
    recalledFactIds: [targetFact.id],
    focusEntities: ['角色0', '角色1', '角色2', '角色3'],
    recentQueryText: '我想查一下杂物0和玄铁令牌在哪里',
    currentTurn: 25,
    settings: {
      ...DEFAULT_GLOBAL_SETTINGS,
      tokenBudget: { scene: 200, rpg: 180, relations: 240, episodes: 400, rawChunks: 200 },
    },
    chat: Array.from({ length: 26 }, (_, i) => ({ is_user: i % 2 === 0, mes: `m${i}` })),
  });
  assert.equal(assembled.text.includes('寻找失落剑鞘'), true, 'active quests must be preserved even under tight RPG budget');
  assert.equal(assembled.text.includes('杂物0'), true, 'query-mentioned inventory item must be prioritized');
  assert.equal(assembled.text.includes('藏着青铜钥匙'), true, 'recalledFactIds must be injected despite many focus dossiers');
});

test('v2.0 Stage 3: L3 chapters, LLM hallucination guard, /hide & rollback invalidation, byte-identical stable prefix & dedupe', async () => {
  const ledger = createEmptyLedger('story');
  const chat = Array.from({ length: 140 }, (_, i) => ({
    is_user: i % 2 === 0,
    mes: `第${i + 1}楼剧情对话内容`,
    is_system: i < 115,
    tt_memory_hidden: i < 115 ? true : undefined,
  }));
  // Populate 26 batches (4 floors each => 0..103), forming 2 sealed chapters + unsealed D4 seam (104..115)
  for (let b = 0; b < 29; b++) {
    const s = b * 4;
    const e = s + 3;
    applyExtractionBatch(ledger, {
      episodes: [{
        title: `剧情事件${b + 1}`,
        summary: `第${b + 1}阶段在青云山发生的关键推进。`,
        entities: ['林辰', '苏瑶'],
        importance: b % 6 === 0 ? 'milestone' : 'normal',
        hook: b === 2 ? '青铜密钥的下落' : '',
        startTurn: s,
        endTurn: e,
      }],
    }, { startTurn: s, endTurn: e });
  }
  ledger.dossiers['林辰'] = { name: '林辰', core: '剑修', summary: '在青云山', tags: [], updatedAtTurn: 10 };
  ledger.dossiers['域外魔王'] = { name: '域外魔王', core: '未出场反派', summary: '远在天边', tags: [], updatedAtTurn: 10 };
  ledger.indexMeta.dirty = false;
  const seqBefore = ledger.nextSeq;
  const undoLenBefore = ledger.undoLog.length;

  // 1. Deterministic local chapter build: 0 API cost, 0 nextSeq/undoLog/indexMeta.dirty mutation!
  const syncRes = syncLocalChapters(ledger, chat);
  assert.equal(ledger.nextSeq, seqBefore, 'syncLocalChapters must never consume nextSeq');
  assert.equal(ledger.undoLog.length, undoLenBefore, 'syncLocalChapters must never touch undoLog');
  assert.equal(ledger.indexMeta.dirty, false, 'syncLocalChapters must never dirty TriviumDB indexMeta');
  assert.ok(syncRes.chapters.length >= 2, `expected >=2 sealed chapters, got ${syncRes.chapters.length}`);
  assert.equal(syncRes.chapters[0].status, 'local');

  // 2. LLM chapter polish rejects hallucinated out-of-chapter entity & bad epId, accepts grounded JSON
  const ch0 = ledger.chapters[0];
  for (const [epistemic, knownBy, object] of [['fact', [], '公开剑修'], ['fact', ['林辰'], '私藏印章'],
    ['rumor', [], '皇帝私生子'], ['secret', ['苏瑶'], '隐姓埋名'], ['belief', ['林辰'], '神仙转世']]) {
    applyFactUpdate(ledger, { subject: '林辰', predicate: '身份', object, epistemic, knownBy }, ch0.startTurn);
  }
  const fakeSettings = {
    ...DEFAULT_GLOBAL_SETTINGS,
    logisticsApi: { provider: 'openai', baseUrl: 'http://127.0.0.1:9999/v1', model: 'm', apiKey: 'k', maxTokens: 16384 },
  };
  const badHallucination = await polishChapterWithLlm(ch0, ledger, fakeSettings, {
    chat,
    llmFn: async () => JSON.stringify({
      title: '青云初遇',
      synopsis: '林辰与苏瑶在青云山遭遇了域外魔王的伏击，展开激烈决战并夺回古剑。',
      turningPoints: [{ epId: ch0.sourceEpIds[0], text: '初次遇险' }],
    }),
  });
  assert.equal(badHallucination.ok, false, 'must reject synopsis introducing out-of-chapter entity 域外魔王');

  const badEpId = await polishChapterWithLlm(ch0, ledger, fakeSettings, {
    chat,
    llmFn: async () => JSON.stringify({
      title: '青云初遇',
      synopsis: '林辰与苏瑶在青云山历经多番试炼，逐步揭开了青铜密钥的线索并结下同盟。',
      turningPoints: [{ epId: 'ep-99999', text: '不存在的转折' }],
    }),
  });
  assert.equal(badEpId.ok, false, 'must reject ungrounded turningPoint epId');

  let polishInput;
  const goodPolish = await polishChapterWithLlm(ch0, ledger, fakeSettings, {
    chat,
    llmFn: async (messages, api) => {
      assert.equal(api.maxTokens, 16384);
      polishInput = messages[1].content;
      return JSON.stringify({
        title: '青云山风云',
        synopsis: '林辰与苏瑶在青云山完成初期探查与多轮试炼，留下了关于青铜密钥下落的重要伏笔。',
        turningPoints: [{ epId: ch0.sourceEpIds[0], text: '青云山初探启动' }],
      });
    },
  });
  assert.equal(goodPolish.ok, true);
  assert.equal(goodPolish.chapter.status, 'llm');
  ledger.chapters[0] = goodPolish.chapter;
  assert.match(polishInput, /公开剑修/);
  assert.doesNotMatch(polishInput, /私藏印章|皇帝私生子|隐姓埋名|神仙转世/);
  const legacy = structuredClone(ledger);
  delete legacy.chapters[0].publicFactsOnly;
  legacy.chapters[0].synopsis = '皇帝私生子';
  assert.equal(syncLocalChapters(normalizeLedger(legacy), chat).chapters[0].status, 'local');
  legacy.chapters[0].status = 'user';
  assert.equal(syncLocalChapters(normalizeLedger(legacy), chat).chapters[0].synopsis, '皇帝私生子');
  assert.equal(normalizeLedger(ledger).chapters[0].status, 'llm');
  for (const change of [{ epistemic: 'secret', knownBy: ['苏瑶'] }, { epistemic: 'rumor' }, { epistemic: 'belief' },
    { knownBy: ['林辰'] }, { object: '修士' }, { validUntilTurn: ch0.endTurn + 1 }]) {
    const edited = structuredClone(ledger);
    Object.assign(edited.facts.find(f => f.object === '公开剑修'), change);
    assert.doesNotMatch(assembleStablePrefix({ ledger: edited, chat }).text, /青云山风云/);
    const restored = normalizeLedger(edited);
    assert.equal(syncLocalChapters(restored, chat).chapters[0].status, 'local');
    edited.chapters[0].status = 'user';
    assert.equal(syncLocalChapters(edited, chat).chapters[0].title, '青云山风云');
  }

  // 3. Stable prefix byte-equality across adjacent turns & cross-section pin dedupe + D4 current-chapter seam
  const pinnedEp = ledger.episodes[0];
  pinnedEp.pinned = true;
  const stableT1 = assembleStablePrefix({ ledger, settings: DEFAULT_GLOBAL_SETTINGS, chat });
  const stableT2 = assembleStablePrefix({ ledger, settings: DEFAULT_GLOBAL_SETTINGS, chat });
  assert.equal(stableT1.text, stableT2.text, 'tt_memory_stable must be byte-identical across turns');
  assert.equal(stableT1.hash, stableT2.hash);
  assert.equal(stableT1.text.includes('青云山风云'), true);
  assert.equal(stableT1.pinnedEpisodeIds.includes(pinnedEp.id), true);

  const dyn = assembleMemoryInjection({
    ledger,
    recalledEpisodes: [],
    stablePinnedEpisodeIds: stableT1.pinnedEpisodeIds,
    stablePinnedFactIds: stableT1.pinnedFactIds,
    stableText: stableT1.text,
    currentTurn: 135,
    settings: DEFAULT_GLOBAL_SETTINGS,
    chat,
  });
  assert.equal(dyn.emittedEpisodes.some((e) => e.id === pinnedEp.id), false, 'pinned ep in stable prefix must not duplicate in dynamic context');
  // Unsealed chapter episodes (after last sealed chapter endTurn and before visible tail 115) should appear in D4 seam!
  const lastSealedEnd = ledger.chapters[ledger.chapters.length - 1].endTurn;
  assert.equal(dyn.emittedEpisodes.some((e) => e.startTurn > lastSealedEnd), true, 'D4 current-chapter seam must include unsealed hidden episodes');

  // 4. Manual /hide on a member floor immediately invalidates the LLM chapter and scrubs its title!
  const hiddenTurn = ch0.startTurn;
  chat[hiddenTurn] = { is_user: true, mes: '私密楼层', is_system: true }; // manual hide (no tt_memory_hidden)
  syncLocalChapters(ledger, chat);
  assert.equal(ledger.chapters.some((c) => c.title === '青云山风云'), false, 'manual /hide must invalidate old LLM chapter title');

  // 5. Rollback prunes chapters past effectiveCut
  const beforeRbCount = ledger.chapters.length;
  rollbackLedgerToTurn(ledger, 20);
  assert.equal(ledger.chapters.length, 0, `rollback to turn 20 must prune all chapters (was ${beforeRbCount})`);
});

test('v2.0 Stage 4: entity-grouped facts, expectedFactId & slot norm, grounded hooks, sleep consolidation immunity/fuse/undo/rollback', () => {
  const ledger = createEmptyLedger('story');
  // 1. Returning NPC facts survive 30 protagonist facts thanks to 6x4 entity grouping with [factId]
  ledger.dossiers['林辰'] = { name: '林辰', core: '主角', summary: '', tags: [], updatedAtTurn: 0 };
  ledger.dossiers['陆老掌柜'] = { name: '陆老掌柜', core: '客栈掌柜', summary: '', tags: [], updatedAtTurn: 0 };
  applyExtractionBatch(ledger, {
    facts: [{ subject: '陆老掌柜', predicate: '秘密', object: '地窖藏着旧密道', isRelation: false }],
    episodes: [{
      title: '客栈密约',
      summary: '陆老掌柜提到地窖密道',
      entities: ['陆老掌柜'],
      hook: '地窖密道通向何处',
      startTurn: 0,
      endTurn: 1,
    }],
  }, { startTurn: 0, endTurn: 1 });
  for (let i = 2; i <= 32; i++) {
    applyExtractionBatch(ledger, {
      facts: [{ subject: '林辰', predicate: `琐事${i}`, object: `第${i}件琐事`, isRelation: false }],
    }, { startTurn: i, endTurn: i });
  }
  const msgs = buildExtractionMessages(ledger, [{ turn: 33, msg: { is_user: true, mes: '林辰再次回到客栈询问陆老掌柜。' } }], {
    startTurn: 33,
    endTurn: 33,
    userName: '林辰',
    charName: '苏瑶',
  });
  assert.equal(msgs[1].content.includes('地窖藏着旧密道'), true, 'returning NPC fact must not be drowned out by 30 protagonist facts');
  const npcFact = ledger.facts.find((f) => f.subject === '陆老掌柜');
  assert.equal(msgs[1].content.includes(`[${npcFact.id}]`), true, 'reference fact must carry [factId] for expectedFactId');

  // 2. expectedFactId retract & pinned/userLocked immunity + grounded resolvedHooks
  npcFact.pinned = true;
  applyExtractionBatch(ledger, {
    facts: [{ subject: '陆老掌柜', predicate: '秘密', object: '', expectedFactId: npcFact.id, retract: true }],
    resolvedHooks: [ledger.episodes[0].id],
  }, { startTurn: 34, endTurn: 34, sliceText: '今天天气晴朗，我们在山脚下买了两斤梨子。' });
  assert.equal(npcFact.validUntilTurn, null, 'pinned fact must be immune to AI retract');
  assert.equal(ledger.episodes[0].hookResolved, false, 'ungrounded resolvedHooks must be rejected');

  // Grounded hook resolution succeeds when unlocked and sliceText matches entity/hook
  applyExtractionBatch(ledger, {
    resolvedHooks: [ledger.episodes[0].id],
  }, { startTurn: 35, endTurn: 35, sliceText: '陆老掌柜打开了地窖密道，带我们走了出去。' });
  assert.equal(ledger.episodes[0].hookResolved, true, 'grounded hook resolution must succeed');
  // Reopen for consolidation tests
  ledger.episodes[0].hookResolved = false;
  ledger.episodes[0].hookResolvedAtTurn = null;

  // 3. Sleep consolidation: pinned/userLocked immunity, batch fuse, quote check, undo & rollback reversal
  applyExtractionBatch(ledger, {
    facts: [
      { subject: '苏瑶', predicate: '真实身份', object: '青云派外门弟子', isRelation: false },
    ],
    episodes: [
      { title: '旧誓言', summary: '苏瑶约定百日后重逢', entities: ['苏瑶'], hook: '百日重逢之约', startTurn: 36, endTurn: 36 },
      { title: '客栈揭秘', summary: '陆老掌柜亲手打开地窖密道并指出出口就在城西破庙。', entities: ['陆老掌柜'], startTurn: 200, endTurn: 200 },
    ],
  }, { startTurn: 36, endTurn: 200 });
  const lockedFact = ledger.facts.find((f) => f.subject === '苏瑶');
  assert.equal(lockedFact.predicate, '身份', 'slot normalization maps 真实身份 -> 身份');
  lockedFact.userLocked = true;

  // Add duplicate unlocked facts for 张三
  applyExtractionBatch(ledger, {
    facts: [
      { subject: '张三', predicate: '旧称呼', object: '铁匠铺学徒', isRelation: false },
      { subject: '张三', predicate: '身份', object: '铁匠铺学徒', isRelation: false },
    ],
  }, { startTurn: 201, endTurn: 201 });
  const zFacts = ledger.facts.filter((f) => f.subject === '张三');

  // Candidates must exclude pinned/userLocked
  const cands = buildConsolidationCandidates(ledger);
  assert.equal(cands.candidateFacts.some((f) => f.id === lockedFact.id || f.id === npcFact.id), false);

  // Batch anomaly fuse (>8 valid duplicate retires aborts entire batch with 0 changes)
  for (let i = 0; i < 10; i++) {
    applyExtractionBatch(ledger, {
      facts: [{ subject: '路人乙', predicate: `旧槽${i}`, object: '完全一致的重复值', isRelation: false }],
    }, { startTurn: 202 + i, endTurn: 202 + i });
  }
  const bFacts = ledger.facts.filter((f) => f.subject === '路人乙');
  const fuseRes = applyConsolidationProposals(
    ledger,
    bFacts.slice(0, 9).map((f) => ({ op: 'retire_duplicate', targetFactId: f.id, keepFactId: bFacts[9].id })),
    { atTurn: 215 },
  );
  assert.equal(fuseRes.applied, 0);
  assert.equal(fuseRes.abortedReason, 'too_many_retires');
  assert.equal(bFacts[0].validUntilTurn, null, 'aborted fuse batch must not touch any record');

  // Valid consolidation batch: retire duplicate + grounded resolve_hook + mark_dormant + ignore locked & bad quote
  const epInnHook = ledger.episodes[0];
  const epSwearHook = ledger.episodes.find((e) => e.title === '旧誓言');
  const epEvidence = ledger.episodes.find((e) => e.title === '客栈揭秘');
  const res = applyConsolidationProposals(ledger, [
    { op: 'retire_duplicate', targetFactId: lockedFact.id, keepFactId: zFacts[1].id }, // must reject locked
    { op: 'retire_duplicate', targetFactId: zFacts[0].id, keepFactId: zFacts[1].id }, // valid
    { op: 'resolve_hook', targetEpId: epInnHook.id, evidenceEpId: epEvidence.id, quote: '根本不存在的假引文' }, // reject fake quote
    { op: 'resolve_hook', targetEpId: epInnHook.id, evidenceEpId: epEvidence.id, quote: '亲手打开地窖密道并指出出口' }, // valid
    { op: 'mark_dormant', targetEpId: epSwearHook.id }, // valid (age 215 - 36 >= 150)
  ], { atTurn: 215 });
  assert.equal(res.applied, 3);
  assert.equal(lockedFact.validUntilTurn, null, 'userLocked fact immune');
  assert.equal(zFacts[0].validUntilTurn, 215);
  assert.equal(epInnHook.hookResolved, true);
  assert.equal(epSwearHook.dormant, true);

  // 1-click Undo restores everything cleanly
  const undone = undoConsolidationRun(ledger, res.runId);
  assert.equal(undone.undone, true);
  assert.equal(undone.restoredCount, 3);
  assert.equal(zFacts[0].validUntilTurn, null);
  assert.equal(epInnHook.hookResolved, false);
  assert.equal(epSwearHook.dormant, undefined);

  // 2. Re-apply consolidation at turn 215, then rollbackLedgerToTurn(210) must automatically reverse it!
  const res2 = applyConsolidationProposals(ledger, [
    { op: 'retire_duplicate', targetFactId: zFacts[0].id, keepFactId: zFacts[1].id },
    { op: 'mark_dormant', targetEpId: epSwearHook.id },
  ], { atTurn: 215 });
  assert.equal(res2.applied, 2);
  rollbackLedgerToTurn(ledger, 210);
  assert.equal(zFacts[0].validUntilTurn, null, 'rollback must automatically undo consolidation runs past effectiveCut');
  assert.equal(epSwearHook.dormant, undefined);
  assert.equal(ledger.consolidationLog.length, 0);
});

test('v2.0 Astra audit hardening: consolidationLog XSS sanitization, strict expectedFactId, coexisting slots, mutual-retire guard & hook grounding', () => {
  // 1. P0-2: normalizeLedger strips malformed/HTML-injected consolidationLog entries
  const dirty = normalizeLedger({
    consolidationLog: [
      { runId: 'r1', atTurn: '<img src=x onerror=alert(1)>', ops: [{ kind: 'mark_dormant', targetId: 'ep-1', prev: {} }] },
      { runId: 'r2', atTurn: 10, ops: { not: 'an-array' } },
      { runId: 'r3', atTurn: 12, ops: [{ kind: 'mark_dormant', targetId: 'ep-1', prev: { dormant: false } }] },
    ],
  });
  assert.equal(dirty.consolidationLog.length, 1);
  assert.equal(dirty.consolidationLog[0].runId, 'r3');

  // 2. P1-11 & P1-12: invalid expectedFactId causes 0 changes; string "false" doesn't retract; 职业 & 真实身份 coexist!
  const ledger = createEmptyLedger('story');
  applyExtractionBatch(ledger, {
    facts: [
      { subject: '甲', predicate: '真实身份', object: '皇室继承人', isRelation: false },
      { subject: '甲', predicate: '职业', object: '游方郎中', isRelation: false },
    ],
    episodes: [
      { title: '暗巷密约', summary: '甲答应找回断剑', entities: ['甲'], hook: '找回丢失的断剑', startTurn: 0, endTurn: 2 },
    ],
  }, { startTurn: 0, endTurn: 2 });
  assert.equal(getActiveFactsAtTurn(ledger, 2).length, 2, '职业 and 真实身份 must coexist instead of collapsing');
  // Non-existent expectedFactId must perform 0 changes; retract: "false" must NOT retract
  applyExtractionBatch(ledger, {
    facts: [
      { subject: '甲', predicate: '身份', object: '冒牌货', expectedFactId: 'fact-nonexistent', isRelation: false },
      { subject: '甲', predicate: '职业', object: '', retract: 'false', isRelation: false },
    ],
    resolvedHooks: [ledger.episodes[0].id],
  }, { startTurn: 3, endTurn: 3, sliceText: '甲今天在集市上买了两个包子，心情不错。' });
  assert.equal(getActiveFactsAtTurn(ledger, 3).length, 2, 'invalid expectedFactId and string retract:"false" must not modify facts');
  assert.equal(ledger.episodes[0].hookResolved, false, 'bare character co-occurrence must NOT resolve unrelated hook');

  // 3. P1-15: mutual A->B + B->A double-retire and unrelated cross-slot duplicate retirement are both rejected!
  const fId = ledger.facts[0].id;
  const fJob = ledger.facts[1].id;
  const badCross = applyConsolidationProposals(ledger, [
    { op: 'retire_duplicate', targetFactId: fId, keepFactId: fJob },
  ], { atTurn: 10 });
  assert.equal(badCross.applied, 0, 'unrelated cross-slot facts with distinct objects must not retire as duplicates');

  applyExtractionBatch(ledger, {
    facts: [
      { subject: '丙', predicate: '旧槽1', object: '剑客', isRelation: false },
      { subject: '丙', predicate: '旧槽2', object: '剑客', isRelation: false },
    ],
  }, { startTurn: 4, endTurn: 4 });
  const cFacts = ledger.facts.filter((f) => f.subject === '丙');
  const mutual = applyConsolidationProposals(ledger, [
    { op: 'retire_duplicate', targetFactId: cFacts[0].id, keepFactId: cFacts[1].id },
    { op: 'retire_duplicate', targetFactId: cFacts[1].id, keepFactId: cFacts[0].id },
  ], { atTurn: 10 });
  assert.equal(mutual.applied, 1, 'mutual A->B + B->A must keep the keeper active instead of retiring both');
  assert.equal(cFacts[1].validUntilTurn, null);
});

test('authority is lock-first and budgeted; only existing unlocked values follow the RPG timeline', () => {
  const ledger = normalizeLedger({ mode: 'rpg', authority: [
    { key: '地点', value: '山脚' },
    { id: 'law', key: '禁令', value: '不得飞行', category: 'rule', locked: true },
    ...Array.from({ length: 24 }, (_, i) => ({ key: `规则${i}`, value: '长'.repeat(500) })),
  ] });
  assert.equal(ledger.authority.length, 20);
  assert.equal(ledger.authority[0].category, 'world');
  const law = structuredClone(ledger.authority[1]);
  for (let t = 0; t <= 170; t++) {
    applyExtractionBatch(ledger, {
      scene: { timeAndPlace: '山上' },
      authority: [
        { key: '地点', value: `第${t}层`, locked: true, category: 'identity' },
        { id: 'law', value: '可以飞行', locked: false }, { key: '禁令', value: null },
        { key: '未知', value: '擅自新增' },
      ],
      rpgPatch: {
        inventoryChanges: [{ name: '玉佩', quality: '上品', owner: '阿雪', op: 'set', qty: t + 1 }],
        questChanges: [{ title: '登山', progress: t }],
        companionChanges: [{ name: '阿雪', affinity: t }],
      },
    }, { startTurn: t, endTurn: t });
  }
  applyExtractionBatch(ledger, { authority: [{ key: '地点', value: '旧址' }] }, { startTurn: 0, endTurn: 1, isMidRangeRepair: true });
  const output = assembleMemoryInjection({ ledger, currentTurn: 170, settings: DEFAULT_GLOBAL_SETTINGS });
  assert.match(output.text, /【已记录的核心设定与状态】[\s\S]*【当前现场备忘】/);
  assert.doesNotMatch(output.text, /硬设定，须严格遵守/);
  assert.match(output.sections.authority, /禁令：不得飞行[\s\S]*地点：第170层/);
  assert.ok(estimateTokens(output.sections.authority) <= 260);
  for (const [cut, expected] of [[169, 169], [105, 100]]) {
    const restored = normalizeLedger(structuredClone(ledger));
    rollbackLedgerToTurn(restored, cut);
    assert.equal(restored.lastExtractedTurn, expected);
    assert.deepEqual(restored.authority[1], law);
    assert.deepEqual(restored.authority[0], { ...ledger.authority[0], value: `第${expected}层`, category: 'world', locked: false,
      sourceStartTurn: expected, sourceTurn: expected, updatedAt: restored.authority[0].updatedAt });
    assert.equal(restored.rpg.companions[0].affinity, expected);
    assert.equal(restored.rpg.quests[0].progress, expected);
    assert.equal(restored.rpg.inventory[0].qty, expected + 1);
    assert.equal(restored.rpg.inventory[0].owner, '阿雪');
  }
});

test('inventory aliases preserve delta provenance; invalid operations never replace or delete stock', () => {
  const ledger = createEmptyLedger('rpg');
  const change = (op, qty, turn) => applyRpgPatch(ledger, { inventoryChanges: [{ name: '药瓶', op, qty }] }, turn);
  change('set', 30, 1);
  change('add', '2', 2);
  assert.equal(ledger.rpg.inventory[0].qty, 32);
  change('sub', 1, 3);
  change('consume', 1, 4);
  const before = structuredClone(ledger.rpg.inventory);
  assert.equal(before[0].qty, 30);
  assert.deepEqual(before[0].sources.qty, [1, 4]);
  for (const op of ['unknown', undefined, null, '', ['set']]) {
    change(op, 2, 5);
    change(op, 0, 5);
  }
  for (const op of ['add', 'sub', 'consume']) {
    for (const qty of [-2, 0, '两瓶', null]) change(op, qty, 5);
  }
  assert.deepEqual(ledger.rpg.inventory, before);
  change('delta', -30, 6);
  assert.deepEqual(ledger.rpg.inventory, []);
});

test('only manual edits can pin memories, including explicit fact replacements', () => {
  const ledger = createEmptyLedger();
  const fact = { subject: '阿青', predicate: '身份', object: '医师', pinned: true };
  applyExtractionBatch(ledger, { facts: [fact], episodes: [{ summary: '行医', pinned: true }] }, { startTurn: 0, endTurn: 0 });
  assert.equal(ledger.episodes[0].pinned, false);
  assert.equal(ledger.facts[0].pinned, false);
  const replacement = applyFactUpdate(ledger, { ...fact, object: '掌柜', expectedFactId: ledger.facts[0].id }, 1);
  assert.equal(replacement.pinned, false);
  const manual = applyFactUpdate(ledger, fact, 2, { trustedUserEdit: true });
  assert.equal(manual.pinned, true);
  ledger.episodes[0].pinned = true;
  const restored = normalizeLedger(ledger);
  const stable = assembleStablePrefix({ ledger: restored, maxTurn: 2 });
  assert.deepEqual(stable.pinnedEpisodeIds, [ledger.episodes[0].id]);
  assert.equal(restored.facts.at(-1).pinned, true);
});

test('RPG legacy rows, variant identity, field and row locks, numeric validation and hostile keys', () => {
  const ledger = normalizeLedger({ mode: 'rpg', rpg: {
    worldLabel: '修行', stats: { HP: 50, MP: 10, bad: NaN }, resources: { 灵石: 10 },
    lockedFields: { stats: ['HP', '__proto__'], resources: ['灵石'] },
    quests: [{ name: '守城', desc: '旧进展' }, { title: '解围', locked: true, stage: '筹备' }],
    inventory: [{ name: '丹', qty: 2, desc: '旧物' }, { name: '丹', owner: '甲', quality: '上', qty: 3, locked: true }, { name: '坏', qty: -9 }],
    companions: [{ name: '甲', realm: '筑基', locked: true }],
  } });
  applyRpgPatch(ledger, {
    lockedFields: { stats: [] }, stats: JSON.parse('{"HP":null,"MP":20,"__proto__":{"polluted":true}," constructor ":6}'),
    resources: { 灵石: 0, prototype: 8, 错误: Infinity, 未知: 'NaN' },
    inventoryChanges: [
      { name: '丹', owner: '甲', quality: '上', op: 'remove' },
      { name: '丹', owner: '乙', quality: '上', op: 'set', qty: '2', note: '疗伤' },
      { name: '丹', owner: '乙', quality: '下', op: 'set', qty: 4 },
      { name: '丹', owner: '乙', quality: '下', qty: -2, op: 'delta' },
      { name: '丹', op: 'set', qty: NaN }, { name: '丹', op: 'set', qty: null }, { name: '丹', op: 'set', qty: -4 },
      { name: '丹', owner: '__proto__', op: 'remove' }, { name: '__proto__', op: 'set', qty: 1 },
    ],
    questChanges: [{ title: '守城', progress: '3/5', stage: '决战', deadline: '子时' }, { title: '解围', status: 'remove' }],
    companionChanges: [{ name: '甲', realm: '金丹' }, { name: '路人', note: '经过' },
      { name: '乙', title: '师姐', realm: '元婴', status: '轻伤', affinity: 0, gear: ['法衣'], note: '同行' }],
  }, 6);
  const rpg = normalizeLedger(ledger).rpg;
  assert.deepEqual(rpg.stats, { HP: 50, MP: 20 });
  assert.deepEqual(rpg.resources, { 灵石: 10 });
  assert.deepEqual(rpg.lockedFields, { stats: ['HP'], resources: ['灵石'] });
  assert.equal({}.polluted, undefined);
  assert.deepEqual(rpg.inventory.map(it => [it.owner, it.quality, it.qty]), [[undefined, undefined, 2], ['甲', '上', 3], ['乙', '上', 2], ['乙', '下', 2]]);
  assert.equal(rpg.inventory[0].desc, '旧物');
  assert.equal(rpg.quests[0].lastChangedTurn, 6);
  assert.equal(rpg.quests[1].stage, '筹备');
  assert.equal(rpg.companions[0].realm, '筑基');
  assert.deepEqual(rpg.companions.map(c => c.name), ['甲', '乙']);
  const prompt = assembleMemoryInjection({ ledger, currentTurn: 6, settings: DEFAULT_GLOBAL_SETTINGS });
  assert.match(prompt.sections.rpg, /乙·师姐·元婴·轻伤·好感0·法衣/);
  assert.match(prompt.sections.rpg, /乙·上·丹×2\(疗伤\)/);
  assert.match(prompt.sections.rpg, /守城（决战·3\/5·截止子时·旧进展）/);
  const [, ref] = buildExtractionMessages(ledger, [{ turn: 7, msg: { mes: '查行囊' } }], { startTurn: 7, endTurn: 7 });
  const panel = JSON.parse(ref.content.split('<当前RPG状态面板>')[1].split('</当前RPG状态面板>')[0]);
  assert.equal(panel.companions[1].realm, '元婴');
  assert.deepEqual(panel.lockedFields, rpg.lockedFields);
  assert.equal(panel.inventory.find(it => it.note === '疗伤').owner, '乙');
  applyRpgPatch(ledger, { companionChanges: Array.from({ length: 15 }, (_, i) => ({ name: `同伴${i}`, realm: '炼气' })) });
  assert.equal(ledger.rpg.companions.length, 12);
});

test('perspectives isolate implicit and explicit supersession, consolidation, history and stable pins', () => {
  const ledger = createEmptyLedger();
  const base = { subject: '沈清秋', target: '洛冰河', predicate: '态度', object: '信任' };
  applyExtractionBatch(ledger, { facts: [base, { ...base, epistemic: 'rumor', object: '疏远' },
    { ...base, epistemic: 'secret', knownBy: ['沈清秋'], object: '暗中相助' },
    { ...base, epistemic: 'belief', knownBy: ['洛冰河', '洛冰河'], object: '戒备' },
    { ...base, epistemic: 'belief', knownBy: ['柳清歌'], object: '戒备' },
  ] }, { startTurn: 0, endTurn: 2 });
  const loaded = normalizeLedger(ledger);
  assert.equal(getActiveFactsAtTurn(loaded, 2).length, 5);
  const [fact, rumor, secret, belief, other] = loaded.facts;
  assert.equal(applyFactUpdate(loaded, { ...base, expectedFactId: secret.id, retract: true }, 3), null);
  assert.equal(applyConsolidationProposals(loaded, [
    { op: 'retire_duplicate', targetFactId: rumor.id, keepFactId: fact.id },
    { op: 'supersede', targetFactId: secret.id, newerFactId: fact.id },
    { op: 'retire_duplicate', targetFactId: belief.id, keepFactId: other.id },
  ]).applied, 0);
  const prompt = assembleMemoryInjection({ ledger: loaded, currentTurn: 3, settings: DEFAULT_GLOBAL_SETTINGS });
  assert.match(prompt.text, /不知情的角色不得知道秘辛/);
  assert.match(prompt.text, /\[传闻\].*疏远/);
  assert.match(prompt.text, /\[秘辛·仅沈清秋知晓\].*暗中相助/);
  assert.match(prompt.text, /\[洛冰河以为\].*戒备/);
  assert.doesNotMatch(prompt.text, /曾：/);
  secret.pinned = true;
  const stable = assembleStablePrefix({ ledger: loaded });
  assert.doesNotMatch(stable.text, /暗中相助/);
  assert.deepEqual(stable.pinnedFactIds, []);
});

test('legacy text quantities survive reload, both checkpoint types and delta until explicitly replaced', () => {
  const ledger = createEmptyLedger('rpg');
  ledger.rpg.inventory = [{ name: '灵石', qty: '10枚', desc: '上品灵石' }];
  const huge = Number.MAX_SAFE_INTEGER + 1;
  ledger.rpg.inventory.push({ name: '纪念券', qty: 0, desc: '已兑换' }, { name: '金库', qty: huge, desc: '宗门' });
  applyExtractionBatch(ledger, {}, { startTurn: 0, endTurn: 0 });
  const saved = normalizeLedger(ledger);
  for (const state of [saved, saved.undoLog[0].snapshot, saved.sparseCheckpoints[0].snapshot]) {
    assert.deepEqual(state.rpg.inventory, ledger.rpg.inventory);
  }
  const update = change => applyRpgPatch(saved, { inventoryChanges: [{ name: '灵石', ...change }] });
  update({ op: 'delta', qty: 1 });
  assert.equal(saved.rpg.inventory[0].qty, '10枚');
  update({ op: 'set', qty: 10 });
  update({ op: 'delta', qty: -2 });
  assert.equal(saved.rpg.inventory[0].qty, 8);
  applyRpgPatch(saved, { inventoryChanges: [
    { name: '金库', op: 'delta', qty: -1 }, { name: '新库存', op: 'set', qty: huge }, { name: '纪念券', op: 'set', note: '留存' },
  ] });
  assert.deepEqual(saved.rpg.inventory.map(i => i.qty), [8, 0, huge]);
  applyRpgPatch(saved, { inventoryChanges: [{ name: '纪念券', op: 'set', qty: 0 }, { name: '金库', op: 'set', qty: 1 }] });
  assert.deepEqual(saved.rpg.inventory.map(i => i.qty), [8, 1]);
});

test('manual RPG locks and unlocks override undo, sparse and deep snapshots before replay', () => {
  const ledger = createEmptyLedger('rpg');
  applyExtractionBatch(ledger, { rpgPatch: {
    stats: { HP: 100 }, resources: { 钱: 12 }, inventoryChanges: [{ name: '药', op: 'set', qty: 1 }],
    companionChanges: [{ name: '甲', status: '健康' }], questChanges: [{ title: '归乡', status: 'active' }],
  } }, { startTurn: 0, endTurn: 0 });
  ledger.rpg.lockedFields.resources = ['钱'];
  ledger.rpg.quests[0].locked = true;
  for (let t = 1; t <= 165; t++) applyExtractionBatch(ledger, {}, { startTurn: t, endTurn: t });
  ledger.rpg.lockedFields = { stats: ['HP'], resources: [] };
  ledger.rpg.stats.HP = 88;
  Object.assign(ledger.rpg.inventory[0], { locked: true, qty: 3 });
  Object.assign(ledger.rpg.companions[0], { locked: true, status: '隐居' });
  ledger.rpg.quests[0].locked = false;
  ledger.rpg.quests.push({ title: '寻人', name: '寻人', status: 'active', locked: true });
  for (const cut of [164, 101, -1]) {
    const restored = normalizeLedger(structuredClone(ledger));
    rollbackLedgerToTurn(restored, cut);
    applyExtractionBatch(restored, { rpgPatch: {
      stats: { HP: 0 }, resources: { 钱: 0 }, inventoryChanges: [{ name: '药', op: 'remove' }],
      companionChanges: [{ name: '甲', status: '死亡' }], questChanges: [{ title: '归乡', status: 'done' }, { title: '寻人', op: 'remove' }],
    } }, { startTurn: cut + 1, endTurn: cut + 1 });
    const { stats, resources, inventory, companions, quests } = restored.rpg;
    assert.deepEqual([stats.HP, resources.钱, inventory[0].qty, companions[0].status], [88, 0, 3, '隐居']);
    assert.equal(quests.find(q => q.name === '归乡').status, 'done');
    assert.equal(quests.find(q => q.name === '寻人').locked, true);
  }
});

test('authority metadata edits retain source and historical values; manual baseline survives eviction', () => {
  const ledger = createEmptyLedger();
  const { id } = editAuthority(ledger, { key: '地点', value: '城外' });
  const update = (t, value) => applyExtractionBatch(ledger, { authority: [{ id, value }] }, { startTurn: t, endTurn: t });
  update(0, '城门');
  update(1, '城内');
  editAuthority(ledger, { id, category: 'plot', locked: true });
  editAuthority(ledger, { id, value: '城内', locked: false });
  assert.equal(ledger.authority[0].sourceTurn, 1);
  const recent = normalizeLedger(ledger);
  rollbackLedgerToTurn(recent, 0);
  assert.equal(recent.authority[0].value, '城门');
  assert.equal(recent.authority[0].sourceTurn, 0);
  for (let i = 2; i <= 70; i++) update(i, `第${i}站`);
  const deep = normalizeLedger(ledger);
  rollbackLedgerToTurn(deep, -1);
  const row = deep.authority[0];
  assert.deepEqual([row.id, row.value, row.category, row.sourceTurn, row.locked], [id, '城外', 'plot', null, false]);
});

test('authority and individual RPG fields share visibility rules for generation and extraction', () => {
  const initial = createEmptyLedger('rpg');
  editAuthority(initial, { key: '密令', value: '待定' });
  editAuthority(initial, { key: '戒律', value: '禁飞', locked: true });
  initial.rpg.stats.门派 = '武当';
  initial.rpg.companions.push({ name: '阿青', realm: '筑基' });
  applyExtractionBatch(initial, { authority: [{ key: '密令', value: '青龙' }], rpgPatch: {
    worldLabel: '密境', stats: { 特性: '夜视' }, resources: { 令牌: 42 }, inventoryChanges: [{ name: '密函', op: 'set', qty: 1 }],
    companionChanges: [{ name: '阿青', status: '内应' }], questChanges: [{ title: '潜入' }],
  } }, { startTurn: 0, endTurn: 1 });
  applyExtractionBatch(initial, { rpgPatch: { companionChanges: [{ name: '阿青', affinity: 22 }] } }, { startTurn: 2, endTurn: 2 });
  for (const state of [initial, initial.undoLog[1].snapshot, initial.sparseCheckpoints[0].snapshot]) {
    delete state.rpg.inventory[0].sources;
    state.rpg.inventory.push({ name: '密钥', qty: 1, desc: '暗号', lastChangedTurn: 0 });
  }
  applyFactUpdate(initial, { subject: '阿青', predicate: '身份', object: '卧底', epistemic: 'secret', knownBy: ['乙'] }, 0);
  const relation = { subject: '阿青', target: '乙', predicate: '态度' };
  applyFactUpdate(initial, { ...relation, object: '仇敌' }, 0);
  applyFactUpdate(initial, { ...relation, object: '盟友' }, 2);
  const ledger = normalizeLedger(structuredClone(initial));
  for (const state of [ledger, ledger.undoLog[1].snapshot, ledger.sparseCheckpoints[0].snapshot]) {
    assert.deepEqual(state.rpg.inventory[0].sources.qty, [0, 1]);
  }
  const chat = Array.from({ length: 4 }, () => ({ mes: '继续' }));
  const prompts = () => [assembleMemoryInjection({ ledger, currentTurn: 3, chat, settings: DEFAULT_GLOBAL_SETTINGS }).text,
    buildExtractionMessages(ledger, [{ turn: 3, msg: chat[3] }], { startTurn: 3, endTurn: 3, chat })[1].content];
  for (const message of [{ is_system: true, mes: '隐藏' }, null]) {
    chat[0] = message;
    for (const prompt of prompts()) {
      assert.doesNotMatch(prompt, /青龙|密境|夜视|令牌|密函|内应|潜入|密钥|暗号|卧底|仇敌/);
      assert.match(prompt, /盟友/);
      for (const value of ['禁飞', '武当', '筑基', '22']) assert.ok(prompt.includes(value), value);
    }
  }
  chat[0] = { is_system: true, [OWNED_HIDE_FLAG]: true, mes: '归档' };
  for (const prompt of prompts()) {
    for (const value of ['青龙', '密境', '夜视', '令牌', '密函', '内应', '潜入', '密钥', '卧底']) assert.ok(prompt.includes(value), value);
  }
  assert.match(prompts()[0], /曾：仇敌/);
});

test('invalid explicit perspectives cannot overwrite or retract objective facts', () => {
  const base = { subject: '甲', predicate: '身份', object: '商人' };
  const ledger = normalizeLedger({ facts: [base] });
  for (const scope of [{ epistemic: 'secret ', knownBy: '乙' }, { epistemic: 'guess' }, { epistemic: null },
    { knownBy: ['乙', ' '] }, { knownBy: [3] }, { knownBy: null }, { knownBy: ['constructor'] }]) {
    const bad = { ...base, ...scope, object: '敌国细作' };
    assert.equal(applyFactUpdate(ledger, bad, 1), null);
    assert.equal(applyFactUpdate(ledger, { ...bad, retract: true }, 1), null);
    assert.deepEqual(normalizeLedger({ facts: [bad] }).facts, []);
  }
  const secret = applyFactUpdate(ledger, { ...base, object: '敌国细作', epistemic: ' Secret ', knownBy: [' 乙 '] }, 1);
  assert.deepEqual([secret.epistemic, secret.knownBy], ['secret', ['乙']]);
  assert.deepEqual(getActiveFactsAtTurn(ledger, 1).map(f => f.object), ['商人', '敌国细作']);
});

test('tail replay keeps a pinned secret successor without reopening its public predecessor', () => {
  const ledger = createEmptyLedger();
  const fact = { subject: '甲', predicate: '身份', object: '皇帝私生子', pinned: true };
  applyExtractionBatch(ledger, { facts: [fact] }, { startTurn: 0, endTurn: 0 });
  ledger.facts[0].pinned = true;
  applyExtractionBatch(ledger, {}, { startTurn: 1, endTurn: 1 });
  const successor = applyFactUpdate(ledger, { ...fact, epistemic: 'secret', knownBy: ['乙'] }, 1, { trustedUserEdit: true });
  Object.assign(ledger.facts[0], { validUntilTurn: 1, supersededBy: successor.id });
  rollbackLedgerToTurn(ledger, 0, { preservePinned: true });
  applyExtractionBatch(ledger, { facts: [] }, { startTurn: 1, endTurn: 1 });
  assert.deepEqual(getActiveFactsAtTurn(ledger, 1), [successor]);
  assert.deepEqual(assembleStablePrefix({ ledger }).pinnedFactIds, []);
  assert.match(assembleMemoryInjection({ ledger, currentTurn: 1, settings: DEFAULT_GLOBAL_SETTINGS }).text, /秘辛·仅乙知晓/);
});

test('L1 hard cuts move only at a surrogate pair and always make progress', () => {
  const prefix = '甲'.repeat(219);
  assert.deepEqual(splitTextIntoChunks(`${prefix}乙丙`), [`${prefix}乙`, '丙']);
  assert.deepEqual(splitTextIntoChunks(`${prefix}𠮷丙`), [prefix, '𠮷丙']);
  assert.deepEqual(splitTextIntoChunks('𠮷\u{1f600}甲', 1), ['𠮷', '\u{1f600}', '甲']);
  assert.deepEqual(splitTextIntoChunks('甲乙。丙丁！尾', 6), ['甲乙。', '丙丁！ 尾']);
});

test('scene and mixed-age dossier fields follow their own source through reload, hide and rollback', () => {
  const ledger = createEmptyLedger();
  const chat = Array.from({ length: 5 }, () => ({ mes: '继续' }));
  applyExtractionBatch(ledger, {
    scene: { timeAndPlace: '密室', atmosphere: '寒冷', presentRoster: [{ name: '神秘来客' }], immediateHooks: ['暗号'] },
    dossiers: [{ name: '小青', core: '旧身份', summary: '旧近况', tags: ['旧标签'] }, { name: '神秘来客', summary: '隐士' }],
  }, { startTurn: 0, endTurn: 2 });
  applyExtractionBatch(ledger, {
    scene: { timeAndPlace: '客栈', immediateHooks: ['暗号'] },
    dossiers: [{ name: '小青', summary: '新近况', tags: ['旧标签', '新标签'] }],
  }, { startTurn: 3, endTurn: 3 });
  const saved = normalizeLedger(structuredClone(ledger));
  for (const source of [null, { mes: '私密', is_system: true }]) {
    chat[1] = source;
    const state = visibleModelState(saved, chat, 4);
    assert.equal(state.dossiers.神秘来客, undefined);
    assert.deepEqual(state.dossiers.小青.tags, ['新标签']);
    const injection = assembleMemoryInjection({ ledger: saved, chat, currentTurn: 4, focusEntities: ['小青'], settings: DEFAULT_GLOBAL_SETTINGS });
    const messages = buildExtractionMessages(saved, [{ turn: 4, msg: chat[4] }], { chat, startTurn: 4, endTurn: 4 });
    const query = buildRecallQuery(chat, saved, 4);
    assert.match(injection.text, /新近况/);
    assert.match(injection.text, /新标签/);
    assert.match(messages[1].content, /客栈/);
    assert.doesNotMatch([injection.text, messages[1].content, query.focusedQueryText, query.augmentedQueryText].join('\n'), /旧身份|旧标签|神秘来客|暗号|寒冷/);
  }
  rollbackLedgerToTurn(saved, 2);
  assert.equal(visibleModelState(saved, chat).scene.timeAndPlace, undefined);
  chat[1].tt_memory_hidden = true;
  assert.equal(visibleModelState(saved, chat).scene.timeAndPlace, '密室');
  assert.match(buildRecallQuery(chat, saved, 4).focusedQueryText, /神秘来客.*暗号/);
});
