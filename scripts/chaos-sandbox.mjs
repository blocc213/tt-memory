// Offline integration audit. No imports of test doubles, subprocesses, files or network transports.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual as equal } from 'node:util';
import { controller as entry } from '../index.js';
import { applyExtractionBatch, createEmptyLedger } from '../src/core/state.js';

const scope = new AsyncLocalStorage();
const device = () => scope.getStore();
let queuedYields = 0;
const tick = () => new Promise(resolve => { queuedYields++; setImmediate(() => { queuedYields--; resolve(); }); });
const clone = structuredClone;
const json = JSON.stringify;
const out = s => process.stdout.write(s + '\n');
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const unexpected = [];
process.on('unhandledRejection', e => unexpected.push(String(e?.stack || e)));
process.on('uncaughtException', e => { unexpected.push(String(e.stack)); process.exitCode = 2; });
console.warn = (...args) => device()?.warnings.push(args.join(' '));
console.error = (...args) => unexpected.push(args.join(' '));
for (const key of ['window', 'document', 'SillyTavern']) Object.defineProperty(globalThis, key, { get: () => device()?.[key] });
const nativeNow = Date.now;
Date.now = () => device()?.world.now ?? nativeNow();
// Advance time only after all runnable microtasks / host responses have settled.
globalThis.setTimeout = (fn, ms, ...args) => {
  const d = device(); assert.ok(d, 'timer outside device');
  const t = { d, at: d.world.now + Number(ms), fn: () => fn(...args) }; d.world.timers.add(t); return t;
};
globalThis.clearTimeout = t => t?.d?.world.timers.delete(t);
async function drive(promise, world, limit = 300000) {
  let done = false, value, error;
  Promise.resolve(promise).then(v => { value = v; done = true; }, e => { error = e; done = true; });
  const end = world.now + limit;
  for (let i = 0; i < 512; i++) {
    await new Promise(resolve => setImmediate(resolve));
    if (done) { if (error) throw error; return value; }
    if (queuedYields) continue;
    const next = [...world.timers].sort((a, b) => a.at - b.at)[0];
    if (!next || next.at > end) { if (i < 4) continue; throw new Error(`WATCHDOG pending; timers=${world.timers.size}`); }
    world.timers.delete(next); world.now = next.at; scope.run(next.d, next.fn);
  }
  throw new Error('WATCHDOG >512 timer transitions');
}

