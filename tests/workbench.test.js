import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryWorkbenchUI } from '../src/ui/workbench.js';
import { applyExtractionBatch, createEmptyLedger, mergeGlobalSettings, normalizeLedger, rollbackLedgerToTurn } from '../src/core/state.js';
import { visibleModelState } from '../src/core/hide-manager.js';

function toolsFixture(overrides = {}, savedForm = false) {
  const elements = new Map();
  const container = {
    innerHTML: '',
    querySelector(selector) {
      if (!elements.has(selector)) elements.set(selector, {
        value: '', checked: false, listeners: {},
        addEventListener(name, fn) { this.listeners[name] = fn; },
      });
      return elements.get(selector);
    },
  };
  const settings = overrides.settings || mergeGlobalSettings({ logisticsApi: { model: 'saved-model' } });
  const ctrl = overrides.settings ? overrides : { settings, recallCoordinator: {}, ...overrides };
  const ui = new MemoryWorkbenchUI(ctrl);
  ui.overlay = { style: { display: 'flex' }, querySelector: () => null };
  ui.render = () => ui.renderToolsTab(container);
  ui.render();
  const values = savedForm ? {
    '#ttm-logi-model': settings.logisticsApi.model, '#ttm-logi-url': settings.logisticsApi.baseUrl,
    '#ttm-logi-key': settings.logisticsApi.apiKey, '#ttm-logi-format': settings.logisticsApi.format,
    '#ttm-logi-source': settings.logisticsApi.source, '#ttm-emb-format': settings.embeddingApi.format,
    '#ttm-logi-reasoning': settings.logisticsApi.reasoningEffort, '#ttm-logi-max-tokens': String(settings.logisticsApi.maxTokens),
    '#ttm-emb-model': settings.embeddingApi.model,
  } : {
    '#ttm-logi-model': 'draft-model', '#ttm-logi-url': 'https://example.test/v1',
    '#ttm-logi-format': 'openai', '#ttm-logi-source': 'custom',
    '#ttm-emb-model': 'new-embedding', '#ttm-emb-format': 'openai',
  };
  for (const [key, value] of Object.entries(values)) container.querySelector(key).value = value;
  container.querySelector('#ttm-ignore-tags').value = settings.ignoreTags.join(', ');
  container.querySelector('#ttm-par-tags').value = settings.parallelMemory.tags.join(', ');
  container.querySelector('#ttm-par-enabled').checked = settings.parallelMemory.enabled;
  container.querySelector('#ttm-par-inject').checked = settings.parallelMemory.injectionEnabled;
  container.querySelector('#ttm-par-budget').value = String(settings.parallelMemory.maxTokens);
  if (savedForm) {
    container.querySelector('#ttm-auto-chapter-llm').checked = settings.autoChapterLlm;
    container.querySelector('#ttm-auto-sleep-cons').checked = settings.autoSleepConsolidation;
    container.querySelector('#ttm-global-enabled').checked = settings.enabled;
    container.querySelector('#ttm-logi-proxy').checked = settings.logisticsApi.useTtProxy;
    container.querySelector('#ttm-raw-chunk-enabled').checked = settings.enableRawChunkFallback;
    container.querySelector('#ttm-emb-enabled').checked = settings.embeddingApi.enabled;
    container.querySelector('#ttm-emb-raw-chunks').checked = settings.embeddingApi.embedRawChunks;
  }
  return { ui, ctrl, settings, container, click: (id) => container.querySelector(id).listeners.click() };
}

test('tools save and clear ignored tags globally, escaping untrusted draft values', async t => {
  const { controller } = await import('../index.js');
  const c = new controller.constructor();
  const previous = globalThis.__TAURITAVERN__;
  let saved;
  globalThis.__TAURITAVERN__ = { api: { extension: { store: { async setJson({ value }) { saved = value; } } } } };
  t.after(() => { if (previous === undefined) delete globalThis.__TAURITAVERN__; else globalThis.__TAURITAVERN__ = previous; });
  const { ui, container, click } = toolsFixture(c, true);
  assert.match(container.innerHTML, /id="ttm-ignore-tags"[^>]*value="平行世界"/);
  const field = container.querySelector('#ttm-ignore-tags');
  field.value = ' 幕后剧场，parallel_world, 幕后剧场';
  assert.deepEqual(c.settings.ignoreTags, ['平行世界']);
  await click('#ttm-save-api');
  assert.deepEqual(saved.ignoreTags, ['幕后剧场', 'parallel_world']);
  assert.match(container.innerHTML, /value="幕后剧场, parallel_world"/);
  field.value = '';
  await click('#ttm-save-api');
  assert.deepEqual(saved.ignoreTags, []);
  assert.deepEqual(c.settings.ignoreTags, []);
  assert.match(container.innerHTML, /id="ttm-ignore-tags"[^>]*value=""/);
  ui.settingsDraft = { ...c.settings, ignoreTags: ['"><img src=x onerror=alert(1)>&'] };
  ui.render();
  assert.match(container.innerHTML, /&quot;&gt;&lt;img src=x onerror=alert\(1\)&gt;&amp;/);
  assert.doesNotMatch(container.innerHTML, /<img src=x/);
});

test('parallel settings warn without changing exclusions; saved range and escaped deletion stay outside vector maintenance', async t => {
  const { controller } = await import('../index.js');
  const c = new controller.constructor();
  c.settings = mergeGlobalSettings({ embeddingApi: { enabled: true }, logisticsApi: { source: 'st_current' } });
  c.ledger = createEmptyLedger();
  c.stableId = 'tools';
  const chat = [{ mes: '<平行世界>不在区间</平行世界>' }, { mes: '正文<平行世界>远方</平行世界>' }];
  const malicious = '"><img src=x onerror=alert(1)>';
  const ctx = { chat, setExtensionPrompt() {}, generateRaw: t.mock.fn(async ({ prompt }) => {
    assert.match(prompt, /远方/);
    assert.doesNotMatch(prompt, /不在区间|正文/);
    return JSON.stringify({ records: [{ startFloor: 2, endFloor: 2, summary: malicious, location: malicious, entities: [], knownBy: [malicious] }] });
  }) };
  let saved, persisted;
  c.chatHandle = { store: { async setJson({ value }) { persisted = structuredClone(value); } } };
  const old = { SillyTavern: globalThis.SillyTavern, __TAURITAVERN__: globalThis.__TAURITAVERN__, window: globalThis.window };
  t.after(() => { for (const [key, value] of Object.entries(old)) if (value === undefined) delete globalThis[key]; else globalThis[key] = value; });
  globalThis.SillyTavern = { getContext: () => ctx };
  globalThis.__TAURITAVERN__ = { api: { extension: { store: { async setJson({ value }) { saved = value; } } } } };
  globalThis.window = { confirm: () => true };
  const vector = t.mock.method(c, 'testEmbeddingDraft');
  const prompts = t.mock.method(ctx, 'setExtensionPrompt');
  const sync = t.mock.method(c, 'syncGraphQuietly');
  const hide = t.mock.method(c, 'applyAutoHideNow');
  const { container, click } = toolsFixture(c, true);
  const field = id => container.querySelector(`#ttm-${id}`);
  field('par-enabled').checked = true;
  field('par-inject').checked = true;
  field('par-tags').value = '平行世界, Side';
  field('par-budget').value = '501';
  field('par-tags').listeners.input();
  assert.match(field('par-warning').textContent, /Side.*暂不生效/);
  field('ignore-tags').value = '平行世界, side';
  field('ignore-tags').listeners.input();
  assert.equal(field('par-warning').textContent, '');
  field('ignore-tags').value = '平行世界';
  await click('#ttm-bf-parallel');
  assert.equal(ctx.generateRaw.mock.callCount(), 0);
  await click('#ttm-save-api');
  assert.deepEqual(saved.parallelMemory, { enabled: true, injectionEnabled: true, tags: ['平行世界', 'Side'], maxTokens: 400 });
  assert.deepEqual(saved.ignoreTags, ['平行世界']);
  field('bf-range-start').value = field('bf-range-end').value = '2';
  await click('#ttm-bf-parallel');
  assert.equal(ctx.generateRaw.mock.callCount(), 1);
  assert.equal(persisted.parallelRecords[0].summary, malicious);
  const disc = field('disc-parallel');
  assert.equal(disc.open, true);
  assert.equal(field('par-count').textContent, '1 条');
  assert.match(field('par-list').innerHTML, /#2–2.*&lt;img/);
  assert.doesNotMatch(field('par-list').innerHTML, /<img/);
  await disc.listeners.click({ target: { closest: () => ({ dataset: { delPar: persisted.parallelRecords[0].id } }) } });
  assert.equal(field('par-count').textContent, '0 条');
  assert.deepEqual(persisted.parallelRecords, []);
  assert.equal(persisted.lastExtractedTurn, -1);
  assert.equal(prompts.mock.callCount(), 0);
  for (const fn of [vector, sync, hide]) assert.equal(fn.mock.callCount(), 0);
});

test('Stop scan cancels a standalone 900-floor parallel backfill without publishing partial batches', async t => {
  const { controller } = await import('../index.js');
  const c = new controller.constructor();
  c.settings = mergeGlobalSettings({ logisticsApi: { source: 'st_current' } });
  c.ledger = createEmptyLedger();
  c.stableId = 'tools';
  c.chatHandle = { store: { setJson: t.mock.fn() } };
  const chat = Array.from({ length: 900 }, (_, i) => ({ mes: `<平行世界>港口${i}</平行世界>` }));
  const pending = Promise.withResolvers();
  const generateRaw = t.mock.fn(async ({ prompt }) => {
    const { blocks } = JSON.parse(prompt);
    if (blocks[0].floor === 1) return JSON.stringify({ records: [{ startFloor: 1, endFloor: 1, summary: '港口', location: '', knownBy: [], entities: [] }] });
    pending.resolve();
    return new Promise(() => {});
  });
  const previous = globalThis.SillyTavern;
  globalThis.SillyTavern = { getContext: () => ({ chat, generateRaw }) };
  t.after(() => { if (previous === undefined) delete globalThis.SillyTavern; else globalThis.SillyTavern = previous; });
  const { ui, container, click } = toolsFixture(c, true);
  container.querySelector('#ttm-bf-range-start').value = '1';
  container.querySelector('#ttm-bf-range-end').value = '900';
  const stop = container.querySelector('#ttm-bf-stop');
  stop.disabled = true;
  const work = click('#ttm-bf-parallel');
  await pending.promise;
  assert.equal(ui.backfillState.running, true);
  assert.equal(stop.disabled, false);
  await click('#ttm-bf-stop');
  await work;
  assert.match(ui.statusMessage, /停止/);
  assert.equal(stop.disabled, true);
  assert.equal(ui.backfillState.running, false);
  assert.equal(c.backfillAbort, null);
  assert.equal(generateRaw.mock.callCount(), 2);
  assert.equal(c.chatHandle.store.setJson.mock.callCount(), 0);
  assert.deepEqual(c.ledger.parallelRecords, []);
  container.querySelector('#ttm-bf-range-end').value = '1';
  await click('#ttm-bf-parallel');
  assert.equal(c.chatHandle.store.setJson.mock.callCount(), 1);
  assert.equal(c.ledger.parallelRecords[0].summary, '港口');
});

test('workbench discloses excluded sources and rescue requires explicit confirmation', async (t) => {
  const counts = { indexed: 0, expected: 0 };
  const integrity = { episodes: counts, facts: counts, chunks: counts, excludedHiddenEpisodes: 2, excludedHiddenFacts: 1, excludedHiddenTotal: 3, adoptableFloorCount: 2 };
  let calls = 0;
  const { ui, container, click } = toolsFixture({
    getVectorIndexIntegrity: () => integrity,
    adoptArchivedHiddenFloorsNow: async () => {
      calls++;
      integrity.adoptableFloorCount = 0;
      return { adoptedFloors: 2, synced: true };
    },
  }, true);
  const btn = '#ttm-vec-adopt';
  assert.match(container.innerHTML, /2 条纪事、1 条事实/);
  assert.match(container.innerHTML, /id="ttm-vec-adopt"/);
  let confirm = false;
  const previous = globalThis.window;
  globalThis.window = { confirm: msg => { assert.match(msg, /手动 \/hide/); return confirm; } };
  t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; });
  await click(btn);
  assert.equal(calls, 0);
  confirm = true;
  await click(btn);
  assert.equal(calls, 1);
  assert.match(ui.statusMessage, /已接管 2 个灰楼/);
  assert.doesNotMatch(container.innerHTML, /id="ttm-vec-adopt"/);
});

