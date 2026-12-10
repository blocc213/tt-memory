// Canonical dual-mode memory state, bi-temporal fact updates, RPG patcher & exact floor rollback.

export const GENERIC_ALIAS_BLOCKLIST = new Set([
  '我', '你', '他', '她', '它', '我们', '你们', '他们', '她们',
  '主角', '玩家', '用户', '对方', '那人', '少女', '少年', '男人', '女人',
  '先生', '小姐', '夫人', '老婆', '老公', '妻子', '丈夫', '大人', '主人',
  '师兄', '师姐', '师弟', '师妹', '师尊', '师父', '前辈', '老板', '医生',
]);

export const DEFAULT_GLOBAL_SETTINGS = Object.freeze({
  settingsVersion: 2,
  enabled: true,
  defaultMode: 'story', // 'story' | 'rpg'
  autoDetectMode: true,
  storyInterval: 4,
  rpgInterval: 2,
  autoHide: true,
  keepVisibleTurns: 20,
  injectionPlacement: 'boundary', // 'boundary' | 'tail'
  tailDepth: 2,
  injectionRole: 0, // 0 = SYSTEM, 1 = USER, 2 = ASSISTANT
  enableRawChunkFallback: true,
  tokenBudget: {
    scene: 360,
    rpg: 460,
    relations: 560,
    episodes: 1300,
    rawChunks: 460,
  },
  logisticsApi: {
    source: 'custom', // 'custom' | 'st_current'
    format: 'openai', // 'openai' | 'gemini' | 'claude'
    useTtProxy: true,
    baseUrl: '',
    apiKey: '',
    model: '',
    temperature: 0.2,
    maxTokens: 8192,
  },
  embeddingApi: {
    enabled: false,
    embedRawChunks: false, // Default: embed L2 episodes & facts only; L1 raw chunks use zero-cost BM25 + inverted IDF + optional Rerank
    format: 'openai', // 'openai' | 'gemini'
    useTtProxy: true,
    baseUrl: '',
    apiKey: '',
    model: '',
    dims: 0,
  },
  rerankApi: {
    enabled: false,
    format: 'openai', // 'openai' (/rerank: SiliconFlow, Jina, Cohere-compat, vLLM, OneAPI)
    useTtProxy: true,
    baseUrl: '',
    apiKey: '',
    model: '',
    topN: 6,
    minScore: 0.05,
  },
});

export function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeKey(key) {
  return Boolean(key) && key !== '__proto__' && key !== 'constructor' && key !== 'prototype';
}

function normalizeDictionary(value) {
  return isRecord(value)
    ? Object.fromEntries(Object.entries(value).filter(([key]) => isSafeKey(key)))
    : {};
}

export function mergeGlobalSettings(saved = {}) {
  const base = cloneJson(DEFAULT_GLOBAL_SETTINGS);
  if (!saved || typeof saved !== 'object') return base;
  const merged = {
    ...base,
    ...saved,
    settingsVersion: 2,
    tokenBudget: { ...base.tokenBudget, ...(saved.tokenBudget || {}) },
    logisticsApi: { ...base.logisticsApi, ...(saved.logisticsApi || {}) },
    embeddingApi: { ...base.embeddingApi, ...(saved.embeddingApi || {}) },
    rerankApi: { ...base.rerankApi, ...(saved.rerankApi || {}) },
  };
  // Migrate legacy pre-v2 default 2800 up to 8192 once without overriding explicit v2 choices
  if ((Number(saved.settingsVersion) || 1) < 2 && merged.logisticsApi.maxTokens === 2800) {
    merged.logisticsApi.maxTokens = 8192;
  }
  return merged;
}

export function createEmptyRpgState() {
  return {
    initialized: false,
    worldLabel: '',
    stats: {},
    resources: {},
    inventory: [],
    quests: [],
  };
}

export function createEmptySceneState() {
  return {
    timeAndPlace: '',
    atmosphere: '',
    presentRoster: [], // [{ name, attire, status }]
    immediateHooks: [], // string[]
  };
}

