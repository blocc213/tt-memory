import test from 'node:test';
import assert from 'node:assert/strict';
import { buildExtractionMessages, parseExtractionResponse } from '../src/ai/extractor.js';
import { polishChapterWithLlm, syncLocalChapters } from '../src/core/chapters.js';
import { applyConsolidationProposals, proposeSleepConsolidation } from '../src/core/consolidation.js';
import { assembleMemoryInjection, assembleStablePrefix, estimateTokens } from '../src/core/prompt-assembler.js';
import {
  DEFAULT_GLOBAL_SETTINGS as settings, applyExtractionBatch, applyFactUpdate, createEmptyLedger, editAuthority,
  getActiveFactsAtTurn, needsLedgerRollback, normalizeLedger, planRescan, recordHookTriggers, rollbackLedgerToTurn, undoConsolidationRun,
} from '../src/core/state.js';
import { TriviumMemoryGraph } from '../src/host/tt-host.js';
import { RecallCoordinator, evaluateHookTriggers, recallRelevantEpisodes } from '../src/recall/recall-engine.js';

const dialogue = n => Array.from({ length: n }, () => ({ mes: '微风吹过。', is_user: true, name: '小林' }));
const batch = (ledger, turn, data) => applyExtractionBatch(ledger, data, { startTurn: turn, endTurn: turn });
const stateTrigger = { type: 'state_enter', key: '境界', value: '金丹' };

test('strict trigger schema: reject model-fired, malformed, unscoped and extra fields without dropping events', () => {
  const ledger = createEmptyLedger('rpg');
  const invalid = [{ ...stateTrigger, type: 'say' }, { ...stateTrigger, firedAtTurn: 1 }, { ...stateTrigger, key: '__proto__' },
    { ...stateTrigger, value: {} }, { ...stateTrigger, subject: 1 }, { ...stateTrigger, debug: true },
    { type: 'location_enter', target: ' ' }, { type: 'item_gain' }, { type: 'entity_return', target: [] }];
  batch(ledger, 1, { episodes: [...invalid, stateTrigger].map(trigger => ({ summary: '手札', hook: '打开匣子', trigger })) });
  assert.equal(ledger.episodes.length, invalid.length + 1);
  assert.deepEqual(ledger.episodes.filter(e => e.trigger).map(e => e.trigger), [stateTrigger]);
  ledger.episodes[0].trigger = { ...stateTrigger, firedAtTurn: -1 };
  ledger.episodes[1].trigger = { ...stateTrigger, value: ' ' };
  assert.deepEqual(normalizeLedger(ledger).episodes.filter(e => e.trigger).map(e => e.trigger), [stateTrigger]);
});

test('only visible state, authority, companion, location, returning aliases and positive inventory fire', () => {
  const ledger = createEmptyLedger('rpg');
  const chat = dialogue(60);
  ledger.aliases.阿青 = '青鸾';
  editAuthority(ledger, { key: '山门', value: '关闭' });
  const conditions = [stateTrigger, { type: 'location_enter', target: '南城' }, { type: 'entity_return', target: '阿青' },
    { type: 'item_gain', target: '玉牌', subject: '阿青' }, { ...stateTrigger, subject: '阿青' },
    { type: 'state_enter', key: '山门', value: '开放' }];
  batch(ledger, 0, { episodes: conditions.map((trigger, i) => ({ summary: '旧事', hook: `约定${i}`, trigger })),
    scene: { presentRoster: [{ name: '阿青' }] },
    facts: ['secret', 'rumor'].map(epistemic => ({ subject: '小林', predicate: '境界', object: '金丹', epistemic, knownBy: ['隐士'] })) });
  const hits = currentTurn => evaluateHookTriggers(ledger, { currentTurn, chat, recentText: '已经突破金丹，阿青拿到了玉牌！' }).map(ep => ep.hook);
  assert.deepEqual(hits(55), []);
  batch(ledger, 1, { scene: { presentRoster: [] } });
  batch(ledger, 2, { scene: { timeAndPlace: '夜·南城', presentRoster: [{ name: '青鸾' }] }, authority: [{ key: '山门', value: '开放' }],
    rpgPatch: { stats: { 境界: '金丹' }, companionChanges: [{ name: '青鸾', realm: '金丹' }], inventoryChanges: [{ name: '玉牌', owner: '青鸾', op: 'set', qty: 1 }] } });
  assert.deepEqual(hits(1), []);
  assert.deepEqual(hits(5), ['约定0', '约定1', '约定3', '约定4', '约定5']);
  assert.deepEqual(hits(55), conditions.map((_, i) => `约定${i}`));
  chat[1].is_system = true;
  assert.ok(!hits(55).includes('约定2'));
  chat[1].is_system = false;
  for (const i of [0, 2]) {
    const original = chat[i];
    chat[i] = null;
    assert.deepEqual(hits(55), []);
    chat[i] = { mes: '隐藏', is_system: true };
    assert.deepEqual(hits(55), []);
    chat[i] = original;
  }
  ledger.episodes[0].hookResolved = true;
  ledger.episodes[1].hookStatus = 'abandoned';
  ledger.rpg.inventory[0].qty = 0;
  ledger.rpg.companions[0].realm = '筑基';
  assert.deepEqual(hits(55), ['约定2', '约定5']);
  ledger.mode = 'story';
  ledger.episodes[0].hookResolved = false;
  assert.deepEqual(hits(55), ['约定2', '约定5']);
});

