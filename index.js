// TT-Memory ("岁时记") - Main Extension Entrypoint for TauriTavern / tt-server.

import {
  collectEligibleTurnsInRange,
  extractRangeIntoLedger,
} from './src/ai/extractor.js';
import {
  embedTexts,
  explainApiError,
  fetchModelList,
  resolveEffectiveSubApi,
  testEmbeddingConnection,
  testLogisticsConnection,
  testRerankConnection,
} from './src/ai/llm-client.js';
import {
  getEffectiveChapters,
  polishChapterWithLlm,
  syncLocalChapters,
} from './src/core/chapters.js';
import {
  applyConsolidationProposals,
  proposeSleepConsolidation,
} from './src/core/consolidation.js';
import {
  adoptHiddenFloorsInRange,
  isEligibleForMemory,
  reconcileAutoHide,
  releaseAllManagedHideFlags,
  restoreAllAutoHidden,
} from './src/core/hide-manager.js';
import {
  DEFAULT_GLOBAL_SETTINGS,
  createEmptyLedger,
  detectRecommendedModeFromCard,
  getActiveFactsAtTurn,
  getEffectiveAutoHide,
  getEffectiveInterval,
  getEffectiveKeepVisible,
  mergeGlobalSettings,
  normalizeLedger,
  resolveCanonicalName,
  rollbackLedgerToTurn,
  undoConsolidationRun,
} from './src/core/state.js';
import {
  TriviumMemoryGraph,
  fnv1aHex,
  getStContext,
  loadCurrentChatLedger,
  loadGlobalSettings,
  saveChatLedger,
  saveGlobalSettings,
  waitForTauriTavern,
} from './src/host/tt-host.js';
import {
  EXTENSION_PROMPT_KEY,
  EXTENSION_STABLE_PROMPT_KEY,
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
    this.chatEpoch = 0;
    this.graphQueue = Promise.resolve();
    this.mutationQueue = Promise.resolve();
    this.lastConsolidationAttemptByChat = new Map();
    this.autoExtractRunning = false;
    this.autoExtractPending = false;
    this.rescanning = false;
    this.syncHealth = this.createIdleHealth();
    this.recallActivity = null; // { state: 'busy', text: string }
    this.recallActivitySeq = 0;
    this.activeRecallToken = 0;
    this.generateInterceptSeq = 0;
    this.vectorSyncState = { running: false, done: 0, total: 0, pct: 0, text: '' };
    this.vectorSyncAbort = null;
    this.vectorSyncCancelGen = 0;
    this.chatAbortController = new AbortController();
    this.ledgerMutationSeq = 0;
    this.lastToastKey = '';
    this.lastToastAt = 0;
  }

  cancelVectorSync() {
    this.vectorSyncCancelGen++;
    if (this.vectorSyncAbort) {
      this.vectorSyncAbort.abort(new Error('用户已取消向量同步'));
      this.vectorSyncAbort = null;
    }
    this.vectorSyncState = { running: false, done: 0, total: 0, pct: 0, text: '' };
    this.ui.updateInputStatusBar?.();
  }

  beginRecallActivity(epoch, text = '正在检索相关记忆...') {
    if (epoch !== this.chatEpoch) return 0;
    const token = ++this.recallActivitySeq;
    this.activeRecallToken = token;
    this.recallActivity = { state: 'busy', text };
    this.ui.updateInputStatusBar?.();
    return token;
  }

  endRecallActivity(epoch, token) {
    if (epoch !== this.chatEpoch || !token || this.activeRecallToken !== token) return;
    this.activeRecallToken = 0;
    this.recallActivity = null;
    this.ui.updateInputStatusBar?.();
  }

  makeRecallStageHandler(epoch, token, isAlive = null) {
    return (info) => {
      if (!info || epoch !== this.chatEpoch || !token || this.activeRecallToken !== token) return;
      if (isAlive && !isAlive()) return;
      if (info.stage === 'searching') {
        this.recallActivity = {
          state: 'busy',
          text: info.useVec ? '正在生成向量并检索相关记忆...' : '正在检索相关记忆...',
        };
        this.ui.updateInputStatusBar?.();
      } else if (info.stage === 'reranking') {
        this.recallActivity = {
          state: 'busy',
          text: `正在精排 ${info.candidateCount || 0} 条候选记忆...`,
        };
        this.ui.updateInputStatusBar?.();
      }
    };
  }

  getLiveStatusBarState() {
    if (!this.settings?.enabled || !this.ledger || !this.chatHandle) {
      return { visible: false, tone: 'idle', text: '', meta: '', actionTab: 'tools', openPreview: false };
    }
    if (this.recallActivity?.state === 'busy') {
      return {
        visible: true,
        tone: 'busy',
        text: this.recallActivity.text || '正在检索相关记忆...',
        meta: '召回中',
        actionTab: 'tools',
        openPreview: true,
      };
    }
    if (this.syncHealth?.state === 'running' || this.syncHealth?.state === 'retrying') {
      return {
        visible: true,
        tone: this.syncHealth.state === 'retrying' ? 'warn' : 'busy',
        text: this.syncHealth.message || '正在后台归档对话...',
        meta: this.syncHealth.state === 'retrying' ? '自动重试' : '后台记账',
        actionTab: 'tools',
        openPreview: false,
      };
    }
    if (this.vectorSyncState?.running) {
      return {
        visible: true,
        tone: 'busy',
        text: this.vectorSyncState.text || '正在同步向量索引...',
        meta: `${this.vectorSyncState.pct || 0}%`,
        actionTab: 'tools',
        openPreview: false,
      };
    }
    if (this.syncHealth?.state === 'error') {
      return {
        visible: true,
        tone: 'error',
        text: this.syncHealth.message || '记忆同步异常',
        meta: '点此查看/重试',
        actionTab: 'tools',
        openPreview: false,
      };
    }
    const last = this.recallCoordinator?.lastCommit;
    if (last) {
      const eps = last.episodes || [];
      const chunks = last.rawChunks || [];
      const rr = last.rerankReport;
      const elapsed = Number(last.elapsedMs);
      const speedTag = Number.isFinite(elapsed) && elapsed > 0
        ? (elapsed >= 1000 ? `${(elapsed / 1000).toFixed(1)}s · ` : `${Math.round(elapsed)}ms · `)
        : '';
      const totalTok = last.totalTokens ?? last.tokens ?? 0;
      if (eps.length > 0 || chunks.length > 0) {
        const titles = eps
          .slice(0, 2)
          .map((e) => (e?.title ? `《${String(e.title).slice(0, 10)}》` : ''))
          .filter(Boolean)
          .join('');
        const suffix = eps.length > 2 && titles ? '等' : '';
        const parts = [];
        if (eps.length > 0) parts.push(`召回 ${eps.length} 条纪事${titles ? `（${titles}${suffix}）` : ''}`);
        if (chunks.length > 0) parts.push(`${chunks.length} 段原文`);
        if (rr?.status === 'applied') parts.push('已精排');
        return {
          visible: true,
          tone: 'ok',
          text: `本轮已${parts.join(' · ')}`,
          meta: `${speedTag}${totalTok} tok · 预览`,
          actionTab: 'tools',
          openPreview: true,
        };
      }
      if (totalTok > 0) {
        return {
          visible: true,
          tone: 'ok',
          text: last.stableTokens > 0 && !(last.tokens > 0)
            ? '本轮已注入稳定编年史前缀与置顶核心'
            : '本轮已注入现场状态与人物关系（未触发远古纪事）',
          meta: `${speedTag}${totalTok} tok · 预览`,
          actionTab: 'tools',
          openPreview: true,
        };
      }
    }
    const epCount = this.ledger.episodes?.length || 0;
    const interval = getEffectiveInterval(this.ledger, this.settings);
    return {
      visible: true,
      tone: 'idle',
      text: epCount > 0
        ? `待命 · 已存档 ${epCount} 条纪事，发消息时自动联想召回`
        : `待命 · 尚无归档记忆（每 ${interval} 楼自动记账）`,
      meta: '打开工作台',
      actionTab: epCount > 0 ? 'episodes' : 'tools',
      openPreview: false,
    };
  }

  createIdleHealth() {
    return {
      state: 'idle', // 'idle' | 'running' | 'retrying' | 'ok' | 'error'
      scope: '', // 'extract' | 'embedding' | ''
      message: '',
      rawError: '',
      failedRange: null,
      updatedAt: Date.now(),
    };
  }

  setSyncHealth(patch, { epoch, stableId, toastLevel = '' } = {}) {
    if (epoch !== undefined && epoch !== this.chatEpoch) return;
    if (stableId && stableId !== this.stableId) return;
    const prev = this.syncHealth;
    this.syncHealth = {
      ...prev,
      ...patch,
      updatedAt: Date.now(),
    };
    this.ui.updateHealthIndicator?.();

    const wasBanner = prev.state === 'error' || prev.state === 'retrying';
    const isBanner = this.syncHealth.state === 'error' || this.syncHealth.state === 'retrying';
    if (wasBanner !== isBanner || (isBanner && prev.message !== this.syncHealth.message)) {
      if (this.ui.isUserEditingInput?.()) {
        if (isBanner && this.syncHealth.message) this.ui.setStatus?.(this.syncHealth.message);
      } else {
        this.ui.refreshIfOpen();
      }
    }

    if (toastLevel && this.syncHealth.message) {
      const now = Date.now();
      const dedupeKey = `${toastLevel}::${this.syncHealth.message}`;
      if (dedupeKey !== this.lastToastKey || now - this.lastToastAt > 8000) {
        this.lastToastKey = dedupeKey;
        this.lastToastAt = now;
        try {
          globalThis.toastr?.[toastLevel]?.(this.syncHealth.message, '岁时记 · 记忆同步提醒', {
            timeOut: 6500,
            escapeHtml: true,
          });
        } catch {
          // Host without toastr
        }
      }
    }
  }

  getChatState() {
    try {
      const ctx = getStContext();
      if (!ctx || !Array.isArray(ctx.chat)) return { ready: false, chat: [] };
      return { ready: true, chat: ctx.chat };
    } catch {
      return { ready: false, chat: [] };
    }
  }

  getChatArray() {
    return this.getChatState().chat;
  }

  isChatLoadedForLedger(chatState = this.getChatState(), ledger = this.ledger) {
    if (!chatState.ready) return false;
    const hasArchivedHistory = Boolean(
      ledger && (ledger.lastExtractedTurn >= 0 || (ledger.episodes?.length || 0) > 0 || (ledger.facts?.length || 0) > 0),
    );
    if (chatState.chat.length === 0 && hasArchivedHistory) return false;
    return true;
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

  setHostStablePrompt(text, position = 0, depth = 0, role = 0) {
    try {
      const ctx = getStContext();
      ctx.setExtensionPrompt(EXTENSION_STABLE_PROMPT_KEY, text || '', position, depth, false, role);
    } catch (err) {
      console.warn('[TT-Memory] setHostStablePrompt failed:', err);
    }
  }

  clearAllPrompts() {
    this.setHostExtensionPrompt('');
    this.setHostStablePrompt('');
  }


  async init() {
    if (this.initialized) return;
    this.initialized = true;
    try {
      this.tt = await waitForTauriTavern();
      this.graph = new TriviumMemoryGraph(this.tt.api.db);
      this.settings = await loadGlobalSettings();

      const ctx = getStContext();
      const { eventSource, eventTypes } = ctx;

      this.ui.mountMenuTriggers();

      if (!this.listenersBound) {
        this.listenersBound = true;
        eventSource.on(eventTypes.CHAT_CHANGED, () => {
          this.stopLegacyBackfill();
          this.hydrateCurrentChat().catch((err) => console.error('[TT-Memory] CHAT_CHANGED error:', err));
        });

        // Note: Recall runs once inside `onGenerateIntercept` AFTER ST appends the user's message
        // (prefetching on GENERATION_AFTER_COMMANDS ran before append, causing duplicate API calls & RPM waste).

        eventSource.on(eventTypes.MESSAGE_RECEIVED, () => {
          this.scheduleAutoExtractIfNeeded();
        });

        eventSource.on(eventTypes.MESSAGE_DELETED, (mesId) => {
          this.recallCoordinator.invalidate();
          this.clearAllPrompts();
          this.ui.updateInputStatusBar?.();
          const delTurn = Number.isInteger(Number(mesId)) ? Number(mesId) - 1 : null;
          this.reconcileTimelineBounds(delTurn, { explicitDelete: true }).catch((err) => console.error('[TT-Memory] MESSAGE_DELETED rollback error:', err));
        });

        eventSource.on(eventTypes.MESSAGE_SWIPED, (mesId) => {
          this.onMessageSwiped(mesId).catch((err) => console.error('[TT-Memory] MESSAGE_SWIPED error:', err));
        });

        if (eventTypes.MESSAGE_EDITED) {
          eventSource.on(eventTypes.MESSAGE_EDITED, (mesId) => {
            this.onMessageEdited(mesId).catch((err) => console.error('[TT-Memory] MESSAGE_EDITED error:', err));
          });
        }
      }
      await this.hydrateCurrentChat();
    } catch (err) {
      this.initialized = false;
      throw err;
    }
  }

  async hydrateCurrentChat() {
    const epoch = ++this.chatEpoch;
    if (this.chatAbortController && !this.chatAbortController.signal.aborted) {
      this.chatAbortController.abort(new Error('聊天已切换'));
    }
    this.chatAbortController = new AbortController();
    this.stopLegacyBackfill();
    this.cancelVectorSync();
    this.vectorSyncState = { running: false, done: 0, total: 0, pct: 0, text: '' };
    this.chatHandle = null;
    this.ledger = null;
    this.stableId = '';
    this.db = null;
    this.clearAllPrompts();
    this.ui.selectedGraphItem = null;
    this.ui.editingEpisodeId = null;
    this.ui.newEpisodeDraft = null;
    this.ui.episodeEditDraft = null;
    this.ui.dbInspection = null;
    this.ui.clearResetConfirm?.();
    this.autoExtractPending = false;
    this.syncHealth = this.createIdleHealth();
    this.recallActivity = null;
    this.activeRecallToken = 0;
    this.generateInterceptSeq++;
    this.ui.updateHealthIndicator?.();
    this.recallCoordinator.invalidate();
    this.ui.refreshIfOpen({ force: true });
    const loaded = await loadCurrentChatLedger(this.settings.defaultMode);
    if (epoch !== this.chatEpoch) return;
    this.chatHandle = loaded.handle;
    this.stableId = loaded.stableId;
    this.ledger = loaded.ledger;
    this.db = null;

    if (!this.chatHandle || !this.ledger) {
      this.clearAllPrompts();
      this.ui.refreshIfOpen({ force: true });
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

    const rbState = await this.reconcileTimelineBounds(null, { fromHydrate: true });
    if (epoch !== this.chatEpoch) return;
    if (rbState?.deferredHydrate) {
      this.ui.refreshIfOpen({ force: true });
      return;
    }
    if (this.settings.enabled) {
      await this.syncGraphQuietly();
      if (epoch !== this.chatEpoch) return;
    }
    await this.applyAutoHideNow();
    this.ui.refreshIfOpen({ force: true });
  }

  computeTurnContentHash(msg) {
    if (!msg || typeof msg !== 'object') return '';
    return fnv1aHex(`${msg.swipe_id ?? 0}|${msg.is_user ? 1 : 0}|${String(msg.mes ?? '')}`);
  }

  async reconcileTimelineBounds(overrideMaxTurn = null, { awaitGraphSync = true, explicitDelete = false, fromHydrate = false } = {}) {
    if (!this.ledger || !this.chatHandle) return { deferredHydrate: false };
    const chatState = this.getChatState();
    // Never destructively roll back an existing ledger when host chat is unavailable or transiently empty during hydrate
    if (!chatState.ready) return { deferredHydrate: false };
    if (!explicitDelete && !this.isChatLoadedForLedger(chatState, this.ledger)) return { deferredHydrate: fromHydrate };
    const chat = chatState.chat;
    const liveMax = chat.length - 1;
    // During initial hydrate/F5, a transiently truncated non-empty chat array shorter than the archived ledger
    // must not destructively wipe archived memories before host finishes loading or user confirms via send/delete.
    if (fromHydrate && !explicitDelete && this.ledger.lastExtractedTurn >= 0 && liveMax < this.ledger.lastExtractedTurn) {
      return { deferredHydrate: true };
    }
    let maxTurn = Number.isInteger(overrideMaxTurn) ? Math.min(liveMax, overrideMaxTurn) : liveMax;
    // Detect mid-chat single-message deletion or replacement by scanning persisted per-turn content hashes
    const hashes = this.ledger.turnHashes;
    if (hashes && typeof hashes === 'object' && this.ledger.lastExtractedTurn >= 0) {
      const scanHi = Math.min(this.ledger.lastExtractedTurn, maxTurn);
      for (let t = 0; t <= scanHi; t++) {
        const expected = hashes[String(t)];
        if (!expected) continue;
        const msg = chat[t];
        if (!msg) continue; // skip unloaded null history
        if (this.computeTurnContentHash(msg) !== expected) {
          maxTurn = Math.min(maxTurn, t - 1);
          break;
        }
      }
    }
    const prevWatermark = this.ledger.lastExtractedTurn;
    const deepDivergenceFloors = prevWatermark >= 0 ? Math.max(0, prevWatermark - maxTurn) : 0;
    {
      const rb = rollbackLedgerToTurn(this.ledger, maxTurn);
      if (rb.rolledBack) {
        this.recallCoordinator.invalidate();
        if (deepDivergenceFloors >= 100) {
          // Persist deep-rollback pause on ledger so switching chats cannot silently resume auto-extracting hundreds of floors!
          this.ledger.deepRollbackPaused = true;
          this.setSyncHealth({
            state: 'error',
            scope: 'rollback',
            message: `检测到中段大跨度删楼/变更（影响 ${deepDivergenceFloors} 楼），已回滚至 #${this.ledger.lastExtractedTurn + 1} 楼并暂停自动重扫以防误烧额度；请确认后手动点击归档、继续补齐或区间补扫恢复。`,
          }, { epoch: this.chatEpoch, stableId: this.stableId, toastLevel: 'warning' });
        }
        if (awaitGraphSync) {
          await this.persistAndSyncGraph();
        } else {
          await this.persistLedger();
          void this.syncGraphQuietly();
        }
        await this.applyAutoHideNow();
        this.ui.refreshIfOpen();
      }
    }
  }

  async onMessageSwiped(mesId) {
    if (!this.ledger || !this.chatHandle) return;
    this.recallCoordinator.invalidate();
    this.clearAllPrompts();
    const turn = Number.isInteger(Number(mesId)) ? Number(mesId) : this.getCurrentTurnIndex();
    // If the user swiped a floor that had already been extracted into ledger, roll back to turn - 1
    // so the abandoned swipe candidate's events/state never bleed into the new swipe!
    const rb = rollbackLedgerToTurn(this.ledger, turn - 1);
    if (rb.rolledBack) {
      this.recallCoordinator.invalidate();
      await this.persistAndSyncGraph();
      await this.applyAutoHideNow();
      this.ui.refreshIfOpen();
    }
  }

  async onMessageEdited(mesId) {
    if (!this.ledger || !this.chatHandle) return;
    this.recallCoordinator.invalidate();
    this.clearAllPrompts();
    const turn = Number.isInteger(Number(mesId)) ? Number(mesId) : -1;
    // Only auto-rollback L2 summary batch if the edit falls inside the latest undo batch;
    // for older archived floors, preserve L2 history while re-syncing TriviumDB so L1 raw_chunk nodes update immediately.
    const latestFrame = this.ledger.undoLog?.at(-1);
    if (latestFrame && turn >= latestFrame.startTurn && turn <= this.ledger.lastExtractedTurn) {
      const rb = rollbackLedgerToTurn(this.ledger, latestFrame.prevLastExtractedTurn);
      if (rb.rolledBack) {
        await this.persistAndSyncGraph();
        await this.applyAutoHideNow();
        this.ui.refreshIfOpen();
        return;
      }
    }
    if (turn >= 0 && turn <= this.ledger.lastExtractedTurn) {
      // Update persisted content hash synchronously BEFORE first await so next generation does not mistake this edit for mid-chat deletion!
      const editedMsg = this.getChatArray()[turn];
      if (editedMsg) {
        const nextHash = this.computeTurnContentHash(editedMsg);
        if (nextHash) {
          this.ledger.turnHashes ||= {};
          this.ledger.turnHashes[String(turn)] = nextHash;
        }
      }
      // Invalidate any L3 chapters covering or past the edited historical floor until rescanned
      const prevDirty = Number.isInteger(this.ledger.chapterBuild?.dirtyFrom) ? this.ledger.chapterBuild.dirtyFrom : Infinity;
      this.ledger.chapterBuild = {
        scannedThrough: Number.isInteger(this.ledger.chapterBuild?.scannedThrough) ? this.ledger.chapterBuild.scannedThrough : -1,
        dirtyFrom: Math.min(prevDirty, turn),
      };
      if (Array.isArray(this.ledger.chapters)) {
        this.ledger.chapters = this.ledger.chapters.filter((ch) => ch && Number.isInteger(ch.endTurn) && ch.endTurn < turn);
      }
      await this.persistLedger();
      await this.syncGraphQuietly();
      this.ui.refreshIfOpen();
    }
  }

  /**
   * Single canonical write funnel per controller instance: serializes every ledger persistence,
   * verifies chat epoch/identity/revision inside the lock, and bumps `ledgerMutationSeq` around I/O.
   */
  commitChatMutation(fn, {
    expectedEpoch = this.chatEpoch,
    expectedStableId = this.stableId,
    expectedLedger = this.ledger,
    expectedMutationSeq = null,
    invalidateRecall = true,
  } = {}) {
    const run = this.mutationQueue.then(async () => {
      if (
        !this.chatHandle
        || this.chatEpoch !== expectedEpoch
        || (expectedStableId && this.stableId !== expectedStableId)
        || (expectedLedger && this.ledger !== expectedLedger)
        || (expectedMutationSeq !== null && this.ledgerMutationSeq !== expectedMutationSeq)
      ) {
        return { committed: false, reason: 'stale' };
      }
      const liveHandle = this.chatHandle;
      this.ledgerMutationSeq++;
      const res = await fn({ handle: liveHandle, ledger: this.ledger });
      this.ledgerMutationSeq++;
      if (invalidateRecall && this.chatEpoch === expectedEpoch && this.chatHandle === liveHandle) {
        this.recallCoordinator.invalidate();
      }
      return { committed: true, result: res };
    });
    this.mutationQueue = run.catch(() => {});
    return run;
  }

  /**
   * Serialized atomic read-modify-write helper for Workbench user edits (add/edit/delete/toggle):
   * Clones live ledger INSIDE the lock, runs `mutator(candidate)`, persists `candidate` first,
   * re-checks chat identity after await, and only then publishes the mutated fields onto `live`.
   */
  async mutateAndPersistLedger(mutator, { expectedEpoch = this.chatEpoch, expectedLedger = this.ledger } = {}) {
    if (!this.chatHandle || this.chatEpoch !== expectedEpoch || this.ledger !== expectedLedger) {
      throw new Error('聊天已切换，已取消本次保存');
    }
    const expectedStableId = this.stableId;
    const res = await this.commitChatMutation(async ({ handle, ledger: live }) => {
      const candidate = JSON.parse(JSON.stringify(live));
      const out = await mutator(candidate);
      if (out === false) return { changed: false };
      await saveChatLedger(handle, candidate);
      if (this.chatEpoch !== expectedEpoch || this.chatHandle !== handle || this.stableId !== expectedStableId || this.ledger !== live) {
        return { staleAfterSave: true };
      }
      for (const k of Object.keys(live)) delete live[k];
      Object.assign(live, candidate);
      return { changed: true, value: out };
    }, { expectedEpoch, expectedStableId, expectedLedger });
    if (!res.committed || res.result?.staleAfterSave) {
      throw new Error('聊天已切换，已取消本次保存');
    }
    return res.result;
  }

  async persistLedger() {
    if (!this.chatHandle || !this.ledger) return { committed: false };
    const expectedEpoch = this.chatEpoch;
    const expectedStableId = this.stableId;
    const expectedLedger = this.ledger;
    const targetHandle = this.chatHandle;
    const snapshot = JSON.parse(JSON.stringify(this.ledger));
    const res = await this.commitChatMutation(async ({ handle, ledger }) => {
      await saveChatLedger(handle, ledger);
    }, { expectedEpoch, expectedStableId, expectedLedger });
    if (!res.committed) {
      // User already switched chats while queued: still persist captured snapshot to its own handle without touching active chat UI!
      await saveChatLedger(targetHandle, snapshot);
    }
    return res;
  }

  async persistCandidateLedger(candidate, { expectedEpoch = this.chatEpoch, expectedLedger = this.ledger } = {}) {
    if (!this.chatHandle || this.chatEpoch !== expectedEpoch || this.ledger !== expectedLedger) {
      throw new Error('聊天已切换，已取消本次保存');
    }
    const res = await this.commitChatMutation(async ({ handle }) => {
      await saveChatLedger(handle, candidate);
    }, { expectedEpoch, expectedStableId: this.stableId, expectedLedger });
    if (!res.committed) {
      throw new Error('聊天已切换，已取消本次保存');
    }
  }

  getEffectiveEmbeddingConfig(settings = this.settings) {
    return resolveEffectiveSubApi(settings?.embeddingApi, settings?.logisticsApi);
  }

  getEffectiveRerankConfig(settings = this.settings) {
    const emb = this.getEffectiveEmbeddingConfig(settings);
    return resolveEffectiveSubApi(settings?.rerankApi, emb, settings?.logisticsApi);
  }

  syncGraphQuietly({ forceWhenDisabled = false } = {}) {
    const { graph, stableId, ledger, chatHandle, settings, chatEpoch } = this;
    if (!graph || !stableId || !ledger || (!settings?.enabled && !forceWhenDisabled)) return Promise.resolve(null);
    const effectiveEmb = this.getEffectiveEmbeddingConfig(settings);
    const queuedCancelGen = this.vectorSyncCancelGen;
    const work = this.graphQueue.then(async () => {
      if (this.vectorSyncCancelGen !== queuedCancelGen) return null;
      const abortCtrl = new AbortController();
      this.vectorSyncAbort = abortCtrl;
      let wasRebuildBefore = false;
      let prevNamespace = '';
      try {
        if (this.ledger !== ledger || this.chatEpoch !== chatEpoch) return null;
        const original = JSON.stringify(ledger);
        const prevIndexMetaJson = JSON.stringify(ledger.indexMeta || {});
        wasRebuildBefore = Boolean(ledger.indexMeta?.rebuild);
        prevNamespace = ledger.indexMeta?.namespace || '';
        const snapshot = JSON.parse(original);
        const chatState = this.getChatState();
        // Defer graph sync completely when host chat is transiently empty for an existing ledger (prevents re-embedding hidden L2!)
        if (!this.isChatLoadedForLedger(chatState, ledger)) {
          return null;
        }
        const safeChatForSync = chatState.chat;
        const db = await graph.syncLedgerToDb(
          stableId,
          snapshot,
          effectiveEmb,
          effectiveEmb?.enabled
            ? (texts, opts = {}) => embedTexts(texts, effectiveEmb, { signal: opts.signal || abortCtrl.signal })
            : null,
          {
            chat: safeChatForSync,
            userName: this.getUserName(),
            charName: this.getCharName(),
            enableRawChunks: settings.enableRawChunkFallback !== false,
            signal: abortCtrl.signal,
            onProgress: ({ done, total }) => {
              if (this.ledger !== ledger || this.chatEpoch !== chatEpoch || this.vectorSyncCancelGen !== queuedCancelGen) return;
              const pct = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
              const wasRunning = this.vectorSyncState.running;
              this.vectorSyncState = {
                running: true,
                done,
                total,
                pct,
                text: `正在生成向量 ${done} / ${total} (${pct}%)`,
              };
              if (!wasRunning) {
                this.ui.updateInputStatusBar?.();
                this.ui.refreshIfOpen();
              } else {
                this.ui.updateVectorProgressDom?.();
              }
            },
          },
        );
        if (this.ledger !== ledger || this.chatEpoch !== chatEpoch) return null;
        const structuralReset = (Boolean(ledger.indexMeta?.rebuild) && !wasRebuildBefore)
          || (ledger.indexMeta?.namespace || '') !== prevNamespace;
        if (structuralReset) {
          // Explicit rollback/full-rebuild invalidated indexMeta mid-flight; let next queued sync rebuild cleanly
          ledger.indexMeta.rebuild = true;
          if (this.ledger === ledger) this.db = null;
          return null;
        }
        const indexMetaChanged = JSON.stringify(snapshot.indexMeta || {}) !== prevIndexMetaJson;
        if (JSON.stringify(ledger) !== original) {
          // New turns or harmless dirty flag changed while syncing; preserve completed vectors so next sync only embeds delta!
          // Merge ONLY indexMeta inside the single write funnel, re-checking rebuild/namespace/cancel INSIDE the lock!
          const nextMeta = { ...snapshot.indexMeta, dirty: true, rebuild: false };
          if (indexMetaChanged) {
            await this.commitChatMutation(async ({ handle, ledger: live }) => {
              if ((Boolean(live.indexMeta?.rebuild) && !wasRebuildBefore) || (live.indexMeta?.namespace || '') !== prevNamespace || this.vectorSyncCancelGen !== queuedCancelGen) {
                return false;
              }
              const cand = JSON.parse(JSON.stringify(live));
              cand.indexMeta = nextMeta;
              await saveChatLedger(handle, cand);
              if (this.chatEpoch === chatEpoch && this.ledger === live && !(Boolean(live.indexMeta?.rebuild) && !wasRebuildBefore)) {
                live.indexMeta = nextMeta;
              }
              return true;
            }, { expectedEpoch: chatEpoch, expectedStableId: stableId, expectedLedger: ledger, invalidateRecall: false });
          } else if (!(Boolean(ledger.indexMeta?.rebuild) && !wasRebuildBefore)) {
            ledger.indexMeta = nextMeta;
          }
          if (this.ledger === ledger && this.settings === settings) this.db = db;
          return db;
        }
        // Skip disk write completely on verified warm no-op syncs (zero write amplification & no stale-device clobber!)
        if (indexMetaChanged) {
          await this.commitChatMutation(async ({ handle, ledger: live }) => {
            if ((Boolean(live.indexMeta?.rebuild) && !wasRebuildBefore) || (live.indexMeta?.namespace || '') !== prevNamespace || this.vectorSyncCancelGen !== queuedCancelGen) {
              return false;
            }
            const cand = JSON.parse(JSON.stringify(live));
            cand.indexMeta = snapshot.indexMeta;
            await saveChatLedger(handle, cand);
            if (this.chatEpoch === chatEpoch && this.ledger === live && !(Boolean(live.indexMeta?.rebuild) && !wasRebuildBefore)) {
              live.indexMeta = snapshot.indexMeta;
            }
            return true;
          }, { expectedEpoch: chatEpoch, expectedStableId: stableId, expectedLedger: ledger, invalidateRecall: false });
        } else if (!(Boolean(ledger.indexMeta?.rebuild) && !wasRebuildBefore)) {
          ledger.indexMeta = snapshot.indexMeta;
        }
        if (this.ledger === ledger && this.settings === settings) this.db = db;
        if (this.syncHealth.scope === 'embedding') {
          this.setSyncHealth({ state: 'ok', scope: '', message: '', rawError: '', failedRange: null }, { epoch: chatEpoch, stableId });
        }
        return db;
      } catch (err) {
        const isCancelled = Boolean(
          abortCtrl.signal.aborted
          || this.vectorSyncCancelGen !== queuedCancelGen
          || err?.isUserAbort
          || /已取消/.test(String(err?.message || err)),
        );
        if (this.ledger === ledger && this.chatEpoch === chatEpoch) {
          const structuralReset = (Boolean(ledger.indexMeta?.rebuild) && !wasRebuildBefore)
            || (ledger.indexMeta?.namespace || '') !== prevNamespace;
          if (err?.partialIndexMeta && !structuralReset) {
            if (isCancelled) err.partialIndexMeta.rebuild = false;
            if (this.settings === settings) this.db = err.partialDb || null;
            try {
              await this.commitChatMutation(async ({ handle, ledger: live }) => {
                live.indexMeta = err.partialIndexMeta;
                await saveChatLedger(handle, live);
              }, { expectedEpoch: chatEpoch, expectedStableId: stableId, expectedLedger: ledger, invalidateRecall: false });
            } catch { /* ignore */ }
          } else if (!isCancelled) {
            // Avoid escalating ordinary sync errors to nuclear full-delete rebuild; clear commitId so next sync runs scan-and-reuse
            ledger.indexMeta.commitId = '';
            ledger.indexMeta.dirty = true;
            this.db = null;
          }
          if (!isCancelled) {
            console.warn('[TT-Memory] Graph sync warning:', err?.message || err);
            const label = settings.embeddingApi?.enabled ? '语义向量索引同步' : '本地检索库同步';
            this.setSyncHealth({
              state: 'error',
              scope: 'embedding',
              message: explainApiError(err, label),
              rawError: String(err?.message || err),
              failedRange: null,
            }, { epoch: chatEpoch, stableId, toastLevel: 'warning' });
          }
        }
        return null;
      } finally {
        if (this.vectorSyncAbort === abortCtrl) this.vectorSyncAbort = null;
        if (this.chatEpoch === chatEpoch && this.vectorSyncCancelGen === queuedCancelGen && this.vectorSyncState.running) {
          this.vectorSyncState = { running: false, done: 0, total: 0, pct: 0, text: '' };
          this.ui.updateInputStatusBar?.();
          this.ui.refreshIfOpen();
        }
      }
    });
    this.graphQueue = work;
    return work;
  }

  async persistAndSyncGraph() {
    const ledger = this.ledger;
    await this.persistLedger();
    if (this.ledger === ledger && this.settings?.enabled) {
      const db = await this.syncGraphQuietly();
      return { synced: Boolean(db) };
    }
    return { synced: false };
  }

  async applyAutoHideNow() {
    if (!this.ledger) return 0;
    const chat = this.getChatArray();
    const res = reconcileAutoHide(chat, {
      enabled: this.settings.enabled && getEffectiveAutoHide(this.ledger, this.settings),
      lastExtractedTurn: this.ledger.lastExtractedTurn,
      keepVisibleTurns: getEffectiveKeepVisible(this.ledger, this.settings),
      hysteresis: this.settings.autoHideHysteresis ?? 12,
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
    if (!this.settings.enabled || !this.ledger || !this.stableId || this.ledger.autoExtract === false) return;
    if (this.ledger.deepRollbackPaused) return;
    if (this.autoExtractRunning || this.rescanning) {
      this.autoExtractPending = true;
      return;
    }

    const chat = this.getChatArray();
    const maxTurn = chat.length - 1;
    const startTurn = Math.max(0, this.ledger.lastExtractedTurn + 1);
    if (maxTurn < startTurn) return;

    const eligible = collectEligibleTurnsInRange(chat, startTurn, maxTurn);
    const interval = getEffectiveInterval(this.ledger, this.settings);
    if (eligible.length < interval) return;

    this.autoExtractRunning = true;
    this.autoExtractPending = false;
    const expectedId = this.stableId;
    const expectedEpoch = this.chatEpoch;

    (async () => {
      try {
        let cur = Math.max(0, this.ledger?.lastExtractedTurn + 1);
        while (
          this.settings.enabled
          && !this.rescanning
          && this.ledger
          && this.ledger.autoExtract !== false
          && !this.ledger.deepRollbackPaused
          && this.stableId === expectedId
          && this.chatEpoch === expectedEpoch
          && cur <= this.getCurrentTurnIndex()
        ) {
          const stepInterval = getEffectiveInterval(this.ledger, this.settings);
          const maxStep = Math.max(stepInterval * 2, 10);
          const hi = Math.min(this.getCurrentTurnIndex(), cur + maxStep - 1);
          const res = await this.runExtractionStep(expectedId, cur, hi);
          if (res?.abortedStale) break;
          cur = Math.max(cur + 1, (this.ledger?.lastExtractedTurn ?? hi) + 1);

          // Stop once remaining unarchived turns are fewer than the configured interval
          const remaining = collectEligibleTurnsInRange(this.getChatArray(), cur, this.getCurrentTurnIndex());
          if (remaining.length < stepInterval) break;
        }
      } catch (err) {
        console.warn('[TT-Memory] Background auto-extract failed:', err?.message || err);
      } finally {
        this.autoExtractRunning = false;
        if (this.autoExtractPending) {
          this.autoExtractPending = false;
          if (this.settings.enabled && this.ledger && this.ledger.autoExtract !== false) {
            this.scheduleAutoExtractIfNeeded();
          }
        }
      }
    })();
  }

  runExtractionStep(expectedStableId, startTurn, endTurn, options = {}) {
    const epoch = this.chatEpoch;
    const work = this.extractQueue.then(() => (
      epoch === this.chatEpoch
        ? this.extractStep(expectedStableId, startTurn, endTurn, options)
        : { abortedStale: true }
    ));
    this.extractQueue = work.catch(() => {});
    return work;
  }

  async extractStep(expectedStableId, startTurn, endTurn, {
    signal,
    includeHidden = false,
    allowReextract = false,
    skipAutoHide = false,
    retireEpisodeIdsOnSuccess = null,
  } = {}) {
    if (!this.ledger || this.stableId !== expectedStableId) return { abortedStale: true };
    const ledger = this.ledger;
    if (!allowReextract) {
      startTurn = Math.max(startTurn, ledger.lastExtractedTurn + 1);
    }
    if (startTurn > endTurn) return { skipped: true, eligibleCount: 0, episodesCount: 0, factsCount: 0 };
    const chat = this.getChatArray();
    if (chat.length - 1 < endTurn) return { abortedStale: true };
    if (chat.slice(startTurn, endTurn + 1).some((msg) => !msg)) {
      throw new Error('待归档范围包含未加载的历史楼层，请加载后再试');
    }
    const epoch = this.chatEpoch;
    const chatSignal = this.chatAbortController?.signal || null;
    const stepAbort = new AbortController();
    const forwardAbort = (src) => {
      if (!stepAbort.signal.aborted) stepAbort.abort(src.reason || new Error('请求已取消'));
    };
    const onCallerAbort = () => forwardAbort(signal);
    const onChatAbort = () => forwardAbort(chatSignal);
    if (signal?.aborted) onCallerAbort();
    else signal?.addEventListener('abort', onCallerAbort, { once: true });
    if (chatSignal?.aborted) onChatAbort();
    else chatSignal?.addEventListener('abort', onChatAbort, { once: true });
    const stepSignal = stepAbort.signal;

    // Track content + memory eligibility (so manual user hide aborts commit/retry while auto-hide does not)
    const fingerprint = () => JSON.stringify(
      this.getChatArray().slice(startTurn, endTurn + 1).map((m) => (m ? {
        mes: m.mes ?? '',
        name: m.name ?? '',
        is_user: Boolean(m.is_user),
        role: m.role ?? '',
        swipe_id: m.swipe_id ?? 0,
        eligible: isEligibleForMemory(m, { includeHidden }),
      } : null)),
    );
    const original = fingerprint();
    const lastExtractedTurn = ledger.lastExtractedTurn;
    const verifyStillCurrent = () => (
      !stepSignal.aborted && this.chatEpoch === epoch && this.ledger === ledger
      && (allowReextract || ledger.lastExtractedTurn === lastExtractedTurn)
      && fingerprint() === original
    );

    const isMidRangeRepair = Boolean(allowReextract);
    const failedRangeMeta = { startTurn, endTurn, includeHidden, allowReextract };
    this.setSyncHealth({
      state: 'running',
      scope: 'extract',
      message: `正在归档 #${startTurn + 1}~#${endTurn + 1} 楼...`,
      failedRange: failedRangeMeta,
    }, { epoch, stableId: expectedStableId });

    // Capture content hashes BEFORE calling the LLM so mid-flight edits can never be stamped onto old summaries
    const preBatchHashes = {};
    for (let t = startTurn; t <= endTurn; t++) {
      const h = this.computeTurnContentHash(chat[t]);
      if (h) preBatchHashes[String(t)] = h;
    }
    let preApplySnapshot = null;
    let res;
    try {
      res = await extractRangeIntoLedger({
        ledger: this.ledger,
        chat,
        startTurn,
        endTurn,
        settings: this.settings,
        userName: this.getUserName(),
        charName: this.getCharName(),
        cardBrief: this.getCardBrief(),
        verifyStillCurrent,
        onBeforeApply: () => {
          // Snapshot right before synchronous mutation so concurrent saved UI edits are preserved if disk persist fails
          preApplySnapshot = JSON.stringify(ledger);
        },
        includeHidden,
        isMidRangeRepair,
        onRetry: ({ nextAttempt, maxAttempts, error, startTurn: s, endTurn: e }) => {
          this.setSyncHealth({
            state: 'retrying',
            scope: 'extract',
            message: `归档 #${s + 1}~#${e + 1} 楼遇到波动，正在自动重试 (${nextAttempt}/${maxAttempts})：${String(error?.message || error).slice(0, 60)}`,
            failedRange: { startTurn: s, endTurn: e, includeHidden, allowReextract },
          }, { epoch, stableId: expectedStableId });
        },
        signal: stepSignal,
      });
    } catch (err) {
      if (chatSignal?.aborted && !signal?.aborted) {
        return { abortedStale: true };
      }
      const isCancelled = Boolean(signal?.aborted || err?.isUserAbort || /已取消|用户已停止/.test(String(err?.message || err)));
      if (!isCancelled) {
        const humanMsg = explainApiError(err, `归档 #${startTurn + 1}~#${endTurn + 1} 楼`);
        this.setSyncHealth({
          state: 'error',
          scope: 'extract',
          message: humanMsg,
          rawError: String(err?.message || err),
          failedRange: failedRangeMeta,
        }, { epoch, stableId: expectedStableId, toastLevel: 'error' });
        const wrapped = new Error(humanMsg, { cause: err });
        throw wrapped;
      }
      this.setSyncHealth(this.createIdleHealth(), { epoch, stableId: expectedStableId });
      throw err;
    } finally {
      signal?.removeEventListener('abort', onCallerAbort);
      chatSignal?.removeEventListener('abort', onChatAbort);
    }

    // Staleness was already verified synchronously inside extractRangeIntoLedger right before applyExtractionBatch.
    // Never re-run verifyStillCurrent() here (applyExtractionBatch just advanced lastExtractedTurn!) and never overwrite concurrent edits!
    if (res.abortedStale || this.ledger !== ledger || this.chatEpoch !== epoch) {
      if (this.syncHealth.state === 'running' || this.syncHealth.state === 'retrying') {
        this.setSyncHealth(this.createIdleHealth(), { epoch, stableId: expectedStableId });
      }
      return { abortedStale: true };
    }

    // Stamp pre-extraction content hashes so future mid-chat deletions are caught accurately
    ledger.turnHashes ||= {};
    Object.assign(ledger.turnHashes, preBatchHashes);

    if (retireEpisodeIdsOnSuccess && retireEpisodeIdsOnSuccess.size > 0 && !res.skipped && res.episodesCount > 0) {
      // Preserve hook resolution timestamps from retired originals onto overlapping replacement episodes
      const retiredOverlaps = ledger.episodes.filter((ep) => retireEpisodeIdsOnSuccess.has(ep.id) && ep.endTurn <= endTurn);
      for (const createdEp of (res.applied?.createdEpisodes || [])) {
        if (!createdEp.hook) continue;
        const resolvedAt = retiredOverlaps
          .filter((old) => old.hookResolved && Number.isInteger(old.hookResolvedAtTurn) && old.hookResolvedAtTurn > endTurn
            && old.startTurn <= createdEp.endTurn && old.endTurn >= createdEp.startTurn)
          .reduce((mx, old) => Math.max(mx, old.hookResolvedAtTurn), -1);
        if (resolvedAt > endTurn) {
          createdEp.hookResolved = true;
          createdEp.hookResolvedAtTurn = resolvedAt;
        }
      }
      ledger.episodes = ledger.episodes.filter((ep) => {
        if (!retireEpisodeIdsOnSuccess.has(ep.id)) return true;
        if (ep.endTurn <= endTurn) {
          retireEpisodeIdsOnSuccess.delete(ep.id);
          return false;
        }
        return true;
      });
    }

    // Rebuild deterministic L3 chapters before canonical disk save (0 re-embed, never touches undoLog/nextSeq)
    const prevChapterIds = new Set((ledger.chapters || []).map((c) => c.id));
    syncLocalChapters(ledger, this.getChatArray());
    const newlySealedLocalChapters = (ledger.chapters || []).filter((c) => c.status === 'local' && !prevChapterIds.has(c.id));

    try {
      await this.persistLedger();
    } catch (saveErr) {
      // Canonical disk save failed: restore pre-apply fields in-place so live state matches disk without breaking ledger object identity
      if (this.ledger === ledger && this.chatEpoch === epoch && preApplySnapshot) {
        const restored = JSON.parse(preApplySnapshot);
        for (const k of Object.keys(ledger)) delete ledger[k];
        Object.assign(ledger, restored);
      }
      const humanMsg = explainApiError(saveErr, `保存归档 #${startTurn + 1}~#${endTurn + 1} 楼`);
      this.setSyncHealth({
        state: 'error',
        scope: 'extract',
        message: humanMsg,
        rawError: String(saveErr?.message || saveErr),
        failedRange: failedRangeMeta,
      }, { epoch, stableId: expectedStableId, toastLevel: 'error' });
      throw saveErr;
    }

    // Adopt hidden floors BEFORE graph sync so their L1 raw chunks are immediately indexed and searchable (#24)
    let adoptedCount = 0;
    if (includeHidden && !res.skipped) {
      adoptedCount = adoptHiddenFloorsInRange(chat, startTurn, endTurn);
    }

    if (this.ledger === ledger && this.chatEpoch === epoch) {
      await this.syncGraphQuietly();
    }
    if (this.ledger !== ledger || this.chatEpoch !== epoch) return { abortedStale: true };
    if (this.syncHealth.scope === 'extract') {
      this.setSyncHealth({ state: 'ok', scope: '', message: '', rawError: '', failedRange: null }, { epoch, stableId: expectedStableId });
    }
    if (!skipAutoHide) {
      const hiddenChanged = await this.applyAutoHideNow();
      if (adoptedCount > 0 && hiddenChanged === 0) {
        await getStContext().saveChat?.();
      }
      this.ui.refreshIfOpen();
      // Auto-polish newly sealed chapters in the background when enabled (skip during bulk backfill batches)
      if (this.settings.autoChapterLlm && newlySealedLocalChapters.length > 0 && !this.backfillAbort) {
        void this.polishChaptersInBackground(newlySealedLocalChapters.map((c) => c.id), epoch, ledger);
      }
      // Quietly run background sleep consolidation every >=100 floors on chapter seal when enabled
      if (this.settings.autoSleepConsolidation && newlySealedLocalChapters.length > 0 && !this.backfillAbort) {
        const lastLogTurn = (ledger.consolidationLog || []).at(-1)?.atTurn ?? -100;
        const lastAttemptTurn = this.lastConsolidationAttemptByChat.get(expectedStableId) ?? -100;
        const lastCheckTurn = Math.max(lastLogTurn, lastAttemptTurn);
        if ((ledger.lastExtractedTurn - lastCheckTurn) >= 100) {
          this.lastConsolidationAttemptByChat.set(expectedStableId, ledger.lastExtractedTurn);
          void this.runSleepConsolidationNow({ expectedEpoch: epoch, expectedLedger: ledger });
        }
      }
    } else if (adoptedCount > 0) {
      res.adoptedHiddenFloors = adoptedCount;
    }
    return res;
  }

  async polishChaptersInBackground(chapterIds, epoch, expectedLedger) {
    if (!Array.isArray(chapterIds) || chapterIds.length === 0) return { polished: 0, failed: 0 };
    let polished = 0;
    let failed = 0;
    const chatSignal = this.chatAbortController?.signal || null;
    for (const chId of chapterIds) {
      if (this.chatEpoch !== epoch || this.ledger !== expectedLedger || !this.settings.enabled) break;
      const target = (expectedLedger.chapters || []).find((c) => c.id === chId && c.status === 'local');
      if (!target) continue;
      const expectedFp = target.sourceFp;
      try {
        const res = await polishChapterWithLlm(target, expectedLedger, this.settings, {
          chat: this.getChatArray(),
          signal: chatSignal,
        });
        if (this.chatEpoch !== epoch || this.ledger !== expectedLedger) break;
        if (res.ok && res.chapter) {
          const commit = await this.commitChatMutation(async ({ handle, ledger: live }) => {
            // Require still status === 'local' with identical sourceFp so concurrent manual/bg polish never clobber!
            const idx = (live.chapters || []).findIndex((c) => c.id === chId && c.status === 'local' && c.sourceFp === expectedFp);
            if (idx < 0) return false;
            const cand = JSON.parse(JSON.stringify(live));
            cand.chapters[idx] = res.chapter;
            await saveChatLedger(handle, cand);
            if (this.chatEpoch !== epoch || this.chatHandle !== handle || this.ledger !== live) return false;
            live.chapters[idx] = res.chapter;
            return true;
          }, { expectedEpoch: epoch, expectedLedger });
          if (commit.committed && commit.result) polished++;
        } else {
          failed++;
        }
      } catch (err) {
        if (err?.name === 'AbortError') break;
        failed++;
      }
    }
    if (polished > 0 && this.chatEpoch === epoch && this.ledger === expectedLedger) {
      this.ui.refreshIfOpen();
    }
    return { polished, failed };
  }

  async polishAllLocalChaptersNow(onProgress = null) {
    if (!this.ledger || !this.stableId) throw new Error('当前没有打开的聊天');
    const epoch = this.chatEpoch;
    const ledger = this.ledger;
    const targets = getEffectiveChapters(ledger, this.getChatArray()).filter((c) => c.status === 'local');
    if (targets.length === 0) return { total: 0, polished: 0, failed: 0 };
    let polished = 0;
    let failed = 0;
    const chatSignal = this.chatAbortController?.signal || null;
    for (let i = 0; i < targets.length; i++) {
      if (this.chatEpoch !== epoch || this.ledger !== ledger) break;
      const ch = targets[i];
      onProgress?.({ current: i + 1, total: targets.length, title: ch.title });
      const res = await polishChapterWithLlm(ch, ledger, this.settings, {
        chat: this.getChatArray(),
        signal: chatSignal,
      });
      if (this.chatEpoch !== epoch || this.ledger !== ledger) break;
      if (res.ok && res.chapter) {
        const commit = await this.commitChatMutation(async ({ handle, ledger: live }) => {
          const cand = JSON.parse(JSON.stringify(live));
          syncLocalChapters(cand, this.getChatArray());
          const idx = (cand.chapters || []).findIndex((c) => c.id === ch.id && c.status === 'local' && c.sourceFp === ch.sourceFp);
          if (idx < 0) return false;
          cand.chapters[idx] = res.chapter;
          await saveChatLedger(handle, cand);
          if (this.chatEpoch !== epoch || this.chatHandle !== handle || this.ledger !== live) return false;
          live.chapters = cand.chapters;
          live.chapterBuild = cand.chapterBuild;
          return true;
        }, { expectedEpoch: epoch, expectedLedger: ledger });
        if (commit.committed && commit.result) polished++;
      } else {
        failed++;
      }
    }
    if (this.chatEpoch === epoch && this.ledger === ledger) {
      this.ui.refreshIfOpen();
    }
    return { total: targets.length, polished, failed };
  }

  async runSleepConsolidationNow({ expectedEpoch = this.chatEpoch, expectedLedger = this.ledger } = {}) {
    if (!this.ledger || !this.stableId || this.chatEpoch !== expectedEpoch || this.ledger !== expectedLedger) {
      return { applied: 0, skipped: true };
    }
    if (this.backfillAbort || this.consolidationInFlight) return { applied: 0, skipped: true };
    this.consolidationInFlight = true;
    const sid = this.stableId;
    try {
      this.lastConsolidationAttemptByChat.set(sid, expectedLedger.lastExtractedTurn);
      const chatSignal = this.chatAbortController?.signal || null;
      const proposed = await proposeSleepConsolidation(expectedLedger, this.settings, {
        chat: this.getChatArray(),
        signal: chatSignal,
      });
      if (!proposed.ok || proposed.proposals.length === 0) {
        return { applied: 0, reason: proposed.reason || 'empty' };
      }
      const commit = await this.commitChatMutation(async ({ handle, ledger: live }) => {
        const cand = JSON.parse(JSON.stringify(live));
        const appliedRes = applyConsolidationProposals(cand, proposed.proposals, {
          atTurn: cand.lastExtractedTurn,
          chat: this.getChatArray(),
          allowedFactIds: proposed.allowedFactIds,
          allowedHookIds: proposed.allowedHookIds,
          allowedEvidenceIds: proposed.allowedEvidenceIds,
        });
        if (appliedRes.applied > 0) {
          syncLocalChapters(cand, this.getChatArray());
          await saveChatLedger(handle, cand);
          if (this.chatEpoch !== expectedEpoch || this.chatHandle !== handle || this.ledger !== live) {
            return { applied: 0, staleAfterSave: true };
          }
          // Publish ONLY the fields owned by consolidation so concurrent dossier/scene edits are never clobbered
          live.facts = cand.facts;
          live.episodes = cand.episodes;
          live.chapters = cand.chapters;
          live.chapterBuild = cand.chapterBuild;
          live.consolidationLog = cand.consolidationLog;
          live.indexMeta.dirty = true;
        }
        return appliedRes;
      }, { expectedEpoch, expectedLedger });
      if (commit.committed && commit.result?.applied > 0 && !commit.result?.staleAfterSave) {
        await this.syncGraphQuietly();
        this.ui.refreshIfOpen();
        return commit.result;
      }
      return commit.result || { applied: 0 };
    } catch (err) {
      if (err?.name === 'AbortError') return { applied: 0, aborted: true };
      console.warn('[TT-Memory] Sleep consolidation failed:', err?.message || err);
      return { applied: 0, error: err?.message || String(err) };
    } finally {
      this.consolidationInFlight = false;
    }
  }

  async undoLastConsolidationNow(runId = null) {
    if (!this.ledger || !this.stableId) throw new Error('当前没有打开的聊天');
    const expectedEpoch = this.chatEpoch;
    const expectedLedger = this.ledger;
    const targetRunId = runId || (this.ledger.consolidationLog || []).at(-1)?.runId;
    if (!targetRunId) return { undone: false, restoredCount: 0 };
    const commit = await this.commitChatMutation(async ({ handle, ledger: live }) => {
      const cand = JSON.parse(JSON.stringify(live));
      const res = undoConsolidationRun(cand, targetRunId);
      if (res.undone) {
        syncLocalChapters(cand, this.getChatArray());
        await saveChatLedger(handle, cand);
        if (this.chatEpoch !== expectedEpoch || this.chatHandle !== handle || this.ledger !== live) {
          return { undone: false, restoredCount: 0, staleAfterSave: true };
        }
        // Publish ONLY the fields owned by consolidation undo so concurrent dossier/scene edits are never clobbered
        live.facts = cand.facts;
        live.episodes = cand.episodes;
        live.chapters = cand.chapters;
        live.chapterBuild = cand.chapterBuild;
        live.consolidationLog = cand.consolidationLog;
        live.indexMeta.dirty = true;
      }
      return res;
    }, { expectedEpoch, expectedLedger });
    if (commit.committed && commit.result?.undone && !commit.result?.staleAfterSave) {
      await this.syncGraphQuietly();
      this.ui.refreshIfOpen();
    }
    return commit.result || { undone: false, restoredCount: 0 };
  }

  async manualExtractNow({ expectedEpoch = this.chatEpoch, expectedLedger = this.ledger } = {}) {
    if (!this.ledger || !this.stableId) throw new Error('当前没有打开的聊天');
    if (this.chatEpoch !== expectedEpoch || this.ledger !== expectedLedger) {
      throw new Error('聊天已切换，已取消手动归档');
    }
    const expectedId = this.stableId;
    if (this.ledger.deepRollbackPaused) {
      this.ledger.deepRollbackPaused = false;
      await this.persistLedger();
      if (this.chatEpoch !== expectedEpoch || this.ledger !== expectedLedger || this.stableId !== expectedId) {
        throw new Error('聊天已切换，已取消手动归档');
      }
    }
    const maxTurn = this.getCurrentTurnIndex();
    const initialStart = Math.max(0, this.ledger.lastExtractedTurn + 1);
    if (maxTurn < initialStart) {
      return { message: `全部楼层 (#1~#${maxTurn + 1}) 已归档完毕；如需重扫旧楼层请用「后勤与旧档抢救」中的区间补扫或清空重扫` };
    }
    const maxStep = Math.max(getEffectiveInterval(this.ledger, this.settings) * 2, 12);
    let totalEpisodes = 0;
    let totalFacts = 0;
    let totalEligible = 0;
    let cur = initialStart;
    while (cur <= maxTurn) {
      if (this.chatEpoch !== expectedEpoch || this.stableId !== expectedId || !this.ledger) {
        throw new Error('聊天已切换或发生变动，未归档过期内容');
      }
      const hi = Math.min(maxTurn, cur + maxStep - 1);
      const res = await this.runExtractionStep(expectedId, cur, hi);
      if (res.abortedStale) throw new Error('聊天已切换或发生变动，未归档过期内容');
      if (!res.skipped) {
        totalEligible += res.eligibleCount || 0;
        totalEpisodes += res.episodesCount || 0;
        totalFacts += res.factsCount || 0;
      }
      cur = Math.max(hi + 1, (this.ledger?.lastExtractedTurn ?? hi) + 1);
    }
    if (totalEligible === 0) {
      return { message: `#${initialStart + 1}~#${maxTurn + 1} 楼无可提炼的可见对话（若楼层被其他插件隐藏，请用「旧存档扫描补建」勾选包含已隐藏楼层）` };
    }
    return { message: `成功归档 #${initialStart + 1}~#${maxTurn + 1} 楼（新增 ${totalEpisodes} 条事件、${totalFacts} 条关系/事实）！` };
  }

  async runLegacyBackfill({
    batchSize = 8,
    includeHidden = true,
    onProgress = () => {},
    expectedEpoch = this.chatEpoch,
    expectedLedger = this.ledger,
  } = {}) {
    if (!this.ledger || !this.stableId) throw new Error('当前没有打开的聊天');
    if (this.chatEpoch !== expectedEpoch || this.ledger !== expectedLedger) {
      throw new Error('聊天已切换，已取消旧档扫描');
    }
    const expectedId = this.stableId;
    batchSize = Math.floor(Number(batchSize));
    if (!Number.isFinite(batchSize) || batchSize < 1) throw new Error('扫描批次必须为正整数');

    const initialMax = this.getCurrentTurnIndex();
    if (initialMax < 0) throw new Error('当前聊天没有任何对话楼层');
    const initialStart = Math.max(0, this.ledger.lastExtractedTurn + 1);
    if (initialStart > initialMax) {
      throw new Error(`当前归档进度已达末尾 (#${initialMax + 1}/#${initialMax + 1})。若之前漏扫或删了记忆，请点右侧「🗑️ 清空当前档记忆」后重扫，或使用下方「区间补扫」！`);
    }

    if (this.rescanning) throw new Error('已有归档扫描任务正在进行，请稍候或先停止当前任务');
    this.stopLegacyBackfill();
    this.rescanning = true;
    if (this.ledger?.deepRollbackPaused) {
      this.ledger.deepRollbackPaused = false;
      try { await this.persistLedger(); } catch { /* continue */ }
      if (this.chatEpoch !== expectedEpoch || this.ledger !== expectedLedger || this.stableId !== expectedId) {
        this.rescanning = false;
        throw new Error('聊天已切换，已取消旧档扫描');
      }
    }
    const controller = new AbortController();
    this.backfillAbort = controller;

    let totalBatches = 0;
    let totalEligible = 0;
    let totalEpisodes = 0;
    let totalFacts = 0;
    let totalAdopted = 0;

    try {
      await this.extractQueue.catch(() => {});
      while (!controller.signal.aborted) {
        if (this.stableId !== expectedId || !this.ledger) throw new Error('聊天已切换');
        const maxTurn = this.getCurrentTurnIndex();
        const startTurn = Math.max(0, this.ledger.lastExtractedTurn + 1);
        if (startTurn > maxTurn) break;
        const endTurn = Math.min(maxTurn, startTurn + batchSize - 1);
        onProgress(`正在提炼 #${startTurn + 1} ~ #${endTurn + 1} / 共 ${maxTurn + 1} 楼（已入库 ${totalEpisodes} 条事件）...`);
        const res = await this.runExtractionStep(expectedId, startTurn, endTurn, {
          signal: controller.signal,
          includeHidden,
          skipAutoHide: true,
        });
        if (res.abortedStale) throw new Error('聊天已切换或发生变动');
        if (!res.skipped) {
          totalBatches++;
          totalEligible += res.eligibleCount || 0;
          totalEpisodes += res.episodesCount || 0;
          totalFacts += res.factsCount || 0;
          totalAdopted += res.adoptedHiddenFloors || 0;
        }
      }
      if (controller.signal.aborted) throw controller.signal.reason;
      if (totalEligible === 0) {
        throw new Error('扫描范围内未找到任何可提炼对话（若旧楼层是灰色隐藏状态，请勾选「包含已隐藏的灰色楼层」后再试）');
      }
      return { totalBatches, totalEligible, totalEpisodes, totalFacts };
    } finally {
      if (this.backfillAbort === controller) this.backfillAbort = null;
      this.rescanning = false;
      if (this.stableId === expectedId && this.ledger) {
        const hiddenChanged = await this.applyAutoHideNow();
        if (totalAdopted > 0 && hiddenChanged === 0) {
          await getStContext().saveChat?.();
        }
        this.ui.refreshIfOpen();
      }
      if (this.autoExtractPending) {
        this.autoExtractPending = false;
        this.scheduleAutoExtractIfNeeded();
      }
    }
  }

  async rescanTurnRange({
    startFloor,
    endFloor,
    batchSize = 8,
    includeHidden = true,
    onProgress = () => {},
    expectedEpoch = this.chatEpoch,
    expectedLedger = this.ledger,
  } = {}) {
    if (!this.ledger || !this.stableId) throw new Error('当前没有打开的聊天');
    if (this.chatEpoch !== expectedEpoch || this.ledger !== expectedLedger) {
      throw new Error('聊天已切换，已取消区间重扫');
    }
    const maxTurn = this.getCurrentTurnIndex();
    if (maxTurn < 0) throw new Error('当前聊天没有任何对话楼层');
    const sFloor = Math.floor(Number(startFloor));
    const eFloor = Math.floor(Number(endFloor));
    batchSize = Math.max(1, Math.min(25, Math.floor(Number(batchSize) || 8)));

    if (!Number.isInteger(sFloor) || !Number.isInteger(eFloor) || sFloor < 1 || eFloor < sFloor || sFloor > maxTurn + 1) {
      throw new Error(`请输入有效的楼层区间 (1 ~ ${maxTurn + 1})`);
    }
    const epoch = this.chatEpoch;
    const handle = this.chatHandle;
    const expectedId = this.stableId;
    const targetLedger = this.ledger;

    if (this.rescanning) throw new Error('已有归档扫描任务正在进行，请稍候或先停止当前任务');
    this.stopLegacyBackfill();
    this.rescanning = true;
    try {
      await this.extractQueue.catch(() => {});
      if (this.chatEpoch !== epoch || this.ledger !== targetLedger || this.stableId !== expectedId || this.chatHandle !== handle) {
        throw new Error('聊天已切换，已取消区间重扫');
      }

      let rangeStart = sFloor - 1;
      const liveMaxTurn = this.getCurrentTurnIndex();
      let rangeEnd = Math.min(liveMaxTurn, eFloor - 1);
      if (rangeEnd < rangeStart) throw new Error('所选楼层区间已超出当前聊天长度');

      // Expand range boundaries to cover any non-pinned episode partially overlapping [rangeStart..rangeEnd]
      // so multi-floor episodes are never half-truncated or leaked across batch seams.
      let expanded = true;
      while (expanded) {
        expanded = false;
        for (const ep of targetLedger.episodes) {
          if (ep.pinned) continue;
          if (ep.startTurn <= rangeEnd && ep.endTurn >= rangeStart) {
            const nextStart = Math.max(0, ep.startTurn);
            if (nextStart < rangeStart) {
              rangeStart = nextStart;
              expanded = true;
            }
            const nextEnd = Math.min(liveMaxTurn, ep.endTurn);
            if (nextEnd > rangeEnd) {
              rangeEnd = nextEnd;
              expanded = true;
            }
          }
        }
      }

      const chat = this.getChatArray();
      if (chat.slice(rangeStart, rangeEnd + 1).some((msg) => !msg)) {
        throw new Error('所选补扫范围包含未加载的历史楼层，请先向上滚动加载后再试');
      }

      const controller = new AbortController();
      this.backfillAbort = controller;
      const backupLedger = JSON.parse(JSON.stringify(targetLedger));
      const timelineFingerprint = () => JSON.stringify(
        this.getChatArray().map((m) => (m ? {
          mes: m.mes ?? '',
          swipe_id: m.swipe_id ?? 0,
          is_system: Boolean(m.is_system),
          tt_memory_hidden: Boolean(m.tt_memory_hidden),
        } : null)),
      );
      const initialTimelineFp = timelineFingerprint();

      // If rescan reaches or passes the current archive watermark, roll back cleanly to rangeStart - 1
      // so facts, scene, RPG and episodes all replay atomically from rangeStart;
      // for mid-range repairs, defer old-episode removal until each replacement batch actually succeeds!
      // Only run atomic tail replay when the requested range is contiguous with the current watermark;
      // if there is an unarchived gap before rangeStart (e.g. wm=0 and user asks #6-#6), scan ONLY the selected range (#25)!
      const isFullTailReplay = rangeEnd >= targetLedger.lastExtractedTurn && rangeStart <= targetLedger.lastExtractedTurn + 1;
      if (targetLedger.deepRollbackPaused) {
        targetLedger.deepRollbackPaused = false;
        try { await this.persistLedger(); } catch { /* continue */ }
      }
      const retireEpisodeIdsOnSuccess = new Set();
      let totalBatches = 0;
      let totalEligible = 0;
      let totalEpisodes = 0;
      let totalFacts = 0;
      let totalAdopted = 0;

      try {
        if (isFullTailReplay) {
          // Replay tail onto a PRIVATE candidate ledger so live `this.ledger`, disk, and DB stay untouched if any batch fails or concurrent edits/imports occur!
          const initialLedgerSeq = this.ledgerMutationSeq;
          const workingLedger = JSON.parse(JSON.stringify(targetLedger));
          rollbackLedgerToTurn(workingLedger, rangeStart - 1, { preservePinned: true });
          const replayStart = Math.max(0, workingLedger.lastExtractedTurn + 1);
          const chatSignal = this.chatAbortController?.signal || null;
          const runReplay = this.extractQueue.then(async () => {
            const replayAbort = new AbortController();
            const fwd = (src) => { if (!replayAbort.signal.aborted) replayAbort.abort(src.reason || new Error('已取消')); };
            const onCtrl = () => fwd(controller.signal);
            const onChat = () => fwd(chatSignal);
            if (controller.signal.aborted) onCtrl();
            else controller.signal.addEventListener('abort', onCtrl, { once: true });
            if (chatSignal?.aborted) onChat();
            else chatSignal?.addEventListener('abort', onChat, { once: true });
            try {
              for (let cur = replayStart; cur <= rangeEnd; cur += batchSize) {
                if (replayAbort.signal.aborted) break;
                if (this.chatEpoch !== epoch || this.stableId !== expectedId || this.ledger !== targetLedger) {
                  throw new Error('聊天已切换');
                }
                const hi = Math.min(rangeEnd, cur + batchSize - 1);
                onProgress(`正在补扫区间 #${cur + 1} ~ #${hi + 1} / 目标 #${rangeEnd + 1} 楼（已补回 ${totalEpisodes} 条事件）...`);
                const liveChat = this.getChatArray();
                const preHashes = {};
                for (let t = cur; t <= hi; t++) {
                  const h = this.computeTurnContentHash(liveChat[t]);
                  if (h) preHashes[String(t)] = h;
                }
                const verifyBatch = () => (
                  !replayAbort.signal.aborted
                  && this.chatEpoch === epoch
                  && this.stableId === expectedId
                  && this.ledger === targetLedger
                  && this.ledgerMutationSeq === initialLedgerSeq
                  && timelineFingerprint() === initialTimelineFp
                );
                let res;
                try {
                  res = await extractRangeIntoLedger({
                    ledger: workingLedger,
                    chat: liveChat,
                    startTurn: cur,
                    endTurn: hi,
                    settings: this.settings,
                    userName: this.getUserName(),
                    charName: this.getCharName(),
                    cardBrief: this.getCardBrief(),
                    verifyStillCurrent: verifyBatch,
                    includeHidden,
                    isMidRangeRepair: false,
                    signal: replayAbort.signal,
                  });
                } catch (err) {
                  const isCancelled = Boolean(controller.signal.aborted || err?.isUserAbort || /已取消|用户已停止/.test(String(err?.message || err)));
                  if (!isCancelled) {
                    const humanMsg = explainApiError(err, `归档 #${cur + 1}~#${hi + 1} 楼`);
                    this.setSyncHealth({
                      state: 'error',
                      scope: 'extract',
                      message: humanMsg,
                      rawError: String(err?.message || err),
                      failedRange: { startTurn: cur, endTurn: hi, includeHidden, allowReextract: false },
                    }, { epoch, stableId: expectedId, toastLevel: 'error' });
                    throw new Error(humanMsg, { cause: err });
                  }
                  throw err;
                }
                if (res.abortedStale) throw new Error('聊天已切换或发生变动');
                workingLedger.turnHashes ||= {};
                Object.assign(workingLedger.turnHashes, preHashes);
                if (!res.skipped) {
                  totalBatches++;
                  totalEligible += res.eligibleCount || 0;
                  totalEpisodes += res.episodesCount || 0;
                  totalFacts += res.factsCount || 0;
                }
              }
              if (controller.signal.aborted) throw controller.signal.reason;
              if (totalEligible === 0) {
                throw new Error(`#${sFloor}~#${rangeEnd + 1} 楼内没有可提炼的有效对话`);
              }
              if (
                this.chatEpoch !== epoch
                || this.stableId !== expectedId
                || this.ledger !== targetLedger
                || this.ledgerMutationSeq !== initialLedgerSeq
                || timelineFingerprint() !== initialTimelineFp
              ) {
                throw new Error('聊天已切换或发生变动');
              }
              // Atomic commit through single write funnel: persist candidate ledger FIRST, RE-CHECK chat identity after await, THEN publish!
              const commitRes = await this.commitChatMutation(async ({ handle: liveHandle }) => {
                if (timelineFingerprint() !== initialTimelineFp) {
                  throw new Error('聊天已切换或发生变动');
                }
                if (workingLedger.chapterBuild) workingLedger.chapterBuild.dirtyFrom = null;
                syncLocalChapters(workingLedger, this.getChatArray());
                await saveChatLedger(liveHandle, workingLedger);
                if (
                  this.chatEpoch !== epoch
                  || this.chatHandle !== liveHandle
                  || this.stableId !== expectedId
                  || this.ledger !== targetLedger
                ) {
                  return { staleAfterSave: true };
                }
                this.ledger = workingLedger;
                return { staleAfterSave: false };
              }, {
                expectedEpoch: epoch,
                expectedStableId: expectedId,
                expectedLedger: targetLedger,
                expectedMutationSeq: initialLedgerSeq,
              });
              if (!commitRes.committed || commitRes.result?.staleAfterSave) {
                throw new Error('聊天已切换或发生变动');
              }
              if (includeHidden) {
                totalAdopted = adoptHiddenFloorsInRange(this.getChatArray(), replayStart, rangeEnd);
              }
              await this.syncGraphQuietly();
              return { totalBatches, totalEligible, totalEpisodes, totalFacts };
            } finally {
              controller.signal.removeEventListener('abort', onCtrl);
              chatSignal?.removeEventListener('abort', onChat);
            }
          });
          this.extractQueue = runReplay.catch(() => {});
          return await runReplay;
        }

        for (const ep of targetLedger.episodes) {
          if (!ep.pinned && ep.startTurn >= rangeStart && ep.endTurn <= rangeEnd) {
            retireEpisodeIdsOnSuccess.add(ep.id);
          }
        }
        for (let cur = rangeStart; cur <= rangeEnd; cur += batchSize) {
          if (controller.signal.aborted) break;
          if (this.chatEpoch !== epoch || this.stableId !== expectedId || this.ledger !== targetLedger) {
            throw new Error('聊天已切换');
          }
          const hi = Math.min(rangeEnd, cur + batchSize - 1);
          onProgress(`正在补扫区间 #${cur + 1} ~ #${hi + 1} / 目标 #${rangeEnd + 1} 楼（已补回 ${totalEpisodes} 条事件）...`);
          const res = await this.runExtractionStep(expectedId, cur, hi, {
            signal: controller.signal,
            includeHidden,
            allowReextract: true,
            skipAutoHide: true,
            retireEpisodeIdsOnSuccess,
          });
          if (res.abortedStale) throw new Error('聊天已切换或发生变动');
          if (!res.skipped) {
            totalBatches++;
            totalEligible += res.eligibleCount || 0;
            totalEpisodes += res.episodesCount || 0;
            totalFacts += res.factsCount || 0;
            totalAdopted += res.adoptedHiddenFloors || 0;
          }
        }
        if (controller.signal.aborted) throw controller.signal.reason;
        if (totalEligible === 0) {
          throw new Error(`#${sFloor}~#${rangeEnd + 1} 楼内没有可提炼的有效对话`);
        }
        return { totalBatches, totalEligible, totalEpisodes, totalFacts };
      } finally {
        if (this.backfillAbort === controller) this.backfillAbort = null;
        if (this.chatEpoch === epoch && this.stableId === expectedId && this.ledger) {
          const hiddenChanged = await this.applyAutoHideNow();
          if (totalAdopted > 0 && hiddenChanged === 0) {
            await getStContext().saveChat?.();
          }
          this.ui.refreshIfOpen();
        }
      }
    } finally {
      this.rescanning = false;
      if (this.autoExtractPending) {
        this.autoExtractPending = false;
        this.scheduleAutoExtractIfNeeded();
      }
    }
  }

  async resetCurrentChatMemory() {
    if (!this.ledger || !this.chatHandle || !this.stableId) {
      throw new Error('当前没有打开的聊天存档');
    }
    const targetHandle = this.chatHandle;
    const targetSid = this.stableId;
    const targetChat = this.getChatArray();
    const prev = this.ledger;
    const ownerPrefix = `ttmem_${fnv1aHex(targetSid)}_`;
    const usedNamespaces = Array.from(new Set([
      prev.indexMeta?.namespace,
      ...(Array.isArray(prev.indexMeta?.knownNamespaces) ? prev.indexMeta.knownNamespaces : []),
    ].filter((ns) => typeof ns === 'string' && ns.startsWith(ownerPrefix))));

    this.stopLegacyBackfill();
    this.cancelVectorSync();
    this.rescanning = true;
    this.vectorSyncState = { running: false, done: 0, total: 0, pct: 0, text: '' };
    this.recallActivity = null;
    this.activeRecallToken = 0;
    this.generateInterceptSeq++;
    const resetEpoch = ++this.chatEpoch;
    this.recallCoordinator.invalidate();
    this.clearAllPrompts();

    const fresh = createEmptyLedger(prev.mode);
    fresh.modeManuallySet = prev.modeManuallySet;
    fresh.autoExtract = prev.autoExtract;
    fresh.extractInterval = prev.extractInterval;
    fresh.autoHide = prev.autoHide;
    fresh.keepVisibleTurns = prev.keepVisibleTurns;
    fresh.indexMeta = {
      ...prev.indexMeta,
      knownNamespaces: usedNamespaces,
      dirty: true,
      rebuild: true,
      nodeMap: {},
      fingerprints: {},
    };

    // Swap live state synchronously BEFORE any await so concurrent MESSAGE_RECEIVED/generation can never resurrect `prev`
    this.ledger = fresh;
    this.db = null;
    this.autoExtractPending = false;
    this.syncHealth = this.createIdleHealth();
    this.ui.updateHealthIndicator?.();

    try {
      await this.extractQueue.catch(() => {});
      // Persist clean ledger to targetHandle serialized through mutationQueue; restore `prev` if canonical save rejects
      try {
        const resetSave = this.mutationQueue.then(() => saveChatLedger(targetHandle, fresh));
        this.mutationQueue = resetSave.catch(() => {});
        await resetSave;
      } catch (saveErr) {
        if (this.chatEpoch === resetEpoch && this.ledger === fresh) {
          this.ledger = prev;
        }
        throw saveErr;
      }

      // Always purge secondary historical namespaces owned by targetSid (strictly gated by ownerPrefix)
      const activeNs = this.graph?.resolveProfileInfo?.(targetSid, this.getEffectiveEmbeddingConfig())?.namespace || '';
      const remainingNamespaces = activeNs ? [activeNs] : [];
      const failedOldNamespaces = [];
      for (const ns of usedNamespaces) {
        if (!ns || ns === activeNs || !ns.startsWith(ownerPrefix)) continue;
        try {
          const oldDb = await this.graph?.dbApi?.open?.(ns);
          const res = await oldDb?.query?.('MATCH (n) RETURN n');
          if (res?.type !== 'query' || !Array.isArray(res.rows)) {
            remainingNamespaces.push(ns);
            failedOldNamespaces.push(ns);
            continue;
          }
          for (const row of res.rows) {
            for (const value of Object.values(row)) {
              if (value?.type === 'node') await oldDb.delete(value.value.id);
            }
          }
          await oldDb.buildTextIndex?.();
        } catch {
          // Keep unpurged namespace recorded so a later reset can retry cleanup
          remainingNamespaces.push(ns);
          failedOldNamespaces.push(ns);
        }
      }
      fresh.indexMeta.knownNamespaces = Array.from(new Set(remainingNamespaces));
      try {
        const nsSave = this.mutationQueue.then(() => saveChatLedger(targetHandle, fresh));
        this.mutationQueue = nsSave.catch(() => {});
        await nsSave;
      } catch { /* ignore */ }

      if (this.chatEpoch !== resetEpoch || this.chatHandle !== targetHandle || this.stableId !== targetSid) {
        throw new Error('清空期间聊天已切换：原存档记忆与历史索引已清除，如需恢复原存档隐藏楼层请切回该存档操作');
      }

      const releaseRes = releaseAllManagedHideFlags(targetChat);
      if (releaseRes.changedCount > 0 || releaseRes.releasedAdopted > 0) {
        await getStContext().saveChat?.();
      }

      let activeDbSynced = true;
      if (this.chatEpoch === resetEpoch && this.ledger === fresh) {
        const syncedDb = await this.syncGraphQuietly({ forceWhenDisabled: true });
        activeDbSynced = Boolean(syncedDb);
        this.ui.refreshIfOpen({ force: true });
      }
      const indexCleared = failedOldNamespaces.length === 0 && activeDbSynced;
      return {
        restoredFloors: releaseRes.changedCount,
        indexCleared,
        failedNamespaces: failedOldNamespaces,
        activeDbSynced,
      };
    } finally {
      this.rescanning = false;
    }
  }

  stopLegacyBackfill() {
    if (this.backfillAbort) {
      this.backfillAbort.abort(new Error('用户已停止'));
      this.backfillAbort = null;
    }
  }

  async updateSettings(nextSettings, { awaitGraphSync = false } = {}) {
    const prevEmbKey = JSON.stringify(this.getEffectiveEmbeddingConfig());
    this.settings = await saveGlobalSettings(nextSettings);
    const nextEmbKey = JSON.stringify(this.getEffectiveEmbeddingConfig());
    if (prevEmbKey !== nextEmbKey) {
      // Cancel any queued/in-flight sync for the old embedding profile immediately so old provider quota is never burned
      this.cancelVectorSync();
      // Detach old DB handle immediately so recall never queries a mismatched embedding space
      this.db = null;
    }
    this.recallCoordinator.invalidate();
    if (!this.settings.enabled) {
      this.cancelVectorSync();
      this.clearAllPrompts();
      this.ui.updateInputStatusBar?.();
      if (this.ledger) await this.applyAutoHideNow();
      return;
    }
    this.ui.updateInputStatusBar?.();
    if (this.ledger) {
      await this.applyAutoHideNow();
      if (awaitGraphSync) {
        await this.syncGraphQuietly();
      } else {
        // Never block interactive UI Test/Save buttons on multi-batch full-archive embedding rebuilds!
        void this.syncGraphQuietly();
      }
    }
  }

  getVectorIndexIntegrity() {
    if (!this.ledger || !this.stableId || !this.graph) return null;
    return this.graph.getIntegritySummary?.(this.stableId, this.ledger, this.getEffectiveEmbeddingConfig(), {
      chat: this.getChatArray(),
      userName: this.getUserName(),
      charName: this.getCharName(),
      enableRawChunks: this.settings.enableRawChunkFallback !== false,
    }) || null;
  }

  async repairVectorIndexNow() {
    if (!this.ledger || !this.stableId || !this.graph) throw new Error('当前未打开聊天存档');
    const startCancelGen = this.vectorSyncCancelGen;
    const db = await this.syncGraphQuietly();
    const integrity = this.getVectorIndexIntegrity();
    if (!db) {
      if (this.vectorSyncCancelGen !== startCancelGen) throw new Error('用户已取消向量同步');
      throw new Error(this.syncHealth.message || '向量索引同步未完成，请检查向量 API 配置或重试');
    }
    if (integrity && integrity.missingTotal > 0) {
      throw new Error(this.syncHealth.message || `仍有 ${integrity.missingTotal} 条向量未入库`);
    }
    return integrity;
  }

  async rebuildVectorIndexNow() {
    if (!this.ledger || !this.stableId || !this.graph) throw new Error('当前未打开聊天存档');
    const startCancelGen = this.vectorSyncCancelGen;
    this.ledger.indexMeta.rebuild = true;
    const db = await this.syncGraphQuietly();
    if (!db) {
      if (this.vectorSyncCancelGen !== startCancelGen) throw new Error('用户已取消向量同步');
      throw new Error(this.syncHealth.message || '索引重建失败，请检查向量 API 配置');
    }
    return this.getVectorIndexIntegrity();
  }

  async retryFailedExtraction() {
    if (!this.ledger || !this.stableId) throw new Error('当前未打开聊天存档');
    if (this.syncHealth.scope === 'embedding') {
      await this.repairVectorIndexNow();
      return { message: '已增量补齐缺失的向量索引' };
    }
    const fr = this.syncHealth.failedRange;
    if (fr && Number.isInteger(fr.startTurn) && Number.isInteger(fr.endTurn) && fr.endTurn >= fr.startTurn) {
      if (fr.allowReextract) {
        const stats = await this.rescanTurnRange({
          startFloor: fr.startTurn + 1,
          endFloor: fr.endTurn + 1,
          includeHidden: Boolean(fr.includeHidden),
        });
        return { message: `已重试并修复 #${fr.startTurn + 1}~#${fr.endTurn + 1} 楼（新增或更新 ${stats.totalEpisodes || 0} 条事件）` };
      }
      const res = await this.runExtractionStep(this.stableId, fr.startTurn, fr.endTurn, {
        includeHidden: Boolean(fr.includeHidden),
        allowReextract: false,
      });
      if (res.abortedStale) throw new Error('聊天已切换或发生变动，未归档过期内容');
      return { message: `已重试并归档 #${fr.startTurn + 1}~#${fr.endTurn + 1} 楼（新增 ${res.episodesCount || 0} 条事件、${res.factsCount || 0} 条关系/事实）` };
    }
    return this.manualExtractNow();
  }

  exportLedgerBackup() {
    if (!this.ledger || !this.stableId) throw new Error('当前未打开聊天存档');
    const safeChar = String(this.getCharName() || 'chat').replace(/[^\w\u4e00-\u9fff-]+/g, '_').slice(0, 32);
    const stamp = new Date().toISOString().slice(0, 10);
    const payload = {
      schema: 'tt-memory-backup-v1',
      exportedAt: new Date().toISOString(),
      stableId: this.stableId,
      charName: this.getCharName(),
      chatTurns: Math.max(0, this.getCurrentTurnIndex() + 1),
      ledger: this.ledger,
    };
    return {
      filename: `tt-memory-${safeChar}-${stamp}.json`,
      jsonText: JSON.stringify(payload, null, 2),
    };
  }

  async importLedgerBackup(jsonText, {
    expectedEpoch = this.chatEpoch,
    expectedStableId = this.stableId,
    allowCrossChat = false,
  } = {}) {
    if (!this.chatHandle || !this.stableId) throw new Error('请先打开目标聊天存档后再导入记忆备份');
    if (this.chatEpoch !== expectedEpoch || this.stableId !== expectedStableId) {
      throw new Error('导入失败：选择备份文件后聊天存档已发生切换');
    }

    const initialHandle = this.chatHandle;
    const initialSid = this.stableId;
    const initialEpoch = this.chatEpoch;
    const initialMaxTurn = this.getCurrentTurnIndex();
    if (initialMaxTurn < 0) throw new Error('当前聊天没有任何对话楼层，无法导入记忆备份');

    let parsed;
    try {
      parsed = JSON.parse(String(jsonText || ''));
    } catch {
      throw new Error('导入失败：文件不是合法的 JSON 格式');
    }
    const isPlainObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
    const isWrappedBackup = isPlainObj(parsed) && parsed.schema === 'tt-memory-backup-v1';
    const rawLedger = isWrappedBackup
      ? (isPlainObj(parsed.ledger) ? parsed.ledger : null)
      : (isPlainObj(parsed) ? parsed : null);
    if (!rawLedger || !Array.isArray(rawLedger.episodes) || !Array.isArray(rawLedger.facts)) {
      throw new Error('导入失败：未识别为有效的岁时记记忆备份文件（缺少纪事或事实列表）');
    }
    if (isWrappedBackup && typeof parsed.stableId === 'string' && parsed.stableId && parsed.stableId !== initialSid && !allowCrossChat) {
      const sourceLabel = parsed.charName ? `${parsed.charName} (${parsed.stableId})` : parsed.stableId;
      const err = new Error(`该备份来自另一聊天存档「${sourceLabel}」，与当前存档不一致；请确认是否跨档覆盖导入`);
      err.code = 'CROSS_CHAT_MISMATCH';
      err.sourceStableId = parsed.stableId;
      err.sourceCharName = parsed.charName || '';
      throw err;
    }

    this.stopLegacyBackfill();
    this.autoExtractPending = false;

    const work = this.extractQueue.then(async () => {
      if (
        this.chatEpoch !== initialEpoch
        || this.chatHandle !== initialHandle
        || this.stableId !== initialSid
      ) {
        throw new Error('导入期间聊天已切换，已放弃写入以保护新存档');
      }
      const liveMaxTurn = this.getCurrentTurnIndex();
      if (liveMaxTurn < 0) throw new Error('当前聊天没有任何对话楼层，无法导入记忆备份');

      const candidate = normalizeLedger(rawLedger, this.settings.defaultMode);
      const isCrossChatMigration = Boolean(allowCrossChat && isWrappedBackup && typeof parsed.stableId === 'string' && parsed.stableId && parsed.stableId !== initialSid);
      if (isCrossChatMigration) {
        // Strip source-chat timeline hashes & undo/sparse snapshots so Chat A's hashes never trigger destructive rollback on Chat B!
        candidate.turnHashes = {};
        candidate.undoLog = [];
        candidate.sparseCheckpoints = [];
        candidate.deepRollbackPaused = false;
      }
      if (
        candidate.lastExtractedTurn > liveMaxTurn
        || candidate.episodes.some((ep) => (ep.endTurn ?? ep.startTurn) > liveMaxTurn)
        || candidate.facts.some((f) => f.validFromTurn > liveMaxTurn)
      ) {
        rollbackLedgerToTurn(candidate, liveMaxTurn);
      }
      candidate.indexMeta = {
        ...candidate.indexMeta,
        dirty: true,
        rebuild: true,
        nodeMap: {},
        fingerprints: {},
      };

      // Commit canonical store FIRST through single write funnel; RE-CHECK chat identity AFTER await before publishing!
      const importCommit = await this.commitChatMutation(async ({ handle: liveHandle }) => {
        if (liveHandle !== initialHandle) throw new Error('导入期间聊天已切换，已放弃应用至新存档');
        await saveChatLedger(liveHandle, candidate);
        if (this.chatEpoch !== initialEpoch || this.chatHandle !== initialHandle || this.stableId !== initialSid) {
          return { staleAfterSave: true };
        }
        this.ledger = candidate;
        return { staleAfterSave: false };
      }, { expectedEpoch: initialEpoch, expectedStableId: initialSid, expectedLedger: null });
      if (!importCommit.committed || importCommit.result?.staleAfterSave) {
        throw new Error('导入期间聊天已切换，已放弃应用至新存档');
      }
      this.clearAllPrompts();
      this.db = null;
      this.syncHealth = this.createIdleHealth();
      this.ui.updateHealthIndicator?.();

      // Rebuild TriviumDB serialized through graphQueue (never bypassing graphQueue)
      await this.syncGraphQuietly();
      if (this.chatEpoch === initialEpoch && this.ledger === candidate) {
        await this.applyAutoHideNow();
        this.ui.refreshIfOpen({ force: true });
      }
      return {
        episodesCount: candidate.episodes.length,
        factsCount: candidate.facts.length,
        lastExtractedTurn: candidate.lastExtractedTurn,
        message: `已导入记忆备份（共 ${candidate.episodes.length} 条纪事、${candidate.facts.length} 条关系/事实）`,
      };
    });
    this.extractQueue = work.catch(() => {});
    return work;
  }

  exportAsWorldInfo() {
    if (!this.ledger || !this.stableId) throw new Error('当前未打开聊天存档');
    const ledger = this.ledger;
    const currentTurn = Math.max(0, this.getCurrentTurnIndex());
    const entries = {};
    let uid = 0;

    const addEntry = ({ comment, content, keys = [], constant = false, order = 100 }) => {
      const cleanKeys = [...new Set(keys.map((k) => String(k || '').trim()).filter(Boolean))].slice(0, 16);
      if (!constant && cleanKeys.length === 0) return;
      if (!String(content || '').trim()) return;
      entries[String(uid)] = {
        uid,
        key: cleanKeys,
        keysecondary: [],
        comment: String(comment || `岁时记条目 #${uid + 1}`),
        content: String(content).trim().replace(/\{\{/g, '{\u200b{'),
        constant: Boolean(constant),
        selective: !constant,
        order,
        position: 0,
        disable: false,
        excludeRecursion: true,
        preventRecursion: true,
        probability: 100,
        useProbability: true,
      };
      uid++;
    };

    // 1. Active character dossiers & bi-temporal relations grouped by canonical subject
    const activeFacts = getActiveFactsAtTurn(ledger, currentTurn);
    const subjects = new Set([
      ...Object.keys(ledger.dossiers || {}).map((k) => resolveCanonicalName(ledger.aliases, k)),
      ...activeFacts.map((f) => resolveCanonicalName(ledger.aliases, f.subject)).filter(Boolean),
    ]);
    for (const name of subjects) {
      const dos = ledger.dossiers?.[name];
      const rels = activeFacts.filter((f) => resolveCanonicalName(ledger.aliases, f.subject) === name);
      const lines = [];
      if (dos?.summary && (!Number.isInteger(dos.updatedAtTurn) || dos.updatedAtTurn <= currentTurn)) {
        lines.push(`${name}${dos.tags?.length ? ` [${dos.tags.join('/')}]` : ''}：${dos.summary}`);
      }
      for (const f of rels) {
        const subj = resolveCanonicalName(ledger.aliases, f.subject);
        const tgt = f.target ? resolveCanonicalName(ledger.aliases, f.target) : '';
        if (f.isRelation && tgt) {
          lines.push(`- ${subj} → ${tgt}（${f.predicate}）：${f.trend ? `[${f.trend}] ` : ''}${f.object}`);
        } else {
          lines.push(`- ${subj}·${f.predicate}：${f.object}`);
        }
      }
      if (lines.length > 0) {
        const aliases = Object.entries(ledger.aliases || {})
          .filter(([, canon]) => resolveCanonicalName(ledger.aliases, canon) === name)
          .map(([a]) => a);
        addEntry({
          comment: `人物档案与关系：${name}`,
          content: lines.join('\n'),
          keys: [name, ...aliases],
          constant: false,
          order: 120,
        });
      }
    }

    // 2. Episodes (pinned -> constant capped at 12; others -> keyword-triggered with deterministic title fallback)
    let constantCount = 0;
    for (const ep of ledger.episodes || []) {
      if ((ep.endTurn ?? ep.startTurn) > currentTurn) continue;
      const floorLabel = ep.startTurn === ep.endTurn ? `#${ep.startTurn + 1}` : `#${ep.startTurn + 1}-${ep.endTurn + 1}`;
      const quoteStr = ep.quotes?.length ? `\n原话：「${ep.quotes.join('」 / 「')}」` : '';
      const hookStr = ep.hook && !ep.hookResolved ? `\n未完伏笔：${ep.hook}` : '';
      const isConst = Boolean(ep.pinned && constantCount < 12);
      if (isConst) constantCount++;
      const epKeys = [...(ep.entities || []), ...(ep.concepts || [])];
      if (!isConst && epKeys.length === 0 && ep.title) epKeys.push(ep.title);
      addEntry({
        comment: `${floorLabel} ${ep.title || '往事纪要'}`,
        content: `(${floorLabel}) ${ep.title ? `《${ep.title}》：` : ''}${ep.summary}${quoteStr}${hookStr}`,
        keys: epKeys,
        constant: isConst,
        order: ep.importance === 'milestone' ? 110 : 95,
      });
    }

    const safeChar = String(this.getCharName() || 'worldinfo').replace(/[^\w\u4e00-\u9fff-]+/g, '_').slice(0, 32);
    return {
      filename: `tt-memory-worldinfo-${safeChar}.json`,
      jsonText: JSON.stringify({ entries }, null, 2),
    };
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
      userName: this.getUserName(),
      charName: this.getCharName(),
      isPreview: true,
      useStableChannel: true,
    });
  }

  async inspectDatabaseNow(sampleLimit = 25) {
    if (!this.ledger || !this.stableId || !this.graph) throw new Error('当前未打开聊天存档');
    return this.graph.inspectDatabase(this.stableId, this.ledger, this.getEffectiveEmbeddingConfig(), { sampleLimit });
  }

  async fetchModelsForDraft(apiCfg, preferKind = 'chat') {
    try {
      return await fetchModelList(apiCfg, { preferKind });
    } catch (err) {
      throw new Error(explainApiError(err, '拉取模型列表'), { cause: err });
    }
  }

  async testLogisticsDraft(apiCfg) {
    try {
      return await testLogisticsConnection(apiCfg);
    } catch (err) {
      throw new Error(explainApiError(err, '小秘书连接测试'), { cause: err });
    }
  }

  async testEmbeddingDraft(embCfg) {
    try {
      return await testEmbeddingConnection(embCfg);
    } catch (err) {
      throw new Error(explainApiError(err, '向量接口测试'), { cause: err });
    }
  }

  async testRerankDraft(rerankCfg) {
    try {
      return await testRerankConnection(rerankCfg);
    } catch (err) {
      throw new Error(explainApiError(err, '重排接口测试'), { cause: err });
    }
  }

  async onGenerateIntercept(_promptChat, _contextSize, _abort, type) {
    if (!this.settings.enabled || !this.ledger || !this.stableId) {
      this.clearAllPrompts();
      this.ui.updateInputStatusBar?.();
      return;
    }
    if (type === 'quiet') return;
    const epoch = this.chatEpoch;
    const ledger = this.ledger;
    const myGenSeq = ++this.generateInterceptSeq;
    const token = this.beginRecallActivity(epoch, '正在检索相关记忆...');
    let interceptTimer = null;
    let released = false;
    const isOwner = () => (
      !released
      && this.chatEpoch === epoch
      && this.ledger === ledger
      && this.generateInterceptSeq === myGenSeq
      && this.settings.enabled
    );
    const isClearOwner = () => (
      this.chatEpoch === epoch
      && this.ledger === ledger
      && this.generateInterceptSeq === myGenSeq
    );

    try {
      const recallDeadlineMs = Date.now() + 4800;
      const work = (async () => {
        // Never block main generation waiting behind a background full-archive vector sync
        await this.reconcileTimelineBounds(null, { awaitGraphSync: false });
        if (!isOwner()) return null;
        // Reconnect DB handle after a deferred hydrate once the host chat has finished loading
        if (!this.db && this.isChatLoadedForLedger()) {
          if (ledger.indexMeta?.commitId && !ledger.indexMeta?.rebuild && this.getVectorIndexIntegrity()?.complete) {
            await this.syncGraphQuietly();
            if (!isOwner()) return null;
          } else {
            void this.syncGraphQuietly();
          }
        }

        const liveChat = this.getChatArray();
        // On swipe, exclude the abandoned AI reply still at the tail of `chat` so recall queries pre-swipe context
        const isSwipeGen = type === 'swipe' && liveChat.length > 1 && !liveChat[liveChat.length - 1]?.is_user;
        const recallChat = isSwipeGen ? liveChat.slice(0, -1) : liveChat;
        const recallTurn = Math.max(0, recallChat.length - 1);

        return await this.recallCoordinator.prepareForGeneration({
          db: this.db,
          stableId: this.stableId,
          ledger,
          chat: recallChat,
          currentTurn: recallTurn,
          settings: this.settings,
          userName: this.getUserName(),
          charName: this.getCharName(),
          onStage: this.makeRecallStageHandler(epoch, token, isOwner),
          deadlineMs: recallDeadlineMs,
          setStablePromptFn: (text, pos, depth, role) => {
            if (isOwner()) {
              this.setHostStablePrompt(text, pos, depth, role);
            }
          },
          setPromptFn: (text, pos, depth, role) => {
            if (isOwner()) {
              this.setHostExtensionPrompt(text, pos, depth, role);
            }
          },
        }, type);
      })().catch((err) => {
        console.warn('[TT-Memory] Recall interceptor failed, continuing generation:', err?.message || err);
        return '__error__';
      });

      // Hard 5.5s outer safety ceiling covering BOTH rollback & recall so slow endpoints never stall main AI replies
      const ceiling = new Promise((resolve) => {
        interceptTimer = setTimeout(() => resolve('__timeout__'), 5500);
      });
      const outcome = await Promise.race([work, ceiling]);
      if (outcome === '__timeout__' || outcome === '__error__') {
        released = true;
        if (isClearOwner()) {
          this.recallCoordinator.invalidate();
          this.clearAllPrompts();
        }
        if (outcome === '__timeout__') {
          console.warn('[TT-Memory] Recall interceptor hit 5.5s safety ceiling, releasing main generation immediately');
        }
      }
    } finally {
      released = true;
      if (interceptTimer) clearTimeout(interceptTimer);
      this.endRecallActivity(epoch, token);
    }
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