export function createEmptyLedger(mode = 'story') {
  return {
    schemaVersion: 1,
    mode: mode === 'rpg' ? 'rpg' : 'story',
    modeManuallySet: false,
    autoExtract: true,
    extractInterval: null, // null -> follow global storyInterval / rpgInterval
    autoHide: null, // null -> follow global autoHide
    keepVisibleTurns: null, // null -> follow global keepVisibleTurns
    lastExtractedTurn: -1,
    nextSeq: 1,
    scene: createEmptySceneState(),
    aliases: {}, // { aliasName: canonicalName }
    dossiers: {}, // { canonicalName: { name, summary, tags, updatedAtTurn } }
    facts: [], // bi-temporal facts & relations
    episodes: [], // atomic episode cards with quotes & turn ranges
    rpg: createEmptyRpgState(),
    turnHashes: {}, // { [turnIndex]: fnv1aHex } for detecting mid-chat single-message deletions
    undoLog: [], // [{ endTurn, prevLastExtractedTurn, snapshot }]
    sparseCheckpoints: [], // [{ endTurn, snapshot }] every ~100 floors for deep rollback recovery
    indexMeta: {
      namespace: '',
      dim: 1,
      profileHash: 'lexical',
      dirty: true,
      rebuild: false,
      commitId: '',
      nodeMap: {}, // { logicalKey: nodeId }
      fingerprints: {},
      aliasesFingerprint: '',
    },
  };
}
export function normalizeLedger(raw, fallbackMode = 'story') {
  const base = createEmptyLedger(fallbackMode);
  if (!raw || typeof raw !== 'object') return base;
  const indexMeta = { ...base.indexMeta, ...(raw.indexMeta || {}) };
  const rawEpisodes = Array.isArray(raw.episodes) ? raw.episodes : [];
  const rawFacts = Array.isArray(raw.facts) ? raw.facts : [];
  let maxSeq = Number.isSafeInteger(raw.nextSeq) && raw.nextSeq >= 1 && raw.nextSeq < Number.MAX_SAFE_INTEGER - 1000000
    ? raw.nextSeq
    : 1;
  const bumpSeq = (id) => {
    const m = String(id || '').match(/-(\d+)$/);
    if (!m) return;
    const n = Number(m[1]);
    if (Number.isSafeInteger(n) && n >= 0 && n < Number.MAX_SAFE_INTEGER - 1000000) {
      maxSeq = Math.max(maxSeq, n + 1);
    }
  };
  // Reserve all explicit IDs first so ID-less entries never collide with later explicit IDs
  const reservedEpIds = new Set();
  for (const rawEp of rawEpisodes) {
    const eid = rawEp && typeof rawEp === 'object' ? String(rawEp.id ?? '').trim() : '';
    if (eid) {
      reservedEpIds.add(eid);
      bumpSeq(eid);
    }
  }
  const reservedFactIds = new Set();
  for (const rawF of rawFacts) {
    const fid = rawF && typeof rawF === 'object' ? String(rawF.id ?? '').trim() : '';
    if (fid) {
      reservedFactIds.add(fid);
      bumpSeq(fid);
    }
  }
  const nextUniqueId = (prefix, used, reserved) => {
    let id = `${prefix}-${maxSeq++}`;
    while (used.has(id) || reserved.has(id)) id = `${prefix}-${maxSeq++}`;
    return id;
  };

  const episodes = [];
  const seenEpIds = new Set();
  for (const rawEp of rawEpisodes) {
    if (!rawEp || typeof rawEp !== 'object' || Array.isArray(rawEp)) continue;
    const summary = String(rawEp.summary ?? '').trim();
    const title = String(rawEp.title ?? '').trim();
    const quotes = Array.isArray(rawEp.quotes) ? rawEp.quotes.map((q) => String(q ?? '').trim()).filter(Boolean) : [];
    const hook = String(rawEp.hook ?? '').trim();
    if (!summary && !title && quotes.length === 0 && !hook) continue;
    const explicitId = String(rawEp.id ?? '').trim();
    const id = explicitId || nextUniqueId('ep', seenEpIds, reservedEpIds);
    if (seenEpIds.has(id)) continue;
    seenEpIds.add(id);
    bumpSeq(id);
    const sTurn = Number.isInteger(rawEp.startTurn) && rawEp.startTurn >= 0 ? rawEp.startTurn : 0;
    const eTurn = Number.isInteger(rawEp.endTurn) && rawEp.endTurn >= sTurn ? rawEp.endTurn : sTurn;
    episodes.push({
      id,
      title: (title || summary.slice(0, 18) || hook.slice(0, 18) || '未命名事件').trim(),
      summary,
      quotes,
      startTurn: sTurn,
      endTurn: eTurn,
      entities: Array.isArray(rawEp.entities) ? rawEp.entities.map((e) => String(e ?? '').trim()).filter(Boolean) : [],
      concepts: Array.isArray(rawEp.concepts) ? rawEp.concepts.map((c) => String(c ?? '').trim()).filter(Boolean) : [],
      hook,
      hookResolved: Boolean(rawEp.hookResolved),
      hookResolvedAtTurn: Number.isInteger(rawEp.hookResolvedAtTurn) ? rawEp.hookResolvedAtTurn : null,
      importance: ['milestone', 'high', 'normal'].includes(rawEp.importance) ? rawEp.importance : 'normal',
      pinned: Boolean(rawEp.pinned),
      causedBy: Array.isArray(rawEp.causedBy) ? rawEp.causedBy.filter((x) => typeof x === 'string') : [],
    });
  }

  const facts = [];
  const seenFactIds = new Set();
  for (const rawF of rawFacts) {
    if (!rawF || typeof rawF !== 'object' || Array.isArray(rawF)) continue;
    const subject = String(rawF.subject ?? '').trim();
    const predicate = String(rawF.predicate ?? '').trim();
    const object = String(rawF.object ?? '').trim();
    if (!subject || !predicate || !object) continue;
    const explicitId = String(rawF.id ?? '').trim();
    const id = explicitId || nextUniqueId('f', seenFactIds, reservedFactIds);
    if (seenFactIds.has(id)) continue;
    seenFactIds.add(id);
    bumpSeq(id);
    const vFrom = Number.isInteger(rawF.validFromTurn) && rawF.validFromTurn >= 0 ? rawF.validFromTurn : 0;
    const vUntil = Number.isInteger(rawF.validUntilTurn) && rawF.validUntilTurn >= 0 ? rawF.validUntilTurn : null;
    facts.push({
      id,
      subject,
      isRelation: Boolean(rawF.isRelation && rawF.target),
      target: rawF.target ? (String(rawF.target).trim() || null) : null,
      predicate,
      object,
      trend: rawF.trend ? (String(rawF.trend).trim() || null) : null,
      validFromTurn: vFrom,
      sourceStartTurn: Number.isInteger(rawF.sourceStartTurn) && rawF.sourceStartTurn >= 0 ? Math.min(rawF.sourceStartTurn, vFrom) : null,
      validUntilTurn: vUntil,
      supersededBy: typeof rawF.supersededBy === 'string' ? rawF.supersededBy : null,
      evolvedFrom: typeof rawF.evolvedFrom === 'string' ? rawF.evolvedFrom : null,
      pinned: Boolean(rawF.pinned),
    });
  }

  const normalizeDossiers = (rawDossiers) => {
    const out = {};
    if (!isRecord(rawDossiers)) return out;
    for (const [k, v] of Object.entries(rawDossiers)) {
      if (!isSafeKey(k) || !isRecord(v)) continue;
      out[k] = {
        name: cleanName(v.name || k) || k,
        core: typeof v.core === 'string' ? v.core.trim() : '',
        summary: String(v.summary ?? '').trim(),
        tags: Array.isArray(v.tags) ? v.tags.map(cleanName).filter(Boolean).slice(-12) : [],
        updatedAtTurn: Number.isInteger(v.updatedAtTurn) ? v.updatedAtTurn : null,
      };
    }
    return out;
  };

  const normalizeSnapshot = (snap) => ({
    scene: {
      ...createEmptySceneState(),
      ...(isRecord(snap?.scene) ? snap.scene : {}),
      presentRoster: Array.isArray(snap?.scene?.presentRoster) ? snap.scene.presentRoster.filter((p) => p && typeof p === 'object' && p.name) : [],
      immediateHooks: Array.isArray(snap?.scene?.immediateHooks) ? snap.scene.immediateHooks.map((h) => String(h ?? '').trim()).filter(Boolean) : [],
    },
    aliases: normalizeDictionary(snap?.aliases),
    dossiers: normalizeDossiers(snap?.dossiers),
    rpg: {
      ...createEmptyRpgState(),
      ...(isRecord(snap?.rpg) ? snap.rpg : {}),
      stats: normalizeDictionary(snap?.rpg?.stats),
      resources: normalizeDictionary(snap?.rpg?.resources),
      inventory: Array.isArray(snap?.rpg?.inventory) ? snap.rpg.inventory.filter((it) => isRecord(it) && String(it.name ?? '').trim()) : [],
      quests: Array.isArray(snap?.rpg?.quests) ? snap.rpg.quests.filter((q) => isRecord(q) && String(q.name ?? '').trim()) : [],
    },
  });

  const safeUndoLog = [];
  let prevFrameEnd = -Infinity;
  for (const frame of (Array.isArray(raw.undoLog) ? raw.undoLog : [])) {
    if (!isRecord(frame) || !Number.isInteger(frame.endTurn) || !Number.isInteger(frame.prevLastExtractedTurn)) continue;
    if (frame.endTurn < prevFrameEnd || !isRecord(frame.snapshot)) continue;
    prevFrameEnd = frame.endTurn;
    safeUndoLog.push({
      prevLastExtractedTurn: frame.prevLastExtractedTurn,
      startTurn: Number.isInteger(frame.startTurn) ? frame.startTurn : Math.max(0, frame.prevLastExtractedTurn + 1),
      endTurn: frame.endTurn,
      snapshot: normalizeSnapshot(frame.snapshot),
    });
  }

  const safeSparse = [];
  let prevSparseEnd = -Infinity;
  for (const cp of (Array.isArray(raw.sparseCheckpoints) ? raw.sparseCheckpoints : [])) {
    if (!isRecord(cp) || !Number.isInteger(cp.endTurn) || cp.endTurn < 0 || cp.endTurn <= prevSparseEnd || !isRecord(cp.snapshot)) continue;
    prevSparseEnd = cp.endTurn;
    safeSparse.push({ endTurn: cp.endTurn, snapshot: normalizeSnapshot(cp.snapshot) });
  }

  const rpgInv = Array.isArray(raw.rpg?.inventory)
    ? raw.rpg.inventory
      .filter((it) => it && typeof it === 'object' && String(it.name ?? '').trim())
      .map((it) => ({ name: String(it.name).trim(), qty: it.qty ?? 1, desc: String(it.desc ?? '').trim() }))
    : [];
  const rpgQuests = Array.isArray(raw.rpg?.quests)
    ? raw.rpg.quests
      .filter((q) => q && typeof q === 'object' && String(q.name ?? '').trim())
      .map((q) => ({ name: String(q.name).trim(), status: ['active', 'done', 'failed'].includes(q.status) ? q.status : 'active', desc: String(q.desc ?? '').trim() }))
    : [];

  return {
    ...base,
    ...raw,
    nextSeq: maxSeq,
    lastExtractedTurn: Number.isInteger(raw.lastExtractedTurn) && raw.lastExtractedTurn >= -1 ? raw.lastExtractedTurn : -1,
    mode: raw.mode === 'rpg' ? 'rpg' : (raw.mode === 'story' ? 'story' : base.mode),
    scene: {
      ...base.scene,
      ...(raw.scene && typeof raw.scene === 'object' ? raw.scene : {}),
      presentRoster: Array.isArray(raw.scene?.presentRoster) ? raw.scene.presentRoster.filter((p) => p && typeof p === 'object' && p.name) : [],
      immediateHooks: Array.isArray(raw.scene?.immediateHooks) ? raw.scene.immediateHooks.map((h) => String(h ?? '').trim()).filter(Boolean) : [],
    },
    aliases: normalizeDictionary(raw.aliases),
    dossiers: normalizeDossiers(raw.dossiers),
    facts,
    episodes,
    rpg: {
      ...base.rpg,
      ...(raw.rpg && typeof raw.rpg === 'object' ? raw.rpg : {}),
      stats: normalizeDictionary(raw.rpg?.stats),
      resources: normalizeDictionary(raw.rpg?.resources),
      inventory: rpgInv,
      quests: rpgQuests,
    },
    turnHashes: normalizeDictionary(raw.turnHashes),
    deepRollbackPaused: Boolean(raw.deepRollbackPaused),
    undoLog: safeUndoLog,
    sparseCheckpoints: safeSparse,
    indexMeta: {
      ...indexMeta,
      nodeMap: normalizeDictionary(indexMeta.nodeMap),
      fingerprints: normalizeDictionary(indexMeta.fingerprints),
    },
  };
}

