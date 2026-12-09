// TT-Memory ("岁时记") - Main Extension Entrypoint for TauriTavern / tt-server.

import {
  collectEligibleTurnsInRange,
  extractRangeIntoLedger,
} from './src/ai/extractor.js';
import {
  embedTexts,
  fetchLogisticsModels,
  testEmbeddingConnection,
  testLogisticsConnection,
} from './src/ai/llm-client.js';
import {
  reconcileAutoHide,
  restoreAllAutoHidden,
} from './src/core/hide-manager.js';
import {
  DEFAULT_GLOBAL_SETTINGS,
  detectRecommendedModeFromCard,
  getEffectiveAutoHide,
  getEffectiveInterval,
  getEffectiveKeepVisible,
  mergeGlobalSettings,
  rollbackLedgerToTurn,
} from './src/core/state.js';
import {
  TriviumMemoryGraph,
  getStContext,
  loadCurrentChatLedger,
  loadGlobalSettings,
  saveChatLedger,
  saveGlobalSettings,
  waitForTauriTavern,
} from './src/host/tt-host.js';
import {
  EXTENSION_PROMPT_KEY,
  RecallCoordinator,
} from './src/recall/recall-engine.js';
import { MemoryWorkbenchUI } from './src/ui/workbench.js';

class TtMemoryController {
  constructor() {
    this.tt = null;
    this.graph = null;
    this.settings = mergeGlobalSettings(DEFAULT_GLOBAL_SETTINGS);
    this.chatHandle = null;
    this.stableId = '';
    this.ledger = null;
    this.db = null;
    this.recallCoordinator = new RecallCoordinator();
    this.ui = new MemoryWorkbenchUI(this);
    this.extractQueue = Promise.resolve();
    this.backfillAbort = null;
    this.initialized = false;
  }

  getChatArray() {
    try {
      return getStContext().chat || [];
    } catch {
      return [];
    }
  }

  getCurrentTurnIndex() {
    return this.getChatArray().length - 1;
  }

  getUserName() {
    try {
      return getStContext().name1 || '玩家';
    } catch {
      return '玩家';
    }
  }

  getCharName() {
    try {
      return getStContext().name2 || '角色';
    } catch {
      return '角色';
    }
  }

  getCardBrief() {
    try {
      const ctx = getStContext();
      const fields = ctx.getCharacterCardFields?.() || {};
      return [fields.description, fields.personality, fields.scenario, fields.firstMes]
        .filter(Boolean)
        .join('\n')
        .slice(0, 1600);
    } catch {
      return '';
    }
  }

  setHostExtensionPrompt(text, position = 1, depth = 2, role = 0) {
    try {
      const ctx = getStContext();
      ctx.setExtensionPrompt(EXTENSION_PROMPT_KEY, text || '', position, depth, false, role);
    } catch (err) {
      console.warn('[TT-Memory] setExtensionPrompt failed:', err);
    }
  }

  makeEmbedFn() {
    if (!this.settings.embeddingApi?.enabled || !this.settings.embeddingApi?.dims) {
      return null;
    }
    return (texts) => embedTexts(texts, this.settings.embeddingApi);
  }

