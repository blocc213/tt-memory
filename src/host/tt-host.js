// TauriTavern / tt-server native host adapter:
// Wraps window.__TAURITAVERN__.api.{extension.store, chat, db} + SillyTavern.getContext().

import { buildArchivedRawChunks } from '../core/chunker.js';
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

export async function loadCurrentChatLedger(fallbackMode = 'story') {
  const handle = await getCurrentChatHandle();
  if (!handle) return { handle: null, stableId: '', ledger: null };
  const stableId = await handle.stableId();
  const keys = await handle.store.listKeys({ namespace: EXT_NAMESPACE });
  const raw = keys.includes('ledger')
    ? await handle.store.getJson({ namespace: EXT_NAMESPACE, key: 'ledger' })
    : null;
  return {
    handle,
    stableId,
    ledger: normalizeLedger(raw, fallbackMode),
  };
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

  getIntegritySummary(stableId, ledger, embeddingConfig, options = {}) {
    if (!ledger || !stableId) return null;
    const { useVec, validDims, dim, profileKey, namespace } = this.resolveProfileInfo(stableId, embeddingConfig);
    const rawChunksEnabled = options.enableRawChunks !== false;
    const archivedChunks = (Array.isArray(options.chat) && rawChunksEnabled && ledger.lastExtractedTurn >= 0)
      ? buildArchivedRawChunks(options.chat, ledger.lastExtractedTurn, {
        userName: options.userName || '玩家',
        charName: options.charName || '角色',
      })
      : [];

    const expectedEpisodes = (ledger.episodes || []).length;
    const expectedFacts = (ledger.facts || []).length;
    const expectedChunks = archivedChunks.length;
    const totalExpected = expectedEpisodes + expectedFacts + expectedChunks;

    const meta = ledger.indexMeta || {};
    const aliasesFp = JSON.stringify(ledger.aliases || {});
    const profileMatches = !useVec || validDims
      ? (
        meta.namespace === namespace
        && meta.dim === dim
        && meta.profileHash === profileKey
        && meta.schemaVer === 2
        && !meta.rebuild
        && meta.aliasesFingerprint === aliasesFp
      )
      : false;

    const nodeMap = profileMatches ? (meta.nodeMap || {}) : {};
    const fps = profileMatches ? (meta.fingerprints || {}) : {};

    const indexedEpisodes = profileMatches
      ? (ledger.episodes || []).filter((ep) => Number.isSafeInteger(nodeMap[`ep:${ep.id}`]) && fps[`ep:${ep.id}`] === JSON.stringify(ep)).length
      : 0;
    const indexedFacts = profileMatches
      ? (ledger.facts || []).filter((f) => Number.isSafeInteger(nodeMap[`fact:${f.id}`]) && fps[`fact:${f.id}`] === JSON.stringify(f)).length
      : 0;
    const indexedChunks = profileMatches
      ? archivedChunks.filter((c) => Number.isSafeInteger(nodeMap[c.key]) && fps[c.key] === c.hash).length
      : 0;

    const totalIndexed = indexedEpisodes + indexedFacts + indexedChunks;
    const missingTotal = Math.max(0, totalExpected - totalIndexed);

    return {
      useVec,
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
      missingTotal,
      complete: profileMatches && (!useVec || validDims) && missingTotal === 0,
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
      ledger.indexMeta = {
        namespace,
        dim,
        profileHash: profileKey,
        knownNamespaces,
        dirty: true,
        rebuild: false,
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

  /**
   * Incrementally indexes newly added/modified episodes, facts, and L1 archived raw chunks,
   * or performs a full clean rebuild if embedding dimension/model changed or rollback occurred.
   */
  syncLedgerToDb(stableId, ledger, embeddingConfig, embedTextsFn = null, options = {}) {
    const work = this.syncQueue.then(async () => {
      try {
        return await this.syncLedger(stableId, ledger, embeddingConfig, embedTextsFn, options);
      } catch (err) {
        if (!err?.isEmbedFailure) {
          ledger.indexMeta.rebuild = true;
        }
        throw err;
      }
    });
    this.syncQueue = work.catch(() => {});
    return work;
  }

  async syncLedger(stableId, ledger, embeddingConfig, embedTextsFn, options = {}) {
    const { db, dim, useVec, needsFullRebuild } = await this.openForLedger(
      stableId,
      ledger,
      embeddingConfig,
    );
    const rawChunks = !Array.isArray(options.chat)
      ? null
      : (options.enableRawChunks !== false && ledger.lastExtractedTurn >= 0
        ? buildArchivedRawChunks(options.chat, ledger.lastExtractedTurn, {
          userName: options.userName || '玩家',
          charName: options.charName || '角色',
        })
        : []);
    const aliasesFingerprint = JSON.stringify(ledger.aliases);
    if (ledger.indexMeta.schemaVer !== 2) {
      ledger.indexMeta.rebuild = true;
    } else if (ledger.indexMeta.aliasesFingerprint && ledger.indexMeta.aliasesFingerprint !== aliasesFingerprint) {
      // Incrementally invalidate only episodes/facts referencing changed alias keys (no full-archive re-embed!)
      let prevAliases = {};
      try { prevAliases = JSON.parse(ledger.indexMeta.aliasesFingerprint); } catch { prevAliases = {}; }
      const changedKeys = new Set([
        ...Object.keys(prevAliases),
        ...Object.keys(ledger.aliases || {}),
      ].filter((k) => prevAliases[k] !== ledger.aliases?.[k]));
      if (changedKeys.size > 0) {
        const fps = ledger.indexMeta.fingerprints ||= {};
        for (const ep of ledger.episodes) {
          if ((ep.entities || []).some((e) => changedKeys.has(e))) delete fps[`ep:${ep.id}`];
        }
        for (const f of ledger.facts) {
          if (changedKeys.has(f.subject) || (f.target && changedKeys.has(f.target))) delete fps[`fact:${f.id}`];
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
      // A previously published commit marker failed DB verification (e.g. DB restored to older snapshot/reset):
      // trigger clean full rebuild instead of trusting old nodeMap IDs or accepting stale node versions.
      if (!trustMarker) {
        ledger.indexMeta.rebuild = true;
      }
    }

    const didFullRebuild = Boolean(needsFullRebuild || ledger.indexMeta.rebuild);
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
    const fingerprints = ledger.indexMeta.fingerprints ||= {};
    const invalidateCommitMarker = async () => {
      if (Number.isSafeInteger(verifiedMetaId)) {
        try { await db.delete(verifiedMetaId); } catch { /* ignore */ }
        verifiedMetaId = null;
      }
      delete ledger.indexMeta.nodeMap[META_KEY];
      ledger.indexMeta.commitId = '';
    };

    // Payload, text and vector must all describe the same canonical version.
    const versionedEntries = [
      ...ledger.episodes.map((ep) => [`ep:${ep.id}`, JSON.stringify(ep)]),
      ...ledger.facts.map((f) => [`fact:${f.id}`, JSON.stringify(f)]),
      ...(rawChunks ? rawChunks.map((c) => [c.key, c.hash]) : []),
    ];
    for (const [key, fp] of versionedEntries) {
      const id = ledger.indexMeta.nodeMap[key];
      if (Number.isSafeInteger(id) && fingerprints[key] !== fp) {
        if (ledger.indexMeta.commitId) await invalidateCommitMarker();
        await db.delete(id);
        delete ledger.indexMeta.nodeMap[key];
        delete fingerprints[key];
        deletedAny = true;
      }
    }

    // If dirty or dimension/model changed, reconcile nodes against canonical ledger
    const desiredKeys = new Set();
    for (const ep of ledger.episodes) desiredKeys.add(`ep:${ep.id}`);
    for (const f of ledger.facts) desiredKeys.add(`fact:${f.id}`);
    if (rawChunks) {
      for (const c of rawChunks) desiredKeys.add(c.key);
    }

    // Delete nodes removed by rollback or manual deletion (skip unloaded null chat floors so history isn't wiped)
    for (const [key, nodeId] of Object.entries(ledger.indexMeta.nodeMap)) {
      if (key === META_KEY) continue;
      if (key.startsWith('chk:')) {
        const turnIdx = Number(key.split(':')[1]);
        if (Array.isArray(options.chat) && Number.isInteger(turnIdx) && turnIdx >= 0 && turnIdx < options.chat.length && options.chat[turnIdx] == null) {
          continue;
        }
      }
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

    // Collect episodes, facts & chunks missing or version-mismatched in DB
    // (fast path via verified commit marker; full content-hash verification on partial-resume without marker)
    const missingEpisodes = [];
    for (const ep of ledger.episodes) {
      const key = `ep:${ep.id}`;
      const epJson = JSON.stringify(ep);
      const existingId = ledger.indexMeta.nodeMap[key];
      if (trustMarker && Number.isSafeInteger(existingId) && fingerprints[key] === epJson) continue;
      const expectedFp = fnv1aHex(epJson);
      const node = !didFullRebuild && Number.isInteger(existingId) ? await db.get(existingId) : null;
      const owned = Boolean(node && node.payload?.kind === 'episode' && node.payload?.epId === ep.id);
      const present = owned && node.payload?.fp === expectedFp;
      if (!present) {
        if (owned) {
          await db.delete(existingId);
          delete ledger.indexMeta.nodeMap[key];
          deletedAny = true;
        }
        missingEpisodes.push(ep);
      }
    }

    const missingFacts = [];
    for (const f of ledger.facts) {
      const key = `fact:${f.id}`;
      const factJson = JSON.stringify(f);
      const existingId = ledger.indexMeta.nodeMap[key];
      if (trustMarker && Number.isSafeInteger(existingId) && fingerprints[key] === factJson) continue;
      const expectedFp = fnv1aHex(factJson);
      const node = !didFullRebuild && Number.isInteger(existingId) ? await db.get(existingId) : null;
      const owned = Boolean(node && node.payload?.kind === 'fact' && node.payload?.factId === f.id);
      const present = owned && node.payload?.fp === expectedFp;
      if (!present) {
        if (owned) {
          await db.delete(existingId);
          delete ledger.indexMeta.nodeMap[key];
          deletedAny = true;
        }
        missingFacts.push(f);
      }
    }

    const missingChunks = [];
    if (rawChunks) {
      for (const c of rawChunks) {
        const existingId = ledger.indexMeta.nodeMap[c.key];
        if (trustMarker && Number.isSafeInteger(existingId) && fingerprints[c.key] === c.hash) continue;
        const node = !didFullRebuild && Number.isInteger(existingId) ? await db.get(existingId) : null;
        const owned = Boolean(node && node.payload?.kind === 'raw_chunk' && node.payload?.chunkKey === c.key);
        const present = owned && node.payload?.fp === c.hash;
        if (!present) {
          if (owned) {
            await db.delete(existingId);
            delete ledger.indexMeta.nodeMap[c.key];
            deletedAny = true;
          }
          missingChunks.push(c);
        }
      }
    }

    // Warm no-op fast return: commit marker matched & zero deletions/insertions -> zero redundant links/rebuilds!
    if (trustMarker && !deletedAny && missingEpisodes.length === 0 && missingFacts.length === 0 && missingChunks.length === 0) {
      ledger.indexMeta.dirty = false;
      ledger.indexMeta.rebuild = false;
      ledger.indexMeta.schemaVer = 2;
      ledger.indexMeta.aliasesFingerprint = aliasesFingerprint;
      return db;
    }

    // Invalidate previous commit marker before mutating DB so partial crashes always trigger full verification next time
    if (ledger.indexMeta.commitId) {
      await invalidateCommitMarker();
    }

    const batchSize = Math.max(1, Math.floor(Number(options.batchSize) || 32));
    const totalToEmbed = (useVec && embedTextsFn)
      ? (missingEpisodes.length + missingFacts.length + missingChunks.length)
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

    let indexedAnyText = false;
    const insertedEpisodeIds = new Set();
    const insertedFactIds = new Set();
    const insertedChunkKeys = new Set();

    const finalizeEdgesAndTextIndex = async () => {
      // Link causal episode edges
      for (const ep of ledger.episodes) {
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

      // Link fact evolution edges (for newly inserted facts, or all facts during full verification / non-marker repair)
      for (const f of ledger.facts) {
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
      // When !trustMarker (e.g. crash/partial resume), repair all evidence edges instead of pruning to inserted endpoints only.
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

        for (const ep of ledger.episodes) {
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
          const epJson = JSON.stringify(ep);
          const id = await db.insert(vec, {
            kind: 'episode',
            recallable: true,
            epId: ep.id,
            fp: fnv1aHex(epJson),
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
          });
          ledger.indexMeta.nodeMap[`ep:${ep.id}`] = id;
          fingerprints[`ep:${ep.id}`] = epJson;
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
          const factJson = JSON.stringify(f);
          const id = await db.insert(vec, {
            kind: 'fact',
            factId: f.id,
            fp: fnv1aHex(factJson),
            subject: f.subject,
            predicate: f.predicate,
            object: f.object,
            isRelation: Boolean(f.isRelation),
            target: f.target,
            trend: f.trend,
            startTurn: f.validFromTurn,
            validFromTurn: f.validFromTurn,
            validUntilTurn: f.validUntilTurn,
            supersededBy: f.supersededBy,
            evolvedFrom: f.evolvedFrom,
            pinned: Boolean(f.pinned),
          });
          ledger.indexMeta.nodeMap[`fact:${f.id}`] = id;
          insertedFactIds.add(f.id);
          fingerprints[`fact:${f.id}`] = factJson;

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
        const chunkVectors = (useVec && embedTextsFn)
          ? await embedBatchChecked(slice.map((c) => `${c.speaker}: ${c.text}`))
          : null;

        for (let i = 0; i < slice.length; i++) {
          const c = slice[i];
          const vec = (chunkVectors && Array.isArray(chunkVectors[i]) && chunkVectors[i].length === dim)
            ? chunkVectors[i]
            : this.zeroOrUnitVector(dim);
          const id = await db.insert(vec, {
            kind: 'raw_chunk',
            recallable: true,
            chunkKey: c.key,
            fp: c.hash,
            startTurn: c.turn,
            turn: c.turn,
            partIdx: c.partIdx,
            speaker: c.speaker,
            text: c.text,
          });
          ledger.indexMeta.nodeMap[c.key] = id;
          fingerprints[c.key] = c.hash;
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
        if (totalToEmbed > 0) {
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

    const unloadedChunkFps = rawChunks !== null && Array.isArray(options.chat)
      ? Object.entries(fingerprints).filter(([k]) => {
        if (!k.startsWith('chk:')) return false;
        const t = Number(k.split(':')[1]);
        return Number.isInteger(t) && t >= 0 && t < options.chat.length && options.chat[t] == null;
      })
      : [];
    const preservedChunkFps = rawChunks === null
      ? Object.entries(fingerprints).filter(([k]) => k.startsWith('chk:'))
      : [...unloadedChunkFps, ...rawChunks.map((c) => [c.key, c.hash])];

    ledger.indexMeta.fingerprints = Object.fromEntries([
      ...preservedChunkFps,
      ...ledger.episodes.map((ep) => [`ep:${ep.id}`, JSON.stringify(ep)]),
      ...ledger.facts.map((f) => [`fact:${f.id}`, JSON.stringify(f)]),
    ]);

    // Publish verified commit marker ONLY after all nodes, edges, and text index succeeded
    const nextCommitId = fnv1aHex(`${Date.now()}:${ledger.nextSeq}:${ledger.episodes.length}:${ledger.facts.length}:${Object.keys(ledger.indexMeta.nodeMap).length}`);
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