export function detectRecommendedModeFromCard(cardText = '') {
  const text = String(cardText || '');
  if (!text.trim()) return 'story';
  const rpgHits = [
    /HP|MP|STR|DEX|INT|SAN值|生命值|理智值|体力值|好感度数值|属性面板/i,
    /背包|物品栏|道具栏|金币|灵石|积分|经验值|等级|境界|功法|技能栏/,
    /主线任务|支线任务|委托栏|状态栏|骰子|检定|跑团|养成面板/,
  ].filter((re) => re.test(text)).length;
  return rpgHits >= 2 ? 'rpg' : 'story';
}

export function getEffectiveInterval(ledger, settings) {
  const custom = Number(ledger?.extractInterval);
  if (Number.isInteger(custom) && custom >= 1 && custom <= 30) return custom;
  const fallback = ledger?.mode === 'rpg' ? settings.rpgInterval : settings.storyInterval;
  return Math.min(30, Math.max(1, Number(fallback) || 4));
}

export function getEffectiveKeepVisible(ledger, settings) {
  const custom = Number(ledger?.keepVisibleTurns);
  if (Number.isInteger(custom) && custom >= 2 && custom <= 200) return custom;
  return Math.min(200, Math.max(2, Number(settings?.keepVisibleTurns) || 20));
}