test('rescue reads the live vector, L1, proxy and inherited endpoint drafts before confirmation', async t => {
  const previous = globalThis.window;
  let confirms = 0;
  globalThis.window = { confirm() { confirms++; return true; } };
  t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; });
  const counts = { indexed: 0, expected: 0 };
  let calls = 0;
  for (const [selector, value] of [
    ['#ttm-emb-raw-chunks', false], ['#ttm-raw-chunk-enabled', false], ['#ttm-logi-proxy', false],
    ['#ttm-ignore-tags', '幕后剧场'],
    ['#ttm-logi-url', 'https://new.test'], ['#ttm-logi-key', 'new-key'], ['#ttm-emb-model', 'new-model'],
    ['#ttm-emb-enabled', false], ['#ttm-logi-source', 'st_current'],
  ]) {
    const settings = mergeGlobalSettings({
      logisticsApi: { baseUrl: 'https://old.test', apiKey: 'old-key' },
      embeddingApi: { enabled: true, embedRawChunks: true, model: 'old-model' },
    });
    const { ui, click, container } = toolsFixture({
      settings, getVectorIndexIntegrity: () => ({ episodes: counts, facts: counts, chunks: counts, adoptableFloorCount: 1 }),
      async adoptArchivedHiddenFloorsNow() { calls++; },
    }, true);
    container.querySelector(selector)[typeof value === 'boolean' ? 'checked' : 'value'] = value;
    await click('#ttm-vec-adopt');
    assert.match(ui.statusMessage, /保存/, selector);
    if (selector === '#ttm-emb-raw-chunks') {
      assert.equal(ui.settingsDraft.embeddingApi.embedRawChunks, false);
      assert.equal(settings.embeddingApi.embedRawChunks, true);
    }
  }
  assert.deepEqual([confirms, calls], [0, 0]);
});

test('scene save and fact deletion queued during archive I/O both survive publication and reload', async t => {
  const { controller } = await import('../index.js');
  const c = new controller.constructor();
  const chat = [{ mes: '旧楼' }, { mes: '新楼' }];
  const previous = globalThis.SillyTavern;
  globalThis.SillyTavern = { getContext: () => ({ chat }) };
  t.after(() => { if (previous === undefined) delete globalThis.SillyTavern; else globalThis.SillyTavern = previous; });
  c.stableId = 'archive';
  c.ledger = createEmptyLedger();
  applyExtractionBatch(c.ledger, { facts: [{ subject: '张三', predicate: '身份', object: '船夫' }] }, { startTurn: 0, endTurn: 0 });
  let release;
  let saved;
  c.chatHandle = { store: { async setJson({ value }) {
    if (!saved) await new Promise(resolve => { release = resolve; });
    saved = structuredClone(value);
  } } };
  const { container, ui, click } = toolsFixture(c, true);
  ui.renderSceneTab(container);
  const del = container.querySelector('[data-del-fact]');
  del.dataset = { delFact: c.ledger.facts[0].id };
  container.querySelectorAll = selector => selector === '[data-del-fact]' ? [del] : [];
  ui.renderGraphInspector(container, 1, ['张三']);
  const previousWindow = globalThis.window;
  let accepted = false;
  globalThis.window = { confirm: message => { assert.match(message, /删除.*张三.*船夫/); return accepted; } };
  t.after(() => { if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow; });
  await click('[data-del-fact]');
  assert.equal(c.ledger.facts.length, 1);
  assert.equal(saved, undefined);
  accepted = true;
  const candidate = structuredClone(c.ledger);
  applyExtractionBatch(candidate, { episodes: [{ summary: '新纪事', startTurn: 1, endTurn: 1 }] }, { startTurn: 1, endTurn: 1 });
  const archive = c.commitExtraction(candidate, () => true, c.ledgerMutationSeq, { startTurn: 1, endTurn: 1 });
  await Promise.resolve();
  container.querySelector('#ttm-sc-timeplace').value = '江边';
  const scene = click('#ttm-save-scene');
  const remove = click('[data-del-fact]');
  assert.equal(c.ledger.facts.length, 1);
  assert.notEqual(c.ledger.scene.timeAndPlace, '江边');
  release();
  await Promise.all([archive, scene, remove]);
  assert.deepEqual(saved, c.ledger);
  assert.equal(saved.scene.timeAndPlace, '江边');
  assert.equal(visibleModelState(normalizeLedger(saved), [null, { mes: '继续' }]).scene.timeAndPlace, '江边');
  assert.equal(saved.episodes[0].summary, '新纪事');
  assert.deepEqual(saved.facts, []);
  c.chatHandle.store.setJson = async () => { throw new Error('quota'); };
  container.querySelector('#ttm-sc-timeplace').value = '码头';
  await click('#ttm-save-scene');
  assert.match(ui.statusMessage, /quota/);
  assert.deepEqual(saved, c.ledger);
});

test('rescue stays locked across real controller progress renders and allows cancellation', async t => {
  const { controller } = await import('../index.js');
  const c = new controller.constructor();
  const previous = globalThis.window;
  const st = globalThis.SillyTavern;
  const chat = [{ mes: '私密', is_system: true }];
  let saves = 0;
  let release;
  const ctx = { chat, saveChat: () => new Promise(resolve => { saves++; release = resolve; }) };
  globalThis.SillyTavern = { getContext: () => ctx };
  globalThis.window = { confirm: () => true };
  t.after(() => {
    if (previous === undefined) delete globalThis.window; else globalThis.window = previous;
    if (st === undefined) delete globalThis.SillyTavern; else globalThis.SillyTavern = st;
  });
  c.stableId = 'test';
  c.chatHandle = { store: { async setJson({ value }) { this.saved = structuredClone(value); } } };
  c.ledger = createEmptyLedger();
  applyExtractionBatch(c.ledger, { episodes: [{ summary: '初遇', startTurn: 0, endTurn: 0 }] }, { startTurn: 0, endTurn: 0 });
  c.ledger.turnHashes[0] = c.computeTurnContentHash(chat[0]);
  c.settings.embeddingApi.enabled = true;
  c.settings.embeddingApi.dims = 2;
  const counts = { indexed: 0, expected: 1 };
  let started;
  const progress = new Promise(resolve => { started = resolve; });
  c.graph = {
    getIntegritySummary: () => ({ episodes: counts, facts: counts, chunks: counts, adoptableFloorCount: 1, validDims: true }),
    async syncLedgerToDb(_sid, _ledger, _config, _embed, { onProgress, signal }) {
      onProgress({ done: 0, total: 651 });
      started(onProgress);
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      signal.throwIfAborted();
    },
  };
  const { ui, click, container } = toolsFixture(c, true);
  c.ui = ui;
  const banner = { style: {} };
  ui.overlay = { style: {}, querySelector: selector => selector === '#ttm-status-banner' ? banner : null };
  ui.setStatus('上一次接管失败');
  const pending = click('#ttm-vec-adopt');
  assert.equal(ui.statusMessage, '');
  assert.equal(banner.style.display, 'none');
  await click('#ttm-vec-adopt');
  assert.equal(saves, 1);
  assert.match(container.innerHTML, /id="ttm-reset-ledger" disabled/);
  await click('#ttm-reset-ledger');
  assert.equal(ui.confirmResetTarget, null);
  await assert.rejects(c.resetCurrentChatMemory(), /接管/);
  const changeMode = c.mutateAndPersistLedger(cand => { cand.mode = 'rpg'; });
  await new Promise(setImmediate);
  assert.equal(c.chatHandle.store.saved, undefined);
  ui.setStatus('上一次同步已停止');
  release();
  await changeMode;
  assert.equal(c.chatHandle.store.saved.mode, 'rpg');
  assert.equal(chat[0].tt_memory_adopted, true);
  const report = await progress;
  assert.equal(ui.statusMessage, '');
  assert.equal(banner.style.display, 'none');
  assert.match(c.vectorSyncState.text, /生成向量.*0\/651.*0%/);
  const labels = ['ttm-vec-prog-text', 'ttm-vec-integrity', 'ttm-vec-summary'];
  const elements = new Map();
  for (const id of labels) {
    const label = container.innerHTML.match(new RegExp(`id="${id}"[^>]*>([^<]*)`));
    assert.equal(label?.[1], c.vectorSyncState.text);
    elements.set(`#${id}`, { textContent: label[1] });
  }
  const fill = { style: { width: '0%' } };
  elements.set('#ttm-vec-prog-fill', fill);
  elements.set('#ttm-status-banner', banner);
  ui.overlay.querySelector = selector => elements.get(selector);
  for (const [stage, done, total, pct] of [[undefined, 651, 651, 100], ['正在写入本地原文切片', 32, 64, 50], ['图谱建边与全文索引', 650, 651, 99]]) {
    report({ stage, done, total });
    assert.equal(fill.style.width, `${pct}%`);
    for (const id of labels) {
      assert.equal(elements.get(`#${id}`).textContent, `${stage || '正在生成向量'} ${done}/${total} (${pct}%)`);
    }
  }
  assert.match(container.innerHTML, /id="ttm-vec-progress"/);
  assert.match(container.innerHTML, /id="ttm-vec-cancel"/);
  assert.match(container.innerHTML, /id="ttm-vec-adopt" disabled/);
  await assert.rejects(c.resetCurrentChatMemory(), /接管/);
  await click('#ttm-vec-cancel');
  await pending;
  assert.equal(c.vectorSyncState.running, false);
  assert.equal(ui.adoptionBusy, false);
  assert.match(ui.statusMessage, /已停止/);
  assert.doesNotMatch(container.innerHTML, /id="ttm-vec-progress"/);
  assert.doesNotMatch(container.innerHTML, /id="ttm-reset-ledger" disabled/);
});

