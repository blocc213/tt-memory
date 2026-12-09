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