export function getEffectiveAutoHide(ledger, settings) {
  if (typeof ledger?.autoHide === 'boolean') return ledger.autoHide;
  return Boolean(settings?.autoHide);
}

export function cleanName(name) {
  return String(name ?? '').trim().replace(/\s+/g, ' ');
}

export function resolveCanonicalName(aliases, rawName) {
  const cleaned = cleanName(rawName);
  if (!cleaned) return '';
  let current = cleaned;
  const visited = new Set();
  while (aliases && isSafeKey(current) && Object.hasOwn(aliases, current) && aliases[current] && !visited.has(current)) {
    visited.add(current);
    current = cleanName(aliases[current]);
  }
  return current || cleaned;
}

export function registerAlias(ledger, fromAlias, toCanonical, { protectedNames = [] } = {}) {
  const from = cleanName(fromAlias);
  const to = resolveCanonicalName(ledger.aliases, toCanonical);
  if (!isSafeKey(from) || !isSafeKey(to) || from === to) return false;
  if (GENERIC_ALIAS_BLOCKLIST.has(from) || [...from].length < 2) return false;
  const protectedSet = new Set(protectedNames.map(cleanName).filter(Boolean));
  if (protectedSet.has(from)) return false;
  // Prevent cycles
  if (resolveCanonicalName({ ...ledger.aliases, [from]: to }, to) === from && ledger.aliases[to]) {
    return false;
  }
  ledger.aliases[from] = to;
  if (ledger.dossiers[from] && !ledger.dossiers[to]) {
    ledger.dossiers[to] = { ...ledger.dossiers[from], name: to };
    delete ledger.dossiers[from];
  }
  return true;
}

function allocId(ledger, prefix) {
  const seq = Number.isInteger(ledger.nextSeq) && ledger.nextSeq > 0 ? ledger.nextSeq : 1;
  ledger.nextSeq = seq + 1;
  return `${prefix}-${seq}`;
}

export function normalizePredicate(predicate, target = null, aliases = null) {
  const p = cleanName(predicate).replace(/^(?:当前|目前|现行)/, '').trim();
  if (!p) return target ? '态度' : '状态';
  if (target) {
    const cleanTarget = aliases ? resolveCanonicalName(aliases, target) : cleanName(target);
    let inner = p;
    const targetPrefixMatch = inner.match(/^对(.+?)的(.+)$/);
    if (targetPrefixMatch) {
      const mentioned = targetPrefixMatch[1];
      const mentionedCanon = aliases ? resolveCanonicalName(aliases, mentioned) : cleanName(mentioned);
      if (
        (cleanTarget && mentionedCanon === cleanTarget)
        || /^(?:其|对方|Ta|TA|他|她)$/.test(mentioned)
      ) {
        inner = targetPrefixMatch[2];
      }
    }
    if (['态度', '看法', '印象', '评价', '态度变化', '关系态度'].includes(inner)) return '态度';
    if (['信任', '信赖', '信任度'].includes(inner)) return '信任';
    if (['关系', '关系定位', '彼此关系'].includes(inner)) return '关系';
    if (['感情', '情感', '好感'].includes(inner)) return '情感';
  }
  return p;
}

/**
 * Bi-temporal fact & relation update:
 * Never overwrites past values in-place. Marks superseded active fact with validUntilTurn = turn
 * and appends the new active fact starting at validFromTurn = turn.
 */
