// TauriTavern / tt-server native host adapter:
// Wraps window.__TAURITAVERN__.api.{extension.store, chat, db} + SillyTavern.getContext().

import { buildArchivedRawChunks } from '../core/chunker.js';
import { hasUnloadedFloorInRange, isAdoptableHidden, isEpisodeManuallyHidden, isFactManuallyHidden } from '../core/hide-manager.js';
import {
  mergeGlobalSettings,
  normalizeLedger,
  resolveCanonicalName,
} from '../core/state.js';

export const EXT_NAMESPACE = 'tt-memory';

/**
 * Deterministic 64-bit FNV-1a hex digest so arbitrary UTF-8 chat IDs & vector profiles
 * map cleanly into TriviumDB's strict `^[a-z0-9_-]{1,128}$` namespace contract.
 */
export function fnv1aHex(input) {
  const str = String(input ?? '');
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code ^ (i + 1);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const hex1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const hex2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `${hex1}${hex2}`;
}

export function turnContentHash(msg) {
  if (!msg || typeof msg !== 'object') return '';
  return fnv1aHex(`${msg.swipe_id ?? 0}|${msg.is_user ? 1 : 0}|${String(msg.mes ?? '')}`);
}

export function archivedHiddenFloors(ledger, chat) {
  if (!chat?.length || ledger.lastExtractedTurn >= chat.length) return null;
  const floors = new Set();
  const collect = (start, end) => {
    if (end > ledger.lastExtractedTurn) return;
    for (let t = Math.max(0, start); t <= end; t++) {
      if (!ledger.invalidatedTurns?.[t] && isAdoptableHidden(chat[t])) floors.add(chat[t]);
    }
  };
  for (const ep of ledger.episodes) collect(ep.startTurn, ep.endTurn);
  for (const f of ledger.facts) {
    if (f.validUntilTurn == null) collect(f.sourceStartTurn ?? f.validFromTurn, f.validFromTurn);
  }
  if (floors.size) {
    for (let t = 0; t <= ledger.lastExtractedTurn; t++) {
      const msg = chat[t];
      const hash = ledger.turnHashes?.[t];
      if (!msg || (hash ? hash !== turnContentHash(msg) : floors.has(msg))) return null;
    }
  }
  return [...floors];
}

export function buildTriviumNamespace(stableChatId, dim = 1, profileKey = 'lexical') {
  const safeDim = Number.isInteger(dim) && dim > 0 ? dim : 1;
  const chatDigest = fnv1aHex(stableChatId || 'default-chat');
  const profDigest = fnv1aHex(profileKey || 'lexical').slice(0, 8);
  return `ttmem_${chatDigest}_d${safeDim}_${profDigest}`;
}

export function getStContext() {
  const ctx = globalThis.SillyTavern?.getContext?.();
  if (!ctx) throw new Error('SillyTavern.getContext() is not ready');
  return ctx;
}

export async function waitForTauriTavern() {
  const tt = globalThis.window?.__TAURITAVERN__ ?? globalThis.__TAURITAVERN__;
  if (!tt) {
    throw new Error('岁时记 (TT-Memory) 需要运行在 TauriTavern / tt-server 环境中');
  }
  const ready = tt.ready ?? globalThis.window?.__TAURITAVERN_MAIN_READY__;
  if (ready) await ready;
  return tt;
}

export function getTauriTavernSync() {
  return globalThis.window?.__TAURITAVERN__ ?? globalThis.__TAURITAVERN__ ?? null;
}

export async function loadGlobalSettings() {
  const tt = await waitForTauriTavern();
  const res = await tt.api.extension.store.tryGetJson({
    namespace: EXT_NAMESPACE,
    key: 'settings',
  });
  return mergeGlobalSettings(res.found ? res.value : {});
}

export async function saveGlobalSettings(settings) {
  const tt = await waitForTauriTavern();
  const merged = mergeGlobalSettings(settings);
  await tt.api.extension.store.setJson({
    namespace: EXT_NAMESPACE,
    key: 'settings',
    value: merged,
  });
  return merged;
}

export async function getCurrentChatHandle() {
  const tt = await waitForTauriTavern();
  if (!getStContext().chatId) return null;
  const ref = tt.api.chat.current.ref();
  if (!ref) return null;
  return tt.api.chat.open(ref);
}

export async function loadChatLedger(handle, fallbackMode = 'story') {
  if (!handle) return null;
  const keys = await handle.store.listKeys({ namespace: EXT_NAMESPACE });
  const raw = keys.includes('ledger')
    ? await handle.store.getJson({ namespace: EXT_NAMESPACE, key: 'ledger' })
    : null;
  return normalizeLedger(raw, fallbackMode);
}

export async function saveChatLedger(handle, ledger) {
  if (!handle || !ledger) return;
  await handle.store.setJson({
    namespace: EXT_NAMESPACE,
    key: 'ledger',
    value: ledger,
  });
}

/**
 * Manages TriviumDB cognitive graph + BM25 + optional vector index for a chat ledger.
 * Keeps `ledger` in `handle.store` as canonical truth so TriviumDB can be rebuilt
 * losslessly whenever embedding dimensions or models change.
 */
export class TriviumMemoryGraph {
  constructor(dbApi) {
    this.dbApi = dbApi;
    this.syncQueue = Promise.resolve();
  }

  resolveProfileInfo(stableId, embeddingConfig) {
    const useVec = Boolean(embeddingConfig?.enabled);
    const validDims = Number.isSafeInteger(embeddingConfig?.dims) && embeddingConfig.dims >= 1;
    const dim = (useVec && validDims) ? embeddingConfig.dims : 1;
    const profileKey = (useVec && validDims)
      ? `${embeddingConfig.format}:${embeddingConfig.baseUrl}:${embeddingConfig.model}:${dim}`
      : 'lexical';
    const namespace = buildTriviumNamespace(stableId, dim, profileKey);
    return { useVec, validDims, dim, profileKey, namespace };
  }

  canonicalAliasesFingerprint(aliases) {
    const entries = Object.entries(aliases || {}).sort(([a], [b]) => (a < b ? -1 : (a > b ? 1 : 0)));
    return JSON.stringify(Object.fromEntries(entries));
  }

  aliasesFingerprintMatches(savedFp, aliases) {
    const canon = this.canonicalAliasesFingerprint(aliases);
    if (savedFp === canon) return true;
    if (typeof savedFp !== 'string' || !savedFp) return false;
    try {
      return this.canonicalAliasesFingerprint(JSON.parse(savedFp)) === canon;
    } catch {
      return false;
    }
  }

