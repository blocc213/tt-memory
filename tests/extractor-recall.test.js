import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildExtractionMessages,
  parseExtractionResponse,
} from '../src/ai/extractor.js';
import {
  DEFAULT_GLOBAL_SETTINGS,
  applyExtractionBatch,
  createEmptyLedger,
} from '../src/core/state.js';
import { TriviumMemoryGraph } from '../src/host/tt-host.js';
import {
  RecallCoordinator,
  recallRelevantEpisodes,
} from '../src/recall/recall-engine.js';
import { buildGraphData } from '../src/ui/relation-graph.js';

test('parseExtractionResponse strips <think> reasoning tags, trailing commas, and clamps floor bounds', () => {
  const raw = `<think>先分析一下这段对话，沈清秋把折扇递给了洛冰河...</think>
\`\`\`json
{
  "scene": {
    "timeAndPlace": "清静峰竹舍",
    "atmosphere": "静谧",
    "presentRoster": [{ "name": "沈清秋", "attire": "青衫", "status": "饮茶" }],
    "immediateHooks": ["山门外传来异响",],
  },
  "episodes": [
    {
      "title": "竹舍赠扇",
      "startFloor": 11,
      "endFloor": 14,
      "summary": "沈清秋在竹舍将旧折扇赠予洛冰河留作信物",
      "quotes": ["好生收着，莫弄丢了。"],
      "entities": ["沈清秋", "洛冰河", "折扇"],
      "concepts": ["赠扇", "信物"],
      "hook": "折扇夹层藏有残页",
      "importance": "milestone",
    }
  ]
}
\`\`\``;

  const parsed = parseExtractionResponse(raw, { startTurn: 10, endTurn: 13 });
  assert.equal(parsed.scene.timeAndPlace, '清静峰竹舍');
  assert.equal(parsed.episodes.length, 1);
  assert.equal(parsed.episodes[0].startTurn, 10);
  assert.equal(parsed.episodes[0].endTurn, 13);
  assert.equal(parsed.episodes[0].quotes[0], '好生收着，莫弄丢了。');
});

