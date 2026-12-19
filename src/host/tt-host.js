// TauriTavern / tt-server native host adapter:
// Wraps window.__TAURITAVERN__.api.{extension.store, chat, db} + SillyTavern.getContext().

import { buildArchivedRawChunks } from '../core/chunker.js';
import { buildManualHideFingerprint, factVisibility, hasUnloadedFloorInRange, isAdoptableHidden, isEpisodeManuallyHidden, isFactVisible } from '../core/hide-manager.js';
import {
  mergeGlobalSettings,
  normalizeLedger,
  perspectiveKey,
  perspectiveLabel,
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

export function indexError(reason, source) {
  const err = reason instanceof Error && Object.isExtensible(reason) ? reason
    : Object.assign(new Error(String(reason?.message || reason)), { httpStatus: reason?.httpStatus ?? reason?.status ?? reason?.statusCode });
  err.errorSource ??= source;
  return err;
}

export function isTransientRpcError(err) {
  const message = String(err?.message || err);
  const status = Number(err?.httpStatus || err?.status || err?.statusCode || message.match(/\bHTTP\s+(\d{3})\b/i)?.[1]);
  if (status) return [502, 503, 504].includes(status);
  return /Failed to fetch|NetworkError|ERR_NETWORK|timeout|timed out|请求超时/i.test(message) || err?.code === 'ERR_NETWORK';
}

async function retryReadOnlyRpc(fn, { signal, retries = 2, baseDelayMs = 400 } = {}) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await fn();
    } catch (err) {
      signal?.throwIfAborted();
      if (attempt >= retries || err?.name === 'AbortError' || err?.isUserAbort || err?.noAutoRetry || !isTransientRpcError(err)) {
        throw indexError(err, 'database');
      }
      await new Promise((resolve, reject) => {
        const onAbort = () => {
          clearTimeout(timer);
          reject(signal.reason);
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }, baseDelayMs * 2 ** attempt);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
}

// The bridge serializes the three arrays as one JSON object. Count separators as well as UTF-8 data.
async function submitAux(db, ops, signal, runBounded, advance) {
  if (typeof db.batchIndexAndLink !== 'function') {
    await runBounded(ops.texts, async ({ id, text }) => db.indexText(id, text));
    await runBounded(ops.keywords, async ({ id, keyword }) => db.indexKeyword(id, keyword));
    await runBounded(ops.links, async ({ src, dst, label, weight }) => db.link(src, dst, label, weight), advance);
    return;
  }

  const encoder = new TextEncoder();
  const limit = 2 * 1024 * 1024;
  const emptySize = JSON.stringify({ texts: [], keywords: [], links: [] }).length;
  let part = { texts: [], keywords: [], links: [] };
  let count = 0, bytes = emptySize;
  const send = async () => {
    signal?.throwIfAborted();
    // Non-atomic: never replay a rejected request through the legacy API.
    await db.batchIndexAndLink(part);
    advance?.(part.links.length);
    part = { texts: [], keywords: [], links: [] };
    count = 0;
    bytes = emptySize;
  };
  for (const kind of ['texts', 'keywords', 'links']) {
    for (const op of ops[kind]) {
      const size = encoder.encode(JSON.stringify(op)).length;
      if (emptySize + size > limit) throw new Error('单条辅助索引操作超过 2 MiB');
      if (count === 1024 || bytes + size + Number(part[kind].length > 0) > limit) await send();
      bytes += size + Number(part[kind].length > 0);
      part[kind].push(op);
      count++;
    }
  }
  if (count) await send();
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
    this.pendingVectorCache = new Map();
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
    const activeFacts = (ledger.facts || []).filter(f => factVisibility(f, options.chat, ledger) !== 'hidden');
    const archivedChunks = (hasChat && rawChunksEnabled && ledger.lastExtractedTurn >= 0)
      ? buildArchivedRawChunks(options.chat, ledger.lastExtractedTurn, {
        userName: options.userName || '玩家',
        charName: options.charName || '角色',
        ignoreTags: options.ignoreTags,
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
        if (!isFactVisible(f, options.chat, ledger)) {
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
        if (!isFactVisible(f, options.chat, ledger)) unloadedFacts++;
      }
    }

    let indexedChunks = 0;
    let migratingChunks = 0;
    if (profileMatches) {
      for (const c of archivedChunks) {
        if (!Number.isSafeInteger(nodeMap[c.key])) continue;
        if (fps[c.key] === this.chunkCompositeFp(c, true) || (!embedRawChunks && fps[c.key] === this.chunkCompositeFp(c, false))) {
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
      const prev = ledger.indexMeta;
      const profileMeta = prev.profileMeta || {};
      if (prev.schemaVer === 2 && typeof prev.namespace === 'string' && prev.namespace.startsWith(ownerPrefix) && !preserveRebuild) {
        profileMeta[prev.namespace] = {
          nodeMap: prev.nodeMap, fingerprints: prev.fingerprints, aliasesFingerprint: prev.aliasesFingerprint,
        };
      }
      const saved = profileMeta[namespace];
      delete profileMeta[namespace];
      ledger.indexMeta = {
        namespace,
        dim,
        profileHash: profileKey,
        schemaVer: 2,
        commitId: '',
        aliasesFingerprint: saved?.aliasesFingerprint || this.canonicalAliasesFingerprint(ledger.aliases),
        profileMeta,
        knownNamespaces,
        dirty: true,
        rebuild: preserveRebuild,
        nodeMap: saved?.nodeMap || {},
        fingerprints: saved?.fingerprints || {},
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
      perspectiveLabel(fact),
    ].filter(Boolean).join(' ');
  }

  episodeEmbedFp(ep) {
    return fnv1aHex(this.episodeIndexText(ep));
  }

  episodeMetaFp(ep) {
    // Delivery timestamps are timeline state, not indexed content.
    if (ep.trigger?.firedAtTurn != null) {
      const { previousTriggerTurns, ...event } = ep;
      const { firedAtTurn, ...condition } = ep.trigger;
      event.trigger = condition;
      return fnv1aHex(JSON.stringify(event));
    }
    return fnv1aHex(JSON.stringify(ep));
  }

  episodeCompositeFp(ep) {
    return `${this.episodeEmbedFp(ep)}:${this.episodeMetaFp(ep)}`;
  }

  factEmbedFp(f) {
    return fnv1aHex(this.factIndexText(f));
  }

  factMetaFp(f) {
    // v2.0.2 hashed the exact property order, without either default field.
    if ((!f.epistemic || f.epistemic === 'fact') && !f.knownBy?.length) {
      const { epistemic, knownBy, ...legacy } = f;
      return fnv1aHex(JSON.stringify(legacy));
    }
    return fnv1aHex(JSON.stringify(f));
  }

  factCompositeFp(f) {
    return `${this.factEmbedFp(f)}:${this.factMetaFp(f)}`;
  }

  chunkCompositeFp(c, embedded = false) {
    return `${c.hash}:${embedded ? 'v1' : 'v0'}`;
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
      ...((f.epistemic && f.epistemic !== 'fact') || f.knownBy?.length
        ? { epistemic: f.epistemic || 'fact', knownBy: f.knownBy || [] } : {}),
    };
  }

  buildChunkPayload(c, embedded = false) {
    return {
      kind: 'raw_chunk',
      recallable: true,
      chunkKey: c.key,
      embedFp: c.hash,
      fp: this.chunkCompositeFp(c, embedded),
      embedded,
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
      && perspectiveKey(p) === perspectiveKey(f)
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

  // Serialize writes: keyword postings are append-only, including on interrupted syncs.
  syncLedgerToDb(stableId, ledger, embeddingConfig, embedTextsFn = null, options = {}) {
    const work = this.syncQueue.then(() => this.syncLedger(stableId, ledger, embeddingConfig, embedTextsFn, options))
      .catch(err => { throw indexError(err, 'database'); });
    this.syncQueue = work.catch(() => {});
    return work;
  }

  async syncLedger(stableId, ledger, embeddingConfig, embedTextsFn, options = {}) {
    const chat = options.chat;
    const hasChat = Array.isArray(chat);
    if (hasChat && chat.length <= ledger.lastExtractedTurn) return null;
    const through = chat?.length - 1;
    const visibility = buildManualHideFingerprint(chat, through);
    const { db, dim, useVec, needsFullRebuild } = await this.openForLedger(
      stableId,
      ledger,
      embeddingConfig,
    );
    const getNode = id => retryReadOnlyRpc(() => db.get(id), { signal: options.signal });
    const checkVisibility = () => {
      if (hasChat && (options.chat !== chat || buildManualHideFingerprint(chat, through) !== visibility)) {
        throw new Error('来源楼层隐藏或加载状态已变化，已中止索引同步');
      }
    };
    const embedRawChunks = Boolean(useVec && embeddingConfig?.embedRawChunks);
    const activeEpisodes = hasChat
      ? ledger.episodes.filter(ep => !isEpisodeManuallyHidden(ep, chat))
      : ledger.episodes;
    const activeFacts = ledger.facts.filter(f => factVisibility(f, chat, ledger) !== 'hidden');
    const rawChunks = !hasChat
      ? null
      : (options.enableRawChunks !== false && ledger.lastExtractedTurn >= 0
        ? buildArchivedRawChunks(chat, ledger.lastExtractedTurn, {
          userName: options.userName || '玩家',
          charName: options.charName || '角色',
          ignoreTags: options.ignoreTags,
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
    let scannedMarker = null;
    const repair = ledger.indexMeta.rebuild || options.repairTextIndex;
    if (repair) {
      // A valid DB marker says nothing about a missing text sidecar. Keep the vectors, not the receipts.
      ledger.indexMeta.commitId = '';
      ledger.indexMeta.nodeMap = {};
      ledger.indexMeta.fingerprints = {};
    }
    if (!needsFullRebuild && ledger.indexMeta.commitId) {
      const existingMetaId = ledger.indexMeta.nodeMap[META_KEY];
      if (Number.isSafeInteger(existingMetaId)) {
        const metaNode = await getNode(existingMetaId);
        if (metaNode?.payload?.kind === 'meta' && metaNode.payload.commitId === ledger.indexMeta.commitId) {
          trustMarker = true;
          verifiedMetaId = existingMetaId;
        }
      }
    }

    const nodeMap = ledger.indexMeta.nodeMap;
    let deletedAny = false;
    let updatedMetaAny = false;
    let indexedAnyText = false;
    const insertedEpisodeIds = new Set();
    const insertedFactIds = new Set();
    const insertedChunkKeys = new Set();
    const fingerprints = ledger.indexMeta.fingerprints ||= {};
    let removingMarker;
    const invalidateCommitMarker = () => {
      if (removingMarker) return removingMarker;
      const id = verifiedMetaId;
      verifiedMetaId = null;
      delete nodeMap[META_KEY];
      ledger.indexMeta.commitId = '';
      if (Number.isSafeInteger(id)) removingMarker = db.delete(id);
      return removingMarker;
    };

    const isUnloadedChunkKey = (key) => {
      if (!key.startsWith('chk:') || !hasChat) return false;
      const turnIdx = Number(key.split(':')[1]);
      return Number.isInteger(turnIdx) && turnIdx >= 0 && turnIdx <= ledger.lastExtractedTurn && chat[turnIdx] == null;
    };

    const entityIds = new Map();
    const pendingEntities = new Map();
    const pendingFps = new Map();
    const linked = new Set();
    let ops = { texts: [], keywords: [], links: [] };
    const index = (id, text, keywords) => {
      ops.texts.push({ id, text });
      const seen = new Set();
      for (const raw of keywords) {
        const keyword = String(raw ?? '').trim();
        const key = keyword.toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        ops.keywords.push({ id, keyword });
      }
    };
    const link = (src, dst, label, weight) => {
      if (!Number.isFinite(weight) || !Number.isFinite(Math.fround(weight))) throw new Error('无效的图谱边权重');
      const key = `${src}:${dst}:${label}`;
      if (linked.has(key)) return;
      linked.add(key);
      ops.links.push({ src, dst, label, weight });
    };
    const ensureEntity = async name => {
      const key = `entity:${name}`;
      if (Number.isSafeInteger(nodeMap[key])) {
        const node = await getNode(nodeMap[key]);
        if (node?.payload?.kind === 'entity' && node.payload.name === name) return nodeMap[key];
        delete nodeMap[key];
      }
      const id = await db.insert(this.zeroOrUnitVector(dim), { kind: 'entity', name, startTurn: 0 });
      index(id, name, [name]);
      pendingEntities.set(key, id);
      return id;
    };
    const entityNodeId = rawName => {
      const name = resolveCanonicalName(ledger.aliases, rawName);
      if (!name) return null;
      if (!entityIds.has(name)) entityIds.set(name, ensureEntity(name));
      return entityIds.get(name);
    };

    const startProgress = (stage, total) => {
      let done = 0;
      if (total) options.onProgress?.({ stage, done, total });
      return (count) => {
        done += count;
        options.onProgress?.({ stage, done, total });
      };
    };

    const runBounded = async (items, task, advance, afterGroup) => {
      for (let i = 0; i < items.length; i += 16) {
        options.signal?.throwIfAborted();
        // Drain the whole group before flushing a checkpoint or starting another sync.
        const jobs = [];
        for (let j = i; j < items.length && j < i + 16; j++) jobs.push(task(items[j], j));
        const results = await Promise.allSettled(jobs);
        const failure = results.find(r => r.status === 'rejected');
        if (failure) throw failure.reason;
        await afterGroup?.();
        advance?.(results.length);
      }
      options.signal?.throwIfAborted();
    };

    let checkpointCount = 0, checkpointAt = Date.now();
    const commitAux = async () => {
      if (!ops.texts.length) return;
      await submitAux(db, ops, options.signal, runBounded);
      // Entity IDs themselves are receipts: never publish them before both postings succeed.
      for (const [key, id] of pendingEntities) nodeMap[key] = id;
      for (const [key, fp] of pendingFps) fingerprints[key] = fp;
      checkpointCount += pendingFps.size;
      pendingEntities.clear();
      pendingFps.clear();
      ops = { texts: [], keywords: [], links: [] };
      indexedAnyText = true;
      if (!options.onCheckpoint || (checkpointCount < 256 && Date.now() - checkpointAt < 10000)) return;
      options.signal?.throwIfAborted();
      checkVisibility();
      try {
        await db.flush();
        if (!options.signal?.aborted) {
          // Detach receipts: later batches must not mutate an already saved checkpoint.
          await options.onCheckpoint({ namespace: ledger.indexMeta.namespace, dirty: true,
            nodeMap: { ...nodeMap }, fingerprints: { ...fingerprints } });
        }
      } catch (err) {
        console.warn('[TT-Memory] 索引断点未保存，继续同步：', err?.message || err);
      }
      checkpointCount = 0;
      checkpointAt = Date.now();
    };

    const reindexEpisodeAux = async (id, ep) => {
      index(id, this.episodeIndexText(ep), [...(ep.entities || []), ...(ep.concepts || [])]);
      for (const ent of ep.entities || []) {
        const entNodeId = await entityNodeId(ent);
        if (entNodeId !== null) {
          const weight = ep.importance === 'milestone' ? 1.0 : (ep.importance === 'high' ? 0.85 : 0.7);
          link(entNodeId, id, 'participated', weight);
          link(id, entNodeId, 'mentions', weight);
        }
      }
    };

    const reindexFactAux = async (id, f) => {
      index(id, this.factIndexText(f), [f.subject, f.target]);
      const subjId = await entityNodeId(f.subject);
      if (subjId !== null) {
        link(subjId, id, 'has_fact', 0.85);
        link(id, subjId, 'about_entity', 0.85);
      }
      if (f.target) {
        const targetId = await entityNodeId(f.target);
        if (targetId !== null) {
          link(targetId, id, 'has_fact', 0.8);
          if (subjId !== null && subjId !== targetId) {
            link(subjId, targetId, 'relation', 0.85);
            link(targetId, subjId, 'relation', 0.85);
          }
        }
      }
    };

    const reindexChunkAux = async (id, c) => {
      index(id, `${c.speaker} ${c.text}`, [c.speaker]);
      const speakerNodeId = await entityNodeId(c.speaker);
      if (speakerNodeId !== null) {
        link(speakerNodeId, id, 'spoke_in', 0.65);
        link(id, speakerNodeId, 'speaker', 0.65);
      }
    };

    const missingEpisodes = [];
    const missingFacts = [];
    const missingChunks = [];
    const scanned = new Map();

    const scanSnapshot = async () => {
      options.signal?.throwIfAborted();
      const result = await retryReadOnlyRpc(() => db.query('MATCH (n) RETURN n'), { signal: options.signal });
      if (result?.type !== 'query' || !Array.isArray(result.rows)) throw new Error('Unexpected database scan response');
      const stale = [];
      for (const row of result.rows) {
        for (const val of Object.values(row)) {
          if (val?.type !== 'node') continue;
          const n = val.value;
          const p = n.payload || {};
          let key;
          if (p.kind === 'episode' && p.epId) key = `ep:${p.epId}`;
          else if (p.kind === 'fact' && p.factId) key = `fact:${p.factId}`;
          else if (p.kind === 'raw_chunk' && p.chunkKey) key = p.chunkKey;
          else if (p.kind === 'entity' && p.name) key = `entity:${p.name}`;
          else if (p.kind === 'meta' && !ledger.indexMeta.commitId && n.id === nodeMap[META_KEY] && p.commitId) {
            scannedMarker = n;
            continue;
          }
          if (!key || (p.kind === 'entity' && nodeMap[key] !== n.id)) {
            stale.push(n.id);
            continue;
          }
          if (scanned.has(key)) stale.push(scanned.get(key).id);
          scanned.set(key, n);
        }
      }
      ledger.indexMeta.commitId = '';
      delete nodeMap[META_KEY];
      for (const key of Object.keys(nodeMap)) {
        if (!scanned.has(key)) {
          delete nodeMap[key];
          delete fingerprints[key];
          deletedAny = true;
        }
      }
      for (const [key, n] of scanned) {
        // A fingerprint is valid only for the same physical ID in the same namespace.
        if (nodeMap[key] !== n.id) delete fingerprints[key];
        nodeMap[key] = n.id;
      }
      for (const id of stale) {
        options.signal?.throwIfAborted();
        await db.delete(id);
        deletedAny = true;
      }
    };

    const removeNode = async key => {
      await invalidateCommitMarker();
      await db.delete(nodeMap[key]);
      delete nodeMap[key];
      delete fingerprints[key];
      deletedAny = true;
    };

    const episodes = {
      current: (n, ep) => this.isNodePayloadCurrentForEpisode(n, ep, dim),
      buildPayload: ep => this.buildEpisodePayload(ep),
      reindex: reindexEpisodeAux, inserted: insertedEpisodeIds, missing: missingEpisodes,
    };
    const facts = {
      current: (n, f) => this.isNodePayloadCurrentForFact(n, f, dim),
      buildPayload: f => this.buildFactPayload(f),
      reindex: reindexFactAux, inserted: insertedFactIds, missing: missingFacts,
    };
    const chunks = {
      current: (n, c) => this.isNodePayloadCurrentForChunk(n, c, dim, embedRawChunks),
      buildPayload: (c, old) => this.buildChunkPayload(c, old?.embedded === true || (embedRawChunks && Boolean(embedTextsFn))),
      reindex: reindexChunkAux, inserted: insertedChunkKeys, missing: missingChunks,
    };

    const reconcile = async () => {
      if (!trustMarker) await scanSnapshot();
      const desired = new Set();
      for (const ep of activeEpisodes) desired.add(`ep:${ep.id}`);
      for (const f of activeFacts) desired.add(`fact:${f.id}`);
      for (const c of rawChunks || []) desired.add(c.key);
      for (const key of Object.keys(nodeMap)) {
        if (desired.has(key) || isUnloadedChunkKey(key)) continue;
        if (key.startsWith('ep:') || key.startsWith('fact:') || (rawChunks && key.startsWith('chk:'))) {
          await removeNode(key);
        }
      }

      const advance = scanned.size ? startProgress('正在核验并修复已有索引', desired.size) : null;
      const check = async (record, key, fp, unloaded, spec) => {
        const { current, buildPayload, reindex, inserted, missing } = spec;
        const id = nodeMap[key];
        if (!Number.isSafeInteger(id)) {
          if (!unloaded) missing.push(record);
          return;
        }
        if (trustMarker && fingerprints[key] === fp) return;
        const old = trustMarker ? await getNode(id) : scanned.get(key);
        if (!current(old, record)) {
          await removeNode(key);
          if (!unloaded) missing.push(record);
          return;
        }
        const payload = buildPayload(record, old.payload);
        if (payload.kind === 'raw_chunk') fp = payload.fp;
        const { kind } = payload;
        const names = kind === 'episode' ? payload.entities : kind === 'fact' ? [payload.subject, payload.target] : [payload.speaker];
        const missingEntity = !trustMarker && names.some(raw => {
          const name = resolveCanonicalName(ledger.aliases, raw);
          return name && !scanned.has(`entity:${name}`);
        });
        if (fingerprints[key] === fp && !missingEntity && old.payload.fp === payload.fp) return;
        await invalidateCommitMarker();
        if (trustMarker && typeof fingerprints[key] === 'string' && !fingerprints[key].endsWith(':__alias__')
          && typeof db.updatePayload === 'function' && this.isPurePayloadMetadataChange(old.payload, payload, kind)) {
          await db.updatePayload(id, payload);
          fingerprints[key] = fp;
          updatedMetaAny = true;
          return;
        }

        // Unknown postings cannot be replayed. Copy the paid vector before removing the old ID.
        const vector = old.vector ?? (await getNode(id))?.vector;
        if (!Array.isArray(vector) || vector.length !== dim) throw new Error('无法读取已有节点向量');
        const newId = await db.insert(vector, payload);
        await removeNode(key);
        nodeMap[key] = newId;
        inserted.add(record.id ?? key);
        await reindex(newId, record);
        pendingFps.set(key, fp);
      };
      await runBounded(activeEpisodes, ep => check(ep, `ep:${ep.id}`, this.episodeCompositeFp(ep),
        hasUnloadedFloorInRange(chat, ep.startTurn, ep.endTurn), episodes), advance, commitAux);
      await runBounded(activeFacts, f => check(f, `fact:${f.id}`, this.factCompositeFp(f),
        !isFactVisible(f, chat, ledger), facts), advance, commitAux);
      if (rawChunks) await runBounded(rawChunks, c => {
        // v1 certifies a paid vector even when the current search only requests text.
        const embedded = embedRawChunks || fingerprints[c.key] === this.chunkCompositeFp(c, true);
        return check(c, c.key, this.chunkCompositeFp(c, embedded), false, chunks);
      }, advance, commitAux);

      if (scannedMarker && (deletedAny || updatedMetaAny || indexedAnyText || missingEpisodes.length || missingFacts.length || missingChunks.length)) {
        await db.delete(scannedMarker.id);
        scannedMarker = null;
      }
    };

    const embedBatchChecked = async (texts) => {
      options.signal?.throwIfAborted();
      checkVisibility();
      let vectors;
      try {
        vectors = await embedTextsFn(texts, { signal: options.signal });
      } catch (err) {
        throw indexError(err, 'embedding');
      }
      if (!Array.isArray(vectors) || vectors.length !== texts.length
        || vectors.some((v) => !Array.isArray(v) || v.length !== dim || !v.every(Number.isFinite))) {
        throw indexError(new Error('Embedding response does not match database dimensions'), 'embedding');
      }
      return vectors;
    };

    const cachePendingVector = (cacheKey, vec) => {
      if (this.pendingVectorCache.size >= 128 && !this.pendingVectorCache.has(cacheKey)) {
        const oldest = this.pendingVectorCache.keys().next().value;
        if (oldest !== undefined) this.pendingVectorCache.delete(oldest);
      }
      this.pendingVectorCache.set(cacheKey, vec);
    };

    const writeRecords = async ({ missing: records, buildPayload, reindex, inserted }, embedText, advance) => {
      const localBatch = !embedText && typeof db.batchInsert === 'function';
      const limit = localBatch && typeof db.batchIndexAndLink === 'function' ? 128 : 32;
      const batchSize = Math.min(limit, Math.max(1, Math.floor(Number(options.batchSize) || limit)));
      const encoder = localBatch && new TextEncoder();
      for (let start = 0; start < records.length;) {
        options.signal?.throwIfAborted();
        const payloads = [];
        // [1,0,...] takes 2*dim+1 bytes. Reserve both commas and room for the RPC envelope.
        let bytes = 1024;
        while (payloads.length < batchSize && start + payloads.length < records.length) {
          const payload = buildPayload(records[start + payloads.length]);
          if (localBatch) {
            bytes += 2 * dim + 3 + encoder.encode(JSON.stringify(payload)).length;
            if (bytes > 4 * 1024 * 1024) {
              if (!payloads.length) throw new Error('单条本地索引记录超过 4 MiB');
              break;
            }
          }
          payloads.push(payload);
        }
        const batch = records.slice(start, start + payloads.length);
        start += batch.length;
        const metaItems = payloads.map(p => {
          if (p.kind === 'raw_chunk') return { key: p.chunkKey, fp: p.fp };
          const key = p.kind === 'episode' ? `ep:${p.epId}` : `fact:${p.factId}`;
          return { key, fp: `${p.embedFp}:${p.fp}` };
        });

        let vectors;
        const batchCacheKeys = [];
        if (embedText) {
          vectors = new Array(batch.length);
          const uncachedIdx = [];
          const uncachedTexts = [];
          for (let i = 0; i < batch.length; i++) {
            const text = embedText(batch[i]);
            const cacheKey = `${ledger.indexMeta.namespace || db.namespace || stableId}|${metaItems[i].key}|${fnv1aHex(text)}`;
            batchCacheKeys[i] = cacheKey;
            const cached = this.pendingVectorCache.get(cacheKey);
            if (Array.isArray(cached) && cached.length === dim) {
              vectors[i] = cached;
            } else {
              uncachedIdx.push(i);
              uncachedTexts.push(text);
            }
          }
          if (uncachedTexts.length) {
            const fresh = await embedBatchChecked(uncachedTexts);
            for (let j = 0; j < uncachedIdx.length; j++) {
              const i = uncachedIdx[j];
              vectors[i] = fresh[j];
              cachePendingVector(batchCacheKeys[i], fresh[j]);
            }
          }
        } else {
          vectors = new Array(batch.length).fill(this.zeroOrUnitVector(dim));
        }

        // Record the entire paid batch before observing cancellation, even on older hosts.
        let ids;
        if (typeof db.batchInsert === 'function') {
          ids = await db.batchInsert(vectors, payloads);
          if (!Array.isArray(ids) || ids.length !== batch.length || !ids.every(id => Number.isSafeInteger(id) && id >= 0) || new Set(ids).size !== ids.length) {
            throw new Error('Unexpected database batchInsert response');
          }
          for (const cacheKey of batchCacheKeys) if (cacheKey) this.pendingVectorCache.delete(cacheKey);
        } else {
          ids = [];
          for (let i = 0; i < batch.length; i++) {
            ids.push(await db.insert(vectors[i], payloads[i]));
            if (batchCacheKeys[i]) this.pendingVectorCache.delete(batchCacheKeys[i]);
          }
        }
        for (let i = 0; i < batch.length; i++) {
          const { key } = metaItems[i];
          nodeMap[key] = ids[i];
          delete fingerprints[key];
          inserted.add(batch[i].id ?? key);
        }
        await runBounded(ids, async (id, i) => {
          await reindex(id, batch[i]);
          pendingFps.set(metaItems[i].key, metaItems[i].fp);
        });
        await commitAux();
        advance(batch.length);
        if (embedText && start === records.length) checkVisibility();
      }
    };

    const finalizeEdgesAndTextIndex = async () => {
      const pair = (src, dst, label, weight, reverse, reverseWeight) => {
        link(src, dst, label, weight);
        link(dst, src, reverse, reverseWeight);
      };
      // Link causal episode edges
      for (const ep of activeEpisodes) {
        const epNodeId = ledger.indexMeta.nodeMap[`ep:${ep.id}`];
        for (const causeId of ep.causedBy || []) {
          if (trustMarker && !insertedEpisodeIds.has(ep.id) && !insertedEpisodeIds.has(causeId)) continue;
          const causeNodeId = ledger.indexMeta.nodeMap[`ep:${causeId}`];
          if (Number.isInteger(epNodeId) && Number.isInteger(causeNodeId)) {
            pair(epNodeId, causeNodeId, 'caused_by', 0.9, 'leads_to', 0.85);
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
          pair(id, previousId, 'evolved_from', 0.9, 'evolved_into', 0.9);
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
          bucket.push({ key, id });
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
              pair(epNodeId, c.id, 'evidenced_by', 0.8, 'in_episode', 0.8);
            }
          }
        }
      }

      const advance = startProgress('正在为图谱建边并构建全文索引', ops.links.length + 1);
      await submitAux(db, ops, options.signal, runBounded, advance);
      options.signal?.throwIfAborted();
      await db.buildTextIndex();
      options.signal?.throwIfAborted();
      return advance;
    };

    try {
      await reconcile();
      options.signal?.throwIfAborted();
      checkVisibility();

      // Verified warm sync: no redundant links, index builds or writes.
      if (trustMarker && !deletedAny && !updatedMetaAny && !missingEpisodes.length && !missingFacts.length && !missingChunks.length) {
        ledger.indexMeta.dirty = false;
        ledger.indexMeta.rebuild = false;
        ledger.indexMeta.schemaVer = 2;
        ledger.indexMeta.aliasesFingerprint = aliasesFingerprint;
        return db;
      }
      if (ledger.indexMeta.commitId) await invalidateCommitMarker();

      const embed = useVec && embedTextsFn;
      const embedChunks = embed && embedRawChunks;
      const advance = startProgress(embed ? '正在生成向量' : '正在写入本地纪事与事实',
        missingEpisodes.length + missingFacts.length + (embedChunks ? missingChunks.length : 0));
      await writeRecords(episodes, embed && (ep => this.episodeIndexText(ep)), advance);
      await writeRecords(facts, embed && (f => this.factIndexText(f)), advance);
      options.signal?.throwIfAborted();
      await writeRecords(chunks, embedChunks && (c => `${c.speaker}: ${c.text}`),
        embedChunks ? advance : startProgress('正在写入本地原文切片', missingChunks.length));
      options.signal?.throwIfAborted();
      const finalizeAdvance = await finalizeEdgesAndTextIndex();
      checkVisibility();

      // Publish verified commit marker ONLY after all nodes, edges, and text index succeeded
      options.signal?.throwIfAborted();
      const nextCommitId = scannedMarker?.payload.commitId ?? fnv1aHex(`${Date.now()}:${ledger.nextSeq}:${activeEpisodes.length}:${activeFacts.length}:${Object.keys(ledger.indexMeta.nodeMap).length}`);
      const metaNodeId = scannedMarker?.id ?? await db.insert(this.zeroOrUnitVector(dim), {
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
      finalizeAdvance(1);
      return db;
    } catch (reason) {
      const err = indexError(reason, 'database');
      ledger.indexMeta.dirty = true;
      ledger.indexMeta.rebuild = false;
      ledger.indexMeta.schemaVer = 2;
      ledger.indexMeta.aliasesFingerprint = aliasesFingerprint;
      ledger.indexMeta.commitId = '';
      try { await db.flush(); } catch { /* preserve the original error */ }
      err.partialIndexMeta = ledger.indexMeta;
      err.partialDb = db;
      throw err;
    }
  }

  async inspectDatabase(stableId, ledger, embeddingConfig, { sampleLimit = 25, signal } = {}) {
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
    }).catch(err => { throw indexError(err, 'database'); });
    const stats = typeof db.stats === 'function'
      ? await retryReadOnlyRpc(() => db.stats(), { signal })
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
        const res = await retryReadOnlyRpc(() => db.query('MATCH (n) RETURN n'), { signal });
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
        signal?.throwIfAborted();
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