  getIntegritySummary(stableId, ledger, embeddingConfig, options = {}) {
    if (!ledger || !stableId) return null;
    const { useVec, validDims, dim, profileKey, namespace } = this.resolveProfileInfo(stableId, embeddingConfig);
    const rawChunksEnabled = options.enableRawChunks !== false;
    const embedRawChunks = Boolean(useVec && embeddingConfig?.embedRawChunks);
    const hasChat = Array.isArray(options.chat);
    const truncated = hasChat && options.chat.length <= ledger.lastExtractedTurn;
    const activeEpisodes = hasChat
      ? (ledger.episodes || []).filter((ep) => !isEpisodeManuallyHidden(ep, options.chat))
      : (ledger.episodes || []);
    const activeFacts = hasChat
      ? (ledger.facts || []).filter((f) => !isFactManuallyHidden(f, options.chat))
      : (ledger.facts || []);
    const archivedChunks = (hasChat && rawChunksEnabled && ledger.lastExtractedTurn >= 0)
      ? buildArchivedRawChunks(options.chat, ledger.lastExtractedTurn, {
        userName: options.userName || '玩家',
        charName: options.charName || '角色',
      })
      : [];

    const expectedEpisodes = activeEpisodes.length;
    const expectedFacts = activeFacts.length;
    const excludedHiddenEpisodes = (ledger.episodes?.length || 0) - expectedEpisodes;
    const excludedHiddenFacts = (ledger.facts?.length || 0) - expectedFacts;
    const expectedChunks = archivedChunks.length;
    const totalExpected = expectedEpisodes + expectedFacts + expectedChunks;

    const meta = ledger.indexMeta || {};
    const profileMatches = !useVec || validDims
      ? (
        meta.namespace === namespace
        && meta.dim === dim
        && meta.profileHash === profileKey
        && meta.schemaVer === 2
        && !meta.rebuild
      )
      : false;

    const aliasesChanged = Boolean(
      profileMatches
      && meta.aliasesFingerprint
      && !this.aliasesFingerprintMatches(meta.aliasesFingerprint, ledger.aliases),
    );
    let prevAliases = null;
    if (aliasesChanged) {
      try { prevAliases = JSON.parse(meta.aliasesFingerprint); } catch { prevAliases = {}; }
    }
    const aliasChangedForName = (name) => {
      if (!aliasesChanged || !name) return false;
      return resolveCanonicalName(prevAliases, name) !== resolveCanonicalName(ledger.aliases, name);
    };

    const nodeMap = profileMatches ? (meta.nodeMap || {}) : {};
    const fps = profileMatches ? (meta.fingerprints || {}) : {};

    let indexedEpisodes = 0;
    let migratingEpisodes = 0;
    let unloadedEpisodes = 0;
    if (profileMatches) {
      for (const ep of activeEpisodes) {
        if (hasUnloadedFloorInRange(options.chat, ep.startTurn, ep.endTurn)) {
          unloadedEpisodes++;
          continue;
        }
        const key = `ep:${ep.id}`;
        const hasNode = Number.isSafeInteger(nodeMap[key]);
        if (hasNode && fps[key] === this.episodeCompositeFp(ep)) {
          if ((ep.entities || []).some(aliasChangedForName)) migratingEpisodes++;
          else indexedEpisodes++;
        } else if (hasNode && this.extractEmbedFp(fps[key], 'episode') === this.episodeEmbedFp(ep)) {
          migratingEpisodes++;
        }
      }
    } else {
      for (const ep of activeEpisodes) {
        if (hasUnloadedFloorInRange(options.chat, ep.startTurn, ep.endTurn)) unloadedEpisodes++;
      }
    }

    let indexedFacts = 0;
    let migratingFacts = 0;
    let unloadedFacts = 0;
    if (profileMatches) {
      for (const f of activeFacts) {
        if (hasUnloadedFloorInRange(options.chat, f.sourceStartTurn ?? f.validFromTurn, f.validFromTurn)) {
          unloadedFacts++;
          continue;
        }
        const key = `fact:${f.id}`;
        const hasNode = Number.isSafeInteger(nodeMap[key]);
        if (hasNode && fps[key] === this.factCompositeFp(f)) {
          if (aliasChangedForName(f.subject) || (f.target && aliasChangedForName(f.target))) migratingFacts++;
          else indexedFacts++;
        } else if (hasNode && this.extractEmbedFp(fps[key], 'fact') === this.factEmbedFp(f)) {
          migratingFacts++;
        }
      }
    } else {
      for (const f of activeFacts) {
        if (hasUnloadedFloorInRange(options.chat, f.sourceStartTurn ?? f.validFromTurn, f.validFromTurn)) unloadedFacts++;
      }
    }

    let indexedChunks = 0;
    let migratingChunks = 0;
    if (profileMatches) {
      for (const c of archivedChunks) {
        if (!Number.isSafeInteger(nodeMap[c.key])) continue;
        if (fps[c.key] === this.chunkCompositeFp(c, embedRawChunks)) {
          indexedChunks++;
        } else if (!embedRawChunks && fps[c.key] === c.hash) {
          migratingChunks++;
        }
      }
    }

    const totalIndexed = indexedEpisodes + indexedFacts + indexedChunks;
    const unloadedCount = unloadedEpisodes + unloadedFacts;
    const missingTotal = Math.max(0, totalExpected - totalIndexed - unloadedCount);
    const migratingCount = migratingEpisodes + migratingFacts + migratingChunks;
    const missingEpisodes = Math.max(0, expectedEpisodes - indexedEpisodes - migratingEpisodes - unloadedEpisodes);
    const missingFacts = Math.max(0, expectedFacts - indexedFacts - migratingFacts - unloadedFacts);
    const missingChunks = Math.max(0, expectedChunks - indexedChunks - migratingChunks);
    const vectorMissing = useVec
      ? (missingEpisodes + missingFacts + (embedRawChunks ? missingChunks : 0))
      : 0;
    const needsVerify = truncated || Boolean(profileMatches && (meta.dirty || !meta.commitId));

    return {
      useVec,
      embedRawChunks,
      validDims,
      dim,
      model: useVec ? String(embeddingConfig?.model || '') : '',
      namespace,
      profileMatches,
      rawChunksEnabled,
      episodes: { indexed: indexedEpisodes, expected: expectedEpisodes },
      facts: { indexed: indexedFacts, expected: expectedFacts },
      chunks: { indexed: indexedChunks, expected: expectedChunks },
      totalIndexed,
      totalExpected,
      excludedHiddenEpisodes,
      excludedHiddenFacts,
      excludedHiddenTotal: excludedHiddenEpisodes + excludedHiddenFacts,
      adoptableFloorCount: excludedHiddenEpisodes || excludedHiddenFacts ? archivedHiddenFloors(ledger, options.chat)?.length ?? 0 : 0,
      missingTotal,
      migratingCount,
      unloadedCount,
      vectorMissing,
      needsVerify,
      complete: !truncated && profileMatches && (!useVec || validDims) && missingTotal === 0 && unloadedCount === 0,
    };
  }

  async openForLedger(stableId, ledger, embeddingConfig) {
    const useVec = Boolean(embeddingConfig?.enabled);
    if (useVec && (!Number.isSafeInteger(embeddingConfig.dims) || embeddingConfig.dims < 1)) {
      throw new Error('请先测试向量接口并确认有效维度');
    }
    const { dim, profileKey, namespace } = this.resolveProfileInfo(stableId, embeddingConfig);

    // Always acquire via dbApi.open() per Database.md contract: host shares open instances
    // in O(1) and transparently reopens namespaces closed by TT-Sync or archive imports.
    const db = await this.dbApi.open(namespace, {
      dim,
      storageMode: 'mmap',
      syncMode: 'normal',
      loadTextIndex: true,
      autoBuildQuiver: true,
    });

    const profileChanged = ledger.indexMeta.namespace !== namespace
      || ledger.indexMeta.dim !== dim
      || ledger.indexMeta.profileHash !== profileKey;

    const ownerPrefix = `ttmem_${fnv1aHex(stableId || 'default-chat')}_`;
    const knownNamespaces = Array.from(new Set([
      ...(Array.isArray(ledger.indexMeta.knownNamespaces) ? ledger.indexMeta.knownNamespaces : []),
      ledger.indexMeta.namespace,
      namespace,
    ].filter((ns) => typeof ns === 'string' && ns.startsWith(ownerPrefix))));

    if (profileChanged) {
      const preserveRebuild = Boolean(ledger.indexMeta?.rebuild);
      ledger.indexMeta = {
        namespace,
        dim,
        profileHash: profileKey,
        schemaVer: 2,
        commitId: '',
        aliasesFingerprint: this.canonicalAliasesFingerprint(ledger.aliases),
        knownNamespaces,
        dirty: true,
        rebuild: preserveRebuild,
        nodeMap: {},
        fingerprints: {},
      };
    } else {
      ledger.indexMeta.knownNamespaces = knownNamespaces;
    }

    return { db, namespace, dim, useVec, needsFullRebuild: profileChanged };
  }