test('buildExtractionMessages keeps O(1) bounded prompt and switches RPG schema cleanly', () => {
  const ledger = createEmptyLedger('rpg');
  const slice = [
    { turn: 0, msg: { is_user: true, mes: '打开宝箱看看里面有什么' } },
    { turn: 1, msg: { is_user: false, name: 'DM', mes: '你获得了50枚金币与一把生锈的钥匙。' } },
  ];
  const msgs = buildExtractionMessages(ledger, slice, {
    startTurn: 0,
    endTurn: 1,
    userName: '冒险者',
    charName: 'DM',
    cardBrief: '西幻地牢冒险',
  });
  assert.equal(msgs.length, 2);
  assert.match(msgs[1].content, /rpgPatch/);
  assert.match(msgs[1].content, /#1 冒险者/);
});

test('hybrid associative recall bridges 300+ floor distant episodes & skips already-visible turns', async () => {
  const ledger = createEmptyLedger('story');

  // Episode at floor #5 (turn 4) - 300 floors ago!
  applyExtractionBatch(ledger, {
    scene: { timeAndPlace: '城外破庙', presentRoster: [{ name: '沈清秋', attire: '青衫', status: '执伞' }] },
    facts: [{ subject: '沈清秋', target: '洛冰河', isRelation: true, predicate: '态度', object: '暗中照拂', trend: '信赖' }],
    episodes: [
      {
        title: '破庙借伞之约',
        summary: '倾盆暴雨夜在城外破庙将青竹油纸伞留给洛冰河，约定来日归还',
        quotes: ['雨停之后，到清静峰还我。'],
        entities: ['沈清秋', '洛冰河', '青竹油纸伞'],
        concepts: ['暴雨', '避雨', '借伞'],
        hook: '归还青竹油纸伞',
        importance: 'milestone',
        startTurn: 4,
        endTurn: 5,
      },
    ],
  }, { startTurn: 4, endTurn: 5 });

  // Recent episode at turn 345 (already inside the last 20 visible floors!)
  applyExtractionBatch(ledger, {
    scene: { timeAndPlace: '江南客栈窗前', presentRoster: [{ name: '洛冰河', attire: '玄衣', status: '望向窗外' }] },
    episodes: [
      {
        title: '客栈点茶',
        summary: '两人在江南客栈二楼点了一壶龙井闲谈风物',
        entities: ['洛冰河', '沈清秋'],
        concepts: ['饮茶'],
        startTurn: 345,
        endTurn: 346,
      },
    ],
  }, { startTurn: 345, endTurn: 346 });

  // Mock in-memory TriviumDB handle to verify full TriviumMemoryGraph + RecallCoordinator integration
  const nodes = new Map();
  let nextId = 1;
  const mockDbApi = {
    async open(namespace, options) {
      return {
        namespace,
        dim: options.dim || 1,
        async insert(vector, payload) {
          const id = nextId++;
          nodes.set(id, { id, vector, payload, edges: [], text: '' });
          return id;
        },
        async get(id) { return nodes.get(id) || null; },
        async patchPayload(id, patch) {
          const n = nodes.get(id);
          if (n && patch?.$set) Object.assign(n.payload, patch.$set);
        },
        async delete(id) { nodes.delete(id); },
        async indexText(id, text) { const n = nodes.get(id); if (n) n.text += ` ${text}`; },
        async indexKeyword(id, kw) { const n = nodes.get(id); if (n) n.text += ` ${kw}`; },
        async buildTextIndex() {},
        async link(src, dst, label, weight) {
          const n = nodes.get(src);
          if (n) n.edges.push({ targetId: dst, label, weight });
        },
        async flush() {},
        async close() {},
        async searchAdvanced(_vec, cfg) {
          const q = String(cfg.queryText || '');
          const hits = [];
          for (const n of nodes.values()) {
            if (n.payload?.kind !== 'episode') continue;
            if (n.payload.startTurn > 350) continue;
            if (q.includes('暴雨') && n.text.includes('暴雨')) {
              hits.push({ id: n.id, score: 0.92, payload: n.payload });
            }
          }
          return { hits, context: { timingsMs: {}, stageCounts: {}, observations: {} } };
        },
      };
    },
  };

  const graph = new TriviumMemoryGraph(mockDbApi);
  const db = await graph.syncLedgerToDb('chat-long-rp', ledger, DEFAULT_GLOBAL_SETTINGS.embeddingApi);

  const chat = Array.from({ length: 351 }, (_, i) => ({
    mes: i === 350 ? '窗外忽然又下起了倾盆暴雨，风吹得窗棂作响。' : `普通对话 ${i}`,
    is_user: i % 2 === 0,
    is_system: i < 326,
  }));

  const recalled = await recallRelevantEpisodes({
    db,
    ledger,
    chat,
    currentTurn: 350,
    settings: DEFAULT_GLOBAL_SETTINGS,
  });

  // 345-floor-distant "破庙借伞之约" is recalled!
  assert.equal(recalled.episodes.some((e) => e.title === '破庙借伞之约'), true);
  // Already-visible turn 345 "客栈点茶" is NOT redundantly echoed!
  assert.equal(recalled.episodes.some((e) => e.title === '客栈点茶'), false);

  // Coordinator reuses same-turn swipe cache cleanly
  const coord = new RecallCoordinator();
  let injectedText = '';
  const first = await coord.prepareForGeneration({
    db,
    stableId: 'chat-long-rp',
    ledger,
    chat,
    currentTurn: 350,
    settings: DEFAULT_GLOBAL_SETTINGS,
    setPromptFn: (txt) => { injectedText = txt; },
  }, 'normal');
  assert.match(injectedText, /雨停之后，到清静峰还我/);

  const second = await coord.prepareForGeneration({
    db,
    stableId: 'chat-long-rp',
    ledger,
    chat,
    currentTurn: 350,
    settings: DEFAULT_GLOBAL_SETTINGS,
    setPromptFn: () => {},
  }, 'swipe');
  assert.equal(first.timestamp, second.timestamp);

  const gData = buildGraphData(ledger, '洛冰河', 350);
  assert.equal(gData.nodes.length, 2);
  assert.equal(gData.edges.length, 1);
});