export function applyFactUpdate(ledger, rawFact, turn, { sourceStartTurn = null } = {}) {
  if (!rawFact || !Number.isInteger(turn) || turn < 0) return null;
  const subject = resolveCanonicalName(ledger.aliases, rawFact.subject);
  const target = rawFact.target ? (resolveCanonicalName(ledger.aliases, rawFact.target) || null) : null;
  const isRelation = Boolean(target);
  const predicate = normalizePredicate(rawFact.predicate, target, ledger.aliases);
  const object = String(rawFact.object ?? '').trim();
  const trend = rawFact.trend ? (cleanName(rawFact.trend) || null) : null;

  if (!subject || !predicate || (!object && !rawFact.retract)) return null;

  // Match ALL currently active facts for the canonical (subject, normalizedPredicate, target) key
  const matchingActive = ledger.facts.filter((f) => {
    const fTarget = f.target ? resolveCanonicalName(ledger.aliases, f.target) : null;
    return f.validUntilTurn === null
      && resolveCanonicalName(ledger.aliases, f.subject) === subject
      && normalizePredicate(f.predicate, fTarget, ledger.aliases) === predicate
      && fTarget === target;
  });

  if (rawFact.retract) {
    if (matchingActive.length > 0) {
      for (const f of matchingActive) f.validUntilTurn = turn;
      ledger.indexMeta.dirty = true;
      return matchingActive[matchingActive.length - 1];
    }
    return null;
  }

  if (matchingActive.length === 1) {
    const existing = matchingActive[0];
    if (existing.object === object && (existing.trend || null) === trend) {
      return existing;
    }
  }

  const newId = allocId(ledger, 'fact');
  let previousId = null;
  if (matchingActive.length > 0) {
    for (const f of matchingActive) {
      f.validUntilTurn = turn;
      f.supersededBy = newId;
    }
    previousId = matchingActive[matchingActive.length - 1].id;
  }

  const resolvedSourceStart = Number.isInteger(sourceStartTurn)
    ? Math.max(0, Math.min(sourceStartTurn, turn))
    : (Number.isInteger(rawFact.sourceStartTurn) ? Math.max(0, Math.min(rawFact.sourceStartTurn, turn)) : turn);
  const created = {
    id: newId,
    subject,
    isRelation,
    target,
    predicate,
    object,
    trend,
    validFromTurn: turn,
    sourceStartTurn: resolvedSourceStart,
    validUntilTurn: null,
    supersededBy: null,
    evolvedFrom: previousId,
    pinned: Boolean(rawFact.pinned),
  };
  ledger.facts.push(created);
  ledger.indexMeta.dirty = true;
  return created;
}

export function applyRpgPatch(ledger, patch) {
  if (!patch || typeof patch !== 'object') return;
  const rpg = ledger.rpg;
  rpg.initialized = true;
  if (typeof patch.worldLabel === 'string' && patch.worldLabel.trim()) {
    rpg.worldLabel = patch.worldLabel.trim();
  }
  const isScalarRpgVal = (v) => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean';
  if (patch.stats && typeof patch.stats === 'object' && !Array.isArray(patch.stats)) {
    for (const [k, v] of Object.entries(patch.stats)) {
      const key = cleanName(k);
      if (!key || !isSafeKey(key)) continue;
      if (v === null || v === '') delete rpg.stats[key];
      else if (isScalarRpgVal(v)) rpg.stats[key] = v;
    }
  }
  if (patch.resources && typeof patch.resources === 'object' && !Array.isArray(patch.resources)) {
    for (const [k, v] of Object.entries(patch.resources)) {
      const key = cleanName(k);
      if (!key || !isSafeKey(key)) continue;
      if (v === null || v === '') delete rpg.resources[key];
      else if (isScalarRpgVal(v)) rpg.resources[key] = v;
    }
  }
  if (Array.isArray(patch.inventoryChanges)) {
    for (const item of patch.inventoryChanges) {
      const name = cleanName(item?.name);
      if (!name) continue;
      const idx = rpg.inventory.findIndex((x) => x.name === name);
      const op = item.op || 'set';
      if (op === 'remove' || (op === 'set' && Number(item.qty) === 0)) {
        if (idx >= 0) rpg.inventory.splice(idx, 1);
        continue;
      }
      if (idx >= 0) {
        if (op === 'delta' && typeof rpg.inventory[idx].qty === 'number' && typeof item.qty === 'number') {
          rpg.inventory[idx].qty += item.qty;
          if (rpg.inventory[idx].qty <= 0) {
            rpg.inventory.splice(idx, 1);
            continue;
          }
        } else if (item.qty !== undefined) {
          rpg.inventory[idx].qty = item.qty;
        }
        if (item.desc !== undefined) rpg.inventory[idx].desc = String(item.desc).trim();
      } else {
        if (op === 'delta') {
          const nextQty = Number(item.qty);
          if (!Number.isFinite(nextQty) || nextQty <= 0) continue;
          rpg.inventory.push({ name, qty: nextQty, desc: String(item.desc ?? '').trim() });
          continue;
        }
        rpg.inventory.push({
          name,
          qty: item.qty ?? 1,
          desc: String(item.desc ?? '').trim(),
        });
      }
    }
  }
  if (Array.isArray(patch.questChanges)) {
    for (const q of patch.questChanges) {
      const name = cleanName(q?.name);
      if (!name) continue;
      const idx = rpg.quests.findIndex((x) => x.name === name);
      if (q.status === 'remove') {
        if (idx >= 0) rpg.quests.splice(idx, 1);
        continue;
      }
      const status = ['active', 'done', 'failed'].includes(q.status) ? q.status : 'active';
      if (idx >= 0) {
        rpg.quests[idx].status = status;
        if (q.desc !== undefined) rpg.quests[idx].desc = String(q.desc).trim();
      } else {
        rpg.quests.push({ name, status, desc: String(q.desc ?? '').trim() });
      }
    }
  }
}

