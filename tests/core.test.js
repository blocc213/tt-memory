import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_GLOBAL_SETTINGS,
  applyExtractionBatch,
  createEmptyLedger,
  detectRecommendedModeFromCard,
  getActiveFactsAtTurn,
  getRelationTimeline,
  registerAlias,
  resolveCanonicalName,
  rollbackLedgerToTurn,
} from '../src/core/state.js';
import {
  OWNED_HIDE_FLAG,
  adoptHiddenFloorsInRange,
  isEpisodeManuallyHidden,
  reconcileAutoHide,
  restoreAllAutoHidden,
} from '../src/core/hide-manager.js';
import { collectEligibleTurnsInRange } from '../src/ai/extractor.js';
import { assembleMemoryInjection, estimateTokens, formatEpisodesBlock } from '../src/core/prompt-assembler.js';
import { buildTriviumNamespace, fnv1aHex } from '../src/host/tt-host.js';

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
  }, { startTurn: 0, endTurn: 3 });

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
    rpgPatch: { worldLabel: '西幻跑团', resources: { 金币: 50 }, inventoryChanges: [{ name: '铁剑', qty: 1 }] },
  }, { startTurn: 0, endTurn: 1 });

  applyExtractionBatch(ledger, {
    scene: { timeAndPlace: '第二章·地下迷宫', presentRoster: [{ name: '艾莉亚', attire: '破损斗篷', status: '轻伤' }] },
    facts: [{ subject: '艾莉亚', predicate: '身份', object: '王室遗孤' }],
    episodes: [{ title: '身世揭晓', summary: '在祭坛发现纹章戒指', startTurn: 2, endTurn: 3 }],
    rpgPatch: { resources: { 金币: 10 }, inventoryChanges: [{ name: '纹章戒指', qty: 1 }] },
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
    scene: { timeAndPlace: '长安夜雨', presentRoster: [{ name: '李星云', attire: '蓑衣', status: '持剑' }] },
    facts: [{ subject: '李星云', target: '姬如雪', isRelation: true, predicate: '羁绊', object: '彼此信任' }],
    episodes: [{ title: '雨夜赠剑', summary: '在桥头立下三月之约', quotes: ['三月之后，不见不散。'] }],
    rpgPatch: { worldLabel: '江湖录', resources: { 银两: 120 }, inventoryChanges: [{ name: '龙泉剑', qty: 1 }] },
  }, { startTurn: 0, endTurn: 2 });

  const rpgPrompt = assembleMemoryInjection({
    ledger,
    recalledEpisodes: ledger.episodes,
    currentTurn: 3,
    settings: DEFAULT_GLOBAL_SETTINGS,
  });
  assert.match(rpgPrompt.text, /江湖录·状态栏/);
  assert.match(rpgPrompt.text, /银两: 120/);
  assert.match(rpgPrompt.text, /三月之后，不见不散/);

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
  assert.equal(ledger.indexMeta.rebuild, true);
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
  assert.equal(aged.indexMeta.rebuild, true);
});

test('legacy backfill includeHidden extracts and adopts floors hidden by old plugins while ignoring tool artifacts', () => {
  const chat = [
    { mes: '第一楼旧对话', is_user: true, is_system: true, xb_summary_hidden: true },
    { mes: '工具返回结果', role: 'tool', tool_call_id: 'call_1', is_system: true },
    { mes: '第三楼旧回复', is_user: false, is_system: true, xb_summary_hidden: true },
  ];

  // Without includeHidden, legacy hidden dialogue is skipped
  assert.equal(collectEligibleTurnsInRange(chat, 0, 2, { includeHidden: false }).length, 0);

  // With includeHidden, legacy hidden dialogue is extracted while role="tool" stays excluded
  const eligible = collectEligibleTurnsInRange(chat, 0, 2, { includeHidden: true });
  assert.equal(eligible.length, 2);
  assert.deepEqual(eligible.map((x) => x.turn), [0, 2]);

  const adopted = adoptHiddenFloorsInRange(chat, 0, 2);
  assert.equal(adopted, 2);
  assert.equal(chat[0][OWNED_HIDE_FLAG], true);
  assert.equal(chat[1][OWNED_HIDE_FLAG], undefined);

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
