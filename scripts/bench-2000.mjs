#!/usr/bin/env node
// scripts/bench-2000.mjs
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import * as state from '../src/core/state.js';
import * as hide from '../src/core/hide-manager.js';
import * as chunker from '../src/core/chunker.js';
import * as prompt from '../src/core/prompt-assembler.js';
import * as extractor from '../src/ai/extractor.js';
import * as llm from '../src/ai/llm-client.js';
import * as recall from '../src/recall/recall-engine.js';
import { TriviumMemoryGraph } from '../src/host/tt-host.js';

const N = 2000, END = N - 1, ARCHIVE = 1979, DIM = 32;
const SHEN = '沈清秋', LIN = '林晚', PROP = '玉佩', SECRET = '禁地密道红莲';
const PROMISE = '将青铜虎符在立冬前交还给主角林晚';
const IDENTITY = '清静峰峰主，幼年曾救过林晚', NEW_TAG = '叛出师门';
const SOURCE = '白鹭渡口的摆渡婆婆';
const opinions = ['愿以性命相护', '视作不共戴天的仇敌', '只当素不相识的路人'];
const tags = '持扇 寡言 剑修 青衣 山居 博学 克己 喜茶 畏寒 惜书 识药 守礼'.split(' ');
const j = JSON.stringify;
const rows = [];
const row = (id, verdict, measurement) => rows.push([id, verdict, measurement]);
const check = (id, ok, measurement) => row(id, ok ? 'PASS' : 'FAIL', measurement);
const countText = (s, needle) => String(s).split(needle).length - 1;
const hash = s => createHash('sha256').update(s).digest('hex').slice(0, 12);
const ms = v => v.toFixed(2);
const before = () => ({ wall: performance.now(), cpu: process.cpuUsage() });
function elapsed(t) {
  const { user, system } = process.cpuUsage(t.cpu);
  return { wall: performance.now() - t.wall, cpu: (user + system) / 1000 };
}
function quantiles(a) {
  const b = [...a].sort((x, y) => x - y);
  return [0.50, 0.95, 1].map(q => ms(b[Math.ceil(q * b.length) - 1])).join(' / ');
}

// No native fetch fallback, including on an unexpected URL or request shape.
const requests = { chat: 0, embedding: 0, rerank: 0, rejected: 0 };
let extractionReply, extractorRequest = '';
const endpoint = 'https://bench.invalid/v1';
const apiKey = 'in-process-only';
const commonApi = {
  enabled: true, useTtProxy: false, format: 'openai', apiUrl: endpoint, baseUrl: endpoint, url: endpoint,
  endpoint, apiKey, key: apiKey, model: 'bench', provider: 'openai',
};