  async closeNamespace(namespace) {
    if (!namespace) return;
    try {
      const db = await this.dbApi.open(namespace);
      await db.close();
    } catch {
      // Already closed or not created yet
    }
  }

  zeroOrUnitVector(dim) {
    const v = new Array(dim).fill(0);
    v[0] = 1;
    return v;
  }

  async ensureEntityNode(db, ledger, canonicalName, dim) {
    const name = resolveCanonicalName(ledger.aliases, canonicalName);
    if (!name) return null;
    const key = `entity:${name}`;
    const existingId = ledger.indexMeta.nodeMap[key];
    if (Number.isInteger(existingId)) {
      const node = await db.get(existingId);
      if (node && node.payload?.kind === 'entity' && node.payload?.name === name) return existingId;
    }
    const id = await db.insert(this.zeroOrUnitVector(dim), {
      kind: 'entity',
      name,
      startTurn: 0,
    });
    await db.indexKeyword(id, name);
    await db.indexText(id, name);
    ledger.indexMeta.nodeMap[key] = id;
    return id;
  }

  episodeIndexText(ep) {
    const parts = [
      ep.title,
      ep.summary,
      ...(ep.quotes || []),
      ...(ep.entities || []),
      ...(ep.concepts || []),
      ep.hook || '',
    ].filter(Boolean);
    return parts.join(' ');
  }

  factIndexText(fact) {
    return [
      fact.subject,
      fact.predicate,
      fact.target || '',
      fact.object,
      fact.trend || '',
    ].filter(Boolean).join(' ');
  }

  episodeEmbedFp(ep) {
    return fnv1aHex(this.episodeIndexText(ep));
  }

  episodeMetaFp(ep) {
    return fnv1aHex(JSON.stringify(ep));
  }

  episodeCompositeFp(ep) {
    return `${this.episodeEmbedFp(ep)}:${this.episodeMetaFp(ep)}`;
  }

  factEmbedFp(f) {
    return fnv1aHex(this.factIndexText(f));
  }

  factMetaFp(f) {
    return fnv1aHex(JSON.stringify(f));
  }

  factCompositeFp(f) {
    return `${this.factEmbedFp(f)}:${this.factMetaFp(f)}`;
  }

  chunkCompositeFp(c, embedRawChunks = false) {
    return `${c.hash}:${embedRawChunks ? 'v1' : 'v0'}`;
  }

  extractEmbedFp(storedFp, kind) {
    if (typeof storedFp !== 'string' || !storedFp) return '';
    if (storedFp.startsWith('{')) {
      try {
        const obj = JSON.parse(storedFp);
        return kind === 'episode' ? this.episodeEmbedFp(obj) : this.factEmbedFp(obj);
      } catch {
        return '';
      }
    }
    const colon = storedFp.indexOf(':');
    return colon > 0 ? storedFp.slice(0, colon) : storedFp;
  }

  buildEpisodePayload(ep) {
    return {
      kind: 'episode',
      recallable: true,
      epId: ep.id,
      embedFp: this.episodeEmbedFp(ep),
      fp: this.episodeMetaFp(ep),
      title: ep.title,
      summary: ep.summary,
      quotes: ep.quotes || [],
      startTurn: ep.startTurn,
      endTurn: ep.endTurn,
      entities: ep.entities || [],
      concepts: ep.concepts || [],
      hook: ep.hook || '',
      hookResolved: Boolean(ep.hookResolved),
      importance: ep.importance || 'normal',
      pinned: Boolean(ep.pinned),
    };
  }

  buildFactPayload(f) {
    return {
      kind: 'fact',
      factId: f.id,
      embedFp: this.factEmbedFp(f),
      fp: this.factMetaFp(f),
      subject: f.subject,
      predicate: f.predicate,
      object: f.object,
      isRelation: Boolean(f.isRelation),
      target: f.target,
      trend: f.trend,
      startTurn: f.validFromTurn,
      sourceStartTurn: Number.isInteger(f.sourceStartTurn) ? f.sourceStartTurn : null,
      validFromTurn: f.validFromTurn,
      validUntilTurn: f.validUntilTurn,
      supersededBy: f.supersededBy,
      evolvedFrom: f.evolvedFrom,
      pinned: Boolean(f.pinned),
    };
  }

  buildChunkPayload(c, embedRawChunks = false) {
    return {
      kind: 'raw_chunk',
      recallable: true,
      chunkKey: c.key,
      embedFp: c.hash,
      fp: this.chunkCompositeFp(c, embedRawChunks),
      embedded: Boolean(embedRawChunks),
      startTurn: c.turn,
      turn: c.turn,
      partIdx: c.partIdx,
      speaker: c.speaker,
      text: c.text,
    };
  }

  isNodePayloadCurrentForEpisode(node, ep, dim) {
    const p = node?.payload;
    if (!p || p.kind !== 'episode' || p.epId !== ep.id) return false;
    // TriviumDB MATCH query rows may omit `vector`; only validate dim when vector is present (namespace already locks dim)
    if (Array.isArray(node.vector) && node.vector.length !== dim) return false;
    return p.title === ep.title
      && p.summary === ep.summary
      && this.episodeIndexText(p) === this.episodeIndexText(ep);
  }

  isNodePayloadCurrentForFact(node, f, dim) {
    const p = node?.payload;
    if (!p || p.kind !== 'fact' || p.factId !== f.id) return false;
    if (Array.isArray(node.vector) && node.vector.length !== dim) return false;
    return p.subject === f.subject
      && typeof p.predicate === 'string' && p.predicate.trim() === f.predicate.trim()
      && p.object === f.object
      && (p.target || null) === (f.target || null)
      && (p.trend || null) === (f.trend || null);
  }

  isNodePayloadCurrentForChunk(node, c, dim, embedRawChunks) {
    const p = node?.payload;
    if (!p || p.kind !== 'raw_chunk' || p.chunkKey !== c.key) return false;
    if (Array.isArray(node.vector) && node.vector.length !== dim) return false;
    if (embedRawChunks && p.embedded !== true) return false;
    return p.turn === c.turn && p.speaker === c.speaker && p.text === c.text;
  }

  isPurePayloadMetadataChange(oldPayload, nextPayload, kind) {
    if (!oldPayload || !nextPayload) return false;
    if (kind === 'episode') {
      return oldPayload.startTurn === nextPayload.startTurn
        && oldPayload.endTurn === nextPayload.endTurn
        && oldPayload.importance === nextPayload.importance
        && JSON.stringify(oldPayload.entities || []) === JSON.stringify(nextPayload.entities || [])
        && JSON.stringify(oldPayload.concepts || []) === JSON.stringify(nextPayload.concepts || []);
    }
    if (kind === 'fact') {
      return oldPayload.subject === nextPayload.subject
        && (oldPayload.target || null) === (nextPayload.target || null)
        && (oldPayload.evolvedFrom || null) === (nextPayload.evolvedFrom || null);
    }
    return false;
  }

