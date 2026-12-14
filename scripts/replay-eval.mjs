#!/usr/bin/env node
// Deterministic offline replay probes for long-chat recall, isolation and upgrade safety.

import assert from 'node:assert/strict';
import {
  DEFAULT_GLOBAL_SETTINGS,
  applyExtractionBatch,
  createEmptyLedger,
  normalizeLedger,
} from '../src/core/state.js';
import { syncLocalChapters } from '../src/core/chapters.js';
import { applyConsolidationProposals } from '../src/core/consolidation.js';
import { assembleMemoryInjection, assembleStablePrefix } from '../src/core/prompt-assembler.js';
import { RecallCoordinator, recallRelevantEpisodes } from '../src/recall/recall-engine.js';

function build600FloorFixture() {
  const ledger = createEmptyLedger('story');
  const chat = [];
  const TOTAL_FLOORS = 600;
  for (let i = 0; i < TOTAL_FLOORS; i++) {
    chat.push({
      is_user: i % 2 === 0,
      name: i % 2 === 0 ? '林辰' : '苏瑶',
      mes: `第${i + 1}楼日常推进对话，两人在山道与城镇间前行。`,
      is_system: i < TOTAL_FLOORS - 24,
      tt_memory_hidden: i < TOTAL_FLOORS - 24 ? true : undefined,
    });
  }

  // Plant specific historical anchors
  chat[12].mes = '陆老掌柜在客栈后院把一枚青铜虎符交给林辰，约定三年后在白鹿渡口重聚。';
  chat[40].mes = '苏瑶对林辰尚存戒备，怀疑他接近青云山另有所图。';
  chat[220].mes = '经历寒潭遇险后，苏瑶彻底消除了对林辰的戒备，视他为生死相托的伙伴。';
  chat[280].mes = '两人在落霞谷古亭避雨时，发现石壁上刻着「沧澜剑诀」残篇。';

  ledger.dossiers['林辰'] = { name: '林辰', core: '游方剑客', summary: '行走江湖', tags: ['剑修'], updatedAtTurn: 0 };
  ledger.dossiers['苏瑶'] = { name: '苏瑶', core: '青云宗弟子', summary: '同行中', tags: ['青云宗'], updatedAtTurn: 0 };
  ledger.dossiers['陆老掌柜'] = { name: '陆老掌柜', core: '望月客栈掌柜', summary: '留守旧镇', tags: ['客栈'], updatedAtTurn: 12 };

  for (let b = 0; b < 140; b++) {
    const s = b * 4;
    const e = s + 3;
    const episodes = [];
    const facts = [];
    if (b === 3) {
      episodes.push({
        title: '望月客栈托付虎符',
        summary: '陆老掌柜在客栈后院将青铜虎符托付给林辰，并立下三年后白鹿渡口重聚之约。',
        quotes: ['陆老掌柜：「三年后的中秋，拿着虎符来白鹿渡口找我。」'],
        entities: ['陆老掌柜', '林辰'],
        concepts: ['青铜虎符', '白鹿渡口', '重聚之约'],
        hook: '三年后持青铜虎符赴白鹿渡口与陆老掌柜重聚',
        importance: 'milestone',
        startTurn: 12,
        endTurn: 15,
      });
      facts.push({ subject: '陆老掌柜', predicate: '秘密', object: '手握旧朝青铜虎符并约在白鹿渡口见面', isRelation: false });
    } else if (b === 10) {
      episodes.push({
        title: '初入山门生疑',
        summary: '苏瑶对林辰的来历产生怀疑，暗中保持距离。',
        entities: ['苏瑶', '林辰'],
        startTurn: s,
        endTurn: e,
      });
      facts.push({ subject: '苏瑶', isRelation: true, target: '林辰', predicate: '态度', object: '高度戒备、怀疑其另有所图', trend: '戒备' });
    } else if (b === 55) {
      episodes.push({
        title: '寒潭共生死',
        summary: '寒潭遇险时林辰舍身救下苏瑶，两人从此建立深厚信任。',
        entities: ['苏瑶', '林辰'],
        importance: 'milestone',
        startTurn: s,
        endTurn: e,
      });
      facts.push({ subject: '苏瑶', isRelation: true, target: '林辰', predicate: '态度', object: '彻底信任、生死相托的伙伴', trend: '生死相托' });
    } else if (b === 70) {
      episodes.push({
        title: '落霞谷古亭得残篇',
        summary: '避雨时在落霞谷古亭石壁发现沧澜剑诀残篇。',
        entities: ['林辰', '苏瑶'],
        concepts: ['落霞谷', '古亭', '沧澜剑诀'],
        importance: 'milestone',
        startTurn: s,
        endTurn: e,
      });
    } else {
      episodes.push({
        title: `沿途见闻${b + 1}`,
        summary: `两人在第${b + 1}段旅途中宿于小镇并打听江湖近况。`,
        entities: ['林辰', '苏瑶'],
        startTurn: s,
        endTurn: e,
      });
    }
    applyExtractionBatch(ledger, { episodes, facts }, { startTurn: s, endTurn: e });
  }
  ledger.scene = {
    timeAndPlace: '傍晚·江南渡口茶摊',
    atmosphere: '微雨宁静',
    presentRoster: [
      { name: '林辰', attire: '青衫', status: '饮茶' },
      { name: '苏瑶', attire: '素白剑装', status: '擦拭长剑' },
    ],
    immediateHooks: [],
  };

  return { ledger, chat };
}

