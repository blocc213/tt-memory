import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryWorkbenchUI } from '../src/ui/workbench.js';
import { applyExtractionBatch, createEmptyLedger, mergeGlobalSettings } from '../src/core/state.js';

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
  ui.render = () => ui.renderToolsTab(container);
  ui.render();
  const values = savedForm ? {
    '#ttm-logi-model': settings.logisticsApi.model, '#ttm-logi-url': settings.logisticsApi.baseUrl,
    '#ttm-logi-key': settings.logisticsApi.apiKey, '#ttm-logi-format': settings.logisticsApi.format,
    '#ttm-logi-source': settings.logisticsApi.source, '#ttm-emb-format': settings.embeddingApi.format,
    '#ttm-emb-model': settings.embeddingApi.model,
  } : {
    '#ttm-logi-model': 'draft-model', '#ttm-logi-url': 'https://example.test/v1',
    '#ttm-logi-format': 'openai', '#ttm-logi-source': 'custom',
    '#ttm-emb-model': 'new-embedding', '#ttm-emb-format': 'openai',
  };
  for (const [key, value] of Object.entries(values)) container.querySelector(key).value = value;
  if (savedForm) {
    container.querySelector('#ttm-global-enabled').checked = settings.enabled;
    container.querySelector('#ttm-logi-proxy').checked = settings.logisticsApi.useTtProxy;
    container.querySelector('#ttm-raw-chunk-enabled').checked = settings.enableRawChunkFallback;
    container.querySelector('#ttm-emb-enabled').checked = settings.embeddingApi.enabled;
    container.querySelector('#ttm-emb-raw-chunks').checked = settings.embeddingApi.embedRawChunks;
  }
  return { ui, ctrl, settings, container, click: (id) => container.querySelector(id).listeners.click() };
}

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