test('a detached adoption task cannot unlock the next chat or overwrite its status', async t => {
  const previous = globalThis.window;
  globalThis.window = { confirm: () => true };
  t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; });
  const pending = [];
  const counts = { indexed: 0, expected: 1 };
  const { ctrl, ui, click, container } = toolsFixture({
    chatEpoch: 1, ledger: createEmptyLedger(), getCurrentTurnIndex: () => 0,
    getVectorIndexIntegrity: () => ({ episodes: counts, facts: counts, chunks: counts, adoptableFloorCount: 1 }),
    adoptArchivedHiddenFloorsNow: () => new Promise(resolve => pending.push(resolve)),
  }, true);
  const first = click('#ttm-vec-adopt');
  ctrl.chatEpoch++;
  ctrl.ledger = createEmptyLedger();
  ui.resetChatStatus();
  ui.render();
  const second = click('#ttm-vec-adopt');
  pending[0]({ adoptedFloors: 1, synced: false });
  await first;
  assert.equal(ui.statusMessage, '');
  assert.match(container.innerHTML, /id="ttm-reset-ledger" disabled/);
  pending[1]({ adoptedFloors: 2, synced: true });
  await second;
  assert.match(ui.statusMessage, /已接管 2/);
  assert.doesNotMatch(container.innerHTML, /id="ttm-reset-ledger" disabled/);
});

test('the retry action disappears when the original source is no longer valid', () => {
  const ui = new MemoryWorkbenchUI({ settings: mergeGlobalSettings(), getCurrentTurnIndex: () => 0,
    syncHealth: { state: 'error', scope: 'extract', failedRange: { startTurn: 0, endTurn: 1 } } });
  ui.overlay = { style: {}, querySelector: s => s === '#ttm-tab-body' ? {} : null };
  ui.render();
  assert.match(ui.overlay.innerHTML, /id="ttm-health-retry"/);
  ui.ctrl.syncHealth.failedRange = null;
  ui.render();
  assert.doesNotMatch(ui.overlay.innerHTML, /id="ttm-health-retry"/);
});

test('local diagnostics keep unloaded records separate from gaps and never report unverified completion', async () => {
  const counts = { indexed: 0, expected: 1 };
  const s = { episodes: counts, facts: counts, chunks: counts, unloadedCount: 2, missingTotal: 1, complete: false };
  const { ui, click, container } = toolsFixture({ getVectorIndexIntegrity: () => s, repairVectorIndexNow: async () => s }, true);
  assert.match(container.innerHTML, /1 条待同步/);
  assert.match(container.innerHTML, /2 条记录的来源楼层尚未加载/);
  s.missingTotal = 0;
  await click('#ttm-vec-repair');
  assert.doesNotMatch(container.innerHTML, /均已建立/);
  assert.doesNotMatch(ui.statusMessage, /完整入库/);
  Object.assign(s, { complete: true, unloadedCount: 0, needsVerify: true });
  await click('#ttm-vec-repair');
  assert.doesNotMatch(ui.statusMessage, /完整入库/);
});

for (const action of ['#ttm-bf-start', '#ttm-bf-rescan-range']) {
  test(`${action} cannot publish late progress or results into a new chat`, async () => {
    let finish;
    let progress;
    const run = opts => new Promise((resolve, reject) => {
      progress = opts.onProgress;
      finish = () => action === '#ttm-bf-start' ? resolve({ totalBatches: 1 }) : reject(new Error('A failed'));
    });
    const { ctrl, ui, click } = toolsFixture({
      chatEpoch: 1, ledger: createEmptyLedger(), getCurrentTurnIndex: () => 2, runLegacyBackfill: run, rescanTurnRange: run,
    }, true);
    const pending = click(action);
    await Promise.resolve();
    progress('A');
    assert.equal(ui.statusMessage, 'A');
    ctrl.chatEpoch++;
    ctrl.ledger = createEmptyLedger();
    ui.resetChatStatus();
    assert.equal(ui.statusMessage, '');
    ui.setStatus('B');
    progress('late A');
    finish();
    await pending;
    assert.equal(ui.statusMessage, 'B');
    assert.equal(ui.backfillState.text, '');
    assert.equal(ui.backfillState.running, false);
  });
}

test('logistics test uses draft reasoning and cap; save restores them and blank resets to auto', async () => {
  let tested;
  const { ctrl, container, click } = toolsFixture({
    testLogisticsDraft: async api => { tested = api; return { preview: 'ok' }; },
    updateSettings: async draft => { ctrl.settings = mergeGlobalSettings(draft); },
  }, true);
  const effort = container.querySelector('#ttm-logi-reasoning');
  const cap = container.querySelector('#ttm-logi-max-tokens');
  effort.value = 'low';
  cap.value = '8192';
  await click('#ttm-logi-test');
  assert.equal(tested.reasoningEffort, 'low');
  assert.equal(tested.maxTokens, 8192);
  assert.equal(ctrl.settings.logisticsApi.maxTokens, 0);
  await click('#ttm-save-api');
  assert.equal(ctrl.settings.logisticsApi.reasoningEffort, 'low');
  assert.equal(ctrl.settings.logisticsApi.maxTokens, 8192);
  assert.match(container.innerHTML, /id="ttm-logi-reasoning"[^>]*>[^]*?value="low" selected/);
  assert.match(container.innerHTML, /id="ttm-logi-max-tokens"[^>]*value="8192"/);
  effort.value = cap.value = '';
  await click('#ttm-save-api');
  assert.equal(ctrl.settings.logisticsApi.maxTokens, 0);
  assert.equal(ctrl.settings.logisticsApi.reasoningEffort, '');
});

test('backfill picks up edits to either logistics output setting on its own', async () => {
  const { ctrl, container, click } = toolsFixture({
    chatEpoch: 1, ledger: createEmptyLedger(), getCurrentTurnIndex: () => 2,
    updateSettings: async draft => { ctrl.settings = draft; },
    runLegacyBackfill: async () => ({ totalBatches: 1 }),
  }, true);
  container.querySelector('#ttm-logi-reasoning').value = 'medium';
  await click('#ttm-bf-start');
  assert.equal(ctrl.settings.logisticsApi.reasoningEffort, 'medium');
  container.querySelector('#ttm-logi-max-tokens').value = '16384';
  await click('#ttm-bf-start');
  assert.equal(ctrl.settings.logisticsApi.maxTokens, 16384);
});

test('fetching workbench models preserves drafts without changing the active connection', async () => {
  const { ui, ctrl, settings, click } = toolsFixture({ fetchModelsForDraft: async () => ['available'] });
  await click('#ttm-logi-fetch-models');
  assert.equal(ctrl.settings, settings);
  assert.equal(ctrl.settings.logisticsApi.model, 'saved-model');
  assert.equal(ui.settingsDraft.logisticsApi.model, 'draft-model');
});

test('changing embedding profile probes dimensions and does not save invalid configuration', async () => {
  let saved = null;
  let fail = true;
  const { ctrl, container, ui, click } = toolsFixture({
    testEmbeddingDraft: async () => { if (fail) throw new Error('offline'); return { dims: 3 }; },
    updateSettings: async (draft) => { saved = draft; },
  });
  ctrl.settings.embeddingApi.dims = 2;
  container.querySelector('#ttm-emb-enabled').checked = true;
  await click('#ttm-save-api');
  assert.equal(saved, null);
  assert.match(ui.statusMessage, /offline/);
  fail = false;
  await click('#ttm-save-api');
  assert.equal(saved.embeddingApi.dims, 3);
  assert.equal(saved.embeddingApi.model, 'new-embedding');
});

test('late database inspection responses from a previous chat epoch do not overwrite the new chat panel', async () => {
  let resolveInspect;
  const { ctrl, ui, click } = toolsFixture({
    chatEpoch: 1,
    stableId: 'chat-a',
    ledger: { lastExtractedTurn: 2, episodes: [] },
    getCurrentTurnIndex: () => 2,
    inspectDatabaseNow: () => new Promise((r) => { resolveInspect = r; }),
  });
  const pending = click('#ttm-inspect-db');
  // Simulate user switching to Chat B while Chat A's inspection is still awaiting
  ctrl.chatEpoch = 2;
  ctrl.stableId = 'chat-b';
  ui.dbInspection = null;
  resolveInspect({ stats: { nodeCount: 99 }, breakdown: {}, sampleNodes: [] });
  await pending;
  assert.equal(ui.dbInspection, null);
});