  async init() {
    if (this.initialized) return;
    this.initialized = true;
    this.tt = await waitForTauriTavern();
    this.graph = new TriviumMemoryGraph(this.tt.api.db);
    this.settings = await loadGlobalSettings();

    const ctx = getStContext();
    const { eventSource, eventTypes } = ctx;

    this.ui.mountMenuTriggers();
    await this.hydrateCurrentChat();

    eventSource.on(eventTypes.CHAT_CHANGED, () => {
      this.stopLegacyBackfill();
      this.hydrateCurrentChat().catch((err) => console.error('[TT-Memory] CHAT_CHANGED error:', err));
    });

    if (eventTypes.GENERATION_AFTER_COMMANDS) {
      eventSource.on(eventTypes.GENERATION_AFTER_COMMANDS, (_type, _params, dryRun) => {
        if (dryRun || !this.settings.enabled || !this.ledger || !this.stableId) return;
        this.recallCoordinator.startPrefetch({
          db: this.db,
          stableId: this.stableId,
          ledger: this.ledger,
          chat: this.getChatArray(),
          currentTurn: this.getCurrentTurnIndex(),
          settings: this.settings,
        });
      });
    }

    eventSource.on(eventTypes.MESSAGE_RECEIVED, () => {
      this.scheduleAutoExtractIfNeeded();
    });

    eventSource.on(eventTypes.MESSAGE_DELETED, () => {
      this.reconcileTimelineBounds().catch((err) => console.error('[TT-Memory] MESSAGE_DELETED rollback error:', err));
    });

    eventSource.on(eventTypes.MESSAGE_SWIPED, (mesId) => {
      this.onMessageSwiped(mesId).catch((err) => console.error('[TT-Memory] MESSAGE_SWIPED error:', err));
    });

    if (eventTypes.MESSAGE_EDITED) {
      eventSource.on(eventTypes.MESSAGE_EDITED, () => {
        this.recallCoordinator.invalidate();
      });
    }
  }

  async hydrateCurrentChat() {
    this.recallCoordinator.invalidate();
    const loaded = await loadCurrentChatLedger(this.settings.defaultMode);
    this.chatHandle = loaded.handle;
    this.stableId = loaded.stableId;
    this.ledger = loaded.ledger;
    this.db = null;

    if (!this.chatHandle || !this.ledger) {
      this.setHostExtensionPrompt('');
      this.ui.refreshIfOpen();
      return;
    }

    // Auto-recommend mode from character card on brand new chats
    if (
      this.settings.autoDetectMode
      && !this.ledger.modeManuallySet
      && this.ledger.lastExtractedTurn < 0
      && this.ledger.episodes.length === 0
    ) {
      const cardText = [this.getCardBrief(), this.getChatArray()[0]?.mes || ''].join('\n');
      this.ledger.mode = detectRecommendedModeFromCard(cardText);
    }

    await this.reconcileTimelineBounds();
    await this.syncGraphQuietly();
    await this.applyAutoHideNow();
    this.ui.refreshIfOpen();
  }

  async reconcileTimelineBounds() {
    if (!this.ledger || !this.chatHandle) return;
    const maxTurn = this.getCurrentTurnIndex();
    if (maxTurn < this.ledger.lastExtractedTurn) {
      const rb = rollbackLedgerToTurn(this.ledger, maxTurn);
      if (rb.rolledBack) {
        this.recallCoordinator.invalidate();
        await this.persistAndSyncGraph();
        this.ui.refreshIfOpen();
      }
    }
  }

  async onMessageSwiped(mesId) {
    if (!this.ledger || !this.chatHandle) return;
    const turn = Number.isInteger(Number(mesId)) ? Number(mesId) : this.getCurrentTurnIndex();
    // If the user swiped a floor that had already been extracted into ledger, roll back to turn - 1
    // so the abandoned swipe candidate's events/state never bleed into the new swipe!
    if (turn <= this.ledger.lastExtractedTurn) {
      rollbackLedgerToTurn(this.ledger, turn - 1);
      this.recallCoordinator.invalidate();
      await this.persistAndSyncGraph();
      this.ui.refreshIfOpen();
    }
  }

  async persistLedger() {
    if (!this.chatHandle || !this.ledger) return;
    await saveChatLedger(this.chatHandle, this.ledger);
    this.recallCoordinator.invalidate();
  }

  async syncGraphQuietly() {
    if (!this.graph || !this.stableId || !this.ledger) return null;
    try {
      this.db = await this.graph.syncLedgerToDb(
        this.stableId,
        this.ledger,
        this.settings.embeddingApi,
        this.makeEmbedFn(),
      );
      await saveChatLedger(this.chatHandle, this.ledger);
      return this.db;
    } catch (err) {
      console.warn('[TT-Memory] Graph sync warning:', err?.message || err);
      return null;
    }
  }

  async persistAndSyncGraph() {
    await this.persistLedger();
    await this.syncGraphQuietly();
  }