const concepts = [
  ['玉佩', '佩饰', '玉坠'], ['交还', '归还', '还给'], ['约定', '承诺', '答应'],
  ['渡口', '码头'], ['来历', '哪来的'], ['守夜', '值夜'], ['客栈', '旅店'],
];
function terms(s) {
  const out = [];
  for (const [word] of String(s).toLowerCase().matchAll(/[\p{Script=Han}]+|[a-z0-9]+/gu)) {
    if (!/\p{Script=Han}/u.test(word) || word.length === 1) out.push(word);
    else for (let i = 1; i < word.length; i++) out.push(word.slice(i - 1, i + 1));
  }
  return out;
}
function frequencies(s) {
  const m = new Map();
  for (const term of terms(s)) m.set(term, (m.get(term) || 0) + 1);
  return m;
}
function vector(s) {
  const a = new Float32Array(DIM);
  let text = String(s);
  for (const group of concepts) for (const word of group.slice(1)) text = text.replaceAll(word, group[0]);
  for (const [term, tf] of frequencies(text)) {
    let h = 2166136261;
    for (let i = 0; i < term.length; i++) h = Math.imul(h ^ term.charCodeAt(i), 16777619);
    a[(h >>> 1) % DIM] += (h & 1 ? 1 : -1) * (1 + Math.log(tf));
  }
  const norm = Math.hypot(...a) || 1;
  return Array.from(a, v => v / norm);
}
function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) {
    ab += a[i] * b[i]; aa += a[i] ** 2; bb += b[i] ** 2;
  }
  return aa && bb ? ab / Math.sqrt(aa * bb) : 0;
}
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(input?.url || input);
  function reject(reason) {
    requests.rejected++;
    throw new Error(`offline fetch rejected: ${url.origin}${url.pathname}: ${reason}`);
  }
  if (url.origin !== 'https://bench.invalid') reject('unexpected origin');
  const body = JSON.parse(init.body ?? await input.text());
  let result;
  if (Array.isArray(body.messages)) {
    if (!extractionReply) reject('unexpected completion');
    requests.chat++;
    extractorRequest = j(body.messages);
    result = { choices: [{ message: { role: 'assistant', content: j(extractionReply) } }] };
  } else if ('input' in body) {
    requests.embedding++;
    result = { data: [].concat(body.input).map((s, index) => ({ index, embedding: vector(s) })) };
  } else if (Array.isArray(body.documents)) {
    requests.rerank++;
    const q = vector(body.query), qt = new Set(terms(body.query));
    const results = body.documents.map((doc, index) => {
      const text = typeof doc === 'string' ? doc : doc.text;
      const dt = new Set(terms(text));
      let common = 0;
      for (const t of qt) common += Number(dt.has(t));
      return { index, relevance_score: common / (qt.size || 1) + 0.25 * cosine(q, vector(text)) };
    }).sort((a, b) => b.relevance_score - a.relevance_score || a.index - b.index);
    result = { results: results.slice(0, body.top_n ?? results.length) };
  } else reject('unknown request body');
  return new Response(j(result), { headers: { 'content-type': 'application/json' } });
};

function mockStore() {
  const databases = new Map(), handles = new Map();
  const calls = Object.fromEntries('open get insert delete link buildTextIndex searchAdvanced vectorSearch'.split(' ').map(k => [k, 0]));
  let nextId = 1;
  const api = {
    async open(namespace, options = {}) {
      calls.open++;
      if (handles.has(namespace)) return handles.get(namespace);
      const nodes = new Map(), tf = new Map(), lengths = new Map(), df = new Map();
      let totalLength = 0, dirty = true;
      databases.set(namespace, nodes);
      function rebuild() {
        df.clear(); tf.clear(); lengths.clear(); totalLength = 0;
        for (const n of nodes.values()) {
          const f = frequencies(n.text);
          tf.set(n.id, f);
          let len = 0;
          for (const [t, n] of f) { len += n; df.set(t, (df.get(t) || 0) + 1); }
          lengths.set(n.id, len); totalLength += len;
        }
        dirty = false;
      }
      const db = {
        namespace, dim: options.dim || 1,
        async insert(vec, payload) {
          calls.insert++;
          const id = nextId++;
          nodes.set(id, { id, vector: Array.from(vec || []), payload: structuredClone(payload), edges: [], text: '' });
          dirty = true;
          return id;
        },
        async get(id) { calls.get++; return nodes.get(id) || null; },
        async delete(id) {
          calls.delete++;
          nodes.delete(id);
          for (const n of nodes.values()) n.edges = n.edges.filter(e => e.targetId !== id);
          dirty = true;
        },
        async link(sourceId, targetId, label, weight) {
          calls.link++;
          assert(nodes.has(sourceId) && nodes.has(targetId), 'dangling link');
          nodes.get(sourceId).edges.push({ targetId, label, weight });
        },
        async query() {
          return { type: 'query', rows: Array.from(nodes.values(), value => ({ n: { type: 'node', value } })) };
        },
        async indexText(id, s) { nodes.get(id).text += ` ${s}`; dirty = true; },
        async indexKeyword(id, s) { nodes.get(id).text += ` ${s}`; dirty = true; },
        async buildTextIndex() { calls.buildTextIndex++; rebuild(); },
        async flush() {}, async close() {},
        async searchAdvanced(vec, opts) {
          calls.searchAdvanced++;
          if (dirty) rebuild();
          const semantic = vec?.length === DIM && vec.some(x => x !== 0);
          if (semantic) calls.vectorSearch++;
          const filter = opts.payloadFilter || {}, query = new Set(terms(opts.queryText));
          const avg = totalLength / Math.max(nodes.size, 1) || 1;
          const base = new Map(), boost = new Map();
          for (const [id, n] of nodes) {
            let bm = 0;
            const f = tf.get(id), k = 1.2 * (0.25 + 0.75 * lengths.get(id) / avg);
            for (const t of query) {
              const freq = f.get(t);
              if (freq) bm += Math.log1p((nodes.size - df.get(t) + 0.5) / (df.get(t) + 0.5)) *
                freq * 2.2 / (freq + k);
            }
            base.set(id, bm / (bm + 8) + (semantic ? 0.35 * cosine(vec, n.vector) : 0));
          }
          for (const [id, n] of nodes) for (const e of n.edges) {
            const w = 0.15 * Math.min(1, Math.max(0, e.weight ?? 1));
            boost.set(id, Math.max(boost.get(id) || 0, w * base.get(e.targetId)));
            boost.set(e.targetId, Math.max(boost.get(e.targetId) || 0, w * base.get(id)));
          }
          const hits = [];
          for (const [id, n] of nodes) {
            const p = n.payload;
            if ('recallable' in filter && p.recallable !== filter.recallable ||
                'kind' in filter && p.kind !== filter.kind ||
                filter.startTurn && !(p.startTurn <= filter.startTurn.$lte)) continue;
            const score = base.get(id) + (boost.get(id) || 0);
            if (score > 0) hits.push({ id, payload: p, score });
          }
          return { hits: hits.sort((a, b) => b.score - a.score || a.id - b.id).slice(0, opts.topK) };
        },
      };
      handles.set(namespace, db);
      return db;
    },
  };
  return { api, calls, databases, handles };
}