test('refreshIfOpen defers full DOM re-render while user is editing an input unless forced on chat switch', () => {
  let renderCalls = 0;
  const ctrl = { settings: mergeGlobalSettings({}), syncHealth: { state: 'error', message: '密钥错误' }, recallCoordinator: {} };
  const ui = new MemoryWorkbenchUI(ctrl);
  ui.overlay = { style: { display: 'flex' }, querySelector: () => null };
  ui.render = () => { renderCalls++; };
  ui.isUserEditingInput = () => true;

  ui.refreshIfOpen();
  assert.equal(renderCalls, 0);
  assert.equal(ui.pendingBackgroundRefresh, true);
  assert.equal(ui.statusMessage, '密钥错误');

  ui.refreshIfOpen({ force: true });
  assert.equal(renderCalls, 1);
  assert.equal(ui.pendingBackgroundRefresh, false);
});

test('importLedgerBackup rejects malformed wrapper objects, stale epochs, and leaves memory intact on save failure', async () => {
  const { controller } = await import('../index.js');
  let persistShouldFail = false;
  const originalLedger = { mode: 'story', lastExtractedTurn: 1, nextSeq: 2, episodes: [{ id: 'ep-1', summary: '原记忆', startTurn: 0, endTurn: 1 }], facts: [], aliases: {}, dossiers: {}, scene: {}, rpg: {}, undoLog: [], indexMeta: {} };
  controller.chatEpoch = 10;
  controller.stableId = 'chat-import-test';
  controller.ledger = originalLedger;
  controller.getChatArray = () => [{ mes: '1' }, { mes: '2' }];
  controller.getCurrentTurnIndex = () => 1;
  controller.chatHandle = {
    store: {
      async setJson() {
        if (persistShouldFail) throw new Error('disk full');
      },
    },
  };
  controller.graph = {
    async syncLedgerToDb(_sid, snap) { return { namespace: snap.indexMeta?.namespace || 'mock' }; },
  };

  // 1. Wrapper with empty object `ledger: {}` or array `ledger: []` must be rejected
  await assert.rejects(
    controller.importLedgerBackup(JSON.stringify({ schema: 'tt-memory-backup-v1', ledger: {} })),
    /未识别为有效/,
  );
  await assert.rejects(
    controller.importLedgerBackup(JSON.stringify({ schema: 'tt-memory-backup-v1', ledger: [] })),
    /未识别为有效/,
  );
  assert.equal(controller.ledger, originalLedger);

  // 2. Stale epoch from file picker opened on previous chat must be rejected
  await assert.rejects(
    controller.importLedgerBackup(JSON.stringify({ schema: 'tt-memory-backup-v1', ledger: { episodes: [], facts: [] } }), { expectedEpoch: 9, expectedStableId: 'chat-import-test' }),
    /已发生切换/,
  );

  // 3. Persistence failure must NOT replace in-memory `controller.ledger`
  persistShouldFail = true;
  await assert.rejects(
    controller.importLedgerBackup(JSON.stringify({ schema: 'tt-memory-backup-v1', ledger: { episodes: [{ id: 'ep-9', summary: '新记忆', startTurn: 0, endTurn: 0 }], facts: [] } })),
    /disk full/,
  );
  assert.equal(controller.ledger, originalLedger);

  // 4. Valid backup with out-of-range future episode rolls back to current chat maxTurn (1) and commits cleanly
  persistShouldFail = false;
  const imported = await controller.importLedgerBackup(JSON.stringify({
    schema: 'tt-memory-backup-v1',
    ledger: {
      lastExtractedTurn: 50,
      episodes: [
        { id: 'ep-a', title: '保留事件', summary: '第一楼剧情', startTurn: 0, endTurn: 1 },
        { id: 'ep-b', title: '超界未来事件', summary: '第五十楼剧情', startTurn: 49, endTurn: 50 },
      ],
      facts: [],
    },
  }));
  assert.equal(imported.episodesCount, 1);
  assert.equal(controller.ledger.episodes[0].title, '保留事件');
  assert.equal(controller.ledger.lastExtractedTurn, 1);
});

test('embedding and reranker test buttons never hang waiting on background full-archive vector indexing', async () => {
  let backgroundSyncFinished = false;
  const neverEndingGraphSync = new Promise(() => {}); // simulates 500-floor background embedding queue
  const { ui, click } = toolsFixture({
    testEmbeddingDraft: async () => ({ ok: true, dims: 1024 }),
    testRerankDraft: async () => ({ ok: true, topIndex: 1, topScore: 0.93 }),
    updateSettings: async () => {
      // Mirrors controller.updateSettings firing `void this.syncGraphQuietly()` without awaiting it
      void neverEndingGraphSync.then(() => { backgroundSyncFinished = true; });
    },
  });

  await click('#ttm-emb-test');
  assert.equal(backgroundSyncFinished, false);
  assert.match(ui.statusMessage, /向量接口连接成功.*1024/);

  await click('#ttm-rerank-test');
  assert.equal(backgroundSyncFinished, false);
  assert.match(ui.statusMessage, /重排接口连接成功.*0\.93/);
});

test('cancelVectorSync halts queued follow-up syncs immediately and mid-sync dirty mutations do not trigger full rebuild', async () => {
  const { controller } = await import('../index.js');
  const origST = globalThis.SillyTavern;
  globalThis.SillyTavern = { getContext: () => ({ chat: [{ is_user: true, mes: '初遇' }] }) };
  let syncInvocations = 0;
  let releaseFirst;
  controller.chatEpoch = 30;
  controller.stableId = 'chat-vec-cancel';
  controller.ledger = {
    mode: 'story',
    lastExtractedTurn: 0,
    nextSeq: 2,
    episodes: [{ id: 'ep-1', summary: '初遇', startTurn: 0, endTurn: 0 }],
    facts: [],
    aliases: {},
    dossiers: {},
    scene: {},
    rpg: {},
    undoLog: [],
    indexMeta: { namespace: 'ns1', dim: 2, profileHash: 'p1', dirty: false, rebuild: false, nodeMap: { 'ep:ep-1': 1 }, fingerprints: {} },
  };
  controller.chatHandle = { store: { async setJson() {} } };
  controller.graph = {
    async syncLedgerToDb(_sid, snap, _cfg, _embFn, opts) {
      syncInvocations++;
      opts?.onProgress?.({ done: 1, total: 2 });
      await new Promise((r) => { releaseFirst = r; });
      return { namespace: snap.indexMeta.namespace };
    },
  };

  try {
    // Enqueue two back-to-back syncs and mutate `dirty = true` mid-flight
    const first = controller.syncGraphQuietly();
    const second = controller.syncGraphQuietly();
    await Promise.resolve();
    assert.equal(controller.vectorSyncState.running, true);
    controller.ledger.indexMeta.dirty = true;

    // Cancel must synchronously clear `running` and prevent `second` from ever invoking `syncLedgerToDb`
    controller.cancelVectorSync();
    assert.equal(controller.vectorSyncState.running, false);
    releaseFirst();
    await Promise.all([first, second]);
    assert.equal(syncInvocations, 1);
  } finally {
    if (origST === undefined) delete globalThis.SillyTavern;
    else globalThis.SillyTavern = origST;
  }
});

test('v1.6.0 UI hardening: reset confirmation is chat-scoped, sub-API test preserves unsaved logistics drafts & blank inheritance, and toastr enables escapeHtml', async () => {
  // 1. Reset confirmation armed on Chat A must NOT trigger reset on 1st click after switching to Chat B
  let resetCalls = 0;
  const { ui, ctrl, click } = toolsFixture({
    chatEpoch: 1,
    stableId: 'chat-A',
    ledger: { lastExtractedTurn: 1, episodes: [] },
    getCurrentTurnIndex: () => 1,
    resetCurrentChatMemory: async () => { resetCalls++; return { restoredFloors: 0 }; },
  });
  await click('#ttm-reset-ledger');
  assert.equal(resetCalls, 0);
  // Switch to Chat B without clearing manually
  ctrl.chatEpoch = 2;
  ctrl.stableId = 'chat-B';
  await click('#ttm-reset-ledger');
  assert.equal(resetCalls, 0, 'First click in Chat B must re-arm rather than wipe Chat B');
  await click('#ttm-reset-ledger');
  assert.equal(resetCalls, 1);
  ui.clearResetConfirm();

  // 2. Embedding test resolves inherited logistics URL/key at test time:
  //    - If inheriting unsaved logistics URL/key, keeps test result in settingsDraft instead of indexing against stale saved host
  //    - If effective host/key matches saved parent, saves ONLY embeddingApi (keeping blank fields) without committing unsaved logistics model
  let savedPayload = null;
  let testedEmbCfg = null;
  const fx = toolsFixture({
    testEmbeddingDraft: async (cfg) => { testedEmbCfg = cfg; return { ok: true, dims: 512 }; },
    updateSettings: async (next) => { savedPayload = next; },
  });
  fx.container.querySelector('#ttm-logi-key').value = 'sk-draft-logi';
  fx.container.querySelector('#ttm-emb-url').value = '';
  fx.container.querySelector('#ttm-emb-key').value = '';
  await fx.click('#ttm-emb-test');
  assert.equal(testedEmbCfg.baseUrl, 'https://example.test/v1');
  assert.equal(testedEmbCfg.apiKey, 'sk-draft-logi');
  assert.equal(savedPayload, null, 'Must not auto-enable when tested draft parent differs from saved parent');
  assert.equal(fx.ui.settingsDraft.embeddingApi.dims, 512);

  // Even when saved parent credentials match, Test button only probes dims & updates draft (never auto-enables or triggers full sync!)
  fx.ctrl.settings.logisticsApi.baseUrl = 'https://example.test/v1';
  fx.ctrl.settings.logisticsApi.apiKey = 'sk-draft-logi';
  await fx.click('#ttm-emb-test');
  assert.equal(savedPayload, null, 'Test button must never auto-enable or persist settings behind user back');
  assert.equal(fx.ui.settingsDraft.embeddingApi.baseUrl, '');
  assert.equal(fx.ui.settingsDraft.embeddingApi.apiKey, '');
  assert.equal(fx.ui.settingsDraft.embeddingApi.dims, 512);
  assert.equal(fx.ui.settingsDraft.embeddingApi.enabled, false);

  // 3. Toastr health notifications pass escapeHtml: true
  const { controller } = await import('../index.js');
  const origToastr = globalThis.toastr;
  let toastOpts = null;
  globalThis.toastr = { error(_msg, _title, opts) { toastOpts = opts; } };
  try {
    controller.chatEpoch = 99;
    controller.stableId = 'chat-toast';
    controller.setSyncHealth({ state: 'error', scope: 'extract', message: '<img src=x onerror=alert(1)>' }, { epoch: 99, stableId: 'chat-toast', toastLevel: 'error' });
    assert.equal(toastOpts?.escapeHtml, true);
  } finally {
    globalThis.toastr = origToastr;
  }
});