  async applyAutoHideNow() {
    if (!this.ledger) return 0;
    const chat = this.getChatArray();
    const res = reconcileAutoHide(chat, {
      enabled: this.settings.enabled && getEffectiveAutoHide(this.ledger, this.settings),
      lastExtractedTurn: this.ledger.lastExtractedTurn,
      keepVisibleTurns: getEffectiveKeepVisible(this.ledger, this.settings),
    });
    if (res.changedCount > 0) {
      await getStContext().saveChat?.();
    }
    return res.changedCount;
  }

  async restoreHiddenFloorsNow() {
    const chat = this.getChatArray();
    const res = restoreAllAutoHidden(chat);
    if (res.changedCount > 0) {
      await getStContext().saveChat?.();
    }
    return res.changedCount;
  }

  scheduleAutoExtractIfNeeded() {
    if (!this.settings.enabled || !this.ledger || this.ledger.autoExtract === false) return;
    const chat = this.getChatArray();
    const maxTurn = chat.length - 1;
    const startTurn = Math.max(0, this.ledger.lastExtractedTurn + 1);
    if (maxTurn < startTurn) return;

    const eligible = collectEligibleTurnsInRange(chat, startTurn, maxTurn);
    const interval = getEffectiveInterval(this.ledger, this.settings);
    if (eligible.length < interval) return;

    const targetStableId = this.stableId;
    this.extractQueue = this.extractQueue
      .then(() => this.runExtractionStep(targetStableId, startTurn, maxTurn))
      .catch((err) => console.warn('[TT-Memory] Background auto-extract failed:', err?.message || err));
  }

  async runExtractionStep(expectedStableId, startTurn, endTurn, { signal } = {}) {
    if (!this.ledger || this.stableId !== expectedStableId) return { abortedStale: true };
    const chat = this.getChatArray();
    if (chat.length - 1 < endTurn) return { abortedStale: true };

    const tailFingerprint = `${endTurn}:${chat[endTurn]?.mes?.length ?? 0}:${chat[endTurn]?.swipe_id ?? 0}`;
    const verifyStillCurrent = () => (
      this.stableId === expectedStableId
      && this.getChatArray().length - 1 >= endTurn
      && `${endTurn}:${this.getChatArray()[endTurn]?.mes?.length ?? 0}:${this.getChatArray()[endTurn]?.swipe_id ?? 0}` === tailFingerprint
    );

    const res = await extractRangeIntoLedger({
      ledger: this.ledger,
      chat,
      startTurn,
      endTurn,
      settings: this.settings,
      userName: this.getUserName(),
      charName: this.getCharName(),
      cardBrief: this.getCardBrief(),
      verifyStillCurrent,
      signal,
    });

    if (res.abortedStale) return res;

    await this.persistAndSyncGraph();
    await this.applyAutoHideNow();
    this.ui.refreshIfOpen();
    return res;
  }

  async manualExtractNow() {
    if (!this.ledger || !this.stableId) throw new Error('当前没有打开的聊天');
    const maxTurn = this.getCurrentTurnIndex();
    const startTurn = Math.max(0, this.ledger.lastExtractedTurn + 1);
    if (maxTurn < startTurn) {
      return { message: `全部楼层 (#1~#${maxTurn + 1}) 已归档完毕，无需重复记账` };
    }
    await this.runExtractionStep(this.stableId, startTurn, maxTurn);
    return { message: `成功归档 #${startTurn + 1}~#${maxTurn + 1} 楼！` };
  }