test('trigger channel outranks pins, spends only episode budget and rolls back multiple firings without vector changes', async () => {
  let ledger = createEmptyLedger('rpg');
  const chat = dialogue(80);
  batch(ledger, 0, { episodes: [{ summary: '旧事', hook: '揭开封印', trigger: stateTrigger },
    { summary: '无关内容'.repeat(80) }], rpgPatch: { stats: { 境界: '金丹' } } });
  for (const ep of ledger.episodes) ep.pinned = true;
  const graph = new TriviumMemoryGraph({});
  const fp = graph.episodeCompositeFp(ledger.episodes[0]);
  const params = { ledger, chat, settings: { ...settings, tokenBudget: { episodes: 65 } }, currentTurn: 30 };
  const output = await new RecallCoordinator().executeRecall({ ...params, useStableChannel: true, isPreview: true });
  assert.match(output.text, /【条件已满足的未了事项】\n- #1：揭开封印/);
  assert.equal(output.text.split('揭开封印').length, 2);
  assert.doesNotMatch(output.stableText, /揭开封印/);
  const { triggeredHooks } = await recallRelevantEpisodes(params);
  const tight = assembleMemoryInjection({ ...params, triggeredHooks });
  assert.ok(estimateTokens(tight.sections.episodes) <= 65);
  assert.deepEqual(assembleMemoryInjection({ ...params, triggeredHooks, settings: { tokenBudget: { episodes: 0 } } }).triggeredHookIds, []);
  const check = turn => evaluateHookTriggers(ledger, { chat, currentTurn: turn }).length;
  recordHookTriggers(ledger, output.triggeredHookIds, 31);
  assert.equal(check(59), 0);
  assert.equal(check(61), 1);
  recordHookTriggers(ledger, output.triggeredHookIds, 62);
  ledger = normalizeLedger(structuredClone(ledger));
  assert.equal(graph.episodeCompositeFp(ledger.episodes[0]), fp);
  rollbackLedgerToTurn(ledger, 50);
  assert.equal(ledger.episodes[0].trigger.firedAtTurn, 31);
  assert.equal(check(50), 0);
  rollbackLedgerToTurn(ledger, 30);
  assert.equal(check(30), 1);
});

test('stable pins and emitted triggers free ranked slots without duplicating participant promises or raising Top-K', async () => {
  const ledger = createEmptyLedger('rpg');
  const chat = dialogue(40);
  chat[39].mes = '阿青来访。';
  batch(ledger, 0, { episodes: [
    { summary: '置顶旧事' },
    { summary: '触发旧事', hook: '揭开封印', trigger: stateTrigger },
    { summary: '人物旧事', hook: '交还玉镯', entities: ['阿青'] },
    ...Array.from({ length: 8 }, (_, i) => ({ summary: `候补${i}`, importance: 'milestone' })),
  ], rpgPatch: { stats: { 境界: '金丹' } } });
  const [pin, trigger, promise, ...ranked] = ledger.episodes;
  pin.pinned = true;
  const params = { ledger, chat, currentTurn: 39, settings: { ...settings, enableRawChunkFallback: false } };
  const result = await new RecallCoordinator().executeRecall({ ...params, useStableChannel: true });
  assert.match(result.stableText, /置顶旧事/);
  assert.doesNotMatch(result.text, /置顶旧事|触发旧事/);
  assert.deepEqual(result.triggeredHookIds, [trigger.id]);
  assert.deepEqual(result.episodes.map(ep => ep.id), [trigger, promise, ...ranked.slice(0, 4)].map(ep => ep.id));
  assert.ok(estimateTokens(result.sections.episodes) <= settings.tokenBudget.episodes);

  let requests = 0;
  const rec = await recallRelevantEpisodes({ ...params, topK: 3,
    settings: { ...params.settings, rerankApi: { enabled: true, model: 'offline', minScore: 0.5, topN: 2 } },
    rerankFn: async (_, docs, config) => {
      requests++;
      return docs.map((doc, index) => ({ index, score: doc.includes('置顶') ? 1 : doc.includes('候补7') ? 0.9
        : doc.includes('候补6') ? 0.8 : 0.1 })).sort((a, b) => b.score - a.score).slice(0, config.topN);
    } });
  assert.equal(requests, 1);
  assert.equal(rec.episodes.length, 3);
  assert.deepEqual(rec.participantHooks, [promise]);
  const assembled = assembleMemoryInjection({ ...params, ...rec, topK: 3, recalledEpisodes: rec.episodePool, stablePinnedEpisodeIds: [pin.id] });
  assert.deepEqual(assembled.emittedEpisodes, [trigger, promise, ranked[7]]);
});

test('alias-aware isolation survives DB hits, pins, verbatim fallbacks, changing speakers and same-turn cache', async () => {
  const ledger = createEmptyLedger();
  const chat = dialogue(40);
  const facts = [['secret', '暗桩在北塔', '隐士'], ['belief', '怀疑船夫', '隐士'], ['secret', '藏有信物', '青鸾'],
    ['secret', '持有账本', '小林'], ['belief', '相信证人', '玩家'], ['rumor', '花园闹鬼', '路人']];
  ledger.aliases = { 阿青: '青鸾', 白衣人: '隐士' };
  batch(ledger, 0, { scene: { presentRoster: [{ name: '阿青' }] },
    facts: facts.map(([epistemic, object, who], i) => ({ subject: '船夫', predicate: `线索${i}`, object, epistemic, knownBy: [who] })),
    episodes: [{ summary: '暗桩在北塔' }] });
  for (const record of [...ledger.facts, ...ledger.episodes]) record.pinned = true;
  chat[0].mes = '暗桩在北塔';
  chat[39] = { mes: '白衣人提到船夫和北塔。', name: '路人' };
  const db = { async searchAdvanced() { return { hits: ledger.facts.map(f => ({ payload: { factId: f.id } })) }; } };
  const params = { ledger, chat, currentTurn: 39, settings, db, userName: '小林', stableId: 'secret' };
  const result = await recallRelevantEpisodes(params);
  assert.ok(ledger.facts.slice(0, 2).every(f => !result.recalledFactIds.includes(f.id)));
  const direct = assembleMemoryInjection({ ...params, recalledFactIds: ledger.facts.map(f => f.id), recalledEpisodes: ledger.episodes,
    recalledRawChunks: [{ text: chat[0].mes, turn: 0 }] });
  assert.doesNotMatch(direct.text, /暗桩在北塔|怀疑船夫/);
  assert.match(direct.text, /秘辛·仅青鸾知晓.*藏有信物/);
  for (const [, text] of facts.slice(3)) assert.ok(direct.text.includes(text));
  assert.equal(assembleStablePrefix(params).text, '');
  const coord = new RecallCoordinator();
  const inject = async () => (await coord.prepareForGeneration(params)).text;
  assert.doesNotMatch(await inject(), /怀疑船夫/);
  chat[39].name = '白衣人';
  assert.match(await inject(), /隐士以为.*怀疑船夫/);
  chat[39].name = '路人';
  ledger.scene.presentRoster = [{ name: '白衣人' }];
  assert.match(await inject(), /仅隐士知晓.*暗桩在北塔/);
  ledger.scene.presentRoster = [];
  assert.match(await inject(), /怀疑船夫/);
});

test('quote cooldown uses only visible assistant replies; same-turn swipe and age bands affect hybrid ranking', async () => {
  const ledger = createEmptyLedger();
  const chat = dialogue(61);
  const quote = '潮落了再来看灯';
  applyExtractionBatch(ledger, { episodes: [
    { title: '雪夜重逢旧船夫', summary: '渡口故人', quotes: [`船夫：${quote}`] },
    { title: '雨夜再访旧船夫', summary: '渡口故人' },
  ] }, { startTurn: 0, endTurn: 0, sourceTurns: [{ turn: 0, body: quote, speaker: '船夫' }] });
  const before = structuredClone(ledger);
  chat[60].mes = '渡口故人';
  const coord = new RecallCoordinator();
  const params = { ledger, chat, currentTurn: 60, settings, stableId: 'citations' };
  const first = async () => (await recallRelevantEpisodes({ ...params, topK: 1 })).episodes[0];
  const [a, b] = ledger.episodes;
  chat[55] = { mes: `“${quote}。”`, is_user: false };
  assert.equal(await first(), b);
  const committed = await coord.prepareForGeneration(params);
  assert.ok(committed.text.includes(`原话：船夫：${quote}`));
  assert.doesNotMatch(committed.text, /影响语气|机械背诵|反复复述/);
  chat[55] = { mes: '起风了。', is_user: false };
  assert.notEqual(await coord.prepareForGeneration(params), committed);
  const rerank = async () => (await recallRelevantEpisodes({ ...params, settings: { ...settings,
    rerankApi: { enabled: true, model: 'offline' } }, rerankFn: async (_, docs) => docs.map((doc, index) => ({
      index, score: doc.includes(a.title) ? 1 : 0.6,
    })) })).episodes[0];
  for (const msg of [{ mes: quote, is_user: true }, { mes: quote, is_system: true }, { mes: `<think>${quote}</think>` }, { mes: quote, role: 'tool' }]) {
    chat[55] = msg;
    assert.equal(await rerank(), a);
  }
  chat[55] = { mes: a.title };
  assert.equal(await rerank(), b);
  chat[55] = null;
  chat[48] = { mes: quote };
  assert.equal(await rerank(), b);
  chat[47] = chat[48];
  chat[48] = null;
  assert.equal(await rerank(), a);
  assert.deepEqual(ledger, before);
});

test('clock is monotonic, sparse and undo snapshots survive reload, repairs never advance it', () => {
  const ledger = createEmptyLedger();
  const days = [];
  for (let i = 0; i <= 200; i++) {
    const storyTimeDelta = ['same_scene', 'hours', 'days', 'months', 'years', 'unknown'][i % 6];
    const data = parseExtractionResponse(JSON.stringify({ storyTimeDelta }), { startTurn: i, endTurn: i });
    batch(ledger, i, data);
    assert.ok(ledger.storyClock.dayIndex >= (days.at(-1)?.dayIndex ?? 0));
    days.push({ ...ledger.storyClock });
  }
  assert.deepEqual(days.slice(0, 6).map(c => c.dayIndex), [0, 0.25, 1.25, 31.25, 396.25, 396.25]);
  applyExtractionBatch(ledger, { storyTimeDelta: 'years' }, { startTurn: 10, endTurn: 10, isMidRangeRepair: true });
  assert.deepEqual(ledger.storyClock, days[200]);
  for (const [cut, expected] of [[198, 198], [120, 100], [-1, -1]]) {
    const restored = normalizeLedger(structuredClone(ledger));
    rollbackLedgerToTurn(restored, cut);
    assert.deepEqual(restored.storyClock, days[expected] ?? null);
  }
  assert.match(assembleMemoryInjection({ ledger, currentTurn: 200, settings }).text, /剧情时间：约第/);
});

test('dormancy prioritizes elapsed story time over floor distance, unknown clocks fall back to floors', () => {
  for (const [turn, delta, expected] of [[160, 'same_scene', 0], [1, 'months', 1], [2, 'years', 1], [160, 'unknown', 1], [2, 'unknown', 0]]) {
    const ledger = createEmptyLedger();
    batch(ledger, 0, { storyTimeDelta: 'same_scene', episodes: [{ summary: '旧约', hook: '还伞' }] });
    batch(ledger, turn, { storyTimeDelta: delta });
    const res = applyConsolidationProposals(normalizeLedger(ledger), [{ op: 'mark_dormant', targetEpId: ledger.episodes[0].id }]);
    assert.equal(res.applied, expected, delta);
  }
});

function milestone() {
  const ledger = createEmptyLedger();
  const chat = dialogue(5);
  chat[0] = { mes: '别再留下我一个人。', name: '阿青' };
  applyExtractionBatch(ledger, { episodes: [{ importance: 'milestone', entities: ['阿青', '阿蓝', '阿紫'], quotes: ['阿青：别再留下我一个人。'],
    summary: '三人在渡口分别', hook: '来日再见' }] }, { startTurn: 0, endTurn: 0, sourceTurns: [{ turn: 0, body: chat[0].mes, speaker: '阿青' }] });
  batch(ledger, 1, {});
  batch(ledger, 3, { episodes: [{ summary: '阿青登上渡船', entities: ['阿青'] }] });
  const sourceEpisodeId = ledger.episodes[0].id;
  const knot = { id: 'legacy-knot', subject: '阿青', predicate: '心结', epistemic: 'belief', knownBy: ['阿青'],
    sourceEpisodeId, object: '仍怕独自等候', validFromTurn: 3, sourceStartTurn: 3, validUntilTurn: null };
  ledger.facts.push(knot);
  ledger.consolidationLog.push({ runId: 'legacy', atTurn: 3, ops: [{ kind: 'reappraise', targetId: knot.id }] });
  return { ledger: normalizeLedger(ledger), chat };
}

test('sleep ignores reappraise even with a verified milestone and an eligible speaker', async () => {
  const { ledger, chat } = milestone();
  const op = { op: 'reappraise', holder: '阿青', sourceEpisodeId: ledger.episodes[0].id, object: '拒绝分离' };
  const before = structuredClone(ledger);
  const logisticsApi = { baseUrl: 'https://example.test', model: 'chat', maxTokens: 0 };
  const proposal = await proposeSleepConsolidation(ledger, { logisticsApi }, { chat, llmFn: async (messages, api) => {
    assert.equal(api.maxTokens, 0);
    assert.match(messages[0].content, /只允许以下 4 种/);
    assert.doesNotMatch(messages[0].content, /reappraise/);
    assert.doesNotMatch(messages[1].content, /仍怕独自等候/);
    assert.match(messages[1].content, /里程碑.*阿青.*别再留下我一个人/);
    return JSON.stringify({ ops: [op] });
  } });
  assert.ok(proposal.ok, proposal.reason);
  assert.equal(applyConsolidationProposals(ledger, proposal.proposals, { ...proposal, chat }).applied, 0);
  assert.deepEqual(ledger, before);
});

test('legacy automatic knots skip recall and injection without suppressing their source or same-floor history', async () => {
  const { ledger, chat } = milestone();
  const [knot] = ledger.facts;
  chat[3].mes = '船夫收起跳板，岸边传来钟声。';
  chat[4].mes = '阿青还怕独自等候吗？';
  const db = { async searchAdvanced() { return { hits: [{ payload: { factId: knot.id } }] }; } };
  const params = { ledger, chat, settings, currentTurn: 4, db };
  for (const name of ['阿青', '阿蓝']) {
    ledger.scene.presentRoster = [{ name }];
    assert.deepEqual((await recallRelevantEpisodes(params)).recalledFactIds, []);
    const output = assembleMemoryInjection({ ...params, recalledFactIds: [knot.id], recalledEpisodes: ledger.episodes,
      recalledRawChunks: [{ turn: 3, text: chat[3].mes }] });
    assert.doesNotMatch(output.text, /仍怕独自等候/);
    assert.match(output.sections.episodes, /三人在渡口分别[\s\S]*阿青登上渡船/);
    assert.match(output.sections.rawChunks, /船夫收起跳板/);
  }
  for (const ep of ledger.episodes) ep.pinned = true;
  assert.match(assembleStablePrefix(params).text, /三人在渡口分别[\s\S]*阿青登上渡船/);
});

test('manual, locked and pinned knots retain the holder and source visibility rules', async () => {
  for (const kind of ['manual', 'userLocked', 'pinned']) {
    const { ledger, chat } = milestone();
    if (kind === 'manual') {
      const [f] = ledger.facts.splice(0);
      applyFactUpdate(ledger, { subject: f.subject, predicate: f.predicate, object: f.object,
        epistemic: f.epistemic, knownBy: f.knownBy }, 3, { trustedUserEdit: true });
    } else ledger.facts[0][kind] = true;
    const params = { ledger, chat, settings, currentTurn: 4, userName: '阿青' };
    const prompt = () => assembleMemoryInjection(params).text;
    assert.doesNotMatch(prompt(), /仍怕独自等候/);
    ledger.scene.presentRoster = [{ name: '阿青' }];
    chat[4].mes = '阿青还怕独自等候吗？';
    assert.deepEqual((await recallRelevantEpisodes(params)).recalledFactIds, [ledger.facts[0].id]);
    assert.match(prompt(), /阿青以为.*心结：仍怕独自等候/);
    assert.doesNotMatch(assembleStablePrefix(params).text, /仍怕独自等候/);
    chat[kind === 'manual' ? 3 : 0].is_system = true;
    assert.doesNotMatch(prompt(), /仍怕独自等候/);
  }
});

test('legacy reappraise logs survive reload, undo and branch rollback', () => {
  const { ledger } = milestone();
  const [now] = ledger.facts;
  const old = { ...now, id: 'prior', validFromTurn: 1, sourceStartTurn: 1, object: '拒绝分离' };
  ledger.facts.unshift({ ...old, validUntilTurn: 3, supersededBy: now.id });
  now.evolvedFrom = old.id;
  ledger.consolidationLog.unshift({ runId: 'first', atTurn: 1, ops: [{ kind: 'reappraise', targetId: old.id }] });
  const loaded = normalizeLedger(structuredClone(ledger));
  assert.equal(undoConsolidationRun(loaded, 'legacy').restoredCount, 1);
  assert.deepEqual(loaded.facts, [old]);
  rollbackLedgerToTurn(ledger, 2);
  assert.deepEqual(ledger.facts, [old]);
  assert.deepEqual(ledger.consolidationLog.map(r => r.runId), ['first']);
});

test('missing roster evidence cannot unlock secrets; a confirmed speaker and player retain access', () => {
  const ledger = createEmptyLedger();
  const chat = dialogue(3);
  batch(ledger, 0, { facts: ['隐士', '玩家', '船夫'].map(name => ({ subject: '阿青', predicate: '秘密',
    knownBy: [name], epistemic: 'secret', object: `${name}的暗号` })) });
  const prompt = () => assembleMemoryInjection({ ledger, chat, settings, currentTurn: 2 }).text;
  assert.match(prompt(), /隐士的暗号/);
  batch(ledger, 1, { scene: { presentRoster: [{ name: '阿青' }] } });
  chat[2] = { name: '船夫', mes: '阿青来了。' };
  for (chat[1] of [null, { is_system: true, mes: '隐去名册' }]) {
    const extraction = buildExtractionMessages(ledger, [{ turn: 2, msg: chat[2] }], { startTurn: 2, endTurn: 2, chat });
    for (const text of [prompt(), extraction[1].content]) {
      assert.doesNotMatch(text, /隐士的暗号/);
      assert.match(text, /玩家的暗号/);
      assert.match(text, /船夫的暗号/);
    }
  }
});

test('v2.1 scene migration follows the last changed batch through undo, with conservative fallback beyond history', () => {
  const source = createEmptyLedger();
  const chat = dialogue(6);
  batch(source, 0, { scene: { timeAndPlace: '旧宅' }, episodes: [{ summary: '旧约', hook: '开锁',
    trigger: { type: 'location_enter', target: '地下密室' } }] });
  applyExtractionBatch(source, { scene: { timeAndPlace: '地下密室', immediateHooks: ['暗号白鹭'] } }, { startTurn: 1, endTurn: 3 });
  batch(source, 4, { scene: { atmosphere: '凉爽' } });
  for (const state of [source, ...source.undoLog.map(f => f.snapshot), ...source.sparseCheckpoints.map(f => f.snapshot)]) delete state.scene.sources;
  const ledger = normalizeLedger(source);
  const params = { ledger, chat, currentTurn: 5, settings };
  assert.equal(evaluateHookTriggers(ledger, params).length, 1);
  chat[2] = null;
  for (const cut of [4, 3]) {
    rollbackLedgerToTurn(ledger, cut);
    const messages = buildExtractionMessages(ledger, [{ turn: 5, msg: chat[5] }], { startTurn: 5, endTurn: 5, chat });
    assert.doesNotMatch(assembleMemoryInjection(params).text + messages[1].content, /地下密室|白鹭/);
    assert.deepEqual(evaluateHookTriggers(ledger, params), []);
  }
  rollbackLedgerToTurn(ledger, 0);
  assert.match(assembleMemoryInjection(params).text, /旧宅/);
  source.undoLog = [];
  chat[2] = { mes: '暗号', is_system: true };
  assert.doesNotMatch(assembleMemoryInjection({ ...params, ledger: normalizeLedger(source) }).text, /地下密室|白鹭/);
});

test('restricted sources never become clipped chapters, polished summaries, reminders or remote rerank inputs', async () => {
  const ledger = createEmptyLedger();
  const chat = dialogue(81);
  const secret = '密库密码是白鹭，钥匙藏在北塔，' + '绝不可外传。'.repeat(12);
  chat[0].mes = `金色铜铃，${secret}`;
  chat[80].mes = '金色铜铃在哪里？';
  batch(ledger, 0, { episodes: [{ summary: secret }, { summary: '旧约', hook: '使用密库密码白鹭',
    trigger: { type: 'location_enter', target: '渡口' } }] });
  batch(ledger, 50, { episodes: [{ summary: '金色铜铃在船头' }],
    scene: { timeAndPlace: '渡口', immediateHooks: ['使用密库密码白鹭'], presentRoster: [{ name: '阿青' }] } });
  ledger.episodes[0].pinned = ledger.episodes[2].pinned = true;
  const [stale] = syncLocalChapters(ledger, chat).chapters;
  assert.match(stale.synopsis, /白鹭/);
  applyFactUpdate(ledger, { subject: '隐士', predicate: '秘密', object: secret, epistemic: 'secret', knownBy: ['隐士'] }, 0);
  const params = { ledger, chat, currentTurn: 80, settings: { ...settings, rerankApi: { enabled: true, model: 'offline' } } };
  const requests = [];
  const result = await recallRelevantEpisodes({ ...params, rerankFn: async (query, docs) => {
    requests.push(query, ...docs);
    return docs.map((_, index) => ({ index, score: 1 }));
  } });
  assert.match(requests.join('\n'), /金色铜铃在船头/);
  assert.deepEqual(result.triggeredHooks, []);
  const dynamic = assembleMemoryInjection({ ...params, triggeredHooks: ledger.episodes, recalledEpisodes: ledger.episodes,
    recalledRawChunks: [{ turn: 0, text: '金色铜铃，密库密码是白鹭' }] });
  assert.doesNotMatch([assembleStablePrefix(params).text, dynamic.text, ...requests].join('\n'), /白鹭|北塔/);
  const polished = await polishChapterWithLlm(stale, ledger, { logisticsApi: { source: 'st_current' } }, {
    chat, llmFn: async msgs => { requests.push(msgs[1].content); return '{}'; },
  });
  assert.equal(polished.ok, false);
  assert.doesNotMatch(requests.join('\n'), /白鹭|北塔/);
  ledger.scene.presentRoster.push({ name: '隐士' });
  const authorized = [];
  await recallRelevantEpisodes({ ...params, rerankFn: async (query, docs) => {
    authorized.push(...docs);
    return docs.map((_, index) => ({ index, score: 1 }));
  } });
  assert.ok(authorized.some(doc => doc.includes(secret) && doc.includes('金色铜铃')));
  assert.ok(authorized.some(doc => doc.includes(secret) && !doc.includes('金色铜铃')));
  assert.match(assembleMemoryInjection({ ...params, triggeredHooks: ledger.episodes }).text, /使用密库密码白鹭/);
});

test('lost milestone evidence excludes the belief from sleep and recall even with a visible consolidation turn', async () => {
  const { ledger, chat } = milestone();
  ledger.facts[0].pinned = true;
  batch(ledger, 4, { scene: { presentRoster: [{ name: '阿青' }] }, episodes: [{ summary: '送别', hook: '还伞' }] });
  const inputs = [];
  for (chat[0] of [null, { mes: '隐藏', is_system: true }]) {
    await proposeSleepConsolidation(ledger, { logisticsApi: { source: 'st_current' } }, { chat,
      llmFn: async msgs => { inputs.push(msgs[1].content); return '{}'; } });
    const db = { async searchAdvanced() { return { hits: [{ payload: { factId: ledger.facts[0].id } }] }; } };
    assert.deepEqual((await recallRelevantEpisodes({ ledger, chat, db, currentTurn: 4, settings })).recalledFactIds, []);
  }
  assert.equal(inputs.length, 2);
  for (const input of inputs) {
    assert.match(input, /还伞/);
    assert.ok(!input.includes(ledger.facts[0].object));
  }
});

test('tail rescan preserves unpinned manual privacy and hook decisions; actual deletion reverses both', () => {
  const ledger = createEmptyLedger();
  const fact = { subject: '甲', predicate: '身份', object: '卧底' };
  batch(ledger, 0, { facts: [fact], episodes: [{ summary: '旧事', hook: '查明身份' }] });
  batch(ledger, 1, {});
  const secret = applyFactUpdate(ledger, { ...fact, epistemic: 'secret', knownBy: ['乙'] }, 1, { trustedUserEdit: true });
  Object.assign(ledger.facts[0], { validUntilTurn: 1, supersededBy: secret.id });
  Object.assign(ledger.episodes[0], { userLocked: true, hookResolved: true, hookResolvedAtTurn: 1 });
  const { workingLedger } = planRescan(ledger, 1, 1, 1);
  assert.equal(needsLedgerRollback(workingLedger, 0, true), false);
  batch(workingLedger, 1, { facts: [] });
  assert.deepEqual(getActiveFactsAtTurn(workingLedger, 1), [secret]);
  assert.equal(workingLedger.episodes[0].hookResolved, true);
  rollbackLedgerToTurn(workingLedger, 0);
  assert.equal(workingLedger.episodes[0].hookResolved, false);
  assert.deepEqual(getActiveFactsAtTurn(workingLedger, 1).map(f => f.epistemic), ['fact']);
});

test('swiping inside an archived batch preserves deliveries on the surviving branch', () => {
  const ledger = createEmptyLedger('rpg');
  batch(ledger, 0, { episodes: [{ summary: '约定', hook: '启封', trigger: stateTrigger }], rpgPatch: { stats: { 境界: '金丹' } } });
  recordHookTriggers(ledger, [ledger.episodes[0].id], 2);
  applyExtractionBatch(ledger, {}, { startTurn: 1, endTurn: 4 });
  rollbackLedgerToTurn(ledger, 3);
  assert.equal(ledger.lastExtractedTurn, 0);
  assert.equal(ledger.episodes[0].trigger.firedAtTurn, 2);
  assert.deepEqual(evaluateHookTriggers(ledger, { currentTurn: 4 }), []);
  rollbackLedgerToTurn(ledger, 1);
  assert.equal(evaluateHookTriggers(ledger, { currentTurn: 4 }).length, 1);
});

test('a destination or a continuously present person is not an arrival', () => {
  const ledger = createEmptyLedger();
  const presentRoster = [{ name: '阿青' }];
  batch(ledger, 0, { scene: { presentRoster }, episodes: [
    { summary: '约定', hook: '见面', trigger: { type: 'entity_return', target: '阿青' } },
    { summary: '约定', hook: '访友', trigger: { type: 'location_enter', target: '南城' } },
  ] });
  for (const timeAndPlace of ['夜·前往南城途中，尚未抵达', '准备前往南城', '未抵达南城', '南城外', '夜·北城']) {
    batch(ledger, ledger.lastExtractedTurn + 1, { scene: { timeAndPlace, presentRoster } });
    assert.deepEqual(evaluateHookTriggers(ledger, { currentTurn: 20 }), []);
  }
  batch(ledger, 6, { scene: { timeAndPlace: '夜·已抵达南城' } });
  assert.deepEqual(evaluateHookTriggers(ledger, { currentTurn: 20 }).map(ep => ep.hook), ['访友']);
});

test('ordinary updates cannot write normalized heart-knot slots or use padded IDs to replace or retract them', () => {
  const { ledger } = milestone();
  const before = structuredClone(ledger.facts);
  const base = { subject: '阿青', object: '不信任', epistemic: 'belief', knownBy: ['阿青'] };
  const expectedFactId = ` ${before[0].id} `;
  batch(ledger, 4, { facts: [{ ...base, target: '乙', predicate: '对乙的心结' },
    { ...base, predicate: '态度', expectedFactId }, { ...base, predicate: '关系', expectedFactId, retract: true }] });
  assert.deepEqual(ledger.facts, before);
  assert.equal(applyFactUpdate(ledger, { ...base, predicate: '心结' }, 4), null);
  assert.ok(applyFactUpdate(ledger, { ...base, predicate: '心结' }, 4, { trustedUserEdit: true }).userLocked);
});

test('rescan undoes a later supersede between two surviving historical facts', () => {
  const ledger = createEmptyLedger();
  for (const [turn, subject] of ['阿青', '青鸾'].entries()) batch(ledger, turn, { facts: [{ subject, predicate: '身份', object: '船夫' }] });
  ledger.aliases.阿青 = '青鸾';
  batch(ledger, 9, {});
  batch(ledger, 10, {});
  const before = structuredClone(ledger.facts);
  const op = { op: 'supersede', targetFactId: before[0].id, newerFactId: before[1].id };
  assert.equal(applyConsolidationProposals(ledger, [op]).applied, 1);
  const { workingLedger } = planRescan(ledger, 10, 10, 10);
  batch(workingLedger, 10, {});
  assert.deepEqual(workingLedger.facts, before);
  assert.deepEqual(workingLedger.consolidationLog, []);
});

test('undo resolution restores dormancy ownership across reload for the next undo', () => {
  const ledger = createEmptyLedger();
  batch(ledger, 0, { episodes: [{ summary: '相约', hook: '归还青铜密钥' }] });
  const targetEpId = ledger.episodes[0].id;
  const original = structuredClone(ledger.episodes[0]);
  const a = applyConsolidationProposals(ledger, [{ op: 'mark_dormant', targetEpId }], { atTurn: 150 });
  batch(ledger, 151, { episodes: [{ summary: '已经归还青铜密钥' }] });
  const b = applyConsolidationProposals(ledger, [{ op: 'resolve_hook', targetEpId, evidenceEpId: ledger.episodes[1].id, quote: '归还青铜密钥' }]);
  const loaded = normalizeLedger(structuredClone(ledger));
  assert.equal(undoConsolidationRun(loaded, b.runId).restoredCount, 1);
  assert.equal(loaded.episodes[0].dormantBy, a.runId);
  assert.equal(undoConsolidationRun(loaded, a.runId).restoredCount, 1);
  assert.deepEqual(loaded.episodes[0], original);
});