/**
 * Applies one incremental extraction batch [startTurn..endTurn] onto ledger,
 * recording a compact undo checkpoint so swipe/delete can roll back cleanly.
 */
export function applyExtractionBatch(ledger, extraction, {
  startTurn,
  endTurn,
  isMidRangeRepair = false,
  protectedNames = [],
}) {
  if (!Number.isInteger(endTurn) || endTurn < 0) {
    throw new Error(`Invalid endTurn: ${endTurn}`);
  }

  const prevWatermark = ledger.lastExtractedTurn;
  const isHistoricalRepair = Boolean(isMidRangeRepair);
  const snapshot = {
    scene: cloneJson(ledger.scene),
    aliases: cloneJson(ledger.aliases),
    dossiers: cloneJson(ledger.dossiers),
    rpg: cloneJson(ledger.rpg),
  };

  if (!isHistoricalRepair && Array.isArray(extraction?.aliases)) {
    for (const pair of extraction.aliases) {
      if (pair?.alias && pair?.canonical) {
        registerAlias(ledger, pair.alias, pair.canonical, { protectedNames });
      }
    }
  }

  if (!isHistoricalRepair && extraction?.scene && typeof extraction.scene === 'object') {
    const sc = extraction.scene;
    if (typeof sc.timeAndPlace === 'string' && sc.timeAndPlace.trim()) {
      ledger.scene.timeAndPlace = sc.timeAndPlace.trim();
    }
    if (typeof sc.atmosphere === 'string') {
      ledger.scene.atmosphere = sc.atmosphere.trim();
    }
    if (Array.isArray(sc.presentRoster)) {
      ledger.scene.presentRoster = sc.presentRoster
        .map((p) => ({
          name: resolveCanonicalName(ledger.aliases, p?.name),
          attire: String(p?.attire ?? '').trim(),
          status: String(p?.status ?? '').trim(),
        }))
        .filter((p) => p.name);
    }
    if (Array.isArray(sc.immediateHooks)) {
      ledger.scene.immediateHooks = sc.immediateHooks
        .map((h) => String(h ?? '').trim())
        .filter(Boolean)
        .slice(0, 6);
    }
  }

  if (Array.isArray(extraction?.dossiers)) {
    for (const d of extraction.dossiers) {
      const name = resolveCanonicalName(ledger.aliases, d?.name);
      if (!name || !isSafeKey(name)) continue;
      const hadPrev = Object.hasOwn(ledger.dossiers, name);
      const prev = hadPrev
        ? ledger.dossiers[name]
        : { name, core: '', summary: '', tags: [], updatedAtTurn: endTurn };
      const incomingTags = Array.isArray(d.tags)
        ? Array.from(new Set(d.tags.map(cleanName).filter(Boolean)))
        : [];
      const incomingTagSet = new Set(incomingTags);
      // Rolling 12-tag LRU: refresh repeated tags to the tail and admit new tags instead of freezing the first 12
      const mergedTags = [
        ...(Array.isArray(prev.tags) ? prev.tags : []).filter((t) => !incomingTagSet.has(t)),
        ...incomingTags,
      ].slice(-12);
      const incomingSummary = typeof d.summary === 'string' ? d.summary.trim() : '';
      const incomingCore = typeof d.core === 'string' ? d.core.trim() : '';
      const allowSummaryUpdate = !isHistoricalRepair || endTurn >= (prev.updatedAtTurn ?? -1);
      // Preserve initial established core identity; historical repairs may backfill empty core but never overwrite newer core
      const nextCore = prev.core
        ? ((allowSummaryUpdate && incomingCore) ? incomingCore : prev.core)
        : (incomingCore || (!hadPrev ? incomingSummary : ''));
      ledger.dossiers[name] = {
        name,
        core: nextCore,
        summary: (allowSummaryUpdate && incomingSummary) ? incomingSummary : prev.summary,
        tags: mergedTags,
        updatedAtTurn: isHistoricalRepair ? (prev.updatedAtTurn ?? endTurn) : endTurn,
      };
    }
  }

  const createdFacts = [];
  if (!isHistoricalRepair && Array.isArray(extraction?.facts)) {
    for (const f of extraction.facts) {
      const created = applyFactUpdate(ledger, f, endTurn, { sourceStartTurn: startTurn });
      if (created) createdFacts.push(created);
    }
  }

  if (Array.isArray(extraction?.resolvedHooks)) {
    const resolvedSet = new Set(extraction.resolvedHooks.map((x) => cleanName(x)).filter(Boolean));
    for (const ep of ledger.episodes) {
      // Never allow mid-range historical repairs to resolve hooks from future episodes
      if (ep.startTurn > endTurn) continue;
      if (ep.hook && !ep.hookResolved && (resolvedSet.has(ep.id) || resolvedSet.has(ep.hook))) {
        ep.hookResolved = true;
        ep.hookResolvedAtTurn = endTurn;
      }
    }
  }

  const createdEpisodes = [];
  if (Array.isArray(extraction?.episodes)) {
    for (const rawEp of extraction.episodes) {
      const summary = String(rawEp?.summary ?? '').trim();
      if (!summary) continue;
      const epStart = Number.isInteger(rawEp.startTurn)
        ? Math.max(startTurn, Math.min(endTurn, rawEp.startTurn))
        : startTurn;
      const epEnd = Number.isInteger(rawEp.endTurn)
        ? Math.max(epStart, Math.min(endTurn, rawEp.endTurn))
        : endTurn;
      const entities = Array.from(new Set(
        (Array.isArray(rawEp.entities) ? rawEp.entities : [])
          .map((e) => resolveCanonicalName(ledger.aliases, e))
          .filter(Boolean),
      ));
      const quotes = (Array.isArray(rawEp.quotes) ? rawEp.quotes : [])
        .map((q) => String(q ?? '').trim())
        .filter(Boolean)
        .slice(0, 3);
      const concepts = (Array.isArray(rawEp.concepts) ? rawEp.concepts : [])
        .map(cleanName)
        .filter(Boolean)
        .slice(0, 8);
      const importance = ['milestone', 'high', 'normal'].includes(rawEp.importance)
        ? rawEp.importance
        : 'normal';

      const ep = {
        id: allocId(ledger, 'ep'),
        title: (cleanName(rawEp.title) || summary.slice(0, 18)).trim(),
        summary,
        quotes,
        startTurn: epStart,
        endTurn: epEnd,
        entities,
        concepts,
        hook: String(rawEp.hook ?? '').trim(),
        hookResolved: false,
        hookResolvedAtTurn: null,
        importance,
        pinned: Boolean(rawEp.pinned),
        causedBy: Array.isArray(rawEp.causedBy) ? rawEp.causedBy.filter((id) => typeof id === 'string') : [],
      };
      ledger.episodes.push(ep);
      createdEpisodes.push(ep);
    }
  }

  if (!isHistoricalRepair && extraction?.rpgPatch && typeof extraction.rpgPatch === 'object') {
    applyRpgPatch(ledger, extraction.rpgPatch);
  }

  if (!isHistoricalRepair && createdEpisodes.length > 0) {
    // If normal forward extraction catches up across a floor previously scanned via non-contiguous range repair,
    // replace those older non-pinned repair episodes inside [startTurn..endTurn] instead of duplicating them
    const newlyCreatedIds = new Set(createdEpisodes.map((e) => e.id));
    ledger.episodes = ledger.episodes.filter((ep) => (
      newlyCreatedIds.has(ep.id)
      || ep.pinned
      || ep.startTurn < startTurn
      || (ep.endTurn ?? ep.startTurn) > endTurn
    ));
  }

  if (isMidRangeRepair) {
    // Non-contiguous or mid-history repair must NEVER advance the continuous archive watermark or push continuous checkpoints
  } else {
    ledger.undoLog.push({
      prevLastExtractedTurn: prevWatermark,
      startTurn,
      endTurn,
      snapshot,
    });
    if (ledger.undoLog.length > 60) {
      ledger.undoLog.splice(0, ledger.undoLog.length - 60);
    }
    ledger.lastExtractedTurn = Math.max(prevWatermark, endTurn);
    // Persist sparse post-batch checkpoints every ~100 floors (up to 40 -> 4,000+ floors) for deep rollback recovery
    ledger.sparseCheckpoints ||= [];
    const lastSparse = ledger.sparseCheckpoints.at(-1);
    if (!lastSparse || (ledger.lastExtractedTurn - lastSparse.endTurn) >= 100) {
      ledger.sparseCheckpoints.push({
        endTurn: ledger.lastExtractedTurn,
        snapshot: {
          scene: cloneJson(ledger.scene),
          aliases: cloneJson(ledger.aliases),
          dossiers: cloneJson(ledger.dossiers),
          rpg: cloneJson(ledger.rpg),
        },
      });
      if (ledger.sparseCheckpoints.length > 40) {
        ledger.sparseCheckpoints.splice(0, ledger.sparseCheckpoints.length - 40);
      }
    }
  }
  ledger.indexMeta.dirty = true;

  return { createdFacts, createdEpisodes };
}