  async runLegacyBackfill({ batchSize = 8, onProgress = () => {} } = {}) {
    if (!this.ledger || !this.stableId) throw new Error('当前没有打开的聊天');
    this.stopLegacyBackfill();
    const controller = new AbortController();
    this.backfillAbort = controller;
    const expectedId = this.stableId;

    try {
      while (!controller.signal.aborted) {
        const maxTurn = this.getCurrentTurnIndex();
        const startTurn = Math.max(0, this.ledger.lastExtractedTurn + 1);
        if (startTurn > maxTurn) break;
        const endTurn = Math.min(maxTurn, startTurn + batchSize - 1);
        onProgress(`正在提炼 #${startTurn + 1} ~ #${endTurn + 1} / 共 ${maxTurn + 1} 楼...`);
        const res = await this.runExtractionStep(expectedId, startTurn, endTurn, { signal: controller.signal });
        if (res.abortedStale) throw new Error('聊天已切换或发生变动');
      }
    } finally {
      if (this.backfillAbort === controller) this.backfillAbort = null;
    }
  }

  stopLegacyBackfill() {
    if (this.backfillAbort) {
      this.backfillAbort.abort(new Error('用户已停止'));
      this.backfillAbort = null;
    }
  }

  async updateSettings(nextSettings) {
    this.settings = await saveGlobalSettings(nextSettings);
    this.recallCoordinator.invalidate();
    if (this.ledger) {
      await this.syncGraphQuietly();
      await this.applyAutoHideNow();
    }
  }

  async rebuildVectorIndexNow() {
    if (!this.ledger || !this.stableId || !this.graph) throw new Error('当前未打开聊天存档');
    if (this.ledger.indexMeta.namespace) {
      await this.graph.closeNamespace(this.ledger.indexMeta.namespace);
    }
    this.ledger.indexMeta.nodeMap = {};
    this.ledger.indexMeta.dirty = true;
    this.db = await this.graph.syncLedgerToDb(
      this.stableId,
      this.ledger,
      this.settings.embeddingApi,
      this.makeEmbedFn(),
    );
    await this.persistLedger();
  }

  async previewRecallNow() {
    if (!this.ledger || !this.stableId) throw new Error('当前未打开聊天存档');
    return this.recallCoordinator.executeRecall({
      db: this.db,
      stableId: this.stableId,
      ledger: this.ledger,
      chat: this.getChatArray(),
      currentTurn: Math.max(0, this.getCurrentTurnIndex()),
      settings: this.settings,
    });
  }

  fetchModelsForDraft(apiCfg) {
    return fetchLogisticsModels(apiCfg);
  }

  testLogisticsDraft(apiCfg) {
    return testLogisticsConnection(apiCfg);
  }

  testEmbeddingDraft(embCfg) {
    return testEmbeddingConnection(embCfg);
  }

  async onGenerateIntercept(_promptChat, _contextSize, _abort, type) {
    if (type === 'quiet') return;
    if (!this.settings.enabled || !this.ledger || !this.stableId) {
      this.setHostExtensionPrompt('');
      return;
    }
    await this.reconcileTimelineBounds();
    await this.recallCoordinator.prepareForGeneration({
      db: this.db,
      stableId: this.stableId,
      ledger: this.ledger,
      chat: this.getChatArray(),
      currentTurn: Math.max(0, this.getCurrentTurnIndex()),
      settings: this.settings,
      setPromptFn: (text, pos, depth, role) => this.setHostExtensionPrompt(text, pos, depth, role),
    }, type);
  }
}

const controller = new TtMemoryController();

globalThis.ttMemoryGenerateInterceptor = async function ttMemoryGenerateInterceptor(chat, contextSize, abort, type) {
  await controller.onGenerateIntercept(chat, contextSize, abort, type);
};

async function boot() {
  try {
    const ctx = getStContext();
    const start = () => controller.init().catch((err) => console.error('[TT-Memory] Init failed:', err));
    if (ctx.eventTypes?.APP_READY && typeof ctx.eventSource?.once === 'function') {
      ctx.eventSource.once(ctx.eventTypes.APP_READY, start);
    } else if (ctx.eventTypes?.APP_READY) {
      ctx.eventSource.on(ctx.eventTypes.APP_READY, start);
    } else {
      await start();
    }
  } catch {
    window.addEventListener('DOMContentLoaded', () => {
      controller.init().catch((err) => console.error('[TT-Memory] Deferred init failed:', err));
    }, { once: true });
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  boot();
}

export { controller };
