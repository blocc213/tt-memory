// TT-Memory ("岁时记") - Main Extension Entrypoint for TauriTavern / tt-server.

import {
  collectEligibleTurnsInRange,
  extractRangeIntoLedger,
} from './src/ai/extractor.js';
import {
  embedTexts,
  fetchModelList,
  testEmbeddingConnection,
  testLogisticsConnection,
  testRerankConnection,
} from './src/ai/llm-client.js';
import {
  adoptHiddenFloorsInRange,
  reconcileAutoHide,
  restoreAllAutoHidden,
} from './src/core/hide-manager.js';
import {
  DEFAULT_GLOBAL_SETTINGS,
  createEmptyLedger,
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
    this.chatEpoch = 0;
    this.graphQueue = Promise.resolve();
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


  async init() {
    if (this.initialized) return;
    this.initialized = true;
    this.tt = await waitForTauriTavern();
    this.graph = new TriviumMemoryGraph(this.tt.api.db);
    this.settings = await loadGlobalSettings();

    const ctx = getStContext();
    const { eventSource, eventTypes } = ctx;

    this.ui.mountMenuTriggers();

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
      eventSource.on(eventTypes.MESSAGE_EDITED, (mesId) => {
        this.onMessageEdited(mesId).catch((err) => console.error('[TT-Memory] MESSAGE_EDITED error:', err));
      });
    }
    await this.hydrateCurrentChat();
  }

  async hydrateCurrentChat() {
    const epoch = ++this.chatEpoch;
    this.stopLegacyBackfill();
    this.chatHandle = null;
    this.ledger = null;
    this.stableId = '';
    this.db = null;
    this.setHostExtensionPrompt('');
    this.ui.selectedGraphItem = null;
    this.ui.editingEpisodeId = null;
    this.ui.dbInspection = null;
    this.recallCoordinator.invalidate();
    const loaded = await loadCurrentChatLedger(this.settings.defaultMode);
    if (epoch !== this.chatEpoch) return;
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
    if (epoch !== this.chatEpoch) return;
    await this.syncGraphQuietly();
    if (epoch !== this.chatEpoch) return;
    await this.applyAutoHideNow();
    this.ui.refreshIfOpen();
  }

  async reconcileTimelineBounds() {
    if (!this.ledger || !this.chatHandle) return;
    const maxTurn = this.getCurrentTurnIndex();
    {
      const rb = rollbackLedgerToTurn(this.ledger, maxTurn);
      if (rb.rolledBack) {
        this.recallCoordinator.invalidate();
        await this.persistAndSyncGraph();
        await this.applyAutoHideNow();
        this.ui.refreshIfOpen();
      }
    }
  }

  async onMessageSwiped(mesId) {
    if (!this.ledger || !this.chatHandle) return;
    this.recallCoordinator.invalidate();
    this.setHostExtensionPrompt('');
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
    this.setHostExtensionPrompt('');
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
      await this.syncGraphQuietly();
      this.ui.refreshIfOpen();
    }
  }

  async persistLedger() {
    if (!this.chatHandle || !this.ledger) return;
    await saveChatLedger(this.chatHandle, this.ledger);
    this.recallCoordinator.invalidate();
  }

  syncGraphQuietly() {
    const { graph, stableId, ledger, chatHandle, settings, chatEpoch } = this;
    if (!graph || !stableId || !ledger) return Promise.resolve(null);
    const work = this.graphQueue.then(async () => {
      try {
        if (this.ledger !== ledger || this.chatEpoch !== chatEpoch) return null;
        const original = JSON.stringify(ledger);
        const snapshot = JSON.parse(original);
        const db = await graph.syncLedgerToDb(
          stableId,
          snapshot,
          settings.embeddingApi,
          settings.embeddingApi?.enabled ? (texts) => embedTexts(texts, settings.embeddingApi) : null,
          {
            chat: this.getChatArray(),
            userName: this.getUserName(),
            charName: this.getCharName(),
            enableRawChunks: settings.enableRawChunkFallback !== false,
          },
        );
        if (this.ledger !== ledger || this.chatEpoch !== chatEpoch) return null;
        if (JSON.stringify(ledger) !== original) {
          ledger.indexMeta.rebuild = true;
          if (this.ledger === ledger) this.db = null;
          return null;
        }
        ledger.indexMeta = snapshot.indexMeta;
        await saveChatLedger(chatHandle, ledger);
        if (this.ledger === ledger && this.settings === settings) this.db = db;
        return db;
      } catch (err) {
        ledger.indexMeta.rebuild = true;
        if (this.ledger === ledger) this.db = null;
        console.warn('[TT-Memory] Graph sync warning:', err?.message || err);
        return null;
      }
    });
    this.graphQueue = work;
    return work;
  }

  async persistAndSyncGraph() {
    const ledger = this.ledger;
    await this.persistLedger();
    if (this.ledger === ledger) await this.syncGraphQuietly();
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

    // Cap single auto-extract batch size so huge unarchived backlogs don't overflow a single LLM prompt
    const maxStep = Math.max(interval * 2, 10);
    const expectedId = this.stableId;
    (async () => {
      let cur = Math.max(0, this.ledger?.lastExtractedTurn + 1);
      while (this.ledger && this.stableId === expectedId && cur <= this.getCurrentTurnIndex()) {
        const hi = Math.min(this.getCurrentTurnIndex(), cur + maxStep - 1);
        const res = await this.runExtractionStep(expectedId, cur, hi);
        if (res?.abortedStale) break;
        cur = Math.max(cur + 1, (this.ledger?.lastExtractedTurn ?? hi) + 1);
      }
    })().catch((err) => console.warn('[TT-Memory] Background auto-extract failed:', err?.message || err));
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
    // Content-only fingerprint so auto-hide `is_system` / `tt_memory_hidden` updates never abort in-flight LLM batches
    const fingerprint = () => JSON.stringify(
      this.getChatArray().slice(startTurn, endTurn + 1).map((m) => (m ? {
        mes: m.mes ?? '',
        name: m.name ?? '',
        is_user: Boolean(m.is_user),
        role: m.role ?? '',
        swipe_id: m.swipe_id ?? 0,
      } : null)),
    );
    const original = fingerprint();
    const lastExtractedTurn = ledger.lastExtractedTurn;
    const verifyStillCurrent = () => (
      !signal?.aborted && this.chatEpoch === epoch && this.ledger === ledger
      && (allowReextract || ledger.lastExtractedTurn === lastExtractedTurn)
      && fingerprint() === original
    );

    const isMidRangeRepair = Boolean(allowReextract);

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
      includeHidden,
      isMidRangeRepair,
      signal,
    });

    if (res.abortedStale) return res;

    if (retireEpisodeIdsOnSuccess && retireEpisodeIdsOnSuccess.size > 0 && !res.skipped) {
      const before = ledger.episodes.length;
      ledger.episodes = ledger.episodes.filter((ep) => {
        if (!retireEpisodeIdsOnSuccess.has(ep.id)) return true;
        if (ep.endTurn <= endTurn) {
          retireEpisodeIdsOnSuccess.delete(ep.id);
          return false;
        }
        return true;
      });
      if (ledger.episodes.length !== before) {
        ledger.indexMeta.rebuild = true;
      }
    }

    let adoptedCount = 0;
    if (includeHidden && !res.skipped) {
      adoptedCount = adoptHiddenFloorsInRange(chat, startTurn, endTurn);
    }

    await this.persistAndSyncGraph();
    if (this.ledger !== ledger || this.chatEpoch !== epoch) return { abortedStale: true };
    if (!skipAutoHide) {
      const hiddenChanged = await this.applyAutoHideNow();
      if (adoptedCount > 0 && hiddenChanged === 0) {
        await getStContext().saveChat?.();
      }
      this.ui.refreshIfOpen();
    } else if (adoptedCount > 0) {
      res.adoptedHiddenFloors = adoptedCount;
    }
    return res;
  }

  async manualExtractNow() {
    if (!this.ledger || !this.stableId) throw new Error('当前没有打开的聊天');
    const maxTurn = this.getCurrentTurnIndex();
    const startTurn = Math.max(0, this.ledger.lastExtractedTurn + 1);
    if (maxTurn < startTurn) {
      return { message: `全部楼层 (#1~#${maxTurn + 1}) 已归档完毕；如需重扫旧楼层请用「后勤与旧档抢救」中的区间补扫或清空重扫` };
    }
    const res = await this.runExtractionStep(this.stableId, startTurn, maxTurn);
    if (res.abortedStale) throw new Error('聊天已切换或发生变动，未归档过期内容');
    if (res.skipped) {
      return { message: `#${startTurn + 1}~#${maxTurn + 1} 楼无可提炼的可见对话（若楼层被其他插件隐藏，请用「旧存档扫描补建」勾选包含已隐藏楼层）` };
    }
    return { message: `成功归档 #${startTurn + 1}~#${maxTurn + 1} 楼（新增 ${res.episodesCount || 0} 条事件、${res.factsCount || 0} 条关系/事实）！` };
  }

  async runLegacyBackfill({
    batchSize = 8,
    includeHidden = true,
    onProgress = () => {},
  } = {}) {
    if (!this.ledger || !this.stableId) throw new Error('当前没有打开的聊天');
    batchSize = Math.floor(Number(batchSize));
    if (!Number.isFinite(batchSize) || batchSize < 1) throw new Error('扫描批次必须为正整数');

    const initialMax = this.getCurrentTurnIndex();
    if (initialMax < 0) throw new Error('当前聊天没有任何对话楼层');
    const initialStart = Math.max(0, this.ledger.lastExtractedTurn + 1);
    if (initialStart > initialMax) {
      throw new Error(`当前归档进度已达末尾 (#${initialMax + 1}/#${initialMax + 1})。若之前漏扫或删了记忆，请点右侧「🗑️ 清空当前档记忆」后重扫，或使用下方「区间补扫」！`);
    }

    this.stopLegacyBackfill();
    const controller = new AbortController();
    this.backfillAbort = controller;
    const expectedId = this.stableId;

    let totalBatches = 0;
    let totalEligible = 0;
    let totalEpisodes = 0;
    let totalFacts = 0;
    let totalAdopted = 0;

    try {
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
      if (this.stableId === expectedId && this.ledger) {
        const hiddenChanged = await this.applyAutoHideNow();
        if (totalAdopted > 0 && hiddenChanged === 0) {
          await getStContext().saveChat?.();
        }
        this.ui.refreshIfOpen();
      }
    }
  }

  async rescanTurnRange({
    startFloor,
    endFloor,
    batchSize = 8,
    includeHidden = true,
    onProgress = () => {},
  } = {}) {
    if (!this.ledger || !this.stableId) throw new Error('当前没有打开的聊天');
    const maxTurn = this.getCurrentTurnIndex();
    if (maxTurn < 0) throw new Error('当前聊天没有任何对话楼层');
    const sFloor = Math.floor(Number(startFloor));
    const eFloor = Math.floor(Number(endFloor));
    batchSize = Math.max(1, Math.min(25, Math.floor(Number(batchSize) || 8)));

    if (!Number.isInteger(sFloor) || !Number.isInteger(eFloor) || sFloor < 1 || eFloor < sFloor || sFloor > maxTurn + 1) {
      throw new Error(`请输入有效的楼层区间 (1 ~ ${maxTurn + 1})`);
    }
    this.stopLegacyBackfill();
    await this.extractQueue.catch(() => {});
    if (!this.ledger || !this.stableId) throw new Error('当前没有打开的聊天');

    let rangeStart = sFloor - 1;
    let rangeEnd = Math.min(maxTurn, eFloor - 1);

    // Expand range boundaries to cover any non-pinned episode partially overlapping [rangeStart..rangeEnd]
    // so multi-floor episodes are never half-truncated or leaked across batch seams.
    let expanded = true;
    while (expanded) {
      expanded = false;
      for (const ep of this.ledger.episodes) {
        if (ep.pinned) continue;
        if (ep.startTurn <= rangeEnd && ep.endTurn >= rangeStart) {
          if (ep.startTurn < rangeStart) {
            rangeStart = ep.startTurn;
            expanded = true;
          }
          if (ep.endTurn > rangeEnd) {
            rangeEnd = Math.min(maxTurn, ep.endTurn);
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
    const expectedId = this.stableId;
    const backupLedger = JSON.parse(JSON.stringify(this.ledger));

    // If rescan reaches or passes the current archive watermark, roll back cleanly to rangeStart - 1
    // so facts, scene, RPG and episodes all replay atomically from rangeStart;
    // for mid-range repairs, defer old-episode removal until each replacement batch actually succeeds!
    const isFullTailReplay = rangeEnd >= this.ledger.lastExtractedTurn;
    const retireEpisodeIdsOnSuccess = new Set();
    if (isFullTailReplay) {
      rollbackLedgerToTurn(this.ledger, rangeStart - 1);
      rangeStart = Math.max(0, this.ledger.lastExtractedTurn + 1);
    } else {
      for (const ep of this.ledger.episodes) {
        if (!ep.pinned && ep.startTurn >= rangeStart && ep.endTurn <= rangeEnd) {
          retireEpisodeIdsOnSuccess.add(ep.id);
        }
      }
    }

    let totalBatches = 0;
    let totalEligible = 0;
    let totalEpisodes = 0;
    let totalFacts = 0;
    let totalAdopted = 0;

    try {
      for (let cur = rangeStart; cur <= rangeEnd; cur += batchSize) {
        if (controller.signal.aborted) break;
        if (this.stableId !== expectedId || !this.ledger) throw new Error('聊天已切换');
        const hi = Math.min(rangeEnd, cur + batchSize - 1);
        onProgress(`正在补扫区间 #${cur + 1} ~ #${hi + 1} / 目标 #${rangeEnd + 1} 楼（已补回 ${totalEpisodes} 条事件）...`);
        const res = await this.runExtractionStep(expectedId, cur, hi, {
          signal: controller.signal,
          includeHidden,
          allowReextract: !isFullTailReplay,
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
    } catch (err) {
      if (isFullTailReplay && totalBatches === 0 && this.stableId === expectedId) {
        this.ledger = backupLedger;
        await this.persistAndSyncGraph();
      }
      throw err;
    } finally {
      if (this.backfillAbort === controller) this.backfillAbort = null;
      if (this.stableId === expectedId && this.ledger) {
        const hiddenChanged = await this.applyAutoHideNow();
        if (totalAdopted > 0 && hiddenChanged === 0) {
          await getStContext().saveChat?.();
        }
        this.ui.refreshIfOpen();
      }
    }
  }

  async resetCurrentChatMemory() {
    if (!this.ledger || !this.chatHandle || !this.stableId) {
      throw new Error('当前没有打开的聊天存档');
    }
    this.stopLegacyBackfill();
    this.chatEpoch++;
    this.recallCoordinator.invalidate();
    this.setHostExtensionPrompt('');

    const prev = this.ledger;
    const fresh = createEmptyLedger(prev.mode);
    fresh.modeManuallySet = prev.modeManuallySet;
    fresh.autoExtract = prev.autoExtract;
    fresh.extractInterval = prev.extractInterval;
    fresh.autoHide = prev.autoHide;
    fresh.keepVisibleTurns = prev.keepVisibleTurns;
    fresh.indexMeta = {
      ...prev.indexMeta,
      dirty: true,
      rebuild: true,
      nodeMap: {},
    };

    this.ledger = fresh;
    const restoredFloors = await this.restoreHiddenFloorsNow();
    await this.persistAndSyncGraph();
    this.ui.refreshIfOpen();
    return { restoredFloors };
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
    this.ledger.indexMeta.rebuild = true;
    const db = await this.syncGraphQuietly();
    if (!db) throw new Error('索引重建失败，请检查 API 与宿主日志');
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

  async inspectDatabaseNow(sampleLimit = 25) {
    if (!this.ledger || !this.stableId || !this.graph) throw new Error('当前未打开聊天存档');
    return this.graph.inspectDatabase(this.stableId, this.ledger, this.settings.embeddingApi, { sampleLimit });
  }

  fetchModelsForDraft(apiCfg, preferKind = 'chat') {
    return fetchModelList(apiCfg, { preferKind });
  }

  testLogisticsDraft(apiCfg) {
    return testLogisticsConnection(apiCfg);
  }

  testEmbeddingDraft(embCfg) {
    return testEmbeddingConnection(embCfg);
  }

  testRerankDraft(rerankCfg) {
    return testRerankConnection(rerankCfg);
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
      setPromptFn: ((ledger, epoch) => (text, pos, depth, role) => {
        if (this.ledger === ledger && this.chatEpoch === epoch && this.settings.enabled) {
          this.setHostExtensionPrompt(text, pos, depth, role);
        }
      })(this.ledger, this.chatEpoch),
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