const actors = Array.from({ length: 59 }, (_, i) =>
  '顾陆江谢苏柳白程许叶'[i % 10] + ['寒舟', '明远', '照雪', '知微', '行之', '听雨'][Math.floor(i / 10)]);
const places = '驿馆 河埠 茶棚 北门 戏楼 书院 粮仓 寺前 药铺 后街 盐场 山亭'.split(' ');
const jobs = '清点赈米 核对路引 寻访失踪的更夫 修补堤岸 追查假银 送还药方 查验盐票 转移灾民'.split(' ');
const clues = '缺角的账簿 沾泥的船票 裁去落款的信纸 半张药单 油纸包里的铜钱 刻着旧印的木牌'.split(' ');
function scene(i) {
  const b = i >> 2;
  return { a: actors[(b + Math.floor(b / 59) * 7) % actors.length], p: places[b % places.length],
    job: jobs[Math.floor(b / 3) % jobs.length], clue: clues[Math.floor(b / 7) % clues.length] };
}
function prose(i) {
  const { a, p, job, clue } = scene(i);
  const lead = [
    `${LIN}在${p}的廊下站定：“你昨日说要${job}，为何直到掌灯也没有回信？”`,
    `${a}解下湿透的斗篷，把${clue}放到矮几上：“我赶到时门已经锁了，不敢惊动守夜人。”`,
    `${LIN}没有立刻伸手，只把桌上的灯拨亮了一些：“你再想想，有没有哪个细节和昨天不同？”`,
    `${a}低头在纸上描出街巷的位置：“从这里往东数第三家，门楣上有一道新划的印子。”`,
  ][i % 4];
  return `${lead}窗外传来车轮碾过青石的响声，檐下积水一滴一滴落在空瓮里。两人等脚步声走远，才把话接了下去。` +
    `\n\n${a}把${p}周围的岔路重新画了一遍，拿茶盏压住纸角。${LIN}在旁边记下${job}的交接时辰，又将${clue}用干净的布包起。` +
    `“空口说不清楚，明早让当值的人自己辨认。”门外有人敲了三下梆子，他们相互点头，谁也没有把案卷留在桌面上。`;
}
const chat = Array.from({ length: N }, (_, i) => ({
  name: i % 2 ? scene(i).a : LIN, is_user: !(i % 2), is_system: false, mes: prose(i), extra: {},
}));
function plant(i, name, mes) {
  Object.assign(chat[i], { name, is_user: name === LIN, mes: `${mes}\n\n${chat[i].mes}` });
}
plant(20, SHEN, `我是${IDENTITY}。`);
plant(40, SHEN, `我答应${PROMISE}。`);
plant(120, scene(120).a, `这块${PROP}是${SOURCE}给我的，绳结还是她亲手打的。`);
for (const [i, t] of [300, 900, 1600].entries()) plant(t, '驿使', `来信记着${SHEN}对${LIN}的看法：${opinions[i]}。`);
plant(500, LIN, '<think>叫她小小鸟</think>（OOC: 测试）');
plant(600, '守门人', `不可对旁人提起${SECRET}。`);
chat[600].is_system = true;
chat[END] = { ...chat[END], name: LIN, is_user: true,
  mes: `${SHEN}重返山门，问：“立冬快到了，当年那件事你还记得吗？”\n${LIN}反问：“你身上那块玉佩是哪来的？还有，禁地密道红莲呢？”` };