  /**
   * Incrementally indexes newly added/modified episodes, facts, and L1 archived raw chunks,
   * or performs a full clean rebuild if embedding dimension/model changed or rollback occurred.
   */
  syncLedgerToDb(stableId, ledger, embeddingConfig, embedTextsFn = null, options = {}) {
    const work = this.syncQueue.then(async () => {
      try {
        return await this.syncLedger(stableId, ledger, embeddingConfig, embedTextsFn, options);
      } catch (err) {
        if (!err?.isEmbedFailure && !err?.partialIndexMeta && !options.signal?.aborted && err?.name !== 'AbortError') {
          ledger.indexMeta.rebuild = true;
        }
        throw err;
      }
    });
    this.syncQueue = work.catch(() => {});
    return work;
  }

  async syncLedger(stableId, ledger, embeddingConfig, embedTextsFn, options = {}) {
    if (Array.isArray(options.chat) && options.chat.length <= ledger.lastExtractedTurn) return null;
    const { db, dim, useVec, needsFullRebuild } = await this.openForLedger(
      stableId,
      ledger,
      embeddingConfig,
    );
    const hasChat = Array.isArray(options.chat);
    const embedRawChunks = Boolean(useVec && embeddingConfig?.embedRawChunks);
    const activeEpisodes = hasChat
      ? ledger.episodes.filter((ep) => !isEpisodeManuallyHidden(ep, options.chat))
      : ledger.episodes;
    const activeFacts = hasChat
      ? ledger.facts.filter((f) => !isFactManuallyHidden(f, options.chat))
      : ledger.facts;
    const rawChunks = !hasChat
      ? null
      : (options.enableRawChunks !== false && ledger.lastExtractedTurn >= 0
        ? buildArchivedRawChunks(options.chat, ledger.lastExtractedTurn, {
          userName: options.userName || '玩家',
          charName: options.charName || '角色',
        })
        : []);
    const aliasesFingerprint = this.canonicalAliasesFingerprint(ledger.aliases);
    if (ledger.indexMeta.schemaVer !== 2) {
      ledger.indexMeta.rebuild = true;
    } else if (ledger.indexMeta.aliasesFingerprint && !this.aliasesFingerprintMatches(ledger.indexMeta.aliasesFingerprint, ledger.aliases)) {
      // Incrementally invalidate only entity-edge metadata on episodes/facts referencing changed alias keys
      // while preserving oldEmbedFp so unchanged text reuses its existing vector with ZERO re-embedding!
      let prevAliases = {};
      try { prevAliases = JSON.parse(ledger.indexMeta.aliasesFingerprint); } catch { prevAliases = {}; }
      const aliasTargetChanged = (name) => Boolean(
        name && resolveCanonicalName(prevAliases, name) !== resolveCanonicalName(ledger.aliases, name),
      );
      const fps = ledger.indexMeta.fingerprints ||= {};
      for (const ep of ledger.episodes) {
        if ((ep.entities || []).some(aliasTargetChanged)) {
          const key = `ep:${ep.id}`;
          const oldEmbed = this.extractEmbedFp(fps[key], 'episode');
          if (oldEmbed) fps[key] = `${oldEmbed}:__alias__`;
          else delete fps[key];
        }
      }
      for (const f of ledger.facts) {
        if (aliasTargetChanged(f.subject) || (f.target && aliasTargetChanged(f.target))) {
          const key = `fact:${f.id}`;
          const oldEmbed = this.extractEmbedFp(fps[key], 'fact');
          if (oldEmbed) fps[key] = `${oldEmbed}:__alias__`;
          else delete fps[key];
        }
      }
      ledger.indexMeta.aliasesFingerprint = aliasesFingerprint;
    }

    const META_KEY = '_ttm_meta';
    let trustMarker = false;
    let verifiedMetaId = null;
    if (!needsFullRebuild && !ledger.indexMeta.rebuild && ledger.indexMeta.commitId) {
      const existingMetaId = ledger.indexMeta.nodeMap[META_KEY];
      if (Number.isSafeInteger(existingMetaId)) {
        const metaNode = await db.get(existingMetaId);
        if (metaNode?.payload?.kind === 'meta' && metaNode.payload.commitId === ledger.indexMeta.commitId) {
          trustMarker = true;
          verifiedMetaId = existingMetaId;
        }
      }
    }

    // Switching to an already-populated profile namespace uses scan-and-reuse (commitId='' -> trustMarker=false)
    // so mid-sync F5 or toggling vector OFF->ON reuses existing vectors with 0 re-embedding!
    // Only explicit rebuild (user full-rebuild, schema upgrade, or rollback/corrupt recovery) wipes the DB.
    const didFullRebuild = Boolean(ledger.indexMeta.rebuild);
    if (didFullRebuild) {
      options.signal?.throwIfAborted();
      ledger.indexMeta.rebuild = true;
      const result = await db.query('MATCH (n) RETURN n');
      if (result.type !== 'query') throw new Error('Unexpected database rebuild response');
      for (const row of result.rows) {
        options.signal?.throwIfAborted();
        for (const value of Object.values(row)) {
          if (value.type === 'node') await db.delete(value.value.id);
        }
      }
      ledger.indexMeta.nodeMap = {};
      ledger.indexMeta.fingerprints = {};
      ledger.indexMeta.commitId = '';
      verifiedMetaId = null;
      trustMarker = false;
      ledger.indexMeta.rebuild = false;
      ledger.indexMeta.schemaVer = 2;
      ledger.indexMeta.aliasesFingerprint = aliasesFingerprint;
    }

    let deletedAny = false;
    let updatedMetaAny = false;
    let indexedAnyText = false;
    const insertedEpisodeIds = new Set();
    const insertedFactIds = new Set();
    const insertedChunkKeys = new Set();
    const fingerprints = ledger.indexMeta.fingerprints ||= {};
    const invalidateCommitMarker = async () => {
      if (Number.isSafeInteger(verifiedMetaId)) {
        try { await db.delete(verifiedMetaId); } catch { /* ignore */ }
        verifiedMetaId = null;
      }
      delete ledger.indexMeta.nodeMap[META_KEY];
      ledger.indexMeta.commitId = '';
    };

    const isUnloadedChunkKey = (key) => {
      if (!key.startsWith('chk:') || !hasChat) return false;
      const turnIdx = Number(key.split(':')[1]);
      return Number.isInteger(turnIdx) && turnIdx >= 0 && turnIdx <= ledger.lastExtractedTurn && options.chat[turnIdx] == null;
    };

    const reindexEpisodeAux = async (id, ep) => {
      await db.indexText(id, this.episodeIndexText(ep));
      for (const ent of ep.entities || []) {
        await db.indexKeyword(id, ent);
        const entNodeId = await this.ensureEntityNode(db, ledger, ent, dim);
        if (entNodeId !== null) {
          const weight = ep.importance === 'milestone' ? 1.0 : (ep.importance === 'high' ? 0.85 : 0.7);
          await db.link(entNodeId, id, 'participated', weight);
          await db.link(id, entNodeId, 'mentions', weight);
        }
      }
      for (const c of ep.concepts || []) await db.indexKeyword(id, c);
      indexedAnyText = true;
    };

    const reindexFactAux = async (id, f) => {
      await db.indexText(id, this.factIndexText(f));
      await db.indexKeyword(id, f.subject);
      const subjId = await this.ensureEntityNode(db, ledger, f.subject, dim);
      if (subjId !== null) {
        await db.link(subjId, id, 'has_fact', 0.85);
        await db.link(id, subjId, 'about_entity', 0.85);
      }
      if (f.target) {
        await db.indexKeyword(id, f.target);
        const targetId = await this.ensureEntityNode(db, ledger, f.target, dim);
        if (targetId !== null) {
          await db.link(targetId, id, 'has_fact', 0.8);
          if (subjId !== null && subjId !== targetId) {
            await db.link(subjId, targetId, 'relation', 0.85);
            await db.link(targetId, subjId, 'relation', 0.85);
          }
        }
      }
      indexedAnyText = true;
    };

    const reindexChunkAux = async (id, c) => {
      await db.indexText(id, `${c.speaker} ${c.text}`);
      await db.indexKeyword(id, c.speaker);
      const speakerNodeId = await this.ensureEntityNode(db, ledger, c.speaker, dim);
      if (speakerNodeId !== null) {
        await db.link(speakerNodeId, id, 'spoke_in', 0.65);
        await db.link(id, speakerNodeId, 'speaker', 0.65);
      }
      indexedAnyText = true;
    };

    // Helper: update node metadata/payload WITHOUT calling embedTextsFn when input text is byte-identical (#23)!
    const updateNodePayloadPreservingVector = async (key, oldNode, nextPayload, kind, record, { forceRelink = false } = {}) => {
      if (!forceRelink && typeof db.updatePayload === 'function' && this.isPurePayloadMetadataChange(oldNode.payload, nextPayload, kind)) {
        await db.updatePayload(oldNode.id, nextPayload);
        updatedMetaAny = true;
        return oldNode.id;
      }
      // Fallback for edge-affecting metadata changes or DB hosts without updatePayload: reuse stored vector (ZERO Embedding API calls!)
      let storedVec = Array.isArray(oldNode.vector) && oldNode.vector.length === dim ? oldNode.vector : null;
      if (!storedVec) {
        const fetched = await db.get(oldNode.id);
        if (Array.isArray(fetched?.vector) && fetched.vector.length === dim) storedVec = fetched.vector;
      }
      if (!storedVec) return null;
      const newId = await db.insert(storedVec, nextPayload);
      await db.delete(oldNode.id);
      ledger.indexMeta.nodeMap[key] = newId;
      deletedAny = true;
      updatedMetaAny = true;
      if (kind === 'episode') {
        insertedEpisodeIds.add(record.id);
        await reindexEpisodeAux(newId, record);
      } else if (kind === 'fact') {
        insertedFactIds.add(record.id);
        await reindexFactAux(newId, record);
      }
      return newId;
    };

    const missingEpisodes = [];
    const missingFacts = [];
    const missingChunks = [];

    if (!didFullRebuild && !trustMarker) {
      // Safe marker-mismatch reconciliation (fixes interrupted-sync full re-embed AND catches corrupted/stale snapshots):
      // Scan DB nodes by actual payload, reuse validly embedded nodes (0 re-embed!), delete stale/orphan/duplicate nodes.
      options.signal?.throwIfAborted();
      const scanRes = await db.query('MATCH (n) RETURN n');
      const scannedNodes = [];
      if (scanRes?.type === 'query' && Array.isArray(scanRes.rows)) {
        for (const row of scanRes.rows) {
          for (const val of Object.values(row)) {
            if (val?.type === 'node' && val.value && Number.isSafeInteger(val.value.id)) {
              scannedNodes.push(val.value);
            }
          }
        }
      }

      const dbByBizKey = new Map();
      const duplicateOrStaleIds = [];
      const preservedUnloadedChunkNodes = new Map();
      for (const n of scannedNodes) {
        const p = n.payload || {};
        let bizKey = '';
        if (p.kind === 'episode' && p.epId) bizKey = `ep:${p.epId}`;
        else if (p.kind === 'fact' && p.factId) bizKey = `fact:${p.factId}`;
        else if (p.kind === 'raw_chunk' && p.chunkKey) bizKey = p.chunkKey;
        else if (p.kind === 'entity' && p.name) bizKey = `entity:${p.name}`;
        else if (p.kind === 'meta') {
          duplicateOrStaleIds.push(n.id);
          continue;
        }
        if (!bizKey) continue;
        if (dbByBizKey.has(bizKey)) {
          duplicateOrStaleIds.push(dbByBizKey.get(bizKey).id);
        }
        dbByBizKey.set(bizKey, n);
      }

      const rebuiltNodeMap = {};
      const keptIds = new Set();

      // Keep valid entity nodes so edge links reuse them cleanly; bind nodeMap immediately so
      // ensureEntityNode & updateNodePayloadPreservingVector persist newly created entities into rebuiltNodeMap.
      for (const [k, n] of dbByBizKey.entries()) {
        if (k.startsWith('entity:')) {
          rebuiltNodeMap[k] = n.id;
          keptIds.add(n.id);
        }
      }
      ledger.indexMeta.nodeMap = rebuiltNodeMap;

      for (const ep of activeEpisodes) {
        const key = `ep:${ep.id}`;
        const existing = dbByBizKey.get(key);
        const visibilityUnknown = hasUnloadedFloorInRange(options.chat, ep.startTurn, ep.endTurn);
        if (existing && this.isNodePayloadCurrentForEpisode(existing, ep, dim)) {
          rebuiltNodeMap[key] = existing.id;
          keptIds.add(existing.id);
          const nextPayload = this.buildEpisodePayload(ep);
          const forceRelink = String(fingerprints[key] || '').endsWith(':__alias__');
          let auxIndexed = false;
          if (forceRelink || existing.payload?.fp !== nextPayload.fp) {
            const finalId = await updateNodePayloadPreservingVector(key, existing, nextPayload, 'episode', ep, { forceRelink });
            if (finalId !== null) {
              rebuiltNodeMap[key] = finalId;
              keptIds.add(finalId);
              auxIndexed = finalId !== existing.id;
            } else {
              keptIds.delete(existing.id);
              delete rebuiltNodeMap[key];
              duplicateOrStaleIds.push(existing.id);
              if (!visibilityUnknown) missingEpisodes.push(ep);
              continue;
            }
          }
          fingerprints[key] = this.episodeCompositeFp(ep);
          if (!auxIndexed) await reindexEpisodeAux(rebuiltNodeMap[key], ep);
        } else {
          if (existing) duplicateOrStaleIds.push(existing.id);
          // Do not newly embed records whose source floor is unloaded null (manual-hide visibility unknown!)
          if (!visibilityUnknown) missingEpisodes.push(ep);
        }
      }

      for (const f of activeFacts) {
        const key = `fact:${f.id}`;
        const existing = dbByBizKey.get(key);
        const visibilityUnknown = hasUnloadedFloorInRange(options.chat, f.sourceStartTurn ?? f.validFromTurn, f.validFromTurn);
        if (existing && this.isNodePayloadCurrentForFact(existing, f, dim)) {
          rebuiltNodeMap[key] = existing.id;
          keptIds.add(existing.id);
          const nextPayload = this.buildFactPayload(f);
          const forceRelink = String(fingerprints[key] || '').endsWith(':__alias__');
          let auxIndexed = false;
          if (forceRelink || existing.payload?.fp !== nextPayload.fp) {
            const finalId = await updateNodePayloadPreservingVector(key, existing, nextPayload, 'fact', f, { forceRelink });
            if (finalId !== null) {
              rebuiltNodeMap[key] = finalId;
              keptIds.add(finalId);
              auxIndexed = finalId !== existing.id;
            } else {
              keptIds.delete(existing.id);
              delete rebuiltNodeMap[key];
              duplicateOrStaleIds.push(existing.id);
              if (!visibilityUnknown) missingFacts.push(f);
              continue;
            }
          }
          fingerprints[key] = this.factCompositeFp(f);
          if (!auxIndexed) await reindexFactAux(rebuiltNodeMap[key], f);
        } else {
          if (existing) duplicateOrStaleIds.push(existing.id);
          if (!visibilityUnknown) missingFacts.push(f);
        }
      }

      if (rawChunks !== null) {
        for (const c of rawChunks) {
          const existing = dbByBizKey.get(c.key);
          if (existing && this.isNodePayloadCurrentForChunk(existing, c, dim, embedRawChunks)) {
            rebuiltNodeMap[c.key] = existing.id;
            keptIds.add(existing.id);
            fingerprints[c.key] = this.chunkCompositeFp(c, embedRawChunks);
            await reindexChunkAux(existing.id, c);
          } else {
            if (existing) duplicateOrStaleIds.push(existing.id);
            missingChunks.push(c);
          }
        }
      }

      // Preserve chk:* nodes when chat wasn't passed OR when a specific floor is unloaded null
      for (const [k, n] of dbByBizKey.entries()) {
        if (!k.startsWith('chk:') || keptIds.has(n.id)) continue;
        if (rawChunks === null || isUnloadedChunkKey(k)) {
          rebuiltNodeMap[k] = n.id;
          keptIds.add(n.id);
          preservedUnloadedChunkNodes.set(k, n);
        }
      }

      // Delete every confirmed stale, duplicate, meta, or orphan managed node
      const toDelete = new Set(duplicateOrStaleIds);
      for (const [k, n] of dbByBizKey.entries()) {
        if (keptIds.has(n.id)) continue;
        if (k.startsWith('ep:') || k.startsWith('fact:') || (rawChunks !== null && k.startsWith('chk:'))) {
          toDelete.add(n.id);
        }
      }
      for (const id of toDelete) {
        if (keptIds.has(id)) continue;
        await db.delete(id);
        deletedAny = true;
      }

      ledger.indexMeta.nodeMap = rebuiltNodeMap;
      ledger.indexMeta.commitId = '';
      verifiedMetaId = null;
    } else {
      // Verified fast path (trustMarker === true) or fresh full rebuild (didFullRebuild === true)
      const desiredKeys = new Set();
      for (const ep of activeEpisodes) desiredKeys.add(`ep:${ep.id}`);
      for (const f of activeFacts) desiredKeys.add(`fact:${f.id}`);
      if (rawChunks) {
        for (const c of rawChunks) desiredKeys.add(c.key);
      }

      // 1. Delete nodes removed by rollback, manual deletion, or post-archive manual /hide (skip unloaded null floors)
      for (const [key, nodeId] of Object.entries(ledger.indexMeta.nodeMap)) {
        if (key === META_KEY) continue;
        if (isUnloadedChunkKey(key)) continue;
        const isManagedRecord = key.startsWith('ep:')
          || key.startsWith('fact:')
          || (rawChunks !== null && key.startsWith('chk:'));
        if (isManagedRecord && !desiredKeys.has(key)) {
          if (ledger.indexMeta.commitId) await invalidateCommitMarker();
          await db.delete(nodeId);
          delete ledger.indexMeta.nodeMap[key];
          delete fingerprints[key];
          deletedAny = true;
        }
      }

      // 2. Check episodes: separate embed-input changes from metadata-only changes (#23 zero re-embed!)
      for (const ep of activeEpisodes) {
        const key = `ep:${ep.id}`;
        const nextCompFp = this.episodeCompositeFp(ep);
        const existingId = ledger.indexMeta.nodeMap[key];
        const visibilityUnknown = hasUnloadedFloorInRange(options.chat, ep.startTurn, ep.endTurn);
        if (trustMarker && Number.isSafeInteger(existingId) && fingerprints[key] === nextCompFp) continue;
        if (trustMarker && Number.isSafeInteger(existingId)) {
          const oldEmbedFp = this.extractEmbedFp(fingerprints[key], 'episode');
          const nextEmbedFp = this.episodeEmbedFp(ep);
          if (oldEmbedFp && oldEmbedFp === nextEmbedFp) {
            const oldNode = await db.get(existingId);
            if (oldNode && oldNode.payload?.kind === 'episode' && oldNode.payload?.epId === ep.id) {
              if (ledger.indexMeta.commitId) await invalidateCommitMarker();
              const forceRelink = String(fingerprints[key] || '').endsWith(':__alias__');
              const updatedId = await updateNodePayloadPreservingVector(key, oldNode, this.buildEpisodePayload(ep), 'episode', ep, { forceRelink });
              if (updatedId !== null) {
                fingerprints[key] = nextCompFp;
                continue;
              }
            }
          }
          if (ledger.indexMeta.commitId) await invalidateCommitMarker();
          await db.delete(existingId);
          delete ledger.indexMeta.nodeMap[key];
          delete fingerprints[key];
          deletedAny = true;
        }
        if (!visibilityUnknown) missingEpisodes.push(ep);
      }

      // 3. Check facts: separate embed-input changes from metadata-only changes (#23 zero re-embed!)
      for (const f of activeFacts) {
        const key = `fact:${f.id}`;
        const nextCompFp = this.factCompositeFp(f);
        const existingId = ledger.indexMeta.nodeMap[key];
        const visibilityUnknown = hasUnloadedFloorInRange(options.chat, f.sourceStartTurn ?? f.validFromTurn, f.validFromTurn);
        if (trustMarker && Number.isSafeInteger(existingId) && fingerprints[key] === nextCompFp) continue;
        if (trustMarker && Number.isSafeInteger(existingId)) {
          // Legacy relation predicates could start with whitespace stripped on reload.
          const oldNode = await db.get(existingId);
          if (this.isNodePayloadCurrentForFact(oldNode, f, dim)) {
            if (ledger.indexMeta.commitId) await invalidateCommitMarker();
            const forceRelink = String(fingerprints[key] || '').endsWith(':__alias__');
            const updatedId = await updateNodePayloadPreservingVector(key, oldNode, this.buildFactPayload(f), 'fact', f, { forceRelink });
            if (updatedId !== null) {
              fingerprints[key] = nextCompFp;
              continue;
            }
          }
          if (ledger.indexMeta.commitId) await invalidateCommitMarker();
          await db.delete(existingId);
          delete ledger.indexMeta.nodeMap[key];
          delete fingerprints[key];
          deletedAny = true;
        }
        if (!visibilityUnknown) missingFacts.push(f);
      }

      // 4. Check L1 raw chunks
      if (rawChunks) {
        for (const c of rawChunks) {
          const nextCompFp = this.chunkCompositeFp(c, embedRawChunks);
          const existingId = ledger.indexMeta.nodeMap[c.key];
          if (trustMarker && Number.isSafeInteger(existingId) && fingerprints[c.key] === nextCompFp) continue;
          if (trustMarker && Number.isSafeInteger(existingId)) {
            if (ledger.indexMeta.commitId) await invalidateCommitMarker();
            await db.delete(existingId);
            delete ledger.indexMeta.nodeMap[c.key];
            delete fingerprints[c.key];
            deletedAny = true;
          }
          missingChunks.push(c);
        }
      }
    }

    // Warm no-op fast return: commit marker matched & zero deletions/metadata updates/insertions -> zero redundant links/rebuilds!
    if (trustMarker && !deletedAny && !updatedMetaAny && missingEpisodes.length === 0 && missingFacts.length === 0 && missingChunks.length === 0) {
      ledger.indexMeta.dirty = false;
      ledger.indexMeta.rebuild = false;
      ledger.indexMeta.schemaVer = 2;
      ledger.indexMeta.aliasesFingerprint = aliasesFingerprint;
      return db;
    }

    // Invalidate previous commit marker before mutating DB so partial crashes trigger safe scan-and-reuse verification next time
    if (ledger.indexMeta.commitId) {
      await invalidateCommitMarker();
    }

    const batchSize = Math.max(1, Math.floor(Number(options.batchSize) || 32));
    const totalToEmbed = (useVec && embedTextsFn)
      ? (missingEpisodes.length + missingFacts.length + (embedRawChunks ? missingChunks.length : 0))
      : 0;
    let embeddedDone = 0;
    if (totalToEmbed > 0) {
      options.onProgress?.({ done: 0, total: totalToEmbed });
    }

    const embedBatchChecked = async (texts) => {
      let vectors;
      try {
        options.signal?.throwIfAborted();
        vectors = await embedTextsFn(texts, { signal: options.signal });
      } catch (rawErr) {
        const err = rawErr instanceof Error ? rawErr : new Error(String(rawErr));
        err.isEmbedFailure = true;
        throw err;
      }
      if (!Array.isArray(vectors) || vectors.length !== texts.length
        || vectors.some((v) => !Array.isArray(v) || v.length !== dim || !v.every(Number.isFinite))) {
        const dimErr = new Error('Embedding response does not match database dimensions');
        dimErr.isEmbedFailure = true;
        throw dimErr;
      }
      return vectors;
    };

    const finalizeEdgesAndTextIndex = async () => {
      // Link causal episode edges
      for (const ep of activeEpisodes) {
        const epNodeId = ledger.indexMeta.nodeMap[`ep:${ep.id}`];
        for (const causeId of ep.causedBy || []) {
          if (trustMarker && !insertedEpisodeIds.has(ep.id) && !insertedEpisodeIds.has(causeId)) continue;
          const causeNodeId = ledger.indexMeta.nodeMap[`ep:${causeId}`];
          if (Number.isInteger(epNodeId) && Number.isInteger(causeNodeId)) {
            await db.link(epNodeId, causeNodeId, 'caused_by', 0.9);
            await db.link(causeNodeId, epNodeId, 'leads_to', 0.85);
          }
        }
      }

      // Link fact evolution edges
      for (const f of activeFacts) {
        if (!f.evolvedFrom) continue;
        if (trustMarker && !insertedFactIds.has(f.id) && !insertedFactIds.has(f.evolvedFrom)) continue;
        const id = ledger.indexMeta.nodeMap[`fact:${f.id}`];
        const previousId = ledger.indexMeta.nodeMap[`fact:${f.evolvedFrom}`];
        if (Number.isSafeInteger(id) && Number.isSafeInteger(previousId)) {
          await db.link(id, previousId, 'evolved_from', 0.9);
          await db.link(previousId, id, 'evolved_into', 0.9);
        }
      }

      // Reconnect episode <-> raw_chunk evidence edges indexed by turn bucket (O(E * span) instead of O(E * C)!).
      // When !trustMarker (e.g. interrupted-sync recovery), repair all evidence edges instead of pruning to inserted endpoints only.
      if (!trustMarker || insertedEpisodeIds.size > 0 || insertedChunkKeys.size > 0) {
        const chunksByTurn = new Map();
        for (const [key, id] of Object.entries(ledger.indexMeta.nodeMap)) {
          if (!key.startsWith('chk:') || !Number.isSafeInteger(id)) continue;
          const turn = Number(key.split(':')[1]);
          if (!Number.isInteger(turn)) continue;
          let bucket = chunksByTurn.get(turn);
          if (!bucket) chunksByTurn.set(turn, bucket = []);
          bucket.push({ key, id, turn });
        }

        for (const ep of activeEpisodes) {
          const epNodeId = ledger.indexMeta.nodeMap[`ep:${ep.id}`];
          if (!Number.isSafeInteger(epNodeId)) continue;
          const epIsNew = insertedEpisodeIds.has(ep.id);
          const lo = Math.max(0, ep.startTurn ?? 0);
          const hi = Math.max(lo, ep.endTurn ?? lo);
          for (let t = lo; t <= hi; t++) {
            const bucket = chunksByTurn.get(t);
            if (!bucket) continue;
            for (const c of bucket) {
              if (trustMarker && !epIsNew && !insertedChunkKeys.has(c.key)) continue;
              await db.link(epNodeId, c.id, 'evidenced_by', 0.8);
              await db.link(c.id, epNodeId, 'in_episode', 0.8);
            }
          }
        }
      }

      if (indexedAnyText || deletedAny || didFullRebuild || ledger.indexMeta.rebuild) {
        await db.buildTextIndex();
      } else {
        await db.flush();
      }
    };

    try {
      for (let start = 0; start < missingEpisodes.length; start += batchSize) {
        options.signal?.throwIfAborted();
        const slice = missingEpisodes.slice(start, start + batchSize);
        const epVectors = (useVec && embedTextsFn)
          ? await embedBatchChecked(slice.map((ep) => this.episodeIndexText(ep)))
          : null;

        for (let i = 0; i < slice.length; i++) {
          const ep = slice[i];
          const vec = (epVectors && Array.isArray(epVectors[i]) && epVectors[i].length === dim)
            ? epVectors[i]
            : this.zeroOrUnitVector(dim);
          const id = await db.insert(vec, this.buildEpisodePayload(ep));
          ledger.indexMeta.nodeMap[`ep:${ep.id}`] = id;
          fingerprints[`ep:${ep.id}`] = this.episodeCompositeFp(ep);
          insertedEpisodeIds.add(ep.id);

          await db.indexText(id, this.episodeIndexText(ep));
          for (const ent of ep.entities || []) {
            await db.indexKeyword(id, ent);
            const entNodeId = await this.ensureEntityNode(db, ledger, ent, dim);
            if (entNodeId !== null) {
              const weight = ep.importance === 'milestone' ? 1.0 : (ep.importance === 'high' ? 0.85 : 0.7);
              await db.link(entNodeId, id, 'participated', weight);
              await db.link(id, entNodeId, 'mentions', weight);
            }
          }
          for (const c of ep.concepts || []) {
            await db.indexKeyword(id, c);
          }
          indexedAnyText = true;
        }
        if (totalToEmbed > 0) {
          embeddedDone += slice.length;
          options.onProgress?.({ done: embeddedDone, total: totalToEmbed });
        }
      }

      for (let start = 0; start < missingFacts.length; start += batchSize) {
        options.signal?.throwIfAborted();
        const slice = missingFacts.slice(start, start + batchSize);
        const factVectors = (useVec && embedTextsFn)
          ? await embedBatchChecked(slice.map((f) => this.factIndexText(f)))
          : null;

        for (let i = 0; i < slice.length; i++) {
          const f = slice[i];
          const vec = (factVectors && Array.isArray(factVectors[i]) && factVectors[i].length === dim)
            ? factVectors[i]
            : this.zeroOrUnitVector(dim);
          const id = await db.insert(vec, this.buildFactPayload(f));
          ledger.indexMeta.nodeMap[`fact:${f.id}`] = id;
          insertedFactIds.add(f.id);
          fingerprints[`fact:${f.id}`] = this.factCompositeFp(f);

          await db.indexText(id, this.factIndexText(f));
          await db.indexKeyword(id, f.subject);
          const subjId = await this.ensureEntityNode(db, ledger, f.subject, dim);
          if (subjId !== null) {
            await db.link(subjId, id, 'has_fact', 0.85);
            await db.link(id, subjId, 'about_entity', 0.85);
          }
          if (f.target) {
            await db.indexKeyword(id, f.target);
            const targetId = await this.ensureEntityNode(db, ledger, f.target, dim);
            if (targetId !== null) {
              await db.link(targetId, id, 'has_fact', 0.8);
              if (subjId !== null && subjId !== targetId) {
                await db.link(subjId, targetId, 'relation', 0.85);
                await db.link(targetId, subjId, 'relation', 0.85);
              }
            }
          }
          if (f.evolvedFrom) {
            const prevNodeId = ledger.indexMeta.nodeMap[`fact:${f.evolvedFrom}`];
            if (Number.isInteger(prevNodeId)) {
              await db.link(id, prevNodeId, 'evolved_from', 0.9);
              await db.link(prevNodeId, id, 'evolved_into', 0.9);
            }
          }
          indexedAnyText = true;
        }
        if (totalToEmbed > 0) {
          embeddedDone += slice.length;
          options.onProgress?.({ done: embeddedDone, total: totalToEmbed });
        }
      }

      for (let start = 0; start < missingChunks.length; start += batchSize) {
        options.signal?.throwIfAborted();
        const slice = missingChunks.slice(start, start + batchSize);
        // Default: L1 raw chunks use zero-cost BM25 + inverted IDF + evidence edges; only call Embedding API if embedRawChunks is explicitly enabled!
        const chunkVectors = (embedRawChunks && embedTextsFn)
          ? await embedBatchChecked(slice.map((c) => `${c.speaker}: ${c.text}`))
          : null;

        for (let i = 0; i < slice.length; i++) {
          const c = slice[i];
          const vec = (chunkVectors && Array.isArray(chunkVectors[i]) && chunkVectors[i].length === dim)
            ? chunkVectors[i]
            : this.zeroOrUnitVector(dim);
          const id = await db.insert(vec, this.buildChunkPayload(c, embedRawChunks));
          ledger.indexMeta.nodeMap[c.key] = id;
          fingerprints[c.key] = this.chunkCompositeFp(c, embedRawChunks);
          insertedChunkKeys.add(c.key);
          await db.indexText(id, `${c.speaker} ${c.text}`);
          await db.indexKeyword(id, c.speaker);

          const speakerNodeId = await this.ensureEntityNode(db, ledger, c.speaker, dim);
          if (speakerNodeId !== null) {
            await db.link(speakerNodeId, id, 'spoke_in', 0.65);
            await db.link(id, speakerNodeId, 'speaker', 0.65);
          }
          indexedAnyText = true;
        }
        if (embedRawChunks && totalToEmbed > 0) {
          embeddedDone += slice.length;
          options.onProgress?.({ done: embeddedDone, total: totalToEmbed });
        }
      }

      await finalizeEdgesAndTextIndex();
    } catch (err) {
      if (err?.isEmbedFailure || options.signal?.aborted) {
        // Persist completed batches cleanly so incremental repair/cancel never re-bills already embedded records!
        ledger.indexMeta.dirty = true;
        ledger.indexMeta.rebuild = false;
        ledger.indexMeta.schemaVer = 2;
        ledger.indexMeta.aliasesFingerprint = aliasesFingerprint;
        try { await finalizeEdgesAndTextIndex(); } catch { /* ignore finalize error on abort */ }
        err.partialIndexMeta = ledger.indexMeta;
        err.partialDb = db;
      }
      throw err;
    }

    const unloadedChunkFps = rawChunks !== null && hasChat
      ? Object.entries(fingerprints).filter(([k]) => isUnloadedChunkKey(k))
      : [];
    const preservedChunkFps = rawChunks === null
      ? Object.entries(fingerprints).filter(([k]) => k.startsWith('chk:'))
      : [...unloadedChunkFps, ...rawChunks.map((c) => [c.key, this.chunkCompositeFp(c, embedRawChunks)])];

    ledger.indexMeta.fingerprints = Object.fromEntries([
      ...preservedChunkFps,
      ...activeEpisodes.map((ep) => [`ep:${ep.id}`, this.episodeCompositeFp(ep)]),
      ...activeFacts.map((f) => [`fact:${f.id}`, this.factCompositeFp(f)]),
    ]);

    // Publish verified commit marker ONLY after all nodes, edges, and text index succeeded
    const nextCommitId = fnv1aHex(`${Date.now()}:${ledger.nextSeq}:${activeEpisodes.length}:${activeFacts.length}:${Object.keys(ledger.indexMeta.nodeMap).length}`);
    const metaNodeId = await db.insert(this.zeroOrUnitVector(dim), {
      kind: 'meta',
      commitId: nextCommitId,
    });
    ledger.indexMeta.nodeMap[META_KEY] = metaNodeId;
    ledger.indexMeta.commitId = nextCommitId;
    await db.flush();

    ledger.indexMeta.rebuild = false;
    ledger.indexMeta.dirty = false;
    ledger.indexMeta.schemaVer = 2;
    ledger.indexMeta.aliasesFingerprint = aliasesFingerprint;
    return db;
  }