// Only the selector / form / focus semantics exercised here. No invented nodes for missing selectors.
const decode = s => s.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&quot;', '"').replaceAll('&amp;', '&');
class Element {
  constructor(tag) { this.tagName = tag.toUpperCase(); this.children = []; this.attrs = {}; this.dataset = {}; this.style = {}; this.events = {}; this.value = ''; this.checked = false; this.textContent = ''; this.className = ''; }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
    if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-(\w)/g, (_, ch) => ch.toUpperCase())] = v;
    if (k === 'class') this.className = v;
    if (['value', 'id'].includes(k)) this[k] = v;
    if (['checked', 'disabled', 'open'].includes(k)) this[k] = true;
  }
  getAttribute(k) { return this.attrs[k] ?? null; }
  get classList() { const el = this; return { contains: k => el.className.split(/\s+/).includes(k), toggle(k, on) { const a = new Set(el.className.split(/\s+/)); if (on) a.add(k); else a.delete(k); el.className = [...a].join(' '); } }; }
  appendChild(n) { n.parentElement = this; this.children.push(n); return n; }
  append(...nodes) { nodes.forEach(n => this.appendChild(n)); }
  contains(n) { for (; n; n = n.parentElement) if (n === this) return true; return false; }
  matches(s) {
    const [key, attr, val] = s.match(/\[([\w-]+)(?:="([^"]+)")?\]/) || [];
    if (key && (!(attr in this.attrs) || (val && this.attrs[attr] !== val))) return false;
    s = s.replace(key || '\0', '');
    if (!s) return true;
    if (s.startsWith('#')) return this.id === s.slice(1);
    if (s.startsWith('.')) return s.slice(1).split('.').every(k => this.classList.contains(k));
    return this.tagName === s.toUpperCase();
  }
  querySelectorAll(selector) {
    const [s, ...rest] = selector.split(' '); const result = [];
    const walk = node => { for (const ch of node.children) { if (ch.matches(s)) { if (rest.length) result.push(...ch.querySelectorAll(rest.join(' '))); else result.push(ch); } walk(ch); } }; walk(this); return result;
  }
  querySelector(s) { return this.querySelectorAll(s)[0] || null; }
  addEventListener(k, f) { (this.events[k] ||= []).push(f); }
  removeEventListener(k, f) { this.events[k] = this.events[k]?.filter(x => x !== f); }
  async fire(type) { for (let n = this; n; n = n.parentElement) for (const f of n.events[type] || []) await f({ type, target: this, currentTarget: n, stopPropagation() {} }); }
  focus() { const prev = document.activeElement; if (prev === this) return; document.activeElement = this; if (prev) void prev.fire('focusout'); }
  set innerHTML(html) {
    for (const ch of this.children) ch.parentElement = null;
    this.children = []; const stack = [this];
    for (const [tok] of html.matchAll(/<!--[\s\S]*?-->|<\/?[\w-]+(?:[^>"']|"[^"]*"|'[^']*')*>|[^<]+/g)) {
      const top = stack.at(-1);
      if (tok.startsWith('<!--')) continue;
      if (tok.startsWith('</')) { if (top.tagName === tok.slice(2, -1).toUpperCase()) stack.pop(); continue; }
      if (!tok.startsWith('<')) { const text = decode(tok); top.textContent += text; if (top.tagName === 'TEXTAREA') top.value += text; continue; }
      const tag = tok.match(/^<([\w-]+)/)[1]; const n = top.appendChild(new Element(tag));
      for (const [, k, v] of tok.slice(tag.length + 1, -1).matchAll(/([^\s=/<>]+)(?:="([^"]*)")?/g)) n.setAttribute(k, decode(v ?? ''));
      if (tag === 'option' && ('selected' in n.attrs || top.children.length === 1)) top.value = n.value;
      if (!['input','br','hr','img'].includes(tag) && !tok.endsWith('/>')) stack.push(n);
    }
  }
}
function dom() {
  const doc = new Element('document'); doc.body = doc.appendChild(new Element('body')); doc.activeElement = doc.body;
  doc.createElement = t => new Element(t); doc.createElementNS = (_, t) => new Element(t); doc.getElementById = id => doc.querySelector('#' + id);
  const menu = doc.body.appendChild(new Element('div')); menu.id = 'extensionsMenu'; return doc;
}
function dbMock(namespace, dim) {
  const nodes = new Map(); let seq = 0;
  return { namespace, dim, nodes, denyDelete: false, builds: 0, flushes: 0,
    async insert(vector, payload) { assert.equal(vector.length, dim); const id = ++seq; nodes.set(id, { id, payload: clone(payload), vector: [...vector], edges: [], text: '', keywords: [] }); return id; },
    async get(id) { return nodes.get(id) || null; },
    async query(q) { assert.equal(q, 'MATCH (n) RETURN n'); return { type: 'query', rows: [...nodes.values()].map(value => ({ n: { type: 'node', value } })) }; },
    async delete(id) { if (this.denyDelete) throw Error('disk: deny DB deletion'); nodes.delete(id); for (const n of nodes.values()) n.edges = n.edges.filter(e => e.to !== id); },
    async link(id, to, label) { assert.ok(nodes.has(to)); const edges = nodes.get(id).edges; if (!edges.some(e => e.to === to && e.label === label)) edges.push({ to, label }); },
    async indexText(id, text) { nodes.get(id).text = text; }, async indexKeyword(id, k) { nodes.get(id).keywords.push(k); },
    async buildTextIndex() { this.builds++; }, async flush() { this.flushes++; },
    async searchAdvanced(_, { queryText, payloadFilter: f, topK }) { return { hits: [...nodes.values()].filter(n => n.payload.kind === f.kind && n.payload.startTurn <= f.startTurn.$lte && n.payload.recallable).sort((a,b) => Number(queryText.includes(b.text)) - Number(queryText.includes(a.text))).slice(0, topK) }; },
  };
}
const msgs = (id, n) => Array.from({ length: n }, (_, i) => msg(id, i));
function msg(id, i) { return { is_user: i % 2 === 0, name: i % 2 ? '阿青' : '行者', mes: `行者在渡口找到 SRC_${id}_${i}~，交给阿青保管。`, is_system: false }; }
const token = m => m?.mes.match(/SRC_\w+~/)?.[0];
function record(marker, floor) {
  return { scene: { timeAndPlace: 'scene:' + marker, presentRoster: [{ name: '阿青' }] }, rpgPatch: { stats: { 印记: 'rpg:' + marker } },
    facts: [{ subject: '阿青', target: '行者', predicate: '约定', object: 'fact:' + marker, isRelation: true }],
    episodes: [{ title: '渡口的约定', entities: ['阿青'], summary: 'ep:' + marker, hook: 'hook:' + marker, startFloor: floor, endFloor: floor, startTurn: floor - 1, endTurn: floor - 1 }] };
}
const api = { baseUrl: 'https://sandbox.invalid/v1', apiKey: 'offline', useTtProxy: false };
const gem = { ...api, format: 'gemini', model: 'gemini-embedding-2', dims: 3, enabled: true };
globalThis.fetch = async (url, init) => {
  const d = device(); const body = JSON.parse(init.body); const at = d.world.now;
  if (!String(url).startsWith(api.baseUrl + '/')) throw Error('HARNESS: unconfigured offline route ' + url);
  const chat = url.endsWith('/chat/completions'); const vec = url.endsWith(':batchEmbedContents');
  assert.ok(chat || vec, `unconfigured offline endpoint ${url}`);
  const text = chat ? body.messages.at(-1).content : body.requests.map(r => r.content.parts[0].text);
  const req = { chat, text, at, sid: d.ctx.chatId, hidden: d.ctx.chat.filter(m => m?.is_system && !m.tt_memory_hidden).map(token).filter(Boolean) }; d.calls.push(req);
  if (d.onRequest) await d.onRequest(req);
  const fault = chat ? d.faults.shift() : null;
  if (fault === 'timeout') return new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }));
  const primary = chat && text.match(/<新增对话楼层 #[^>]*>\n([\s\S]*?)\n<\/新增对话楼层>/)?.[1];
  const match = primary && primary.match(/\[#(\d+)[^\]]*\]\n[^\n]*?(SRC_\w+~)/);
  const payload = fault ? { error: { message: 'injected service failure' } } : chat ? { choices: [{ message: { content: json(match ? record(match[2], +match[1]) : { episodes: [] }) } }] } : { embeddings: text.map(() => ({ values: [1,2,3] })) };
  return new Response(json(payload), { status: fault || 200, headers: fault === 429 ? { 'Retry-After': '60' } : {} });
};
function newWorld() { return { disk: new Map(), timers: new Set(), now: 1800000000000, settings: { autoHide: false, autoDetectMode: false, defaultMode: 'rpg', keepVisibleTurns: 2, logisticsApi: { ...api, model: 'extract' }, embeddingApi: { ...gem, enabled: false } } }; }
async function make(world = newWorld(), n = 6, controller = new entry.constructor()) {
  const d = { world, c: controller, document: dom(), calls: [], writes: [], warnings: [], faults: [], dbs: new Map(), chats: { A: msgs('A', n), B: msgs('B', n) }, seq: n, prompts: [], failPut: 0 };
  const events = new Map(); const types = ['CHAT_CHANGED','MESSAGE_RECEIVED','MESSAGE_EDITED','MESSAGE_SWIPED','MESSAGE_DELETED'];
  d.ctx = { name1: '行者', name2: '阿青', chatId: 'A', get chat() { return d.chats[this.chatId]; }, eventTypes: Object.fromEntries(types.map(k => [k,k])), eventSource: { on(k, fn) { events.set(k, fn); } }, setExtensionPrompt(_, text) { d.prompts.push(text); }, async saveChat() { d.chatSaved = clone(this.chat); } };
  d.emit = (k, ...args) => events.get(k)(...args);
  d.SillyTavern = { getContext: () => d.ctx };
  d.window = { confirm: () => true, __TAURITAVERN__: { api: { extension: { store: { async tryGetJson() { return { found: true, value: clone(world.settings) }; }, async setJson({value}) { world.settings = clone(value); } } },
    chat: { current: { ref: () => d.ctx.chatId }, open: sid => ({ stableId: () => sid, store: {
      listKeys: () => world.disk.has(sid) ? ['ledger'] : [], getJson: () => clone(world.disk.get(sid)),
      async setJson({ value }) { if (d.failPut) { d.failPut--; throw Error('disk: quota exceeded'); } d.writes.push([sid, Buffer.byteLength(json(value))]); world.disk.set(sid, clone(value)); },
    } }) }, db: { async open(ns, opts) { if (!d.dbs.has(ns)) d.dbs.set(ns, dbMock(ns, opts.dim)); return d.dbs.get(ns); } },
  } } }; d.run = fn => scope.run(d, fn); await d.run(() => controller.init()); return d;
}
const disk = d => d.world.disk.get(d.ctx.chatId);
const batch = (d, start, end, opts) => d.c.runExtractionStep(d.c.stableId, start, end, opts);
const gen = (d, type = 'normal') => d.c.onGenerateIntercept(null, 4096, null, type);
const tab = (d, name) => d.c.ui.open(name);
const el = (d, s) => { const n = d.c.ui.overlay?.querySelector(s); assert.ok(n, 'missing UI control ' + s); return n; };
const click = (d, s) => { const n = el(d,s); assert.ok(n.events.click?.length && !n.disabled, 'inactive control ' + s); return n.fire('click'); };
const vecs = d => d.calls.filter(r => !r.chat).flatMap(r => r.text);
const parts = (d, kind) => [...d.c.db.nodes.values()].filter(n => n.payload.kind === kind);
async function queues(d) { for (let i=0; i<32; i++) { const c=d.c, q=c.extractQueue, g=c.graphQueue; await Promise.all([q,g]); await tick(); if (q===c.extractQueue && g===c.graphQueue && !c.autoExtractRunning && !c.rescanning) return; } throw Error('WATCHDOG queues did not drain'); }
async function change(d, sid) { d.ctx.chatId = sid; d.emit('CHAT_CHANGED'); await tick(); await queues(d); assert.equal(d.c.stableId,sid); }
async function vector(d, on=true) { await d.c.updateSettings({ ...d.c.settings, embeddingApi: { ...gem, enabled: on } }, { awaitGraphSync: true }); assert.ok(d.c.db, d.c.syncHealth.message); }
// Legacy canonical fixture only. All actions under test go through initialized index.js controllers.
async function archive(d, count=d.ctx.chat.length, stride=1) {
  const l = createEmptyLedger('rpg');
  for (let i=0;i<count;i+=stride) { const end=Math.min(count-1,i+stride-1); const m=d.ctx.chat[i]; applyExtractionBatch(l, record(token(m), i+1), {startTurn:i,endTurn:end}); for (let t=i;t<=end;t++) l.turnHashes[t]=d.c.computeTurnContentHash(d.ctx.chat[t]); }
  await d.c.importLedgerBackup(json({ schema:'tt-memory-backup-v1', stableId:d.ctx.chatId, ledger:l })); assert.equal(disk(d).lastExtractedTurn,count-1); assert.ok(d.c.db,d.c.syncHealth.message);
}
async function uiEp(d, op, text='manual-note') {
  tab(d,'episodes'); if (op==='del') return click(d,'[data-del-ep]');
  await click(d,op==='add'?'#ttm-ep-new':'[data-edit-ep]'); el(d,'#ttm-ed-sum').value=text; await click(d,'[data-save-ep]');
}
const A=[]; const add=(name,fn)=>A.push([name,fn]);
const issues=new Map(), seeds={}, results={A:0,B:0,failedA:0,failedB:0,steps:0,errors:0};
let active;
function check(id, ok, evidence) {
  if (ok) return;
  active.failed=true; if (!issues.has(id)) issues.set(id,{n:0,first:active.name}); issues.get(id).n++;
  if (!active.hits.has(id)) { active.hits.set(id,evidence); if (active.group==='B' && !seeds[id]) seeds[id]=[active.name,active.step,evidence]; }
}
const progress=(d,label)=>check('01', d.c.ledger.lastExtractedTurn===d.ctx.chat.length-1,`${label}; llm=${d.calls.filter(x=>x.chat).length}, watermark=${d.c.ledger.lastExtractedTurn}, disk=${disk(d).lastExtractedTurn}`);
const attempt=async p=>{try{return {v:await p};}catch(e){return {err:e.message};}};
const failWith = async (p, re) => { const r=await attempt(p); assert.match(r.err || '',re); return r.err; };
const rescan=(d,s,e,more={})=>d.c.rescanTurnRange({startFloor:s,endFloor:e,batchSize:2,includeHidden:false,...more});
add('auto-received',async d=>{d.emit('MESSAGE_RECEIVED'); await queues(d); progress(d,'auto');});
add('manual-button',async d=>{tab(d,'episodes'); await click(d,'#ttm-hdr-extract'); progress(d,d.c.ui.statusMessage);});
add('legacy-backfill',async d=>{const r=await attempt(d.c.runLegacyBackfill({batchSize:2,includeHidden:false})); progress(d,r.err||'ok');});
add('only-hidden-checkpoint',async d=>{d.ctx.chat.forEach(m=>m.is_system=true); await attempt(d.c.manualExtractNow()); assert.equal(d.calls.length,0); progress(d,'all skipped');});
add('null-floor-rejected',async d=>{d.ctx.chat[2]=null; await failWith(d.c.manualExtractNow(),/未加载/); assert.equal(d.calls.length,0); assert.equal(disk(d).lastExtractedTurn,-1);});
for(const f of [401,500,'timeout',429]) add('http-'+f,async d=>{d.faults=[f,f]; const before=clone(d.c.ledger); await failWith(d.c.manualExtractNow(),f==='timeout'?/超时/:new RegExp(String(f))); assert.deepEqual(d.c.ledger,before); assert.equal(d.calls.length,f===401?1:2); if(f===429){const gap=d.calls[1].at-d.calls[0].at; check('02',gap>=60000,`Retry-After=60s, gap=${gap}ms`);} });
add('mid-repair-replaces',async d=>{await archive(d); const old=d.c.ledger.episodes[1].id; const r=await rescan(d,2,2); assert.equal(r.totalEpisodes,1); assert.equal(d.c.ledger.lastExtractedTurn,5); assert.ok(!d.c.ledger.episodes.some(e=>e.id===old));});
add('tail-api-failure-atomic',async d=>{await archive(d); const old=clone(d.c.ledger.episodes); d.faults=[401]; await failWith(rescan(d,5,6),/401/); assert.deepEqual(d.c.ledger.episodes,old); assert.deepEqual(disk(d).episodes,old);});
add('tail-replay-valid-reply',async d=>{await archive(d); const r=await attempt(rescan(d,5,6)); check('03',equal(d.c.ledger.episodes,disk(d).episodes),`error=${r.err}, live=${d.c.ledger.lastExtractedTurn}, disk=${disk(d).lastExtractedTurn}`);});
add('tail-failure-reembeds',async d=>{await archive(d); await vector(d); const was=vecs(d); d.faults=[401]; await failWith(rescan(d,5,6),/401/); const bill=vecs(d).slice(was.length);check('04',!bill.length,`failed before first commit; re-embed=${bill.length}, identicalToInitial=${equal(bill,was)}`);});
add('older-edit-then-generate',async d=>{await archive(d); d.ctx.chat[1].mes+='编辑'; await d.c.onMessageEdited(1); const a=d.c.ledger.lastExtractedTurn; await gen(d); check('05',d.c.ledger.lastExtractedTurn===a,`edit wm=${a}, generation wm=${d.c.ledger.lastExtractedTurn}, ep=${d.c.ledger.episodes.length}`);});
add('tail-edit-rollback',async d=>{await archive(d); d.ctx.chat[5].mes+='改'; await d.c.onMessageEdited(5); assert.equal(disk(d).lastExtractedTurn,4); assert.ok(!('5' in d.c.ledger.turnHashes));});
add('middle-delete-hash',async d=>{await archive(d); d.ctx.chat.splice(2,1); await d.c.reconcileTimelineBounds(); assert.equal(disk(d).lastExtractedTurn,1);});
add('loading-empty-then-ready',async d=>{await archive(d);const loaded=d.ctx.chat;d.chats.A=[];await change(d,'A');d.chats.A=loaded;await change(d,'A');check('06',disk(d).episodes.length===6,`restored chat=${loaded.length}, persisted ep=${disk(d).episodes.length}, wm=${disk(d).lastExtractedTurn}`);});
add('unloaded-null-placeholders',async d=>{await archive(d); d.chats.A=Array(6).fill(null); await change(d,'A'); assert.equal(disk(d).episodes.length,6);assert.equal(parts(d,'raw_chunk').length,6);});
add('stale-device-warm-sync',async d=>{await archive(d); const peer=await make(d.world); await uiEp(d,'add','device-A-note'); assert.ok(disk(d).episodes.some(ep=>ep.summary==='device-A-note')); await peer.run(()=>peer.c.syncGraphQuietly()); check('07',disk(d).episodes.some(ep=>ep.summary==='device-A-note'),`A persisted=7, after B sync=${disk(d).episodes.length}`);});
add('inflight-edit-and-stale-reply',async d=>{const wait=deferred();d.onRequest=()=>wait.promise; const job=batch(d,0,5);await tick();assert.equal(d.calls.length,1);await uiEp(d,'add','saved-concurrently');d.ctx.chat[0].mes+='changed';wait.resolve();assert.ok((await job).abortedStale);check('08',equal(d.c.ledger.episodes,disk(d).episodes),`saved while in flight; live ep=${d.c.ledger.episodes.length}, disk ep=${disk(d).episodes.length}`);});
add('hide-before-extraction',async d=>{d.ctx.chat[2].is_system=true;await attempt(d.c.manualExtractNow()); assert.ok(d.calls.length);assert.ok(!d.calls.some(r=>json(r.text).includes(token(d.ctx.chat[2]))));});
for(const section of ['rawChunks','episodes','relations','scene','rpg']) add('posthide-'+section, async d=>{
  // Source floor #1; #2 is neutral within the same two-floor archival transaction.
  await archive(d,2,2);const secret=token(d.ctx.chat[0]);const prev=await d.c.previewRecallNow(); d.ctx.chat[0].is_system=true;const after=await d.c.previewRecallNow();
  if(section==='rawChunks'){assert.ok(parts(d,'raw_chunk').some(n=>n.payload.text.includes(secret))); await d.c.syncGraphQuietly();assert.ok(!parts(d,'raw_chunk').some(n=>n.payload.text.includes(secret)));}
  else assert.ok(prev.sections[section]?.includes(secret),`missing positive control ${section}`);
  check(section==='relations'?'09':'10',!after.sections[section]?.includes(secret),`hidden=#1; ${section}: ${(after.sections[section]||'').split('\n').find(line=>line.includes(secret))}`);
});
add('hidden-backfill-off',async d=>{await archive(d);d.ctx.chat[1].is_system=true;const before=d.calls.length;await failWith(rescan(d,2,2),/没有可提炼/);assert.equal(d.calls.length,before);assert.ok(!d.ctx.chat[1].tt_memory_hidden);});
add('hidden-backfill-opt-in',async d=>{await archive(d);d.ctx.chat[1].is_system=true;await rescan(d,2,2,{includeHidden:true});assert.ok(d.ctx.chat[1].tt_memory_adopted);assert.ok(d.calls.at(-1).text.includes(token(d.ctx.chat[1])));});
add('hidden-repair-reference',async d=>{await archive(d,4);d.ctx.chat[0].is_system=true;await rescan(d,3,3);const req=d.calls.at(-1).text;check('11',!req.includes(token(d.ctx.chat[0])),`opt-out; hidden hook in LLM reference=${req.includes('hook:'+token(d.ctx.chat[0]))}`);});
add('posthide-enable-embedding',async d=>{await archive(d);d.ctx.chat[0].is_system=true;await vector(d);const leak=vecs(d).filter(t=>t.includes(token(d.ctx.chat[0])));check('12',leak.length===0,`post-hide outgoing inputs=${json(leak)}`);});
for(const [name,text] of [['details','<details>PRIVATE</details>'],['reasoning','<reasoning>PRIVATE</reasoning>'],['ooc','（OOC: PRIVATE）'],['think','<think>PRIVATE</think>']]) add('noise-'+name,async d=>{d.ctx.chat[0].mes+=' '+text;await attempt(d.c.manualExtractNow());assert.ok(!d.calls[0].text.includes('PRIVATE'));await archive(d);await vector(d);const l1=parts(d,'raw_chunk').some(n=>n.payload.text.includes('PRIVATE')), billed=vecs(d).some(s=>s.includes('PRIVATE'));check('13',!l1&&!billed,`LLM=false, raw_chunk=${l1}, embed=${billed}`);});
add('st-current-never-settles',async d=>{d.c.settings.logisticsApi.source='st_current';let raw=0, settled=0;d.ctx.generateRaw=()=>{raw++;return new Promise(()=>{});};void batch(d,0,2).then(()=>settled++);await tick();void batch(d,3,5).then(()=>settled++);await changeWithoutQueue(d,'B');await new Promise(r=>setTimeout(r,3600000));check('14',settled===2,`after 1 virtual hour: raw=${raw}, settled=${settled}/2, chat=${d.c.stableId}, pending timers=${d.world.timers.size}`);});
async function changeWithoutQueue(d,sid){d.ctx.chatId=sid;await d.c.hydrateCurrentChat();}
add('reset-purge-denied',async d=>{await archive(d);const old=d.c.db;await vector(d);old.denyDelete=true;tab(d,'tools');await click(d,'#ttm-reset-ledger');await click(d,'#ttm-reset-ledger');const left=[...old.nodes.values()].filter(n=>n.payload.kind==='raw_chunk').length;check('15',!left||!d.c.ui.statusMessage.includes('已清空当前存档全部'),`old raw=${left}, banner=${d.c.ui.statusMessage}`);});
add('reset-disk-reject',async d=>{await archive(d);d.failPut=1;await failWith(d.c.resetCurrentChatMemory(),/quota/);assert.deepEqual(d.c.ledger,disk(d));});
add('reset-restores-owned-not-manual',async d=>{await archive(d);d.ctx.chat[0].is_system=true;d.c.settings.autoHide=true;await d.c.applyAutoHideNow();assert.ok(d.ctx.chat[1].tt_memory_hidden);await d.c.resetCurrentChatMemory();assert.ok(d.ctx.chat[0].is_system&&!d.ctx.chat[1].is_system);assert.equal(parts(d,'episode').length,0);});
add('cross-chat-file-import',async d=>{await archive(d);const b=d.c.exportLedgerBackup();await change(d,'B');await uiEp(d,'add','B-only');tab(d,'tools');const f=el(d,'#ttm-import-json-file');f.files=[{name:b.filename,text:async()=>b.jsonText}];await f.fire('change');check('16',disk(d).episodes.some(e=>e.summary==='B-only'),`source=A target=B, B-only removed, imported=${disk(d).episodes[0]?.summary}; ${d.c.ui.statusMessage}`);});
add('import-disk-reject',async d=>{await archive(d);const before=clone(d.c.ledger);d.failPut=1;await failWith(d.c.importLedgerBackup(json(createEmptyLedger())),/quota/);assert.deepEqual(d.c.ledger,before);assert.deepEqual(disk(d),before);});
add('import-stale-file-chooser',async d=>{const opts={expectedEpoch:d.c.chatEpoch,expectedStableId:'A'};const text=d.c.exportLedgerBackup().jsonText;await change(d,'B');await failWith(d.c.importLedgerBackup(text,opts),/切换/);});
add('workbench-quota',async d=>{d.failPut=1;await uiEp(d,'add','rejected-draft');assert.match(d.c.ui.statusMessage,/quota/);check('17',equal(d.c.ledger.episodes,disk(d).episodes),`banner=${d.c.ui.statusMessage}, live=${d.c.ledger.episodes.length}, disk=${disk(d).episodes.length}`);});
add('probe-unchecked-embedding',async d=>{await archive(d);tab(d,'tools');assert.equal(el(d,'#ttm-emb-enabled').checked,false);await click(d,'#ttm-emb-test');await queues(d);assert.ok(vecs(d).includes('岁时记向量连接测试'),d.c.ui.statusMessage);check('18',!d.world.settings.embeddingApi.enabled&&vecs(d).length===1,`unchecked -> enabled=${d.world.settings.embeddingApi.enabled}, texts=${vecs(d).length}, requests=${d.calls.length}`);});
add('swipe-pre-generation',async d=>{await archive(d);assert.ok(!d.ctx.chat.at(-1).is_user);const tail=token(d.ctx.chat.at(-1));d.ctx.chat[5].swipe_id=1;d.emit('MESSAGE_SWIPED',5);await tick();await gen(d,'swipe');check('19',!d.prompts.at(-1).includes(tail),`excluded #6, generation scene=${d.c.recallCoordinator.lastCommit?.sections.scene.split('\n')[1]}`);});
add('swipe-event-rollback',async d=>{await archive(d);d.ctx.chat[5].swipe_id=1;d.emit('MESSAGE_SWIPED',5);await tick();await queues(d);assert.equal(disk(d).lastExtractedTurn,4);assert.ok(!disk(d).scene.timeAndPlace.includes(token(d.ctx.chat[5])));});
add('delete-last-relation',async d=>{await archive(d,1);tab(d,'relations');await click(d,'[data-del-fact]');assert.equal(parts(d,'fact').length,0);const n=parts(d,'entity').flatMap(n=>n.edges).filter(e=>e.label==='relation').length;check('20',!n,`canonical facts=${disk(d).facts.length}, DB relation edges=${n}`);});
add('draft-blur-refresh',async d=>{tab(d,'episodes');await click(d,'#ttm-ep-new');const field=el(d,'#ttm-ed-sum');field.focus();field.value='unsaved ink';await field.fire('input');d.c.ui.refreshIfOpen();assert.equal(el(d,'#ttm-ed-sum').value,'unsaved ink');el(d,'#ttm-hdr-close').focus();await tick();await new Promise(r=>setTimeout(r,0));const after=el(d,'#ttm-ed-sum').value;check('21',after==='unsaved ink',`before="unsaved ink", after=${json(after)}`);});
add('hot-large-ledger',async d=>{d.chats.A=msgs('A',160);await archive(d,160,4);const i=d.writes.length, commit=d.c.ledger.indexMeta.commitId;for(let n=0;n<3;n++)await d.c.syncGraphQuietly();assert.equal(d.c.ledger.indexMeta.commitId,commit);const sizes=d.writes.slice(i).map(([,n])=>n);check('22',!sizes.length,`160 floors; no changes, writes=${json(sizes)} bytes`);});
add('adopted-l1-immediately-searchable',async d=>{await archive(d);d.ctx.chat[1].is_system=true;await d.c.syncGraphQuietly();await rescan(d,2,2,{includeHidden:true});assert.ok(d.ctx.chat[1].tt_memory_adopted);const info=d.c.getVectorIndexIntegrity();check('24',info.complete,`successful adoption, chunks=${info.chunks.indexed}/${info.chunks.expected}, DB floor2=${parts(d,'raw_chunk').some(n=>n.payload.turn===1)}`);});
add('reset-active-db-denied',async d=>{await archive(d);const db=d.c.db;db.denyDelete=true;tab(d,'tools');await click(d,'#ttm-reset-ledger');await click(d,'#ttm-reset-ledger');check('15',!d.c.ui.statusMessage.startsWith('已清空'),`DB episodes=${[...db.nodes.values()].filter(n=>n.payload.kind==='episode').length}; ${d.c.ui.statusMessage}`);});
add('rescan-outside-selected-range',async d=>{await archive(d,1);await attempt(rescan(d,6,6));const request=d.calls.find(r=>r.chat);assert.ok(request);const span=request.text.match(/<新增对话楼层 #[^>]+>/)?.[0];check('25',span==='<新增对话楼层 #6 至 #6>',`selected #6-6, sent ${span}`);});
add('gemini-warm-cache',async d=>{await archive(d);await vector(d);d.calls=[];await d.c.syncGraphQuietly();assert.equal(vecs(d).length,0);await gen(d);await gen(d);assert.equal(vecs(d).length,1);return '2 identical generations = 1 query input; warm sync = 0';});
add('gemini-long-floor',async d=>{d.ctx.chat[0].mes+='玉'.repeat(220*80);await archive(d,1);await vector(d);const n=parts(d,'raw_chunk').length;assert.ok(n>=80&&n<=82);assert.equal(d.calls.length,2);return `chunks=${n}, requests=${d.calls.length}, inputs=${vecs(d).length} (L1 zero-embed)`;});
add('interrupted-sync-no-reembed',async d=>{await archive(d);await vector(d);const metaId=d.c.ledger.indexMeta.nodeMap._ttm_meta;d.c.db.nodes.delete(metaId);d.calls=[];d.ctx.chat.push(msg('A',d.seq++));await d.c.manualExtractNow();const billed=vecs(d);check('A-reembed',billed.length<=2,`interrupted marker mismatch billed=${billed.length} inputs (expected <=2 new only)`);});
add('explicit-full-rebuild',async d=>{await archive(d);await vector(d);const before=vecs(d);d.calls=[];await d.c.rebuildVectorIndexNow();assert.deepEqual(vecs(d),before);return `explicit rebuild=${before.length} inputs`;});
add('pin-reembeds-identical-text',async d=>{await archive(d);await vector(d);const before=vecs(d);d.calls=[];tab(d,'episodes');await click(d,'[data-pin-ep]');const again=vecs(d);check('23',!again.length,`pin only; inputs=${again.length}, byteIdentical=${again.every(t=>before.includes(t))}`);});
add('backfill-cancel-inflight',async d=>{const gate=deferred();d.onRequest=()=>gate.promise;const work=attempt(d.c.runLegacyBackfill());await tick();d.c.stopLegacyBackfill();const r=await work;gate.resolve();assert.match(r.err,/停止|取消/);await queues(d);assert.equal(disk(d).lastExtractedTurn,-1);});
add('switch-inflight',async d=>{const gate=deferred();d.onRequest=()=>gate.promise;const job=batch(d,0,5);await tick();await changeWithoutQueue(d,'B');gate.resolve();assert.ok((await job).abortedStale);assert.equal(disk(d).episodes.length,0);});
add('manual-unhide',async d=>{await archive(d);d.c.settings.autoHide=true;await d.c.applyAutoHideNow();assert.ok(d.ctx.chat[0].tt_memory_hidden);d.ctx.chat[0].is_system=false;await d.c.applyAutoHideNow();await d.c.applyAutoHideNow();assert.ok(!d.ctx.chat[0].is_system);});

const names=['send','auto','manual','edit','middle-delete','tail-delete','swipe','hide','unhide','switch','cancel','timeout','429','500','ui-add','ui-edit','ui-delete','import-export','peer-sync','warm-sync','mid-repair'];
const counts={};
function random(seed){let x=seed>>>0;return n=>{x^=x<<13;x^=x>>>17;x^=x<<5;return (x>>>0)%n;};}
async function machine(d,seed){
  const rnd=random(seed);await archive(d,4,2);await vector(d);const peer=await make(d.world);
  // A seeded permutation gives every operation an opportunity; choices of floor, direction and order vary independently.
  const order=[...names];for(let i=order.length-1;i>0;i--){const j=rnd(i+1);[order[i],order[j]]=[order[j],order[i]];}
  for(const op of order){active.step=op;const c=d.c, chat=d.ctx.chat, sid=d.ctx.chatId, t=rnd(chat.length), before=clone(c.ledger), start=d.calls.length; const oldW=before.lastExtractedTurn;
    counts[op]=(counts[op]||0)+1;results.steps++;let failed=false, floorChanged=false;
    switch(op){
      case 'send': chat.push(msg(sid,d.seq++));break;
      case 'auto': {chat.push(msg(sid,d.seq++),msg(sid,d.seq++));d.emit('MESSAGE_RECEIVED');await queues(d);if(d.calls.slice(start).some(r=>r.chat))progress(d,op);break;}
      case 'manual': {chat.push(msg(sid,d.seq++));const r=await attempt(c.manualExtractNow());failed=!!r.err;if(r.err&&!/变动/.test(r.err))throw Error(r.err);progress(d,op);break;}
      case 'edit':chat[t].mes+='修订';await c.onMessageEdited(t);floorChanged=true;break;
      case 'middle-delete':case 'tail-delete':{const k=op==='tail-delete'?chat.length-1:1+rnd(chat.length-2);chat.splice(k,1);d.emit('MESSAGE_DELETED',k);await tick();floorChanged=true;break;}
      case 'swipe':{const i=chat.length-1;chat[i]={...msg(sid,d.seq++),is_user:false,swipe_id:1};d.emit('MESSAGE_SWIPED',i);await tick();floorChanged=true;break;}
      case 'hide':chat[t].is_system=true;break;
      case 'unhide':{const m=chat.find(m=>m.is_system)||chat[t];m.is_system=false;break;}
      case 'switch':await change(d,sid==='A'?'B':'A');floorChanged=true;break;
      case 'cancel':{chat.push(msg(sid,d.seq++));const g=deferred();d.onRequest=()=>g.promise;const job=attempt(c.runLegacyBackfill({includeHidden:false}));await tick();c.stopLegacyBackfill();g.resolve();const r=await job;d.onRequest=null;assert.match(r.err,/停止|取消/);failed=true;break;}
      case 'timeout':case '429':case '500':{chat.push(msg(sid,d.seq++));const f=op==='timeout'?op:+op;d.faults=[f,f];await failWith(c.manualExtractNow(),op==='timeout'?/超时/:new RegExp(op));failed=true;break;}
      case 'ui-add':case 'ui-edit':case 'ui-delete':{const action=op==='ui-add'||!c.ledger.episodes.length?'add':op==='ui-edit'?'edit':'del';const deny=rnd(4)===0;d.failPut=+deny;await uiEp(d,action,'note-'+seed);if(deny){assert.match(c.ui.statusMessage,/quota/);failed=true;}c.ui.close();break;}
      case 'import-export':{const saved=c.exportLedgerBackup().jsonText;await c.importLedgerBackup(saved);floorChanged=true;break;}
      case 'peer-sync':{const saved=clone(disk(d));await peer.run(async()=>{if(peer.ctx.chatId!==sid)await change(peer,sid);await peer.c.syncGraphQuietly();});check('07',equal(saved.episodes,disk(d).episodes)&&equal(saved.facts,disk(d).facts),`peer wrote stale snapshot, ep ${saved.episodes.length}->${disk(d).episodes.length}`);await change(d,sid);floorChanged=true;break;}
      case 'warm-sync':{await c.syncGraphQuietly();const i=vecs(d).length;await c.syncGraphQuietly();check('B-embed',vecs(d).length===i,'unchanged second sync billed extra');break;}
      case 'mid-repair':{if(c.ledger.lastExtractedTurn>=1){const r=await attempt(rescan(d,1,1));if(r.err&&!/没有可提炼|发生变动/.test(r.err))throw Error(r.err);failed=!!r.err;}else{d.emit('MESSAGE_RECEIVED');await queues(d);}break;}
    }
    await queues(d);const l=c.ledger,w=l.lastExtractedTurn;
    check('B-watermark',Number.isInteger(w)&&w>=-1&&w<d.ctx.chat.length&&(floorChanged||w>=oldW),`wm ${oldW}->${w}; length=${d.ctx.chat.length}`);
    check('B-structure',[l.episodes,l.facts].every(a=>new Set(a.map(x=>x.id)).size===a.length)&&l.episodes.every(e=>e.startTurn>=0&&e.endTurn>=e.startTurn&&e.endTurn<d.ctx.chat.length)&&l.facts.every(f=>f.validFromTurn>=0&&f.validFromTurn<d.ctx.chat.length)&&Object.keys(l.turnHashes).every(k=>+k<=w),`bounds/IDs/hashes: wm=${w}, len=${d.ctx.chat.length}`);
    if(failed){const changed=Object.keys(l).filter(k=>k!=='indexMeta'&&!equal(l[k],before[k]));check(op.startsWith('ui-')?'17':'B-atomic',!changed.length,`failed ${op} modified ${changed.join(',')}; wm ${oldW}->${w}`);}
    check('B-divergence',equal(l,disk(d)),`live/disk differ after ${op}`);
    const preview=await c.previewRecallNow();const manual=d.ctx.chat.filter(m=>m.is_system&&!m.tt_memory_hidden).map(token).filter(Boolean);
    for(const secret of manual) for(const [k,v] of Object.entries(preview.sections)) if(v.includes(secret))check(k==='rpg'||k==='scene'?'10':k==='relations'?'09':'B-hide',false,`${k} contains hidden ${secret}`);
    for(const r of d.calls.slice(start)) for(const secret of r.hidden) if(json(r.text).includes(secret))check(r.chat?'11':'12',false,`${r.chat?'LLM':'embedding'} contains ${secret}`);
    const batchCalls=d.calls.slice(start).filter(r=>!r.chat);const bound=['ui-add','ui-edit','ui-delete','mid-repair'].includes(op)?8:['import-export','peer-sync'].includes(op)?6:3;
    check('B-embed',batchCalls.every(r=>r.text.length<=32)&&batchCalls.length<=bound,`requests=${batchCalls.length}, upper bound=${bound}`);
    assert.equal(unexpected.length,0,unexpected.at(-1));
  }
}
async function run(group,name,fn,singleton){active={group,name,hits:new Map(),failed:false};results[group]++;const world=newWorld();const d=await make(world,6,singleton);let note='';
  try {note=await drive(d.run(()=>fn(d)),world,7200000)||'';await tick();assert.equal(unexpected.length,0,unexpected.at(-1));}
  catch(e){active.failed=true;results.errors++;note='UNCLASSIFIED '+e.stack;unexpected.length=0;}
  if(active.failed)results['failed'+group]++;
  if(group==='A'||note)out(`${group} ${name} ${active.failed?'FAIL':'PASS'} ${json(Object.fromEntries(active.hits))} ${note}`);
}
for(const [i,[name,fn]] of A.entries())await run('A',name,fn,i===0?entry:undefined);
for(let i=0;i<260;i++){const seed=(0x5eed1200+Math.imul(i,2654435761))>>>0;await run('B',String(seed),d=>machine(d,seed));}
out('B operations '+json(counts));out('B first witnesses [seed,step,evidence] '+json(seeds));out('Observed invariant IDs '+json(Object.fromEntries(issues)));out('TOTAL '+json(results));
process.exitCode=results.errors?2:issues.size?1:0;