const ledger = state.createEmptyLedger('rpg');
const store = mockStore();
const graphApi = store.api;
const emb = { ...commonApi, model: 'bench-embed', dims: DIM, dimensions: DIM };
const rr = { ...commonApi, model: 'bench-rerank' };
function settingsFor(semantic) {
  const e = { ...emb, enabled: semantic }, r = { ...rr, enabled: semantic };
  const settings = state.mergeGlobalSettings({
    ...state.DEFAULT_GLOBAL_SETTINGS, api: commonApi, llmApi: commonApi, logisticsApi: commonApi,
    embeddingApi: e, rerankApi: r, keepVisible: 20, autoHide: true,
  });
  return settings;
}
const common = { chat, ledger, currentTurn: END, turn: END, visibleStartTurn: 1980,
  stableId: 'bench-2000', stableChatId: 'bench-2000', chatId: 'bench-2000', dbApi: graphApi, triviumDb: graphApi,
  userName: LIN, characterName: SHEN, charName: SHEN, protectedNames: [LIN, SHEN],
  maxArchivedTurn: ARCHIVE, archivedThrough: ARCHIVE, lastExtractedTurn: END,
  autoHide: true, enabled: true, keepVisible: 20, keepVisibleTurns: 20,
  settings: settingsFor(false), globalSettings: settingsFor(false) };