/**
 * Rolls ledger back to targetTurn (0-based floor index; -1 clears back to initial state).
 * Used automatically when messages are deleted or swiped above lastExtractedTurn.
 * Pass `{ preservePinned: true }` during rescan tail-replay so user-pinned entries survive.
 */
export function rollbackLedgerToTurn(ledger, targetTurn, { preservePinned = false } = {}) {
  const shouldKeepEp = (ep, cut) => ep.endTurn <= cut || (preservePinned && ep.pinned);
  const shouldKeepFact = (fact, cut) => fact.validFromTurn <= cut || (preservePinned && fact.pinned);

  const impactedFrames = ledger.undoLog.filter((frame) => frame.endTurn > targetTurn);
  const hasImpactedEp = ledger.episodes.some((ep) => !shouldKeepEp(ep, targetTurn));
  const hasImpactedFact = ledger.facts.some((f) => !shouldKeepFact(f, targetTurn));
  if (targetTurn >= ledger.lastExtractedTurn && !hasImpactedEp && !hasImpactedFact && !impactedFrames.length) {
    return { rolledBack: false, removedEpisodeIds: [], removedFactIds: [], reopenedFactIds: [] };
  }

  let newLastTurn = Math.min(ledger.lastExtractedTurn, targetTurn);
  let restoredSnapshot = null;
  while (ledger.undoLog.length && ledger.undoLog.at(-1).endTurn > targetTurn) {
    const frame = ledger.undoLog.pop();
    restoredSnapshot = frame.snapshot;
    newLastTurn = frame.prevLastExtractedTurn;
  }
  const missingCheckpoint = ledger.lastExtractedTurn > targetTurn && (
    restoredSnapshot ? newLastTurn > targetTurn : !ledger.undoLog.length
  );

  const removedEpisodeIds = [];
  const removedFactIds = [];
  const filterByCut = (cut) => {
    const keptEps = [];
    for (const ep of ledger.episodes) {
      if (shouldKeepEp(ep, cut)) keptEps.push(ep);
      else removedEpisodeIds.push(ep.id);
    }
    ledger.episodes = keptEps;

    const keptFacts = [];
    for (const fact of ledger.facts) {
      if (shouldKeepFact(fact, cut)) keptFacts.push(fact);
      else removedFactIds.push(fact.id);
    }
    ledger.facts = keptFacts;
  };

  // Always prune sparse checkpoints past targetTurn so discarded future branches cannot survive
  if (Array.isArray(ledger.sparseCheckpoints)) {
    ledger.sparseCheckpoints = ledger.sparseCheckpoints.filter((cp) => cp && Number.isInteger(cp.endTurn) && cp.endTurn <= targetTurn);
  }

  if (!missingCheckpoint && restoredSnapshot) {
    filterByCut(newLastTurn);
    ledger.scene = cloneJson(restoredSnapshot.scene);
    ledger.aliases = cloneJson(restoredSnapshot.aliases);
    ledger.dossiers = cloneJson(restoredSnapshot.dossiers);
    ledger.rpg = cloneJson(restoredSnapshot.rpg);
  } else if (targetTurn < 0) {
    filterByCut(-1);
    ledger.scene = createEmptySceneState();
    ledger.aliases = {};
    ledger.dossiers = {};
    ledger.rpg = createEmptyRpgState();
    newLastTurn = -1;
    ledger.undoLog = [];
    ledger.sparseCheckpoints = [];
  } else {
    const nearestSparse = missingCheckpoint && Array.isArray(ledger.sparseCheckpoints) && ledger.sparseCheckpoints.length > 0
      ? ledger.sparseCheckpoints.at(-1)
      : null;
    if (nearestSparse && nearestSparse.snapshot) {
      newLastTurn = nearestSparse.endTurn;
      filterByCut(newLastTurn);
      ledger.scene = cloneJson(nearestSparse.snapshot.scene);
      ledger.aliases = cloneJson(nearestSparse.snapshot.aliases);
      ledger.dossiers = cloneJson(nearestSparse.snapshot.dossiers);
      ledger.rpg = cloneJson(nearestSparse.snapshot.rpg);
      ledger.undoLog = [];
    } else {
      // Even if no checkpoint exists, preserve all valid historical episodes & facts <= targetTurn!
      filterByCut(targetTurn);
      if (missingCheckpoint) {
        ledger.scene = createEmptySceneState();
        ledger.rpg = createEmptyRpgState();
        for (const [k, d] of Object.entries(ledger.dossiers || {})) {
          if (Number.isInteger(d?.updatedAtTurn) && d.updatedAtTurn > targetTurn) {
            delete ledger.dossiers[k];
          }
        }
        ledger.undoLog = [];
        newLastTurn = (ledger.episodes.length > 0 || ledger.facts.length > 0) ? targetTurn : -1;
      }
    }
  }

  // Prune turnHashes & sparse checkpoints beyond effective cut (after all branches determine newLastTurn)
  const effectiveCut = newLastTurn;
  if (Array.isArray(ledger.sparseCheckpoints)) {
    ledger.sparseCheckpoints = ledger.sparseCheckpoints.filter((cp) => cp && Number.isInteger(cp.endTurn) && cp.endTurn <= effectiveCut);
  }
  if (ledger.turnHashes && typeof ledger.turnHashes === 'object') {
    for (const k of Object.keys(ledger.turnHashes)) {
      const t = Number(k);
      if (Number.isInteger(t) && t > effectiveCut) delete ledger.turnHashes[k];
    }
  }

  // Reopen hooks that were resolved in rolled-back future batches
  for (const ep of ledger.episodes) {
    if (ep.hookResolved && Number.isInteger(ep.hookResolvedAtTurn) && ep.hookResolvedAtTurn > effectiveCut) {
      ep.hookResolved = false;
      ep.hookResolvedAtTurn = null;
    }
  }

  const reopenedFactIds = [];
  for (const fact of ledger.facts) {
    if (fact.validUntilTurn !== null && fact.validUntilTurn > effectiveCut) {
      fact.validUntilTurn = null;
      fact.supersededBy = null;
      reopenedFactIds.push(fact.id);
    }
  }
  ledger.lastExtractedTurn = newLastTurn;
  ledger.indexMeta.dirty = true;
  return {
    rolledBack: true,
    removedEpisodeIds,
    removedFactIds,
    reopenedFactIds,
  };
}

export function getActiveFactsAtTurn(ledger, currentTurn) {
  return ledger.facts.filter((f) => (
    f.validFromTurn <= currentTurn
    && (f.validUntilTurn === null || f.validUntilTurn > currentTurn)
  ));
}

export function getRelationTimeline(ledger, personA, personB = null, currentTurn = Infinity) {
  const canonA = resolveCanonicalName(ledger.aliases, personA);
  const canonB = personB ? resolveCanonicalName(ledger.aliases, personB) : null;
  return ledger.facts
    .filter((f) => {
      if (!f.isRelation || f.validFromTurn > currentTurn) return false;
      const s = resolveCanonicalName(ledger.aliases, f.subject);
      const t = f.target ? resolveCanonicalName(ledger.aliases, f.target) : '';
      if (canonB) {
        return (s === canonA && t === canonB) || (s === canonB && t === canonA);
      }
      return s === canonA || t === canonA;
    })
    .sort((a, b) => a.validFromTurn - b.validFromTurn);
}
