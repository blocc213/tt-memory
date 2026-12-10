import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryWorkbenchUI } from '../src/ui/workbench.js';
import { mergeGlobalSettings } from '../src/core/state.js';

function toolsFixture(overrides = {}) {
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
  const settings = mergeGlobalSettings({ logisticsApi: { model: 'saved-model' } });
  const ctrl = { settings, recallCoordinator: {}, ...overrides };
  const ui = new MemoryWorkbenchUI(ctrl);
  ui.render = () => ui.renderToolsTab(container);
  ui.render();
  const values = {
    '#ttm-logi-model': 'draft-model', '#ttm-logi-url': 'https://example.test/v1',
    '#ttm-logi-format': 'openai', '#ttm-logi-source': 'custom',
    '#ttm-emb-model': 'new-embedding', '#ttm-emb-format': 'openai',
  };
  for (const [key, value] of Object.entries(values)) container.querySelector(key).value = value;
  return { ui, ctrl, settings, container, click: (id) => container.querySelector(id).listeners.click() };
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