async function runReplayEval() {
  const results = [];
  const record = (name, ok, detail) => {
    results.push({ name, ok, detail });
    console.log(`${ok ? 'PASS' : 'FAIL'} | ${name} | ${detail}`);
  };

  const { ledger, chat } = build600FloorFixture();

  // Probe 1: 0-reembed v1.2.4 upgrade check (syncLocalChapters must NOT dirty indexMeta or change episode/fact JSON)
  const v124Snapshot = normalizeLedger(JSON.parse(JSON.stringify(ledger)));
  v124Snapshot.indexMeta.dirty = false;
  const epJsonBefore = JSON.stringify(v124Snapshot.episodes);
  const factJsonBefore = JSON.stringify(v124Snapshot.facts);
  const chSync = syncLocalChapters(v124Snapshot, chat);
  const p1Ok = !v124Snapshot.indexMeta.dirty
    && JSON.stringify(v124Snapshot.episodes) === epJsonBefore
    && JSON.stringify(v124Snapshot.facts) === factJsonBefore
    && chSync.chapters.length >= 10;
  record('Upgrade / 0-reembed L3 local chapters', p1Ok, `chapters=${chSync.chapters.length}; dirty=${v124Snapshot.indexMeta.dirty}`);

  // Use upgraded ledger for remaining probes
  syncLocalChapters(ledger, chat);

  // Mark ancient hook dormant via consolidation and verify it STILL surfaces when NPC returns!
  const innEp = ledger.episodes.find((e) => e.title === '望月客栈托付虎符');
  applyConsolidationProposals(ledger, [{ op: 'mark_dormant', targetEpId: innEp.id }], { atTurn: ledger.lastExtractedTurn, chat });

  // Probe 2: Returning NPC + dormant promise recall (550+ floors distance)
  const chatReunion = [...chat, { is_user: true, mes: '茶摊外走来一个熟悉身影，竟然是陆老掌柜！我起身迎了上去。', is_system: false }];
  const recReunion = await recallRelevantEpisodes({
    db: null,
    ledger,
    chat: chatReunion,
    currentTurn: chatReunion.length - 1,
    settings: DEFAULT_GLOBAL_SETTINGS,
  });
  const stable = assembleStablePrefix({ ledger, settings: DEFAULT_GLOBAL_SETTINGS, chat: chatReunion });
  const injReunion = assembleMemoryInjection({
    ledger,
    recalledEpisodes: recReunion.episodePool,
    topK: recReunion.topK,
    rankedLimit: recReunion.rankedLimit,
    triggeredHooks: recReunion.triggeredHooks,
    participantHooks: recReunion.participantHooks,
    recalledRawChunks: recReunion.rawChunks,
    recalledFactIds: recReunion.recalledFactIds,
    stablePinnedEpisodeIds: stable.pinnedEpisodeIds,
    stablePinnedFactIds: stable.pinnedFactIds,
    focusEntities: recReunion.focusEntities,
    recentQueryText: recReunion.recentQueryText,
    currentTurn: chatReunion.length - 1,
    settings: DEFAULT_GLOBAL_SETTINGS,
    chat: chatReunion,
  });
  const p2Ok = recReunion.episodes.some((e) => e.id === innEp.id) && injReunion.text.includes('青铜虎符');
  record('Reunion / 550-floor returning NPC + dormant hook', p2Ok, `recalled=${recReunion.episodes.length}; hasToken=${injReunion.text.includes('青铜虎符')}`);

  // Probe 3: State evolution (0% stale superseded attitude in active injection!)
  const hasCurrentAttitude = injReunion.text.includes('彻底信任、生死相托的伙伴');
  const hasActiveStale = injReunion.sections.relations.split('\n').some((line) => (
    line.includes('苏瑶 → 林辰') && !line.includes('彻底信任') && line.includes('高度戒备')
  ));
  const p3Ok = hasCurrentAttitude && !hasActiveStale;
  record('Evolution / 0% stale superseded attitude', p3Ok, `hasCurrent=${hasCurrentAttitude}; activeStale=${hasActiveStale}`);

  // Probe 4: Pure banter cleanliness (fake DB returning REAL chunk key chk:100:0 from chat[100] must be blocked by Gate 1!)
  chat[100].mes = '北境玄铁矿脉今年减产了三成。';
  const fakeBanterDb = {
    dim: 1,
    searchAdvanced: async (_vec, opts) => {
      if (opts.payloadFilter?.kind === 'raw_chunk') {
        return {
          hits: [{
            payload: { kind: 'raw_chunk', chunkKey: 'chk:100:0', turn: 100, speaker: '林辰', text: '北境玄铁矿脉今年减产了三成。' },
            score: 0.45,
          }],
        };
      }
      return { hits: [] };
    },
  };
  const chatBanter = [...chat, { is_user: true, mes: '这壶龙井泡得正好，再坐会儿吧。', is_system: false }];
  const recBanter = await recallRelevantEpisodes({
    db: fakeBanterDb,
    ledger,
    chat: chatBanter,
    currentTurn: chatBanter.length - 1,
    settings: DEFAULT_GLOBAL_SETTINGS,
  });
  const p4Ok = !recBanter.rawChunks.some((c) => c.key === 'chk:100:0');
  record('Banter / Gate-1 blocks real DB-only chunk chk:100:0', p4Ok, `rawChunks=${recBanter.rawChunks.length}`);

  // Probe 5: Anaphora earlier-context expansion + local L3 chapter routing
  const chatAnaphora = [
    ...chat,
    { is_user: true, mes: '方才听雨打瓦片，忽然想起落霞谷古亭里的沧澜剑诀。', is_system: false },
    { is_user: false, mes: '苏瑶微微颔首，将长剑归鞘。', is_system: false },
    { is_user: true, mes: '檐下水滴落个不停，茶烟袅袅散开。', is_system: false },
    { is_user: true, mes: '说起来，当初老地方那件事，你还记得石壁上刻的究竟是什么吗？', is_system: false },
  ];
  const recAnaphora = await recallRelevantEpisodes({
    db: null,
    ledger,
    chat: chatAnaphora,
    currentTurn: chatAnaphora.length - 1,
    settings: DEFAULT_GLOBAL_SETTINGS,
  });
  const p5Ok = recAnaphora.episodes.some((e) => e.title === '落霞谷古亭得残篇');
  record('Anaphora / earlier-context + chapter routing', p5Ok, `top=${recAnaphora.episodes[0]?.title || 'none'}`);

  // Probe 6: Stable prefix determinism across 20 consecutive dialogue turns (byte-identical unchanged ledger -> 100%)
  let identicalCount = 0;
  const baseStable = assembleStablePrefix({ ledger, settings: DEFAULT_GLOBAL_SETTINGS, chat });
  const rollingChat = [...chat];
  for (let t = 0; t < 20; t++) {
    rollingChat.push({ is_user: t % 2 === 0, mes: `连续推进第${t + 1}句`, is_system: false });
    const nextStable = assembleStablePrefix({ ledger, settings: DEFAULT_GLOBAL_SETTINGS, chat: rollingChat, maxTurn: rollingChat.length - 1 });
    if (nextStable.text === baseStable.text && nextStable.hash === baseStable.hash) identicalCount++;
  }
  const stabilityRate = (identicalCount / 20) * 100;
  const p6Ok = stabilityRate >= 97 && baseStable.tokens > 0;
  record('Stable Prefix / byte-identical across 20 dialogue turns', p6Ok, `identical=${stabilityRate.toFixed(1)}% (${identicalCount}/20); tokens=${baseStable.tokens}`);

  const archive = createEmptyLedger('rpg');
  const longChat = Array.from({ length: 1801 }, () => ({ mes: '烛光摇曳。', is_user: true }));
  const coordinator = new RecallCoordinator();
  const preview = () => coordinator.executeRecall({ ledger: archive, chat: longChat, currentTurn: 1800,
    settings: DEFAULT_GLOBAL_SETTINGS, useStableChannel: true, isPreview: true });
  applyExtractionBatch(archive, { episodes: [{ summary: '师父留下封缄。', hook: '启封山河图',
    trigger: { type: 'state_enter', key: '境界', value: '金丹' } }],
    facts: [{ subject: '师父', predicate: '秘密', object: '秘库藏在枯井底', knownBy: ['守阁人'], epistemic: 'secret' }],
    scene: { presentRoster: [{ name: '师父' }] }, rpgPatch: { stats: { 境界: '筑基' } } }, { startTurn: 0, endTurn: 0 });
  archive.facts[0].pinned = true;
  longChat[1800].mes = '口头讨论突破金丹。';
  const talk = await preview();
  longChat[1800].mes = '我站起身。';
  applyExtractionBatch(archive, { rpgPatch: { stats: { 境界: '金丹' } } }, { startTurn: 1799, endTurn: 1799 });
  const actual = await preview();
  record('Trigger / 1800-floor state change without keywords', !talk.text.includes('启封山河图')
    && /【条件已满足的未了事项】\n- #1：启封山河图/.test(actual.text), `talk=${talk.triggeredHookIds.length}; actual=${actual.triggeredHookIds.length}`);
  archive.scene.presentRoster.push({ name: '守阁人' });
  const present = await preview();
  const secret = archive.facts[0].object;
  const leaks = [actual.text, actual.stableText, present.stableText].filter(s => s.includes(secret)).length;
  record('Isolation / absent NPC secret excluded even when pinned', !leaks && present.text.includes(secret), `leaks=${leaks}; present=${present.text.includes(secret)}`);

  const past = createEmptyLedger();
  const dialogue = Array.from({ length: 60 }, () => ({ mes: '微风拂面。', is_user: true }));
  dialogue[0] = { name: '船夫', mes: '潮落再来看灯。' };
  dialogue[59].mes = '白鹿渡口的旧事？';
  applyExtractionBatch(past, { episodes: [
    { title: '旧约', summary: '白鹿渡口相约', importance: 'milestone', quotes: ['船夫：潮落再来看灯。'] },
    { title: '新约', summary: '白鹿渡口相约' },
  ] }, { startTurn: 0, endTurn: 0, sourceTurns: [{ turn: 0, speaker: '船夫', body: dialogue[0].mes }] });
  const firstTitle = async () => (await recallRelevantEpisodes({ ledger: past, chat: dialogue, currentTurn: 59,
    topK: 1, settings: DEFAULT_GLOBAL_SETTINGS })).episodes[0]?.title;
  const original = await firstTitle();
  dialogue[54] = { mes: '她又说：“潮落再来看灯。”', is_user: false };
  const cooled = await firstTitle();
  record('Cooldown / recent assistant quote yields to fresh memory', original === '旧约' && cooled === '新约', `${original} -> ${cooled}`);

  const failed = results.filter((r) => !r.ok);
  console.log(`\nReplay Eval Summary: ${results.length - failed.length}/${results.length} PASS`);
  assert.equal(failed.length, 0, `Replay eval failed probes: ${failed.map((f) => f.name).join(', ')}`);
}

runReplayEval().catch((err) => {
  console.error(err);
  process.exit(1);
});