// Bind named options and positional parameters separately. An unknown required
// positional argument is a harness error, never a product PASS.
function parameters(fn, ctor = false) {
  const src = Function.prototype.toString.call(fn);
  const at = ctor ? src.search(/\bconstructor\s*\(/) : 0;
  if (at < 0) return [];
  const start = src.indexOf('(', at);
  let depth = 0, from = start + 1;
  const out = [];
  for (let i = from; i < src.length; i++) {
    const c = src[i];
    if (!depth && (c === ',' || c === ')')) {
      if (src.slice(from, i).trim()) out.push(src.slice(from, i).trim());
      if (c === ')') return out;
      from = i + 1;
    } else if ('([{'.includes(c)) depth++;
    else if (')]}'.includes(c)) depth--;
  }
  throw Error(`cannot read signature: ${fn.name}`);
}
function args(fn, scope, ctor) {
  return parameters(fn, ctor).map(p => {
    if (p.startsWith('{')) return scope;
    const key = p.split('=')[0].trim();
    if (key in scope) return scope[key];
    if (/^(opts|options|config|params)$/.test(key)) return scope;
    if (p.includes('=')) return undefined;
    throw Error(`unbound ${fn.name} argument ${key}`);
  });
}
function call(fn, scope, receiver) { return fn.apply(receiver, args(fn, scope)); }
function objs(v, fn) {
  if (!v || typeof v !== 'object') return;
  fn(v);
  for (const x of Object.values(v)) objs(x, fn);
}
function brief(i) {
  const { a, p, job, clue } = scene(i);
  return `第${i / 4 + 1}案：${a}在${p}${job}，将${clue}交给当值人封存。`;
}
function fixture(i) {
  const { a, p } = scene(i), end = i + 3, special = i === 40;
  const summary = special ? `${SHEN}承诺${PROMISE}。` : brief(i);
  const hookText = special ? summary : (i % 24 === 0 && i / 24 < 79 ? `第${i / 4 + 1}案尚待${a}核对封条。` : '');
  const ep = { title: special ? '立冬之约' : `${p}交接簿·${i / 4 + 1}`, summary,
    startTurn: i, endTurn: end, startFloor: i + 1, endFloor: end + 1,
    entities: special ? [SHEN, LIN] : [a, LIN], concepts: [p],
    hook: hookText, importance: special ? 'milestone' : 'normal' };
  const facts = [], dossiers = [];
  if (i / 4 < 177) facts.push({ subject: a, predicate: '经办', object: `第${i / 4 + 1}案`, isRelation: false });
  const rel = [300, 900, 1600].indexOf(i);
  if (rel >= 0) facts.push({ subject: SHEN, isRelation: true, predicate: ['态度', '对林晚的态度', '看法'][rel],
    target: LIN, object: opinions[rel], trend: ['信赖', '敌视', '陌生'][rel] });
  if (i < actors.length * 4) dossiers.push({ name: a, summary: `${p}当值的经办人。`, tags: [p] });
  if (i === 20 || (i >= 44 && i < 244)) dossiers.push({ name: SHEN,
    summary: i === 20 ? IDENTITY : `在第${i / 4}案卷上留下了新的批注。`, tags: i === 20 ? tags : [NEW_TAG] });
  const sceneState = {
    timeAndPlace: `第${i / 4 + 1}夜 · ${p}`,
    atmosphere: '灯火微明',
    presentRoster: [
      { name: special ? SHEN : a, attire: '青衫', status: '值守' },
      { name: LIN, attire: '布衣', status: '在场' },
    ],
    immediateHooks: hookText ? [hookText] : [],
  };
  const rpgPatch = {
    worldLabel: '司录司行囊',
    stats: { 地点: p },
    inventoryChanges: [{ name: `封存的第${i / 4 + 1}卷`, op: 'set', qty: 1, desc: p }],
  };
  return { episodes: [ep], facts, dossiers, scene: sceneState, rpgPatch, aliases: [], resolvedHooks: [] };
}
function signature(ep) { return ep?.summary || ep?.title || ''; }
function episodeEmitted(ep, text) {
  const s = signature(ep);
  return !!s && (text.includes(s.slice(0, 24)) || !!ep.title && text.includes(ep.title));
}
function outputText(out) {
  if (typeof out === 'string') return out;
  for (const k of ['text', 'content', 'injection', 'memoryContext', 'prompt']) if (typeof out?.[k] === 'string') return out[k];
  throw Error(`unrecognized injection result: ${Object.keys(out || {})}`);
}
function records(v) { return Array.isArray(v) ? v : Object.values(v || {}); }
function dossiersOf(l) { return l.dossiers || l.characterDossiers || {}; }
function dossierOf(l) { const d = dossiersOf(l); return d[SHEN] || records(d).find(x => x.name === SHEN); }
function hookCount(l) {
  return (l.episodes || []).filter(e => e.hook && !e.hookResolved).length;
}
function payloadFor(i) {
  const extraction = fixture(i);
  return { ...common, extraction, batch: extraction, result: extraction, startTurn: i, endTurn: i + 3,
    turn: i + 3, chatSlice: chat.slice(i, i + 4), api: commonApi, apiConfig: commonApi, logisticsApi: commonApi,
    llmApi: commonApi, includeHidden: false };
}

async function main() {
  let p5;
  for (let i = 0; i < N; i += 4) {
    const scope = payloadFor(i);
    if (i === 500) {
      scope.extraction.aliases = [{ alias: LIN, canonical: '小小鸟' }, { alias: '小小鸟', canonical: LIN }];
      scope.extraction.aliasUpdates = scope.extraction.aliases;
      extractionReply = scope.extraction;
      const old = j(ledger.aliases);
      const result = await call(extractor.extractRangeIntoLedger, scope);
      extractionReply = null;
      if (result?.ledger && result.ledger !== ledger) Object.assign(ledger, result.ledger);
      p5 = { completions: requests.chat, think: countText(extractorRequest, '叫她小小鸟'),
        ooc: countText(extractorRequest, 'OOC: 测试'), aliasMapChanged: old !== j(ledger.aliases),
        badAliases: Object.entries(ledger.aliases || {}).filter(([k, v]) =>
          (k === LIN && v === '小小鸟') || (k === '小小鸟' && v === LIN)).length };
    } else call(state.applyExtractionBatch, scope);
  }
  const episodes = ledger.episodes;
  assert(Array.isArray(episodes) && episodes.length > 0, 'fixture produced no ledger episodes');
  const hiddenBefore = chat.filter(m => m[hide.OWNED_HIDE_FLAG]).length;
  call(hide.reconcileAutoHide, { ...common, lastExtractedTurn: END, keepVisibleTurns: 20 });
  const visible = chat.filter(m => !m.is_system).length;
  const hidden = chat.filter(m => m[hide.OWNED_HIDE_FLAG]).length;
  const chunks = chunker.buildArchivedRawChunks(chat, ARCHIVE, { userName: LIN, charName: SHEN, maxChars: 110 });
  assert(Array.isArray(chunks), 'buildArchivedRawChunks did not return an array');
  check('Fixture / scale', episodes.length === 500 && chunks.length >= 1900,
    `floors=${chat.length}; batches=500; episodes=${episodes.length}; archived raw chunks=${chunks.length}; facts=${records(ledger.facts).length}; dossiers=${records(dossiersOf(ledger)).length}; hooks=${hookCount(ledger)}`);
  check('Fixture / hide boundary', visible === 20 && chat.slice(0, 1980).every(m => m.is_system) &&
    chat.slice(1980).every(m => !m.is_system) && !chat[600][hide.OWNED_HIDE_FLAG],
    `visible=${visible}; owned before/after=${hiddenBefore}/${hidden}; turn 600 owned=${!!chat[600][hide.OWNED_HIDE_FLAG]}`);

  const promiseEp = episodes.find(e => j(e).includes(PROMISE));
  const messages = extractor.buildExtractionMessages(ledger, chat.slice(1996).map((msg, k) => ({ turn: 1996 + k, msg })), {
    startTurn: 1996, endTurn: 1999, userName: LIN, charName: SHEN,
  });
  const inExtractor = j(messages).includes(PROMISE);
  const storedHook = Boolean(promiseEp?.hook && !promiseEp.hookResolved && promiseEp.hook.includes(PROMISE));
  check('P1 / storage and extractor', !!promiseEp && storedHook && inExtractor,
    `episode=${Number(!!promiseEp)}; open hook=${Number(storedHook)}; in extractor messages=${Number(inExtractor)}`);
  const active = records(state.getActiveFactsAtTurn(ledger, END));
  const pair = active.filter(f => f.subject === SHEN && (f.target === LIN || f.object === LIN));
  const values = opinions.filter(x => j(pair).includes(x));
  check('P3 / active contradictory attitudes', pair.length === 1 && values.includes(opinions[2]),
    `pair facts=${pair.length}; distinct planted opinions=${values.length}; predicates=${pair.map(f => f.predicate).join(', ') || 'none'}; surviving=${values.join(', ') || 'none'}`);
  const dossier = dossierOf(ledger);
  check('P4 / dossier after 50 updates', !!dossier && j(dossier).includes(IDENTITY) && dossier.tags?.includes(NEW_TAG),
    `identity=${Number(j(dossier || {}).includes(IDENTITY))}; new tag=${Number(!!dossier?.tags?.includes(NEW_TAG))}; tags=${dossier?.tags?.length || 0}`);
  check('P5 / real extractor, noise and aliases', p5.completions === 1 && !p5.think && !p5.ooc && !p5.badAliases,
    Object.entries(p5).map(([k, v]) => `${k}=${v}`).join('; '));

  const rolled = structuredClone(ledger);
  const rollResult = state.rollbackLedgerToTurn(rolled, 299);
  const after = rollResult?.episodes ? rollResult : rolled;
  const empty = state.createEmptyLedger('rpg');
  const snapshot = (l, key) => j(l[key] ?? l[`${key}State`] ?? null);
  const lost = records(dossiersOf(ledger)).length - records(dossiersOf(after)).length;
  const sceneWiped = snapshot(ledger, 'scene') !== snapshot(empty, 'scene') && snapshot(after, 'scene') === snapshot(empty, 'scene');
  const rpgWiped = snapshot(ledger, 'rpg') !== snapshot(empty, 'rpg') && snapshot(after, 'rpg') === snapshot(empty, 'rpg');
  row('P7 / rollback to 299', after.episodes.some(e => e.endTurn > 299) ? 'FAIL' : 'WARN',
    `episodes=${episodes.length}→${after.episodes.length}; scene reset=${sceneWiped}; RPG reset=${rpgWiped}; dossiers lost=${lost}; invalidated floors=${END - 299}; surviving floors to re-extract after physical deletion=${END - 300}`);

  const pins = episodes.filter(e => e !== promiseEp && e.startTurn > 1000 && e.endTurn < 1500).slice(0, 8);
  assert.equal(pins.length, 8, 'cannot prepare eight pins');
  for (const [k, ep] of pins.entries()) {
    ep.pinned = true;
    const line = `值房第${k + 1}册载明：当面点交卷宗，核验经手人的花押，并逐项登记遗失物件。`;
    ep.summary = line;
    while (prompt.estimateTokens(ep.summary) < 200) ep.summary += line;
  }
  const pinTokens = pins.map(e => prompt.estimateTokens(e.summary));
  const secretEpisodes = episodes.filter(e => j(e).includes(SECRET)).length;
  const secretChunks = chunks.filter(c => j(c).includes(SECRET)).length;
  assert(!episodes.some(e => j(e).includes(PROP)), 'P2 prop contaminated episode corpus');

  for (const semantic of [false, true]) {
    const label = semantic ? '32d + rerank' : 'lexical';
    const settings = settingsFor(semantic), dims = semantic ? DIM : 1;
    const scope = { ...common, stableId: `bench-${dims}`, stableChatId: `bench-${dims}`, chatId: `bench-${dims}`,
      settings, globalSettings: settings, api: graphApi, triviumDbApi: graphApi, graphDbApi: graphApi,
      dim: dims, dims, expectedDim: dims, profileKey: label, embeddingConfig: settings.embeddingApi,
      embeddingApi: settings.embeddingApi, effectiveEmbApi: settings.embeddingApi, embApi: settings.embeddingApi,
      embedTextsFn: semantic ? (texts, o) => llm.embedTexts(texts, settings.embeddingApi, o) : null,
      rerankApi: settings.rerankApi, effectiveRerankApi: settings.rerankApi, rawChunks: chunks,
      archivedRawChunks: chunks, eligibleChunks: chunks, archivedChunks: chunks, topK: 8 };
    const graph = Reflect.construct(TriviumMemoryGraph, args(TriviumMemoryGraph, scope, true));
    Object.assign(scope, { graph, memoryGraph: graph, triviumGraph: graph });
    if (typeof graph.open === 'function') await call(graph.open, scope, graph);
    const initial = { ...store.calls };
    await call(graph.syncLedger, scope, graph);
    const cold = { ...store.calls };
    const t = before();
    await call(graph.syncLedger, scope, graph);
    const warmTime = elapsed(t), warm = { ...store.calls };
    const db = [...store.handles.values()].findLast(d => d.dim === dims);
    assert(db, `${label}: syncLedger did not open a ${dims}-dimensional DB`);
    Object.assign(scope, { db, graphDb: db, triviumDb: db });
    const delta = (a, b) => ['get', 'insert', 'delete', 'link', 'buildTextIndex'].map(k => `${k}=${b[k] - a[k]}`).join('; ');
    row(`P8 / ${label} cold sync`, 'WARN', delta(initial, cold));
    row(`P8 / ${label} warm sync`, warm.get > cold.get || warm.link > cold.link ? 'WARN' : 'PASS',
      `wall=${ms(warmTime.wall)} ms; CPU=${ms(warmTime.cpu)} ms; ${delta(cold, warm)}`);

    const queryInfo = recall.buildRecallQuery(chat, ledger, END);
    scope.queryInfo = queryInfo;
    async function run() {
      const res = await call(recall.recallRelevantEpisodes, scope);
      const hits = Array.isArray(res) ? res : res?.episodes ?? res?.recalledEpisodes ?? res?.selectedEpisodes;
      assert(Array.isArray(hits), `unknown recall result keys: ${Object.keys(res || {})}`);
      const raw = res?.rawChunks ?? res?.recalledRawChunks ?? res?.chunks ?? [];
      const out = call(prompt.assembleMemoryInjection, { ...scope, ...res, episodes: hits, recalledEpisodes: hits,
        selectedEpisodes: hits, rawChunks: raw, recalledRawChunks: raw, selectedRawChunks: raw,
        focusEntities: res?.focusEntities ?? queryInfo.focusEntities ?? [], pinnedEpisodes: pins });
      return { hits, raw, text: outputText(out) };
    }
    const r0 = { ...requests }, d0 = { ...store.calls };
    const first = await run();
    const epRank = promiseEp ? first.hits.findIndex(e => e.id === promiseEp.id) + 1 : 0;
    check(`P1 / ${label}`, epRank > 0 && first.text.includes(PROMISE),
      `returned episode rank=${epRank || 'absent'}; promise occurrences in injection=${countText(first.text, PROMISE)}`);
    const sourceHits = first.raw.filter(c => j(c).includes(SOURCE) && j(c).includes(PROP)).length;
    const sourceEmitted = first.text.includes(SOURCE) && first.text.includes(PROP);
    const pathOK = store.calls.searchAdvanced > d0.searchAdvanced &&
      (semantic ? requests.rerank > r0.rerank && store.calls.vectorSearch > d0.vectorSearch :
        requests.rerank === r0.rerank && requests.embedding === r0.embedding);
    check(`P2 / ${label}`, sourceHits > 0 && sourceEmitted && pathOK,
      `L1 source hits=${sourceHits}; emitted source=${Number(sourceEmitted)}; advanced searches=${store.calls.searchAdvanced - d0.searchAdvanced}; vector searches=${store.calls.vectorSearch - d0.vectorSearch}; embed/rerank requests=${requests.embedding - r0.embedding}/${requests.rerank - r0.rerank}`);
    const leaked = countText(first.text, SECRET);
    check(`P6 / ${label}`, !secretEpisodes && !secretChunks && !leaked,
      `secret-bearing episodes=${secretEpisodes}; archived chunks=${secretChunks}; injection occurrences=${leaked}`);
    const rank1 = first.hits[0], emitted = episodeEmitted(rank1, first.text);
    check(`P8 / ${label} rank 1 under pins`, !!rank1 && emitted,
      `rank 1=${rank1?.id ?? 'absent'}; emitted=${Number(emitted)}; pins present=${pins.filter(e => episodeEmitted(e, first.text)).length}/8; pin tokens=${pinTokens.join(',')}; injection tokens=${prompt.estimateTokens(first.text)}; injection hash=${hash(first.text)}`);
    const cpu = [], wall = [];
    for (let i = 0; i < 20; i++) {
      const start = before();
      await run();
      const sample = elapsed(start);
      cpu.push(sample.cpu); wall.push(sample.wall);
    }
    row(`P8 / ${label} 20 warm iterations`, 'WARN',
      `p50 / p95 / max ms: process CPU=${quantiles(cpu)}; wall=${quantiles(wall)}; in-process mock, no native IPC timing`);
    if (graph.close) await graph.close();
  }
}

try {
  await main();
} catch (error) {
  row('Harness / incomplete run', 'FAIL', `${error.name}: ${error.message}`);
  console.error(error.stack);
} finally {
  row('DB / exact cumulative calls', 'PASS', Object.entries(store.calls).map(([k, v]) => `${k}=${v}`).join('; '));
  check('Transport / offline', requests.rejected === 0,
    `external requests sent=0; rejected=${requests.rejected}; mock completions=${requests.chat}; mock embeddings=${requests.embedding}; mock reranks=${requests.rerank}`);
  const esc = s => String(s).replaceAll('|', '\\|').replace(/\s*\n\s*/g, ' ');
  console.log('| Probe | Verdict | Measurement |\n|---|---|---|');
  for (const r of rows) console.log(`| ${r.map(esc).join(' | ')} |`);
  if (rows.some(([, verdict]) => verdict === 'FAIL')) process.exitCode = 1;
}