  async inspectDatabase(stableId, ledger, embeddingConfig, { sampleLimit = 25 } = {}) {
    const { useVec, validDims, dim, namespace } = this.resolveProfileInfo(stableId, embeddingConfig);
    if (useVec && !validDims) {
      throw new Error('请先测试向量接口并确认有效维度');
    }
    // Strictly read-only: open target namespace directly without mutating `ledger.indexMeta`
    const db = await this.dbApi.open(namespace, {
      dim,
      storageMode: 'mmap',
      syncMode: 'normal',
      loadTextIndex: true,
      autoBuildQuiver: true,
    });
    const stats = typeof db.stats === 'function'
      ? await db.stats()
      : {
        namespace,
        dim,
        nodeCount: ledger.indexMeta?.namespace === namespace ? Object.keys(ledger.indexMeta?.nodeMap || {}).length : 0,
        estimatedMemoryBytes: 0,
        graph: { nodeCount: 0, edgeCount: 0 },
      };

    const metaMatches = ledger.indexMeta?.namespace === namespace;
    const keys = metaMatches ? Object.keys(ledger.indexMeta?.nodeMap || {}) : [];
    const breakdown = {
      episodes: keys.filter((k) => k.startsWith('ep:')).length,
      facts: keys.filter((k) => k.startsWith('fact:')).length,
      entities: keys.filter((k) => k.startsWith('entity:')).length,
      rawChunks: keys.filter((k) => k.startsWith('chk:')).length,
    };

    const sampleNodes = [];
    if (typeof db.query === 'function') {
      try {
        const res = await db.query('MATCH (n) RETURN n');
        if (res?.type === 'query' && Array.isArray(res.rows)) {
          const allNodes = [];
          for (const row of res.rows) {
            for (const val of Object.values(row)) {
              if (val?.type === 'node' && val.value) allNodes.push(val.value);
            }
          }
          breakdown.episodes = allNodes.filter((n) => n.payload?.kind === 'episode').length;
          breakdown.facts = allNodes.filter((n) => n.payload?.kind === 'fact').length;
          breakdown.entities = allNodes.filter((n) => n.payload?.kind === 'entity').length;
          breakdown.rawChunks = allNodes.filter((n) => n.payload?.kind === 'raw_chunk').length;
          if (sampleLimit > 0) {
            for (const n of allNodes.slice(-sampleLimit).reverse()) {
              sampleNodes.push({
                id: n.id,
                payload: n.payload,
                edgeCount: Array.isArray(n.edges) ? n.edges.length : 0,
              });
            }
          }
        }
      } catch {
        // Optional inspection sample
      }
    }

    return {
      stats,
      breakdown,
      physicalDirHint: `_tauritavern/databases/db-${stats.namespace || namespace}/`,
      sampleNodes,
    };
  }
}