test('v1.7.0 live input status bar reflects idle, recall stages, recalled titles, background sync, and disabled state cleanly', async () => {
  const { controller } = await import('../index.js');
  controller.chatEpoch = 120;
  controller.stableId = 'chat-live-bar';
  controller.chatHandle = { store: { async setJson() {} } };
  controller.settings = mergeGlobalSettings({ enabled: false });
  controller.ledger = { mode: 'story', lastExtractedTurn: 5, episodes: [{ id: 'ep-1', title: '破庙借伞' }], facts: [] };
  controller.syncHealth = controller.createIdleHealth();
  controller.vectorSyncState = { running: false, done: 0, total: 0, pct: 0, text: '' };
  controller.recallActivity = null;
  controller.activeRecallToken = 0;
  controller.recallCoordinator.invalidate();

  // Disabled -> hidden
  assert.equal(controller.getLiveStatusBarState().visible, false);

  // Enabled idle -> shows archived episode count
  controller.settings.enabled = true;
  const idle = controller.getLiveStatusBarState();
  assert.equal(idle.visible, true);
  assert.equal(idle.tone, 'idle');
  assert.match(idle.text, /已存档 1 条纪事/);

  // Busy recall stages -> searching & reranking; stale request token cannot overwrite newer request
  const staleTok = controller.beginRecallActivity(120);
  const staleStage = controller.makeRecallStageHandler(120, staleTok);
  const freshTok = controller.beginRecallActivity(120);
  const onStage = controller.makeRecallStageHandler(120, freshTok);
  onStage({ stage: 'searching', useVec: true });
  assert.equal(controller.getLiveStatusBarState().tone, 'busy');
  assert.match(controller.getLiveStatusBarState().text, /生成向量并检索/);

  staleStage({ stage: 'reranking', candidateCount: 99 });
  assert.match(controller.getLiveStatusBarState().text, /生成向量并检索/, 'Stale recall token must not overwrite newer stage');

  onStage({ stage: 'reranking', candidateCount: 9 });
  assert.match(controller.getLiveStatusBarState().text, /精排 9 条/);

  // Recall finished with episodes + chunks + rerank applied + elapsedMs speed badge
  controller.recallCoordinator.lastCommit = {
    episodes: [{ title: '破庙借伞' }, { title: '城南夜雨' }, { title: '密室藏卷' }],
    rawChunks: [{ turn: 1, text: '铜钱剑' }],
    rerankReport: { status: 'applied' },
    tokens: 520,
    elapsedMs: 12,
  };
  controller.endRecallActivity(120, freshTok);
  const done = controller.getLiveStatusBarState();
  assert.equal(done.tone, 'ok');
  assert.equal(done.openPreview, true);
  assert.match(done.text, /召回 3 条纪事（《破庙借伞》《城南夜雨》等）.*1 段原文.*已精排/);
  assert.match(done.meta, /12ms · 520 tok/);

  // Background extraction takes visual precedence over lastCommit
  controller.syncHealth = { state: 'running', scope: 'extract', message: '正在归档 #5~#8 楼...' };
  const ext = controller.getLiveStatusBarState();
  assert.equal(ext.tone, 'busy');
  assert.match(ext.text, /正在归档 #5~#8 楼/);

  // Error shows error tone
  controller.syncHealth = { state: 'error', scope: 'extract', message: '归档失败：429 限流' };
  const errState = controller.getLiveStatusBarState();
  assert.equal(errState.tone, 'error');
  assert.match(errState.text, /429 限流/);
});

test('v1.7.2 cross-device layout hardening: CSS locks tab bar height & iOS safe-areas, short viewports enable single-scroll fallback, and graph drag defers background refresh', async () => {
  const fs = await import('node:fs');
  const css = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  assert.match(css, /\.ttm-modal > :not\(\.ttm-body\)\s*\{[^}]*flex:\s*0 0 auto/);
  assert.match(css, /\.ttm-modal \.ttm-body\s*\{[^}]*min-height:\s*0/);
  assert.match(css, /100dvh/);
  assert.match(css, /safe-area-inset-top/);
  assert.match(css, /@media \(any-pointer: coarse\)[\s\S]*--ttm-control-size:\s*16px/);
  assert.match(css, /\.ttm-modal\.ttm-scroll-all/);
  assert.match(css, /\.ttm-modal\.is-fullscreen/);
  assert.match(css, /\.ttm-rel\s*\{/);
  assert.match(css, /\.ttm-trend\[data-trend="亲密"\]/);
  assert.match(css, /prefers-reduced-transparency:\s*reduce/);

  // Short-viewport fallback toggles `.ttm-scroll-all` when chrome leaves <200px for body
  const ctrl = { settings: mergeGlobalSettings({}), syncHealth: { state: 'idle' }, recallCoordinator: {} };
  const ui = new MemoryWorkbenchUI(ctrl);
  let scrollAllActive = false;
  const mockModal = {
    children: [
      { classList: { contains: () => false }, offsetHeight: 110 }, // header
      { classList: { contains: () => false }, offsetHeight: 50 },  // tabs
      { classList: { contains: (c) => c === 'ttm-body' }, offsetHeight: 400 },
    ],
    classList: { toggle: (cls, val) => { if (cls === 'ttm-scroll-all') scrollAllActive = Boolean(val); } },
  };
  const origWin = globalThis.window;
  globalThis.window = { innerHeight: 340, visualViewport: { height: 340, offsetTop: 0 } };
  try {
    ui.overlay = {
      style: { display: 'flex' },
      clientHeight: 340,
      querySelector: (s) => (s === '.ttm-modal' ? mockModal : null),
    };
    ui.syncOverlayViewport();
    assert.equal(scrollAllActive, true, '340px landscape viewport with 160px chrome must activate single-scroll fallback');

    ui.overlay.clientHeight = 820;
    globalThis.window.visualViewport.height = 820;
    ui.syncOverlayViewport();
    assert.equal(scrollAllActive, false, 'Tall desktop viewport must keep fixed header/tabs with body scroll');
  } finally {
    globalThis.window = origWin;
  }

  // Active graph drag defers background refreshIfOpen
  let renders = 0;
  ui.render = () => { renders++; };
  ui.isDraggingGraph = true;
  ui.refreshIfOpen();
  assert.equal(renders, 0);
  assert.equal(ui.pendingBackgroundRefresh, true);
});

test('v1.1.1 cross-audit UI hardening: full-width sections, host CSS/text-shadow/checkbox isolation, iOS 16px cascade, and fullscreen safe-area fit', async () => {
  const fs = await import('node:fs');
  const css = fs.readFileSync(new URL('../style.css', import.meta.url), 'utf8');
  assert.match(css, /#ttm-workbench-overlay,\s*#ttm-workbench-overlay \*[\s\S]*?text-shadow:\s*none;/);
  assert.match(css, /input\[type="checkbox"\]\.ttm-switch::before[\s\S]*?clip-path:\s*none;/);
  assert.match(css, /--ttm-control-size:\s*16px;/);
  assert.match(css, /\.ttm-modal\.is-fullscreen\s*\{[\s\S]*?width:\s*100%;/);
  assert.match(css, /\.ttm-modal\.ttm-scroll-all\s*>\s*\.ttm-header\s*\{[\s\S]*?position:\s*sticky;/);
  assert.match(css, /#ttm-workbench-overlay \.ttm-modal \.ttm-search-wrap input\[type="search"\][\s\S]*?padding-left:\s*31px;/);
  assert.doesNotMatch(css, /\.ttm-section[\s\S]{0,220}max-width:\s*960px;/);
});

test('saving the scene panel keeps inventory variants, locks, quest progress and companion cards', async () => {
  const { controller } = await import('../index.js');
  const c = new controller.constructor();
  c.stableId = 'rpg';
  c.ledger = createEmptyLedger('rpg');
  c.getCurrentTurnIndex = () => 8;
  c.chatHandle = { store: { async setJson({ value }) { this.saved = structuredClone(value); } } };
  Object.assign(c.ledger.rpg, {
    inventory: [{ name: '丹', owner: '甲', quality: '上', qty: 2, note: '回春', locked: true, lastChangedTurn: 3 },
      { name: '丹', owner: '乙', quality: '下', qty: 1, desc: '养气' }],
    quests: [{ name: '上山', title: '上山', status: 'active', stage: '山脚', progress: '1/3', note: '走小路' }],
    companions: [{ name: '甲', status: '受伤' }],
  });
  const { container, ui, click } = toolsFixture(c, true);
  ui.renderSceneTab(container);
  assert.match(container.innerHTML, /丹 \| 2 \| 甲 \| 上 \| 回春/);
  container.querySelector('#ttm-rpg-inv').value = '丹 | 3 | 乙 | 下 | 养气\n丹 | 2 | 甲 | 上 | 回春';
  container.querySelector('#ttm-rpg-quests').value = '上山 | active | 改道';
  await click('#ttm-save-rpg');
  const saved = c.chatHandle.store.saved.rpg;
  assert.deepEqual(saved.inventory.map(it => [it.owner, it.qty, it.lastChangedTurn]), [['乙', 3, 8], ['甲', 2, 3]]);
  assert.equal(saved.inventory[1].locked, true);
  assert.equal(saved.quests[0].progress, '1/3');
  assert.equal(saved.quests[0].note, '改道');
  assert.equal(saved.companions[0].status, '受伤');
});

async function sceneFixture(t) {
  const { controller } = await import('../index.js');
  const c = new controller.constructor();
  c.stableId = 'cards';
  c.ledger = createEmptyLedger('rpg');
  c.getCurrentTurnIndex = () => 9;
  c.chatHandle = { store: { async setJson({ value }) { this.saved = structuredClone(value); } } };
  const previous = globalThis.window;
  globalThis.window = { confirm: () => true };
  t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; });
  const { ui, container } = toolsFixture(c, true);
  ui.render = () => ui.renderSceneTab(container);
  ui.render();
  const fields = new Map();
  const editor = {
    set innerHTML(html) {
      this.html = html;
      for (const field of fields.values()) field.isConnected = false;
      fields.clear();
      for (const match of html.matchAll(/<(input|textarea|select) [^>]*name="(\w+)"([^>]*)>/g)) {
        const [, tag, key, attrs] = match;
        const rest = html.slice(match.index + match[0].length);
        const value = tag === 'input' ? attrs.match(/value="([^"]*)"/)[1].replace(/[\r\n]/g, '')
          : tag === 'textarea' ? rest.split('</textarea>')[0].replace(/\r\n?/g, '\n')
            : rest.match(/value="([^"]*)" selected/)?.[1] || '';
        fields.set(`[name="${key}"]`, { value, isConnected: true, removeAttribute(name) { delete this[name]; } });
      }
    },
    get innerHTML() { return this.html; },
    querySelector: selector => fields.get(selector),
    querySelectorAll: () => fields.values(),
  };
  const action = (kind, action, index = null) => {
    const group = container.querySelector(`#ttm-state-${kind}`);
    const card = index === null ? null : { dataset: { index }, querySelector: () => editor };
    if (!card) group.querySelector = () => editor;
    const btn = { dataset: { action }, closest: () => card };
    return group.listeners.click({ target: { closest: () => btn } });
  };
  const save = async (kind, fields, index = null) => {
    await action(kind, index === null ? 'add' : 'edit', index);
    for (const [name, value] of Object.entries(fields)) {
      assert.ok(editor.innerHTML.includes(`name="${name}"`), name);
      editor.querySelector(`[name="${name}"]`).value = String(value);
    }
    await action(kind, 'save', index);
  };
  return { c, ui, container, editor, action, save };
}

test('authority cards persist through the controller, reject duplicate keys and preserve lock on failed save', async t => {
  const { c, ui, container, action, save } = await sceneFixture(t);
  c.ledger.mode = 'story';
  ui.render();
  assert.doesNotMatch(container.innerHTML, /ttm-state-companions/);
  const entry = { category: 'rule', key: '戒律', value: '禁飞' };
  await save('authority', entry);
  const store = c.chatHandle.store;
  const id = store.saved.authority[0].id;
  assert.equal(store.saved.authority[0].locked, true);
  assert.match(container.innerHTML, /规则[\s\S]*戒律[\s\S]*禁飞[\s\S]*已锁定/);
  await action('authority', 'lock', 0);
  assert.equal(store.saved.authority[0].locked, false);
  await save('authority', { ...entry, value: '禁言' }, 0);
  assert.deepEqual(store.saved.authority.map(e => [e.id, e.value, e.locked]), [[id, '禁言', false]]);
  await save('authority', entry);
  assert.equal(store.saved.authority[0].value, '禁言');
  const write = store.setJson;
  store.setJson = async () => { throw new Error('quota'); };
  await action('authority', 'lock', 0);
  assert.match(ui.statusMessage, /quota/);
  assert.deepEqual(c.ledger, store.saved);
  store.setJson = write;
  await action('authority', 'delete', 0);
  assert.deepEqual(store.saved.authority, []);
});

test('RPG cards edit and lock scalar keys, companions, inventory variants and quest progress independently', async t => {
  const { c, container, save, action } = await sceneFixture(t);
  const store = c.chatHandle.store;
  for (const [kind, key] of [['stats', '体力'], ['resources', '灵石']]) {
    await save(kind, { key, value: 8 });
    await action(kind, 'lock', 0);
    await save(kind, { key, value: 0 }, 0);
    assert.deepEqual(store.saved.rpg.lockedFields[kind], [key]);
    assert.equal(store.saved.rpg[kind][key], 0);
    await action(kind, 'lock', 0);
    assert.deepEqual(store.saved.rpg.lockedFields[kind], []);
  }
  const person = { name: '林晚', title: '峰主', realm: '筑基', affinity: 0, status: '闭关', gear: '玉佩、折扇', note: '旧友' };
  const item = { name: '玉符', qty: 2, quality: '上品', owner: '林晚', note: '传音' };
  const quest = { name: '访仙', status: 'active', stage: '山脚', progress: '1/3', deadline: '初七', note: '走小路' };
  await save('companions', person);
  await save('inventory', item);
  await save('inventory', { ...item, owner: '同门' });
  await save('quests', quest);
  const cards = container.innerHTML.split('id="ttm-save-cadence"')[0];
  for (const text of ['林晚', '峰主', '筑基', '好感 · 0', '闭关', '玉佩、折扇', '旧友', '玉符 × 2', '上品', '归属 · 林晚', '传音', '访仙', '进行中', '山脚', '1/3', '期限 · 初七', '走小路']) {
    assert.ok(cards.includes(text), text);
  }
  for (const kind of ['companions', 'inventory', 'quests']) await action(kind, 'lock', 0);
  await save('companions', { ...person, affinity: 25 }, 0);
  await save('inventory', { ...item, qty: 7 }, 0);
  await save('quests', { ...quest, progress: '3/3', status: 'done' }, 0);
  assert.match(container.innerHTML, /已完成/);
  const { companions, inventory, quests } = store.saved.rpg;
  assert.deepEqual(companions[0].gear, ['玉佩', '折扇']);
  assert.equal(companions[0].affinity, 25);
  assert.deepEqual(inventory.map(i => [i.owner, i.qty]), [['林晚', 7], ['同门', 2]]);
  assert.deepEqual([quests[0].title, quests[0].status, quests[0].progress, quests[0].deadline], ['访仙', 'done', '3/3', '初七']);
  for (const row of [companions[0], inventory[0], quests[0]]) assert.deepEqual([row.locked, row.lastChangedTurn], [true, 9]);
  for (const kind of ['companions', 'inventory', 'quests']) await action(kind, 'delete', 0);
  assert.deepEqual(store.saved.rpg.companions, []);
  assert.deepEqual(store.saved.rpg.quests, []);
  assert.deepEqual(store.saved.rpg.inventory.map(i => i.owner), ['同门']);
});

test('an in-flight archive may reorder inventory and change quantity while a user edits its note', async t => {
  const { c, ui, save } = await sceneFixture(t);
  const item = { name: '药', owner: '甲', quality: '上品', qty: 2, note: '止血' };
  c.ledger.rpg.inventory = [item];
  ui.render();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const archive = c.mutateAndPersistLedger(async cand => {
    cand.rpg.inventory[0].qty = 4;
    cand.rpg.inventory.unshift({ ...item, owner: '乙' });
    await gate;
  });
  const edit = save('inventory', { ...item, note: '包扎' }, 0);
  await new Promise(setImmediate);
  assert.deepEqual(c.ledger.rpg.inventory, [item]);
  release();
  await Promise.all([archive, edit]);
  assert.deepEqual(c.chatHandle.store.saved.rpg.inventory.map(i => [i.owner, i.qty, i.note]), [['乙', 2, '止血'], ['甲', 4, '包扎']]);
});

test('all state card text and inline editor attributes escape imported HTML; enum values cannot inject markup', async t => {
  const { c, ui, container, editor, action } = await sceneFixture(t);
  const payload = '"><img src=x onerror=alert(1)>&';
  const escaped = '&quot;&gt;&lt;img src=x onerror=alert(1)&gt;&amp;';
  const dirty = keys => Object.fromEntries(keys.map(k => [k, k + payload]));
  c.ledger.authority = [dirty(['id', 'category', 'key', 'value'])];
  Object.assign(c.ledger.rpg, {
    worldLabel: payload, stats: { [payload]: payload }, resources: { [payload]: payload },
    lockedFields: { stats: [payload], resources: [payload] },
    companions: [dirty(['name', 'title', 'realm', 'affinity', 'status', 'gear', 'note'])],
    inventory: [dirty(['name', 'qty', 'owner', 'quality', 'note'])],
    quests: [dirty(['name', 'title', 'status', 'stage', 'progress', 'deadline', 'note'])],
  });
  ui.render();
  assert.doesNotMatch(container.innerHTML, /<img/);
  const cards = container.innerHTML.split('id="ttm-save-cadence"')[0];
  for (const field of ['key', 'value', 'name', 'title', 'realm', 'affinity', 'status', 'gear', 'note', 'qty', 'owner', 'quality', 'stage', 'progress', 'deadline']) {
    assert.ok(cards.includes(field + escaped), field);
  }
  for (const kind of ['authority', 'stats', 'resources', 'companions', 'inventory', 'quests']) {
    await action(kind, 'edit', 0);
    assert.doesNotMatch(editor.innerHTML, /<img/);
    assert.ok(editor.innerHTML.includes(escaped), kind);
    await action(kind, 'cancel', 0);
  }
});

test('relationship and personal fact rows distinguish perspectives and escape both knowers and attributes', () => {
  const ui = new MemoryWorkbenchUI({});
  const row = (epistemic, knownBy) => ui.renderBondRowHtml({ id: 'id', object: '来访', epistemic, knownBy }, '甲');
  assert.doesNotMatch(row('fact', []), /ttm-perspective/);
  assert.match(row('rumor', []), /data-epistemic="rumor">传闻</);
  assert.match(row('secret', ['甲', '乙']), /秘辛 · 仅甲、乙知晓/);
  assert.match(row('belief', ['乙']), /乙以为/);
  const payload = '"><svg onload=alert(1)>';
  for (const scope of ['belief', 'secret', 'rumor', payload]) {
    const html = row(scope, [payload]);
    assert.doesNotMatch(html, /<svg/);
    assert.match(html, /&quot;&gt;&lt;svg onload=alert\(1\)&gt;/);
  }
});

test('manual perspective edits retire the selected version without overwriting a parallel rumor', async t => {
  const { c, ui, container } = await sceneFixture(t);
  const previous = globalThis.document;
  globalThis.document = { createElement: () => ({}), getElementById: () => null };
  t.after(() => { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; });
  const field = id => container.querySelector(`#ttm-nf-${id}`);
  container.querySelector('#ttm-svg-graph-wrap').appendChild = el => { container.emptyGraph = el; };
  container.querySelector('#ttm-rel-toggle-edit').setAttribute = (key, val) => { container[key] = val; };
  ui.renderRelationsTab(container);
  field('subj').value = '甲';
  field('pred').value = '身份';
  field('obj').value = '商人';
  field('epistemic').value = 'rumor';
  await field('add').listeners.click();
  field('obj').value = '船夫';
  field('epistemic').value = 'secret';
  field('known-by').value = '乙，丙、乙';
  await field('add').listeners.click();
  const secret = c.ledger.facts.find(f => f.epistemic === 'secret');
  assert.deepEqual(secret.knownBy, ['丙', '乙']);
  const inspector = container.querySelector('#ttm-graph-inspector');
  inspector.listeners.click({ target: { closest: () => ({ dataset: { editFact: secret.id } }) } });
  assert.equal(field('known-by').value, '丙、乙');
  field('epistemic').value = 'belief';
  field('known-by').value = '丁';
  await field('add').listeners.click();
  const facts = c.chatHandle.store.saved.facts;
  assert.deepEqual(facts.filter(f => f.validUntilTurn === null).map(f => [f.epistemic, f.object, f.knownBy]), [
    ['rumor', '商人', []], ['belief', '船夫', ['丁']],
  ]);
  assert.equal(facts.find(f => f.id === secret.id).supersededBy, facts.at(-1).id);
});

test('chronicle pages newest first, debounces full-history search and confirms deletion before saving', async t => {
  const { c, ui, container } = await sceneFixture(t);
  applyExtractionBatch(c.ledger, { episodes: Array.from({ length: 103 }, (_, i) => ({
    title: `纪事${i}`, summary: i ? '行路' : '青石桥旧约',
  })) }, { startTurn: 0, endTurn: 0 });
  const list = container.querySelector('#ttm-ep-list-wrap');
  const search = container.querySelector('#ttm-ep-search');
  const del = container.querySelector('[data-del-ep]');
  del.dataset = { delEp: c.ledger.episodes[0].id };
  const edit = container.querySelector('[data-edit-ep]');
  edit.dataset = { editEp: c.ledger.episodes.at(-1).id };
  list.querySelector = selector => selector.startsWith('#') && list.innerHTML.includes(`id="${selector.slice(1)}"`)
    ? container.querySelector(selector) : null;
  list.querySelectorAll = selector => {
    if (selector === '[data-del-ep]' && list.innerHTML.includes('青石桥旧约')) return [del];
    if (selector === '[data-edit-ep]') return [edit];
    return [];
  };
  ui.render = () => ui.renderEpisodesTab(container);
  ui.render();
  const titles = () => [...list.innerHTML.matchAll(/<h4 class="ttm-tl-title">纪事(\d+)<\/h4>/g)].map(m => Number(m[1]));
  const more = () => list.querySelector('#ttm-ep-more').listeners.click();
  assert.deepEqual(titles(), Array.from({ length: 50 }, (_, i) => 102 - i));
  assert.match(list.innerHTML, /加载更多（剩余 53 条）/);
  ui.editingEpisodeId = c.ledger.episodes.at(-1).id;
  ui.render();
  assert.doesNotMatch(list.innerHTML, /ttm-ep-more/);
  ui.editingEpisodeId = null;
  ui.render();
  more();
  assert.equal(titles().length, 100);
  assert.match(list.innerHTML, /剩余 3 条/);
  more();
  assert.equal(titles().length, 103);
  assert.doesNotMatch(list.innerHTML, /加载更多/);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const type = text => { search.value = text; search.listeners.input(); };
  type('行路');
  t.mock.timers.tick(100);
  type('青石桥');
  t.mock.timers.tick(149);
  assert.equal(titles().length, 103);
  t.mock.timers.tick(1);
  assert.deepEqual(titles(), [0]);
  type('');
  t.mock.timers.tick(150);
  assert.equal(titles().length, 50);
  type('旧约');
  edit.listeners.click();
  t.mock.timers.tick(150);
  assert.match(list.innerHTML, /ttm-ed-title" value="纪事102"/);
  type('行路');
  t.mock.timers.tick(150);
  assert.match(list.innerHTML, /ttm-ed-title" value="纪事102"/);
  list.querySelector('#ttm-ed-cancel').listeners.click();
  assert.match(list.innerHTML, /剩余 52 条/);
  search.listeners.compositionstart();
  type('旧约');
  t.mock.timers.tick(200);
  assert.equal(titles().length, 50);
  search.listeners.compositionend();
  t.mock.timers.tick(150);
  assert.deepEqual(titles(), [0]);
  t.mock.timers.reset();
  let accepted = false;
  window.confirm = message => { assert.match(message, /删除.*#1.*纪事0/); return accepted; };
  await del.listeners.click();
  assert.equal(c.ledger.episodes.length, 103);
  assert.equal(c.chatHandle.store.saved, undefined);
  accepted = true;
  await del.listeners.click();
  assert.equal(c.chatHandle.store.saved.episodes.length, 102);
  assert.deepEqual(titles(), []);
});

test('chronicle quotes use only grounded extraction text and escape hook content', async t => {
  const { c, ui, container } = await sceneFixture(t);
  applyExtractionBatch(c.ledger, { episodes: [{ title: '约定', summary: '归还', hook: '<img>还伞', quotes: ['甲：明天见', '无中生有'] }] },
    { startTurn: 0, endTurn: 0, sourceTurns: [{ turn: 0, speaker: '甲', body: '明天见' }] });
  c.ledger.episodes[0].pinned = true;
  const listWrap = container.querySelector('#ttm-ep-list-wrap');
  listWrap.querySelector = selector => listWrap.innerHTML.includes(selector.slice(1, -1)) ? container.querySelector(selector) : null;
  ui.renderEpisodesTab(container);
  const list = container.querySelector('#ttm-ep-list-wrap').innerHTML;
  assert.match(list, /<blockquote[^>]*>甲：明天见<\/blockquote>/);
  assert.match(list, /已置顶[\s\S]*未完伏笔 · &lt;img&gt;还伞/);
  assert.doesNotMatch(list, /无中生有|<img>/);
});

test('clock, trigger and heart-knot badges escape imported values', async t => {
  const { c, ui, container } = await sceneFixture(t);
  const attack = '<img src=x onerror=alert(1)>';
  applyExtractionBatch(c.ledger, { storyTimeDelta: 'days', episodes: [{ summary: '石门', hook: '开门',
    trigger: { type: 'item_gain', target: attack } }] }, { startTurn: 0, endTurn: 0 });
  c.ledger.storyClock.label = attack;
  ui.renderSceneTab(container);
  assert.match(container.innerHTML, /剧情时钟 · &lt;img/);
  assert.doesNotMatch(container.innerHTML, /<img/);
  const list = container.querySelector('#ttm-ep-list-wrap');
  list.querySelector = selector => list.innerHTML.includes(selector.slice(1, -1)) ? container.querySelector(selector) : null;
  ui.renderEpisodesTab(container);
  assert.match(list.innerHTML, /触发 · 获得&lt;img/);
  assert.doesNotMatch(list.innerHTML, /<img/);
  const row = ui.renderBondRowHtml({ predicate: '心结', epistemic: 'belief', knownBy: ['乙'], object: attack }, '心结');
  assert.match(row, /心结<\/span>[\s\S]*乙以为[\s\S]*&lt;img/);
  assert.doesNotMatch(row, /<img/);
});

test('quick RPG edits round-trip multiline values and separators without rewriting locks or hidden fields', async t => {
  const { c, ui, container } = await sceneFixture(t);
  applyExtractionBatch(c.ledger, { rpgPatch: {
    stats: { HP: 100, '心:情：值': '正常\nHP: 0', MP: 20 }, resources: { 钱: '2:3' },
    inventoryChanges: [{ name: '草|药', op: 'set', qty: 2, note: '止血\n药 | 5' }],
    questChanges: [{ title: '逃|跑', progress: '2/3', note: '山|谷' }],
  } }, { startTurn: 0, endTurn: 1 });
  const original = c.ledger.rpg;
  original.lockedFields.stats.push('HP');
  original.inventory[0].locked = original.quests[0].locked = true;
  ui.render();
  const field = id => container.querySelector(`#ttm-rpg-${id}`);
  const save = () => container.querySelector('#ttm-save-rpg').listeners.click();
  for (const id of ['stats', 'res', 'inv', 'quests']) {
    const html = container.innerHTML.split(`id="ttm-rpg-${id}"`)[1].split('</textarea>')[0];
    field(id).value = html.slice(html.indexOf('>') + 1).replaceAll('&quot;', '"');
  }
  field('stats').value = field('stats').value.replace('MP: 20', 'MP: 21');
  field('inv').value += '\n符 | 1 | 备用';
  field('quests').value += '\n休整 | active | 等待';
  await save();
  const saved = c.chatHandle.store.saved.rpg;
  assert.deepEqual(saved.stats, { ...original.stats, MP: 21 });
  assert.equal(saved.resources.钱, '2:3');
  assert.deepEqual(saved.inventory[0], original.inventory[0]);
  assert.deepEqual(saved.quests[0], original.quests[0]);
  assert.deepEqual(saved.sources.stats.HP, [0, 1]);
  assert.equal(saved.sources.stats.MP, undefined);
  for (const [id, value] of [['stats', 'HP: 100\nHP: 0'], ['stats', 'HP: 0'], ['stats', 'HP: 100\n坏行'],
    ['inv', '药 | 2 | 备注 | 多余'], ['quests', '任务 | active | 1\n任务 | done | 2'], ['quests', '任务 | bad | 1']]) {
    const prev = field(id).value;
    field(id).value = value;
    await save();
    assert.match(ui.statusMessage, /失败/);
    assert.deepEqual(c.ledger.rpg, saved);
    field(id).value = prev;
  }
});

test('archive, retry, backfill and vector completion preserve open editors and blurred drafts until dismissed', async t => {
  const previous = globalThis.window;
  globalThis.window = { confirm: () => true };
  t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; });
  for (const [button, selector] of [['#ttm-hdr-extract', '.ttm-state-editor'], ['#ttm-health-retry', '#ttm-rel-edit-drawer'],
    ['#ttm-bf-start', '[data-ttm-draft]'], ['#ttm-bf-rescan-range', '#ttm-rpg-quick'], ['#ttm-vec-repair', '.ttm-state-editor'],
    ['#ttm-vec-adopt', '#ttm-rel-edit-drawer'], ['#ttm-emb-rebuild', '[data-ttm-draft]']]) {
    let finish;
    const task = new Promise(resolve => { finish = resolve; });
    const { ui, container, click } = toolsFixture({
      chatEpoch: 1, ledger: createEmptyLedger(), chatHandle: {}, getCurrentTurnIndex: () => 2,
      syncHealth: { state: 'error', scope: 'extract', failedRange: { startTurn: 0, endTurn: 1 } },
      manualExtractNow: () => task, retryFailedExtraction: () => task, runLegacyBackfill: () => task, rescanTurnRange: () => task,
      repairVectorIndexNow: () => task, adoptArchivedHiddenFloorsNow: () => task, rebuildVectorIndexNow: () => task,
    }, true);
    let draft = null;
    const editor = { value: '尚未保存' };
    ui.activeTab = 'tools';
    ui.overlay = {
      style: { display: 'flex' },
      set innerHTML(html) { draft = null; this.html = html; },
      querySelector(s) {
        if (s === '#ttm-tab-body') return container;
        if (s === '#ttm-hdr-extract' || s === '#ttm-health-retry') return container.querySelector(s);
        return draft && s.includes(draft) ? editor : null;
      },
    };
    ui.render = MemoryWorkbenchUI.prototype.render;
    ui.render();
    const pending = click(button);
    await Promise.resolve();
    draft = selector;
    finish({ totalEpisodes: 2, totalBatches: 1, totalEligible: 3, totalFacts: 1 });
    await pending;
    assert.equal(ui.overlay.querySelector(selector)?.value, '尚未保存', button);
    assert.equal(ui.pendingBackgroundRefresh, true);
    draft = null;
    ui.ctrl.ledger.lastExtractedTurn = 2;
    ui.refreshIfOpen();
    assert.match(ui.overlay.html, /已归档 #3/);
    assert.equal(ui.pendingBackgroundRefresh, false);
  }
});

test('locked card identities migrate in undo and sparse history, never duplicating on rollback', async t => {
  const { c, ui, action, save } = await sceneFixture(t);
  applyExtractionBatch(c.ledger, { rpgPatch: {
    stats: { HP: 8 }, resources: { 铜币: 1 }, inventoryChanges: [{ name: '丹', owner: '甲', quality: '下', op: 'set', qty: 2 }],
    companionChanges: [{ name: '乙', status: '同行' }], questChanges: [{ title: '采药' }],
  } }, { startTurn: 0, endTurn: 0 });
  ui.render();
  const changes = { stats: { key: '气血' }, resources: { key: '银两' }, inventory: { name: '药', owner: '乙', quality: '上' },
    companions: { name: '丙' }, quests: { name: '炼药' } };
  for (const kind of Object.keys(changes)) await action(kind, 'lock', 0);
  applyExtractionBatch(c.ledger, {}, { startTurn: 1, endTurn: 1 });
  for (const [kind, fields] of Object.entries(changes)) await save(kind, fields, 0);
  for (const sparse of [false, true]) {
    const restored = normalizeLedger(c.chatHandle.store.saved);
    if (sparse) restored.undoLog = [];
    rollbackLedgerToTurn(restored, 0);
    const { stats, resources, inventory, companions, quests } = restored.rpg;
    assert.deepEqual(stats, { 气血: 8 });
    assert.deepEqual(resources, { 银两: 1 });
    assert.deepEqual(inventory.map(i => [i.name, i.owner, i.quality, i.qty, i.locked]), [['药', '乙', '上', 2, true]]);
    assert.deepEqual(companions.map(i => [i.name, i.locked]), [['丙', true]]);
    assert.deepEqual(quests.map(i => [i.title, i.locked]), [['炼药', true]]);
  }
});

test('saving affinity preserves untouched multiline private status despite DOM newline normalization', async t => {
  const { c, ui, action, editor } = await sceneFixture(t);
  const status = '内应\r\n密令青龙';
  c.ledger.rpg.companions.push({ name: '阿青' });
  applyExtractionBatch(c.ledger, { rpgPatch: { companionChanges: [{ name: '阿青', status }] } }, { startTurn: 0, endTurn: 0 });
  ui.render();
  await action('companions', 'edit', 0);
  assert.equal(editor.querySelector('[name="status"]').value, '内应\n密令青龙');
  editor.querySelector('[name="affinity"]').value = '10';
  await action('companions', 'save', 0);
  const saved = c.chatHandle.store.saved;
  assert.equal(saved.rpg.companions[0].status, status);
  assert.deepEqual(saved.rpg.companions[0].sources.status, [0, 0]);
  assert.deepEqual(visibleModelState(saved, [{ is_system: true }]).rpg.companions[0].affinity, 10);
  assert.equal(visibleModelState(saved, [{ is_system: true }]).rpg.companions[0].status, undefined);
});

test('a pending lock cannot close another editor, and a saved card cannot clear a separate draft', async t => {
  const { c, ui, action, editor, save } = await sceneFixture(t);
  await save('authority', { category: 'world', key: '位置', value: '码头' });
  const gate = Promise.withResolvers();
  const store = c.chatHandle.store;
  const write = store.setJson;
  store.setJson = async args => { await gate.promise; await write.call(store, args); };
  const pending = action('authority', 'lock', 0);
  await action('companions', 'add');
  editor.querySelector('[name="name"]').value = '阿青';
  const other = { value: '现场草稿' };
  ui.overlay.querySelector = s => s.includes('.ttm-state-editor') && !editor.hidden ? editor : s.includes('[data-ttm-draft]') ? other : null;
  ui.render = () => { other.value = ''; };
  gate.resolve();
  await pending;
  assert.equal(editor.hidden, false);
  assert.equal(other.value, '现场草稿');
  await action('companions', 'save');
  assert.equal(store.saved.rpg.companions[0].name, '阿青');
  assert.equal(editor.hidden, true);
  assert.equal(other.value, '现场草稿');
});

test('drawer archive failure only updates status when a workbench draft has opened', async t => {
  const gate = Promise.withResolvers();
  const ui = new MemoryWorkbenchUI({ manualExtractNow: () => gate.promise });
  const previous = globalThis.document;
  const button = { addEventListener(_, fn) { this.click = fn; } };
  globalThis.document = {
    getElementById: id => id === 'extensions_settings' ? { appendChild() {} } : null,
    createElement: () => ({ querySelector: s => s === '#ttm-quick-extract-btn' ? button : null }),
  };
  t.after(() => { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; });
  ui.mountMenuTriggers();
  const pending = button.click();
  const draft = { value: '未保存' };
  ui.overlay = { style: { display: 'flex' }, querySelector: s => s.includes('.ttm-state-editor') ? draft : null };
  ui.render = () => { draft.value = ''; };
  gate.reject(new Error('offline'));
  await pending;
  assert.match(ui.statusMessage, /offline/);
  assert.equal(draft.value, '未保存');
});

test('legacy and expanded rescan confirmations cover only affected private dialogue, before sending', async t => {
  const chat = Array.from({ length: 6 }, (_, i) => ({ mes: `楼${i}`, is_system: i !== 3 }));
  chat[1].tt_memory_hidden = true;
  chat[4].role = 'tool';
  const ledger = createEmptyLedger();
  applyExtractionBatch(ledger, { episodes: [{ summary: '过去', startTurn: 1, endTurn: 2 }] }, { startTurn: 0, endTurn: 2 });
  let sent = 0, accepted = false;
  const run = async opts => { opts.checkHidden?.(3, 5); sent++; return { totalEpisodes: 1 }; };
  const { container, click } = toolsFixture({ ledger, chatEpoch: 1, getCurrentTurnIndex: () => 5,
    getChatArray: () => chat, runLegacyBackfill: run, rescanTurnRange: run }, true);
  const previous = globalThis.window;
  const prompts = [];
  globalThis.window = { confirm: msg => { prompts.push(msg); return accepted; } };
  t.after(() => { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; });
  assert.doesNotMatch(container.innerHTML, /id="ttm-bf-include-hidden"[^>]*checked/);
  container.querySelector('#ttm-bf-include-hidden').checked = true;
  await click('#ttm-bf-start');
  assert.match(prompts[0], /#4–#6.*1 个隐藏.*手动 \/hide.*后勤模型/);
  container.querySelector('#ttm-bf-range-start').value = '3';
  container.querySelector('#ttm-bf-range-end').value = '3';
  await click('#ttm-bf-rescan-range');
  assert.match(prompts[1], /#1–#3.*2 个隐藏/);
  assert.equal(sent, 0);
  accepted = true;
  await click('#ttm-bf-start');
  assert.equal(sent, 1);
  chat[5].is_system = false;
  await click('#ttm-bf-start');
  assert.equal(prompts.length, 3);
  assert.equal(sent, 2);
});

test('manual scene and portrait edits do not expose unchanged hidden fields or tags', async t => {
  const { c, ui, container } = await sceneFixture(t);
  applyExtractionBatch(c.ledger, { scene: { timeAndPlace: '旧址', atmosphere: '旧气氛' },
    dossiers: [{ name: '张三', core: '旧身份', summary: '旧近况', tags: ['旧标签'] }],
  }, { startTurn: 0, endTurn: 1 });
  ui.renderSceneTab(container);
  container.querySelector('#ttm-sc-timeplace').value = '手填地点';
  container.querySelector('#ttm-sc-atmo').value = '旧气氛';
  await container.querySelector('#ttm-save-scene').listeners.click();
  container.querySelectorAll = () => [];
  ui.renderGraphInspector(container, 1, ['张三']);
  container.querySelector('.ttm-dos-edit-box').remove = () => {};
  container.querySelector('#ttm-dos-core').value = '旧身份';
  container.querySelector('#ttm-dos-sum').value = '手填近况';
  container.querySelector('#ttm-dos-tags').value = '旧标签, 手填标签';
  await container.querySelector('#ttm-dos-save').listeners.click();
  const state = visibleModelState(normalizeLedger(c.chatHandle.store.saved), [{ is_system: true }, { is_system: true }]);
  assert.equal(state.scene.timeAndPlace, '手填地点');
  assert.equal(state.scene.atmosphere, undefined);
  assert.deepEqual(state.dossiers.张三, { name: '张三', core: '', summary: '手填近况', tags: ['手填标签'] });
});
