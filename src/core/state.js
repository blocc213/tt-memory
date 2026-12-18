// Canonical dual-mode memory state, bi-temporal fact updates, RPG patcher & exact floor rollback.

export const GENERIC_ALIAS_BLOCKLIST = new Set([
  '我', '你', '他', '她', '它', '我们', '你们', '他们', '她们',
  '主角', '玩家', '用户', '对方', '那人', '少女', '少年', '男人', '女人',
  '先生', '小姐', '夫人', '老婆', '老公', '妻子', '丈夫', '大人', '主人',
  '师兄', '师姐', '师弟', '师妹', '师尊', '师父', '前辈', '老板', '医生',
]);

export const DEFAULT_GLOBAL_SETTINGS = Object.freeze({
  settingsVersion: 5,
  enabled: true,
  defaultMode: 'story', // 'story' | 'rpg'
  autoDetectMode: true,
  storyInterval: 4,
  rpgInterval: 2,
  ignoreTags: ['平行世界'],
  parallelMemory: {
    enabled: false,
    tags: ['平行世界'],
    injectionEnabled: false,
    maxTokens: 240,
  },
  autoHide: true,
  keepVisibleTurns: 20,
  autoHideHysteresis: 12,
  injectionPlacement: 'boundary', // 'boundary' | 'tail'
  tailDepth: 2,
  injectionRole: 0, // 0 = SYSTEM, 1 = USER, 2 = ASSISTANT
  enableRawChunkFallback: true,
  memoryScale: 'standard', // 'compact' | 'standard' | 'rich'
  autoChapterLlm: true, // Auto-polish L3 chapter synopsis on seal (fallback to free local chapters on failure/off)
  autoSleepConsolidation: true, // Background non-destructive fact/hook consolidation
  experimentalQueryRewrite: false, // Opt-in anaphora query rewrite (default OFF)
  tokenBudget: {
    stable: 1100,
    scene: 320,
    rpg: 420,
    relations: 520,
    episodes: 1300,
    rawChunks: 420,
  },
  logisticsApi: {
    source: 'custom', // 'custom' | 'st_current'
    format: 'openai', // 'openai' | 'gemini' | 'claude'
    useTtProxy: true,
    baseUrl: '',
    apiKey: '',
    model: '',
    temperature: 0.2,
    maxTokens: 0,
    reasoningEffort: '',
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

export function normalizeIgnoreTags(value) {
  const items = typeof value === 'string' ? value.split(/[,，\r\n]/) : value;
  if (!Array.isArray(items)) return [...DEFAULT_GLOBAL_SETTINGS.ignoreTags];
  const tags = new Map();
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (!/^\p{L}[\p{L}\p{N}_.-]{0,31}$/u.test(name)) continue;
    const key = name.toLowerCase();
    if (isSafeKey(key) && !tags.has(key)) tags.set(key, name);
    if (tags.size === 20) break;
  }
  return [...tags.values()];
}

export function normalizeParallelBudget(value) {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  return Number.isFinite(n) ? Math.max(60, Math.min(400, Math.trunc(n))) : DEFAULT_GLOBAL_SETTINGS.parallelMemory.maxTokens;
}

// Never expand the main-line exclusion list just because recording was enabled.
export function effectiveParallelTags(settings) {
  const ignored = new Set(normalizeIgnoreTags(settings.ignoreTags).map(tag => tag.toLowerCase()));
  return normalizeIgnoreTags(settings.parallelMemory?.tags).filter(tag => ignored.has(tag.toLowerCase()));
}

export function normalizeMaxTokens(value) {
  const cap = typeof value === 'string' ? Number(value) : value;
  return Number.isInteger(cap) && cap > 0 ? Math.min(65536, cap) : 0;
}

export function normalizeReasoningEffort(value) {
  return ['low', 'medium', 'high'].includes(value) ? value : '';
}

export function mergeGlobalSettings(saved = {}) {
  const base = cloneJson(DEFAULT_GLOBAL_SETTINGS);
  if (!saved || typeof saved !== 'object') return base;
  const savedVer = Number(saved.settingsVersion) || 1;
  const savedBudget = isRecord(saved.tokenBudget) ? saved.tokenBudget : {};
  const isUntouchedV1Budget = savedVer < 3
    && savedBudget.scene === 360
    && savedBudget.rpg === 460
    && savedBudget.relations === 560
    && savedBudget.episodes === 1300
    && savedBudget.rawChunks === 460
    && savedBudget.stable === undefined;
  const merged = {
    ...base,
    ...saved,
    settingsVersion: base.settingsVersion,
    ignoreTags: normalizeIgnoreTags(saved.ignoreTags),
    parallelMemory: {
      enabled: Boolean(saved.parallelMemory?.enabled),
      tags: normalizeIgnoreTags(saved.parallelMemory?.tags),
      injectionEnabled: Boolean(saved.parallelMemory?.injectionEnabled),
      maxTokens: normalizeParallelBudget(saved.parallelMemory?.maxTokens),
    },
    tokenBudget: isUntouchedV1Budget
      ? cloneJson(base.tokenBudget)
      : { ...base.tokenBudget, ...savedBudget },
    logisticsApi: { ...base.logisticsApi, ...(saved.logisticsApi || {}) },
    embeddingApi: { ...base.embeddingApi, ...(saved.embeddingApi || {}) },
    rerankApi: { ...base.rerankApi, ...(saved.rerankApi || {}) },
  };
  const api = merged.logisticsApi;
  api.maxTokens = normalizeMaxTokens(api.maxTokens);
  if (savedVer < 4 && (api.maxTokens === 8192 || api.maxTokens === 2800)) api.maxTokens = 0;
  api.reasoningEffort = normalizeReasoningEffort(api.reasoningEffort);
  if (!['compact', 'standard', 'rich'].includes(merged.memoryScale)) {
    merged.memoryScale = 'standard';
  }
  return merged;
}

export function createEmptyRpgState() {
  return {
    initialized: false,
    worldLabel: '',
    stats: {},
    resources: {},
    sources: { stats: {}, resources: {} },
    lockedFields: { stats: [], resources: [] },
    inventory: [],
    quests: [],
    companions: [],
  };
}

function safeName(value) {
  const name = typeof value === 'string' ? cleanName(value) : '';
  return isSafeKey(name) ? name : '';
}

function names(values) {
  return Array.isArray(values) ? [...new Set(values.map(safeName).filter(Boolean))] : [];
}

function authorityEntry(raw) {
  const key = safeName(raw?.key);
  const value = typeof raw?.value === 'string' || Number.isFinite(raw?.value) ? cleanName(raw.value) : '';
  if (!key || !value) return null;
  const sourceTurn = Number.isSafeInteger(raw.sourceTurn) && raw.sourceTurn >= 0 ? raw.sourceTurn : null;
  return {
    id: safeName(raw.id) || `authority:${key}`,
    key, value,
    category: ['world', 'identity', 'plot', 'rule'].includes(raw.category) ? raw.category : 'world',
    locked: raw.locked === true,
    sourceTurn,
    sourceStartTurn: sourceTurn != null && Number.isSafeInteger(raw.sourceStartTurn) && raw.sourceStartTurn >= 0
      ? Math.min(raw.sourceStartTurn, sourceTurn) : sourceTurn,
    manualValue: sourceTurn == null ? value : (typeof raw.manualValue === 'string' ? cleanName(raw.manualValue) : ''),
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
  };
}

function normalizeAuthority(rows) {
  const out = [];
  if (!Array.isArray(rows)) return out;
  for (const raw of rows) {
    const entry = authorityEntry(raw);
    if (!entry || out.some(e => e.id === entry.id || e.key === entry.key)) continue;
    out.push(entry);
    if (out.length === 20) break;
  }
  return out;
}

// Manual settings outlive swipes; only extraction-driven changes belong to the timeline.
export function editAuthority(ledger, input, remove = false) {
  if (!isRecord(input)) return false;
  const rows = ledger.authority;
  const prev = rows.find(e => input.id ? e.id === input.id : e.key === safeName(input.key));
  if (remove && !prev) return false;
  const entry = remove ? null : authorityEntry({ ...prev, ...input, sourceTurn: prev?.sourceTurn, updatedAt: Date.now() });
  if (!remove && (!entry || (!prev && rows.length >= 20)
    || rows.some(e => e !== prev && (e.key === entry.key || e.id === entry.id)))) return false;
  const changedValue = entry && entry.value !== prev?.value;
  if (changedValue) Object.assign(entry, { sourceTurn: null, sourceStartTurn: null, manualValue: entry.value });
  for (const state of [ledger, ...ledger.undoLog.map(f => f.snapshot), ...ledger.sparseCheckpoints.map(f => f.snapshot)]) {
    const list = state.authority ||= [];
    const idx = list.findIndex(e => e.id === (prev || entry).id);
    if (entry && !changedValue && state !== ledger) {
      if (idx >= 0) Object.assign(list[idx], { key: entry.key, category: entry.category, locked: entry.locked });
      continue;
    }
    if (idx >= 0) list.splice(idx, 1);
    if (entry) list.splice(idx < 0 ? list.length : idx, 0, { ...entry });
  }
  return entry || true;
}

function normalizePerspective(f) {
  const epistemic = Object.hasOwn(f, 'epistemic') ? f.epistemic : 'fact';
  const knownBy = Object.hasOwn(f, 'knownBy') ? f.knownBy : [];
  if (typeof epistemic !== 'string' || !Array.isArray(knownBy) || knownBy.some(name => !safeName(name))) return null;
  const scope = epistemic.trim().toLowerCase();
  if (!['fact', 'belief', 'rumor', 'secret'].includes(scope)) return null;
  return { epistemic: scope, knownBy: names(knownBy).sort() };
}

export function perspectiveKey(f) {
  return f.knownBy?.length ? `${f.epistemic || 'fact'}:${JSON.stringify(f.knownBy)}` : f.epistemic || 'fact';
}

export function perspectiveLabel(f) {
  const who = f.knownBy?.join('、');
  if (f.epistemic === 'secret') return who ? `[秘辛·仅${who}知晓]` : '[秘辛·知情者未明]';
  if (f.epistemic === 'belief') return who ? `[${who}以为]` : '[个人认知]';
  if (f.epistemic === 'rumor') return who ? `[传闻·${who}听闻]` : '[传闻]';
  return who ? `[${who}知晓]` : '';
}

const STORY_DAYS = { same_scene: 0, hours: 0.25, days: 1, months: 30, years: 365, unknown: 0 };

export function isStoryDelta(delta) {
  return typeof delta === 'string' && Object.hasOwn(STORY_DAYS, delta);
}

function normalizeClock(clock) {
  if (!isRecord(clock) || !isStoryDelta(clock.lastDelta) || !Number.isFinite(clock.dayIndex) || clock.dayIndex < 0
    || !Number.isSafeInteger(clock.updatedAtTurn) || clock.updatedAtTurn < 0) return null;
  const { dayIndex, lastDelta, updatedAtTurn } = clock;
  return { dayIndex, label: `约第 ${Math.floor(dayIndex) + 1} 天`, lastDelta, updatedAtTurn };
}

const TRIGGER_FIELDS = {
  state_enter: ['subject', 'key', 'value'], location_enter: ['target'],
  entity_return: ['target'], item_gain: ['subject', 'target'],
};

export function normalizeTrigger(raw, loading = false) {
  if (!isRecord(raw) || typeof raw.type !== 'string' || !Object.hasOwn(TRIGGER_FIELDS, raw.type)) return null;
  const fields = TRIGGER_FIELDS[raw.type];
  if (Object.keys(raw).some(k => k !== 'type' && !fields.includes(k) && !(loading && k === 'firedAtTurn'))) return null;
  const trigger = { type: raw.type };
  for (const k of fields) {
    if (k === 'subject' && !Object.hasOwn(raw, k)) continue;
    if (k === 'value' && (Number.isFinite(raw[k]) || typeof raw[k] === 'boolean')) trigger[k] = raw[k];
    else {
      const value = safeName(raw[k]);
      if (!value || value.length > 100) return null;
      trigger[k] = value;
    }
  }
  if (Object.hasOwn(raw, 'firedAtTurn')) {
    if (!Number.isSafeInteger(raw.firedAtTurn) || raw.firedAtTurn < 0) return null;
    trigger.firedAtTurn = raw.firedAtTurn;
  }
  return trigger;
}

// Only actually injected reminders consume cooldown, never a preview or a budget miss.
export function recordHookTriggers(ledger, ids, turn) {
  let changed = false;
  for (const ep of ledger.episodes) {
    if (!ep.trigger || !ids.includes(ep.id) || getEffectiveHookStatus(ep) !== 'open') continue;
    const last = ep.trigger.firedAtTurn;
    if (last >= turn) continue;
    if (last != null) (ep.previousTriggerTurns ||= []).push(last);
    ep.trigger.firedAtTurn = turn;
    changed = true;
  }
  return changed;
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
    storyClock: null,
    authority: [],
    aliases: {}, // { aliasName: canonicalName }
    dossiers: {}, // { canonicalName: { name, summary, tags, updatedAtTurn } }
    facts: [], // bi-temporal facts & relations
    episodes: [], // atomic episode cards with quotes & turn ranges
    parallelRecords: [],
    parallelRev: 0,
    chapters: [], // L3 derived chapter summaries (never replace L2 episodes)
    chapterBuild: { scannedThrough: -1, dirtyFrom: null },
    consolidationLog: [], // bounded reversible background consolidation audit records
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

export function normalizeParallelRecord(row) {
  if (!isRecord(row)) return null;
  const { startTurn, endTurn } = row;
  const id = safeName(row.id), tag = normalizeIgnoreTags([row.tag])[0], sourceHash = safeName(row.sourceHash);
  if (!id || !tag || !sourceHash || !Number.isSafeInteger(startTurn) || startTurn < 0
    || !Number.isSafeInteger(endTurn) || endTurn < startTurn || typeof row.summary !== 'string' || !row.summary.trim()) return null;
  const { sourceStartTurn, sourceEndTurn } = row;
  const hasSource = sourceStartTurn !== undefined || sourceEndTurn !== undefined;
  if (hasSource && (!Number.isSafeInteger(sourceStartTurn) || sourceStartTurn < 0 || sourceStartTurn > startTurn
    || !Number.isSafeInteger(sourceEndTurn) || sourceEndTurn < endTurn)) return null;
  return { id, tag, startTurn, endTurn, ...(hasSource && { sourceStartTurn, sourceEndTurn }),
    entities: names(row.entities), location: safeName(row.location),
    summary: cleanName(row.summary), knownBy: names(row.knownBy), sourceHash };
}

function normalizeParallelRecords(rows) {
  const records = new Map();
  for (const raw of Array.isArray(rows) ? rows : []) {
    const record = normalizeParallelRecord(raw);
    if (record) records.set(record.id, record);
  }
  return [...records.values()];
}

export function removeParallelRecords(ledger, matches) {
  if (!ledger.parallelRecords?.some(matches)) return false;
  ledger.parallelRecords = ledger.parallelRecords.filter(row => !matches(row));
  ledger.parallelRev++;
  return true;
}

export function deleteParallelRecord(ledger, id) {
  return removeParallelRecords(ledger, row => row.id === id);
}

export function replaceParallelRecords(ledger, records) {
  if (!records.length) return;
  const retained = ledger.parallelRecords.filter(old => !records.some(row => old.tag.toLowerCase() === row.tag.toLowerCase()
    && old.startTurn <= row.endTurn && old.endTurn >= row.startTurn));
  ledger.parallelRecords = retained.concat(records);
  ledger.parallelRev++;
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
    const ep = {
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
    };
    const trigger = hook && normalizeTrigger(rawEp.trigger, true);
    const metadata = {
      ...(trigger ? { trigger } : {}),
      ...(trigger && Array.isArray(rawEp.previousTriggerTurns) ? {
        previousTriggerTurns: rawEp.previousTriggerTurns.filter(t => Number.isSafeInteger(t) && t >= eTurn && t < trigger.firedAtTurn),
      } : {}),
      ...(hook && Number.isFinite(rawEp.storyDay) && rawEp.storyDay >= 0 ? { storyDay: rawEp.storyDay } : {}),
      ...(rawEp.userLocked ? { userLocked: true } : {}),
      ...(rawEp.dormant ? { dormant: true } : {}),
      ...(typeof rawEp.dormantBy === 'string' && rawEp.dormantBy ? { dormantBy: rawEp.dormantBy } : {}),
      ...(Number.isInteger(rawEp.dormantAtTurn) && rawEp.dormantAtTurn >= 0 ? { dormantAtTurn: rawEp.dormantAtTurn } : {}),
      ...(rawEp.hookStatus && ['open', 'resolved', 'abandoned'].includes(rawEp.hookStatus) ? { hookStatus: rawEp.hookStatus } : {}),
      ...(typeof rawEp.resolvedBy === 'string' && rawEp.resolvedBy ? { resolvedBy: rawEp.resolvedBy } : {}),
    };
    // v2.0.2 fingerprints include insertion order (notably dormant → dormantAtTurn → dormantBy).
    for (const key of Object.keys(rawEp)) if (Object.hasOwn(metadata, key)) ep[key] = metadata[key];
    episodes.push(ep);
  }

  const facts = [];
  const seenFactIds = new Set();
  for (const rawF of rawFacts) {
    if (!rawF || typeof rawF !== 'object' || Array.isArray(rawF)) continue;
    const subject = String(rawF.subject ?? '').trim();
    const predicate = String(rawF.predicate ?? '').trim();
    const object = String(rawF.object ?? '').trim();
    if (!subject || !predicate || !object) continue;
    const perspective = normalizePerspective(rawF);
    if (!perspective) continue;
    const explicitId = String(rawF.id ?? '').trim();
    const id = explicitId || nextUniqueId('f', seenFactIds, reservedFactIds);
    if (seenFactIds.has(id)) continue;
    seenFactIds.add(id);
    bumpSeq(id);
    const vFrom = Number.isInteger(rawF.validFromTurn) && rawF.validFromTurn >= 0 ? rawF.validFromTurn : 0;
    const vUntil = Number.isInteger(rawF.validUntilTurn) && rawF.validUntilTurn >= 0 ? rawF.validUntilTurn : null;
    const fact = {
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
    };
    // factMetaFp strips default perspective fields but hashes legacy metadata in insertion order.
    for (const key of Object.keys(rawF)) {
      if (key === 'userLocked' && rawF.userLocked) fact.userLocked = true;
      if (key === 'retiredBy' && typeof rawF.retiredBy === 'string' && rawF.retiredBy) fact.retiredBy = rawF.retiredBy;
    }
    Object.assign(fact, perspective);
    const sourceEpisodeId = safeName(rawF.sourceEpisodeId);
    if (sourceEpisodeId) fact.sourceEpisodeId = sourceEpisodeId;
    facts.push(fact);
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
        sources: normalizeSources(dossierSources(v, batchStarts.get(v.updatedAtTurn))),
      };
    }
    return out;
  };

  const batchStarts = new Map();
  const safeUndoLog = [];
  const normalizeScene = (rawScene, turn) => {
    const scene = {
      ...createEmptySceneState(),
      ...(isRecord(rawScene) ? rawScene : {}),
      sources: normalizeSources(rawScene?.sources),
      presentRoster: Array.isArray(rawScene?.presentRoster) ? rawScene.presentRoster.filter(p => p?.name) : [],
      immediateHooks: Array.isArray(rawScene?.immediateHooks) ? rawScene.immediateHooks.map(h => String(h ?? '').trim()).filter(Boolean) : [],
    };
    // v2.1 snapshots precede their batch. Unchanged fields inherit the last proven change.
    const before = safeUndoLog.findLast(f => f.endTurn === turn)?.snapshot.scene;
    for (const key of ['timeAndPlace', 'atmosphere', 'presentRoster', 'immediateHooks']) {
      const origin = rawScene?.sources?.[key];
      if (origin === 'manual' || origin === 'unknown') scene.sources[key] = origin;
      if (scene.sources[key]) continue;
      if (!scene[key]?.length && !(key === 'presentRoster' && before?.sources.presentRoster)) continue;
      if (before && JSON.stringify(before[key]) === JSON.stringify(scene[key])) {
        scene.sources[key] = before.sources[key];
      } else {
        // Outside retained undo history any earlier floor could be the source.
        scene.sources[key] = turn < 0 ? 'unknown' : [batchStarts.get(turn) ?? 0, turn];
      }
    }
    return scene;
  };
  const normalizeSnapshot = (snap, turn) => ({
    storyClock: normalizeClock(snap.storyClock),
    scene: normalizeScene(snap.scene, turn),
    aliases: normalizeDictionary(snap?.aliases),
    dossiers: normalizeDossiers(snap?.dossiers),
    authority: normalizeAuthority(snap.authority),
    rpg: normalizeRpg(snap.rpg, batchStarts),
  });

  let prevFrameEnd = -Infinity;
  for (const frame of (Array.isArray(raw.undoLog) ? raw.undoLog : [])) {
    if (!isRecord(frame) || !Number.isInteger(frame.endTurn) || !Number.isInteger(frame.prevLastExtractedTurn)) continue;
    if (frame.endTurn < prevFrameEnd || !isRecord(frame.snapshot)) continue;
    prevFrameEnd = frame.endTurn;
    const startTurn = Number.isInteger(frame.startTurn) ? frame.startTurn : Math.max(0, frame.prevLastExtractedTurn + 1);
    if (startTurn >= 0 && startTurn <= frame.endTurn) batchStarts.set(frame.endTurn, startTurn);
    safeUndoLog.push({
      prevLastExtractedTurn: frame.prevLastExtractedTurn,
      startTurn,
      endTurn: frame.endTurn,
      snapshot: normalizeSnapshot(frame.snapshot, frame.prevLastExtractedTurn),
    });
  }

  const safeSparse = [];
  let prevSparseEnd = -Infinity;
  for (const cp of (Array.isArray(raw.sparseCheckpoints) ? raw.sparseCheckpoints : [])) {
    if (!isRecord(cp) || !Number.isInteger(cp.endTurn) || cp.endTurn < 0 || cp.endTurn <= prevSparseEnd || !isRecord(cp.snapshot)) continue;
    prevSparseEnd = cp.endTurn;
    safeSparse.push({ endTurn: cp.endTurn, snapshot: normalizeSnapshot(cp.snapshot, cp.endTurn) });
  }

  const safeChapters = [];
  const seenChapterIds = new Set();
  const normalizedLastTurn = Number.isInteger(raw.lastExtractedTurn) && raw.lastExtractedTurn >= -1 ? raw.lastExtractedTurn : -1;
  for (const ch of (Array.isArray(raw.chapters) ? raw.chapters : [])) {
    if (!isRecord(ch) || !Number.isInteger(ch.startTurn) || !Number.isInteger(ch.endTurn) || ch.startTurn < 0 || ch.endTurn < ch.startTurn) continue;
    // Self-heal on load: discard any chapter extending past canonical watermark
    if (normalizedLastTurn >= 0 && ch.endTurn > normalizedLastTurn) continue;
    if (normalizedLastTurn < 0) continue;
    // Rebuild potentially contaminated generated chapters from L2, never discard handwritten text.
    if (ch.status === 'llm' && !ch.publicFactsOnly && facts.some(f => f.validFromTurn >= ch.startTurn
      && f.validFromTurn <= ch.endTurn && (f.epistemic !== 'fact' || f.knownBy.length))) continue;
    const chId = String(ch.id ?? '').trim() || `ch-${ch.startTurn}-${ch.endTurn}`;
    if (seenChapterIds.has(chId)) continue;
    seenChapterIds.add(chId);
    safeChapters.push({
      id: chId,
      startTurn: ch.startTurn,
      endTurn: ch.endTurn,
      title: String(ch.title ?? '').trim() || `第${ch.startTurn + 1}-${ch.endTurn + 1}楼`,
      synopsis: String(ch.synopsis ?? '').trim(),
      turningPoints: Array.isArray(ch.turningPoints)
        ? ch.turningPoints.filter((t) => isRecord(t) && String(t.text ?? '').trim()).map((t) => ({
          epId: typeof t.epId === 'string' ? t.epId : '',
          text: String(t.text).trim(),
        }))
        : [],
      openThreads: Array.isArray(ch.openThreads)
        ? ch.openThreads.filter((t) => isRecord(t) && String(t.text ?? '').trim()).map((t) => ({
          epId: typeof t.epId === 'string' ? t.epId : '',
          text: String(t.text).trim(),
        }))
        : [],
      sourceEpIds: Array.isArray(ch.sourceEpIds) ? ch.sourceEpIds.filter((x) => typeof x === 'string') : [],
      sourceFp: typeof ch.sourceFp === 'string' ? ch.sourceFp : '',
      status: ['local', 'llm', 'user'].includes(ch.status) ? ch.status : 'local',
      ...(ch.publicFactsOnly === true ? { publicFactsOnly: true } : {}),
    });
  }
  const VALID_CONS_KINDS = new Set(['retire_duplicate', 'supersede', 'resolve_hook', 'mark_dormant', 'reappraise']);
  const safeConsolidationLog = [];
  for (const r of (Array.isArray(raw.consolidationLog) ? raw.consolidationLog : [])) {
    if (!isRecord(r) || typeof r.runId !== 'string' || !r.runId.trim()) continue;
    if (!Number.isInteger(r.atTurn) || r.atTurn < -1 || !Array.isArray(r.ops)) continue;
    const safeOps = [];
    for (const op of r.ops) {
      if (!isRecord(op) || !VALID_CONS_KINDS.has(op.kind) || typeof op.targetId !== 'string' || !op.targetId.trim()) continue;
      const p = isRecord(op.prev) ? op.prev : {};
      safeOps.push({
        kind: op.kind,
        targetId: op.targetId.trim(),
        prev: {
          validUntilTurn: Number.isInteger(p.validUntilTurn) && p.validUntilTurn >= 0 ? p.validUntilTurn : null,
          supersededBy: typeof p.supersededBy === 'string' ? p.supersededBy : null,
          hookResolved: Boolean(p.hookResolved),
          hookResolvedAtTurn: Number.isInteger(p.hookResolvedAtTurn) && p.hookResolvedAtTurn >= 0 ? p.hookResolvedAtTurn : null,
          hookStatus: typeof p.hookStatus === 'string' && ['open', 'resolved', 'abandoned'].includes(p.hookStatus) ? p.hookStatus : null,
          dormant: Boolean(p.dormant),
          dormantAtTurn: Number.isInteger(p.dormantAtTurn) && p.dormantAtTurn >= 0 ? p.dormantAtTurn : null,
          dormantBy: typeof p.dormantBy === 'string' ? p.dormantBy : null,
        },
      });
    }
    if (safeOps.length === 0) continue;
    safeConsolidationLog.push({
      runId: r.runId.trim(),
      timestamp: Number.isFinite(r.timestamp) ? Math.floor(r.timestamp) : 0,
      atTurn: r.atTurn,
      ops: safeOps,
    });
  }
  if (safeConsolidationLog.length > 60) {
    safeConsolidationLog.splice(0, safeConsolidationLog.length - 60);
  }
  const rawChBuild = isRecord(raw.chapterBuild) ? raw.chapterBuild : {};
  const authority = normalizeAuthority(raw.authority);
  for (const row of authority) {
    if (row.manualValue) continue;
    for (const frame of [...safeUndoLog, ...safeSparse]) {
      const old = frame.snapshot.authority.find(e => e.id === row.id && e.manualValue);
      if (old) { row.manualValue = old.manualValue; break; }
    }
  }

  return {
    ...base,
    ...raw,
    nextSeq: maxSeq,
    lastExtractedTurn: normalizedLastTurn,
    storyClock: normalizeClock(raw.storyClock),
    mode: raw.mode === 'rpg' ? 'rpg' : (raw.mode === 'story' ? 'story' : base.mode),
    scene: normalizeScene(raw.scene, normalizedLastTurn),
    aliases: normalizeDictionary(raw.aliases),
    dossiers: normalizeDossiers(raw.dossiers),
    facts,
    episodes,
    parallelRecords: normalizeParallelRecords(raw.parallelRecords),
    parallelRev: Number.isSafeInteger(raw.parallelRev) && raw.parallelRev >= 0 ? raw.parallelRev : 0,
    chapters: safeChapters,
    chapterBuild: {
      scannedThrough: Number.isInteger(rawChBuild.scannedThrough) ? Math.min(rawChBuild.scannedThrough, normalizedLastTurn) : -1,
      dirtyFrom: Number.isInteger(rawChBuild.dirtyFrom) ? rawChBuild.dirtyFrom : null,
    },
    consolidationLog: safeConsolidationLog,
    authority,
    rpg: normalizeRpg(raw.rpg, batchStarts),
    turnHashes: normalizeDictionary(raw.turnHashes),
    invalidatedTurns: normalizeDictionary(raw.invalidatedTurns),
    deepRollbackPaused: Boolean(raw.deepRollbackPaused),
    undoLog: safeUndoLog,
    sparseCheckpoints: safeSparse,
    indexMeta: {
      ...indexMeta,
      nodeMap: normalizeDictionary(indexMeta.nodeMap),
      fingerprints: normalizeDictionary(indexMeta.fingerprints),
      profileMeta: normalizeDictionary(indexMeta.profileMeta),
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
        inner = targetPrefixMatch[2].trim();
      }
    }
    if (['态度', '看法', '印象', '评价', '态度变化', '关系态度'].includes(inner)) return '态度';
    if (['信任', '信赖', '信任度'].includes(inner)) return '信任';
    if (['关系', '关系定位', '彼此关系'].includes(inner)) return '关系';
    if (['感情', '情感', '好感'].includes(inner)) return '情感';
    return inner;
  }
  // Only collapse strict synonyms on non-relation slots (never merge coexisting attributes like 职业 vs 身份 or 位置 vs 处境!)
  if (['身份', '真实身份'].includes(p)) return '身份';
  if (['处境', '当前处境', '现状', '境遇'].includes(p)) return '处境';
  if (['秘密', '隐秘', '隐情'].includes(p)) return '秘密';
  if (['持有物', '所有物', '随身物品'].includes(p)) return '持有物';
  return p;
}

export function getEffectiveHookStatus(ep) {
  if (!ep?.hook) return '';
  if (ep.hookStatus === 'abandoned') return 'abandoned';
  if (ep.hookResolved || ep.hookStatus === 'resolved') return 'resolved';
  return 'open';
}

export function isMemoryProtected(record) {
  return Boolean(record && (record.pinned || record.userLocked));
}

function isHookResolutionGrounded(ep, sliceText, aliases = {}) {
  if (sliceText == null) return true; // Legacy direct callers supplied no evidence.
  const hay = String(sliceText);
  if (!hay.trim()) return false;
  // Require >= 2 concrete non-entity bigrams from hook text (or title when hook is short) so bare character co-occurrence never resolves a hook!
  let seed = String(ep.hook || '');
  if (seed.length < 6 && ep.title) seed = `${seed}${ep.title}`;
  for (const rawEnt of ep.entities || []) {
    const canon = resolveCanonicalName(aliases, rawEnt);
    if (canon && canon.length >= 2) seed = seed.split(canon).join('');
    if (rawEnt && String(rawEnt).length >= 2) seed = seed.split(String(rawEnt)).join('');
  }
  const cleanSeed = seed.replace(/[\s，。！？、；：,.!?;:「」『』（）()的了在和与将把对被]/g, '');
  const bigrams = new Set();
  for (let i = 0; i + 1 < cleanSeed.length; i++) {
    bigrams.add(cleanSeed.slice(i, i + 2));
  }
  if (bigrams.size === 0) return false;
  const needed = Math.min(2, bigrams.size);
  let hits = 0;
  for (const bg of bigrams) {
    if (hay.includes(bg)) {
      hits++;
      if (hits >= needed) return true;
    }
  }
  return false;
}

/**
 * Bi-temporal fact & relation update:
 * Never overwrites past values in-place. Marks superseded active fact with validUntilTurn = turn
 * and appends the new active fact starting at validFromTurn = turn.
 */
export function applyFactUpdate(ledger, rawFact, turn, { sourceStartTurn = null, trustedUserEdit = false } = {}) {
  if (!rawFact || !Number.isInteger(turn) || turn < 0) return null;
  const subject = resolveCanonicalName(ledger.aliases, rawFact.subject);
  const target = rawFact.target ? (resolveCanonicalName(ledger.aliases, rawFact.target) || null) : null;
  const isRelation = Boolean(target);
  const predicate = normalizePredicate(rawFact.predicate, target, ledger.aliases);
  const object = String(rawFact.object ?? '').trim();
  const trend = rawFact.trend ? (cleanName(rawFact.trend) || null) : null;
  const isRetract = rawFact.retract === true;
  const perspective = normalizePerspective(rawFact);
  if (!perspective) return null;
  const scope = perspectiveKey(perspective);

  if (!subject || !predicate || (!object && !isRetract)) return null;

  const canModify = (f) => trustedUserEdit || !isMemoryProtected(f);

  // Explicit expectedFactId path is strict compare-and-update: MUST match an active modifiable fact with same (subject, target), else 0 changes!
  const expectedFactId = typeof rawFact.expectedFactId === 'string' ? rawFact.expectedFactId.trim() : '';
  if (!trustedUserEdit && predicate === '心结') return null;
  if (expectedFactId) {
    const explicitTarget = ledger.facts.find((f) => {
      if (f.id !== expectedFactId || f.validUntilTurn !== null || perspectiveKey(f) !== scope) return false;
      const fTarget = f.target ? resolveCanonicalName(ledger.aliases, f.target) : null;
      return resolveCanonicalName(ledger.aliases, f.subject) === subject && fTarget === target;
    }) || null;
    if (!explicitTarget || !canModify(explicitTarget)) return null;
    if (!trustedUserEdit && normalizePredicate(explicitTarget.predicate, target, ledger.aliases) === '心结') return null;

    if (isRetract) {
      explicitTarget.validUntilTurn = turn;
      ledger.indexMeta.dirty = true;
      return explicitTarget;
    }
    if (explicitTarget.object === object && (explicitTarget.trend || null) === trend && normalizePredicate(explicitTarget.predicate, target, ledger.aliases) === predicate) {
      return explicitTarget;
    }
    const newId = allocId(ledger, 'fact');
    explicitTarget.validUntilTurn = turn;
    explicitTarget.supersededBy = newId;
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
      evolvedFrom: explicitTarget.id,
      pinned: trustedUserEdit && Boolean(rawFact.pinned),
      ...(trustedUserEdit ? { userLocked: true } : {}),
      ...perspective,
    };
    ledger.facts.push(created);
    ledger.indexMeta.dirty = true;
    return created;
  }

  // Match ALL currently active facts for the canonical (subject, normalizedPredicate, target) key
  const matchingActive = ledger.facts.filter((f) => {
    const fTarget = f.target ? resolveCanonicalName(ledger.aliases, f.target) : null;
    return f.validUntilTurn === null
      && resolveCanonicalName(ledger.aliases, f.subject) === subject
      && normalizePredicate(f.predicate, fTarget, ledger.aliases) === predicate
      && fTarget === target && perspectiveKey(f) === scope;
  });

  if (isRetract) {
    const modifiable = matchingActive.filter(canModify);
    if (modifiable.length > 0) {
      for (const f of modifiable) f.validUntilTurn = turn;
      ledger.indexMeta.dirty = true;
      return modifiable[modifiable.length - 1];
    }
    return null;
  }

  if (matchingActive.length === 1) {
    const existing = matchingActive[0];
    if (existing.object === object && (existing.trend || null) === trend) {
      if (trustedUserEdit) existing.userLocked = true;
      return existing;
    }
  }

  const toSupersede = matchingActive.filter(canModify);
  // If all matching active facts are protected from automatic AI overwrite, reject without appending a contradictory duplicate
  if (matchingActive.length > 0 && toSupersede.length === 0) {
    return null;
  }

  const newId = allocId(ledger, 'fact');
  let previousId = null;
  if (toSupersede.length > 0) {
    for (const f of toSupersede) {
      f.validUntilTurn = turn;
      f.supersededBy = newId;
    }
    previousId = toSupersede[toSupersede.length - 1].id;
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
    pinned: trustedUserEdit && Boolean(rawFact.pinned),
    ...(trustedUserEdit ? { userLocked: true } : {}),
    ...perspective,
  };
  ledger.facts.push(created);
  ledger.indexMeta.dirty = true;
  return created;
}

function isRpgScalar(v) {
  return typeof v === 'boolean' || Number.isFinite(v)
    || (typeof v === 'string' && !/^[+-]?(?:nan|infinity)$/i.test(v.trim()));
}

function quantity(v) {
  if (typeof v === 'string' && v.trim()) v = Number(v);
  return Number.isFinite(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER ? v : NaN;
}

export function inventoryKey(item) {
  return JSON.stringify([safeName(item.name), safeName(item.owner), safeName(item.quality)]);
}

const RPG_FIELDS = {
  inventory: ['desc', 'note'],
  quests: ['desc', 'stage', 'progress', 'deadline', 'note'],
  companions: ['title', 'realm', 'status', 'affinity', 'gear', 'note'],
};

function rpgRow(kind, raw, prev, turn, loading) {
  const name = safeName(kind === 'quests' ? raw.title || raw.name : raw.name);
  if (!name) return null;
  const row = { ...prev, name };
  if (kind === 'inventory') {
    for (const k of ['owner', 'quality']) {
      if (raw[k] == null || raw[k] === '') continue;
      row[k] = safeName(raw[k]);
      if (!row[k]) return null;
    }
    const delta = !loading && raw.op === 'delta';
    const qty = raw.qty === undefined && !delta ? prev?.qty ?? 1 : raw.qty;
    if (loading || (!delta && raw.qty === undefined)) {
      if (typeof qty === 'string' && qty.trim() && isRpgScalar(qty) && Number.isNaN(Number(qty))) row.qty = qty;
      else {
        row.qty = typeof qty === 'string' && qty.trim() ? Number(qty) : qty;
        if (!Number.isFinite(row.qty) || row.qty < 0) return null;
      }
    } else {
      row.qty = delta ? quantity(quantity(prev?.qty ?? 0) + quantity(qty)) : quantity(qty);
      if (!(row.qty >= 0)) return null;
    }
    row.desc ??= '';
  } else if (kind === 'quests') {
    row.title = name;
    row.status = ['active', 'done', 'failed'].includes(raw.status) ? raw.status : prev?.status || 'active';
    row.desc ??= '';
  }
  for (const key of RPG_FIELDS[kind]) {
    const v = raw[key];
    if (key === 'affinity' && Number.isFinite(quantity(v))) row[key] = quantity(v);
    else if (typeof v === 'string' && isRpgScalar(v)) row[key] = v.trim();
    else if (Number.isFinite(v)) row[key] = v;
    else if (key === 'gear' && Array.isArray(v)) row.gear = names(v);
  }
  if (kind === 'companions' && !loading && !prev && !row.realm && !row.status && !Number.isFinite(quantity(row.affinity))) return null;
  if (loading && raw.locked === true) row.locked = true;
  if (loading && raw.sources) row.sources = normalizeSources(raw.sources);
  if (Number.isSafeInteger(turn) && turn >= 0) row.lastChangedTurn = turn;
  return row;
}

function normalizeSources(raw) {
  return Object.fromEntries(Object.entries(normalizeDictionary(raw)).filter(([, range]) => Array.isArray(range)
    && range.length === 2 && range.every(Number.isSafeInteger) && range[0] >= 0 && range[0] <= range[1]));
}

// Legacy portraits only recorded the last update; recover its batch when the undo frame survives.
export function dossierSources(d, start = d.updatedAtTurn) {
  if (isRecord(d.sources)) return d.sources;
  if (!Number.isInteger(d.updatedAtTurn)) return {};
  const range = [start, d.updatedAtTurn];
  const sources = { name: range, core: range, summary: range };
  if (Array.isArray(d.tags)) for (const tag of d.tags) sources[`tag:${cleanName(tag)}`] = range;
  return sources;
}

function normalizeRpg(raw, batchStarts) {
  const rpg = createEmptyRpgState();
  if (!isRecord(raw)) return rpg;
  rpg.worldLabel = typeof raw.worldLabel === 'string' ? raw.worldLabel.trim() : '';
  rpg.sources = normalizeSources(raw.sources);
  for (const kind of ['stats', 'resources']) {
    rpg.sources[kind] = normalizeSources(raw.sources?.[kind]);
    rpg.lockedFields[kind] = names(raw.lockedFields?.[kind]);
    if (!isRecord(raw[kind])) continue;
    for (const [key, value] of Object.entries(raw[kind])) {
      const name = safeName(key);
      if (name && isRpgScalar(value)) rpg[kind][name] = value;
    }
  }
  for (const kind of Object.keys(RPG_FIELDS)) {
    if (!Array.isArray(raw[kind])) continue;
    for (const item of raw[kind]) {
      if (!isRecord(item)) continue;
      const row = rpgRow(kind, item, null, item.lastChangedTurn, true);
      if (kind === 'inventory' && row?.lastChangedTurn != null && !row.sources) {
        const end = row.lastChangedTurn;
        const range = [batchStarts.get(end) ?? end, end];
        row.sources = Object.fromEntries(Object.keys(row).map(key => [key, range]));
      }
      if (row) rpg[kind].push(row);
      if (kind === 'companions' && rpg.companions.length >= 12) break;
    }
  }
  rpg.initialized = raw.initialized ?? Boolean(rpg.worldLabel || Object.keys(rpg.stats).length || Object.keys(rpg.resources).length
    || rpg.inventory.length || rpg.quests.length || rpg.companions.length);
  return rpg;
}

export function applyRpgPatch(ledger, patch, turn = null, startTurn = turn) {
  if (!isRecord(patch)) return;
  const rpg = ledger.rpg;
  rpg.initialized = true;
  const range = Number.isInteger(turn) && turn >= 0 ? [startTurn ?? turn, turn] : null;
  if (typeof patch.worldLabel === 'string' && patch.worldLabel.trim() && patch.worldLabel.trim() !== rpg.worldLabel) {
    rpg.worldLabel = patch.worldLabel.trim();
    if (range) rpg.sources.worldLabel = range;
  }
  for (const kind of ['stats', 'resources']) {
    if (!isRecord(patch[kind])) continue;
    for (const [k, v] of Object.entries(patch[kind])) {
      const key = safeName(k);
      if (!key || rpg.lockedFields?.[kind]?.includes(key)) continue;
      if (v === null || v === '') {
        delete rpg[kind][key];
        delete rpg.sources[kind][key];
      } else if (isRpgScalar(v) && rpg[kind][key] !== v) {
        rpg[kind][key] = v;
        if (range) rpg.sources[kind][key] = range;
      }
    }
  }
  for (const [kind, changes] of [['inventory', patch.inventoryChanges], ['quests', patch.questChanges], ['companions', patch.companionChanges]]) {
    if (!Array.isArray(changes)) continue;
    const rows = rpg[kind] ||= [];
    for (let raw of changes) {
      if (!isRecord(raw)) continue;
      const name = safeName(kind === 'quests' ? raw.title || raw.name : raw.name);
      if (!name) continue;
      if (kind === 'inventory') {
        if (['add', 'sub', 'consume'].includes(raw.op)) {
          const qty = quantity(raw.qty);
          if (!(qty > 0)) continue;
          raw = { ...raw, op: 'delta', qty: raw.op === 'add' ? qty : -qty };
        }
        if (!['set', 'delta', 'remove'].includes(raw.op)) continue;
        if (['owner', 'quality'].some(k => raw[k] != null && raw[k] !== '' && !safeName(raw[k]))) continue;
      }
      const key = kind === 'inventory' ? inventoryKey(raw) : name;
      const idx = rows.findIndex(x => (kind === 'inventory' ? inventoryKey(x) : x.name || x.title) === key);
      const prev = rows[idx];
      if (prev?.locked) continue;
      if (raw.op === 'remove' || (kind !== 'inventory' && raw.status === 'remove')) {
        if (prev) rows.splice(idx, 1);
        continue;
      }
      if (kind === 'companions' && !prev && rows.length >= 12) continue;
      const row = rpgRow(kind, raw, prev, turn, false);
      if (!row) continue;
      if (range) {
        // Partial patches must not make an inherited private field public again.
        row.sources = { ...prev?.sources };
        for (const field of Object.keys(row)) {
          if (field === 'sources' || field === 'lastChangedTurn' || row[field] === prev?.[field]) continue;
          row.sources[field] = field === 'qty' && raw.op === 'delta' && prev?.sources?.qty
            ? [prev.sources.qty[0], turn] : range;
        }
      }
      if (kind === 'inventory' && raw.qty !== undefined && row.qty === 0) {
        if (prev) rows.splice(idx, 1);
      } else if (prev) rows[idx] = row;
      else rows.push(row);
    }
  }
}

function quoteText(text) {
  return text.replace(/(?<!\d)\.|\.(?!\d)|[\s，。！？、；：,!?;:「」『』“”‘’"'（）()…—]/g, '');
}

function containsQuote(text, words) {
  // A valid excerpt may start or end next to an amount, but never inside one.
  const numbers = /[+−-]?\p{Nd}+(?:[.．:/／]\p{Nd}+)*(?:[eE][+−-]?\p{Nd}+)?[%％‰]?/gu;
  let number = numbers.exec(text);
  for (let i = text.indexOf(words); i >= 0; i = text.indexOf(words, i + 1)) {
    while (number && numbers.lastIndex <= i) number = numbers.exec(text);
    if (number && number.index < i) continue;
    const end = i + words.length;
    while (number && numbers.lastIndex <= end) number = numbers.exec(text);
    if (!number || number.index >= end) return true;
  }
  return false;
}

export function quoteEvidence({ turn, body = '', speaker = '' }) {
  const lines = [];
  const close = { '“': '”', '「': '」', '『': '』', '‘': '’', '"': '"' };
  for (const m of body.matchAll(/([\p{L}\p{N}·_]{1,32}?)\s*(?:(?:说道|问道|答道|回答|说|道|问|答|喊)\s*[:：]?|[:：])\s*([“「『‘"])/gu)) {
    const start = m.index + m[0].length;
    const end = body.indexOf(close[m[2]], start);
    if (end >= 0) lines.push({ speaker: m[1], text: quoteText(body.slice(start, end)) });
  }
  for (const m of body.matchAll(/(?:“([^”]*)”|「([^」]*)」|『([^』]*)』|‘([^’]*)’|"([^"]*)")\s*([\p{L}\p{N}·_]{1,32}?)\s*(?:说道|问道|答道|回答|说|道|问|答|喊)(?=\s*(?:[。，！？、；,.!?;]|$))/gu)) {
    lines.push({ speaker: m[6], text: quoteText(m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5]) });
  }
  if (!lines.length) {
    for (const m of body.matchAll(/(?:^|\n)\s*([^\n:：]{1,32}?)\s*[:：]([^\n]+)/g)) {
      lines.push({ speaker: quoteText(m[1]), text: quoteText(m[2]) });
    }
  }
  const text = quoteText(body);
  if (!lines.length) lines.push({ speaker: quoteText(speaker), text });
  return { turn, text, lines };
}

export function verifiedQuotes(quotes, evidence, start, end) {
  return (Array.isArray(quotes) ? quotes : [])
    .map(q => typeof q === 'string' ? q.trim() : '')
    .filter(q => {
      const text = quoteText(q);
      if (!text) return false;
      const parts = q.match(/^([^:：]{1,32})[:：](.+)$/s);
      const speaker = parts && quoteText(parts[1]);
      const words = parts && quoteText(parts[2]);
      return evidence.some(src => src.turn >= start && src.turn <= end && (parts
        ? speaker && words && src.lines.some(line => line.speaker === speaker && containsQuote(line.text, words))
        : containsQuote(src.text, text)));
    }).slice(0, 3);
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
  sliceText = null,
  sourceTurns = null,
}) {
  if (!Number.isInteger(endTurn) || endTurn < 0) {
    throw new Error(`Invalid endTurn: ${endTurn}`);
  }

  const prevWatermark = ledger.lastExtractedTurn;
  const isHistoricalRepair = Boolean(isMidRangeRepair);
  const snapshot = {
    storyClock: cloneJson(ledger.storyClock ?? null),
    scene: cloneJson(ledger.scene),
    aliases: cloneJson(ledger.aliases),
    dossiers: cloneJson(ledger.dossiers),
    authority: cloneJson(ledger.authority || []),
    rpg: cloneJson(ledger.rpg),
  };

  const delta = extraction?.storyTimeDelta;
  if (!isHistoricalRepair && endTurn > prevWatermark && isStoryDelta(delta)) {
    ledger.storyClock = normalizeClock({ dayIndex: (ledger.storyClock?.dayIndex ?? 0) + STORY_DAYS[delta],
      lastDelta: delta, updatedAtTurn: endTurn });
  }

  if (!isHistoricalRepair && Array.isArray(extraction?.aliases)) {
    for (const pair of extraction.aliases) {
      if (pair?.alias && pair?.canonical) {
        registerAlias(ledger, pair.alias, pair.canonical, { protectedNames });
      }
    }
  }

  if (!isHistoricalRepair && Array.isArray(extraction?.authority)) {
    for (const change of extraction.authority) {
      if (!isRecord(change)) continue;
      const row = ledger.authority?.find(e => change.id ? e.id === change.id : e.key === safeName(change.key));
      if (!row || row.locked || (change.key && safeName(change.key) !== row.key)) continue;
      const next = authorityEntry({ ...row, manualValue: row.manualValue ?? row.value, value: change.value,
        sourceStartTurn: startTurn, sourceTurn: endTurn, updatedAt: Date.now() });
      if (next && row.value !== next.value) Object.assign(row, next);
    }
  }

  const range = [startTurn ?? endTurn, endTurn];
  if (!isHistoricalRepair && extraction?.scene && typeof extraction.scene === 'object') {
    const sc = extraction.scene;
    const sources = ledger.scene.sources ||= {};
    const setField = (key, value) => {
      if (JSON.stringify(ledger.scene[key]) === JSON.stringify(value)) return;
      ledger.scene[key] = value;
      sources[key] = range;
    };
    if (typeof sc.timeAndPlace === 'string' && sc.timeAndPlace.trim()) {
      setField('timeAndPlace', sc.timeAndPlace.trim());
    }
    if (typeof sc.atmosphere === 'string') {
      setField('atmosphere', sc.atmosphere.trim());
    }
    if (Array.isArray(sc.presentRoster)) {
      setField('presentRoster', sc.presentRoster
        .map((p) => ({
          name: resolveCanonicalName(ledger.aliases, p?.name),
          attire: String(p?.attire ?? '').trim(),
          status: String(p?.status ?? '').trim(),
        }))
        .filter((p) => p.name));
    }
    if (Array.isArray(sc.immediateHooks)) {
      setField('immediateHooks', sc.immediateHooks
        .map((h) => String(h ?? '').trim())
        .filter(Boolean)
        .slice(0, 6));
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
      const summary = (allowSummaryUpdate && incomingSummary) ? incomingSummary : prev.summary;
      const sources = hadPrev ? { ...dossierSources(prev) } : { name: range };
      if (nextCore !== prev.core) sources.core = range;
      if (summary !== prev.summary) sources.summary = range;
      for (const tag of prev.tags || []) if (!mergedTags.includes(tag)) delete sources[`tag:${tag}`];
      for (const tag of mergedTags) if (!prev.tags?.includes(tag)) sources[`tag:${tag}`] = range;
      ledger.dossiers[name] = {
        name,
        core: nextCore,
        summary,
        sources,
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
    const prose = sourceTurns ? sourceTurns.map(src => src.body).join('\n') : sliceText;
    const resolvedSet = new Set(extraction.resolvedHooks.map((x) => cleanName(x)).filter(Boolean));
    for (const ep of ledger.episodes) {
      // Never allow mid-range historical repairs to resolve hooks from future episodes, nor override pinned/userLocked hooks
      if ((ep.endTurn ?? ep.startTurn) > endTurn) continue;
      if (isMemoryProtected(ep)) continue;
      if (ep.hook && !ep.hookResolved && ep.hookStatus !== 'abandoned' && (resolvedSet.has(ep.id) || resolvedSet.has(ep.hook))) {
        if (!isHookResolutionGrounded(ep, prose, ledger.aliases)) continue;
        ep.hookResolved = true;
        ep.hookResolvedAtTurn = endTurn;
        if (ep.dormant) delete ep.dormant;
        if (ep.dormantAtTurn !== undefined) delete ep.dormantAtTurn;
        if (ep.dormantBy) delete ep.dormantBy;
      }
    }
  }

  const createdEpisodes = [];
  let evidence;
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
      let quotes = [];
      if (rawEp.quotes?.length && (sourceTurns || (epStart === startTurn && epEnd === endTurn))) {
        evidence ??= (sourceTurns || [{ turn: startTurn, body: sliceText || '' }]).map(quoteEvidence);
        quotes = verifiedQuotes(rawEp.quotes, evidence, epStart, epEnd);
      }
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
        pinned: false,
        causedBy: Array.isArray(rawEp.causedBy) ? rawEp.causedBy.filter((id) => typeof id === 'string') : [],
      };
      if (ep.hook) {
        const trigger = normalizeTrigger(rawEp.trigger);
        if (trigger) ep.trigger = trigger;
        const clock = ledger.storyClock;
        if (!isHistoricalRepair && clock && clock.lastDelta !== 'unknown' && clock.updatedAtTurn === endTurn) ep.storyDay = clock.dayIndex;
      }
      ledger.episodes.push(ep);
      createdEpisodes.push(ep);
    }
  }

  if (!isHistoricalRepair && ledger.mode === 'rpg' && isRecord(extraction?.rpgPatch)) {
    applyRpgPatch(ledger, extraction.rpgPatch, endTurn, startTurn);
  }

  if (!isHistoricalRepair && createdEpisodes.length > 0) {
    // If normal forward extraction catches up across a floor previously scanned via non-contiguous range repair,
    // replace only unprotected repair episodes inside [startTurn..endTurn].
    const newlyCreatedIds = new Set(createdEpisodes.map((e) => e.id));
    ledger.episodes = ledger.episodes.filter((ep) => (
      newlyCreatedIds.has(ep.id)
      || isMemoryProtected(ep)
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
          storyClock: cloneJson(ledger.storyClock ?? null),
          scene: cloneJson(ledger.scene),
          aliases: cloneJson(ledger.aliases),
          dossiers: cloneJson(ledger.dossiers),
          authority: cloneJson(ledger.authority || []),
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
 * Reverses a single background consolidation run by runId, restoring every modified fact/episode
 * back to its exact pre-consolidation state. Returns `{ undone, restoredCount }`.
 */
export function undoConsolidationRun(ledger, runId, retainedIds = null) {
  if (!ledger || !runId || !Array.isArray(ledger.consolidationLog)) {
    return { undone: false, restoredCount: 0 };
  }
  const idx = ledger.consolidationLog.findIndex((r) => r && r.runId === runId);
  if (idx < 0) return { undone: false, restoredCount: 0 };
  const run = ledger.consolidationLog[idx];
  const factById = new Map((ledger.facts || []).map((f) => [f.id, f]));
  const epById = new Map((ledger.episodes || []).map((e) => [e.id, e]));
  let restoredCount = 0;

  const ops = Array.isArray(run.ops) ? run.ops : [];
  for (const op of [...ops].reverse()) {
    if (!op || !op.targetId) continue;
    if (op.kind === 'reappraise') {
      const f = factById.get(op.targetId);
      if (!f || f.predicate !== '心结' || f.epistemic !== 'belief' || !f.sourceEpisodeId || f.validFromTurn !== run.atTurn
        || f.validUntilTurn !== null || isMemoryProtected(f)) continue;
      const prev = factById.get(f.evolvedFrom);
      if (prev?.supersededBy === f.id) {
        prev.validUntilTurn = null;
        prev.supersededBy = null;
      }
      ledger.facts.splice(ledger.facts.indexOf(f), 1);
      factById.delete(f.id);
      restoredCount++;
    } else if (op.kind === 'retire_duplicate' || op.kind === 'supersede') {
      const f = factById.get(op.targetId);
      if (f && f.retiredBy === runId && f.validUntilTurn !== null) {
        if (f.supersededBy && retainedIds?.has(f.supersededBy)) continue;
        f.validUntilTurn = op.prev?.validUntilTurn ?? null;
        f.supersededBy = op.prev?.supersededBy ?? null;
        delete f.retiredBy;
        restoredCount++;
      }
    } else if (op.kind === 'resolve_hook') {
      const ep = epById.get(op.targetId);
      if (ep && ep.resolvedBy === runId && ep.hookResolved === true) {
        ep.hookResolved = Boolean(op.prev?.hookResolved);
        ep.hookResolvedAtTurn = op.prev?.hookResolvedAtTurn ?? null;
        if (op.prev?.hookStatus) ep.hookStatus = op.prev.hookStatus;
        else delete ep.hookStatus;
        if (op.prev?.dormant) ep.dormant = true;
        if (Number.isInteger(op.prev?.dormantAtTurn)) ep.dormantAtTurn = op.prev.dormantAtTurn;
        if (op.prev?.dormantBy) ep.dormantBy = op.prev.dormantBy;
        delete ep.resolvedBy;
        restoredCount++;
      }
    } else if (op.kind === 'mark_dormant') {
      const ep = epById.get(op.targetId);
      if (ep && ep.dormantBy === runId && ep.dormant === true) {
        if (op.prev?.dormant) ep.dormant = true;
        else delete ep.dormant;
        if (Number.isInteger(op.prev?.dormantAtTurn)) ep.dormantAtTurn = op.prev.dormantAtTurn;
        else delete ep.dormantAtTurn;
        delete ep.dormantBy;
        restoredCount++;
      }
    }
  }

  ledger.consolidationLog.splice(idx, 1);
  if (restoredCount > 0 && ledger.indexMeta) {
    ledger.indexMeta.dirty = true;
  }
  return { undone: true, restoredCount };
}

function restoreRpgLocks(rpg, current) {
  for (const kind of ['stats', 'resources']) {
    const keys = current.lockedFields[kind];
    rpg.lockedFields[kind] = keys;
    for (const key of keys) {
      rpg[kind][key] = current[kind][key];
      const source = current.sources[kind][key];
      if (source) rpg.sources[kind][key] = source;
      else delete rpg.sources[kind][key];
      rpg.initialized = true;
    }
  }
  for (const kind of Object.keys(RPG_FIELDS)) {
    const keyOf = kind === 'inventory' ? inventoryKey : row => row.name || row.title;
    const locked = new Map(current[kind].filter(row => row.locked).map(row => [keyOf(row), row]));
    const rows = rpg[kind];
    for (const [i, row] of rows.entries()) {
      const key = keyOf(row);
      if (locked.has(key)) {
        rows[i] = locked.get(key);
        locked.delete(key);
      } else delete row.locked;
    }
    if (kind === 'companions') {
      for (let i = rows.length - 1; i >= 0 && rows.length + locked.size > 12; i--) {
        if (!rows[i].locked) rows.splice(i, 1);
      }
    }
    rows.push(...locked.values());
    if (rows.length) rpg.initialized = true;
  }
}

function needsMainRollback(ledger, turn, preservePinned) {
  return ledger.lastExtractedTurn > turn || ledger.undoLog.some(frame => frame.endTurn > turn)
    || ledger.episodes.some(ep => ep.trigger?.firedAtTurn > turn
      || (ep.hookResolved && ep.hookResolvedAtTurn > turn && !(preservePinned && ep.userLocked))
      || (ep.endTurn > turn && (!preservePinned || !isMemoryProtected(ep))))
    || ledger.facts.some(f => f.validFromTurn > turn && (!preservePinned || !isMemoryProtected(f)))
    || ledger.chapters?.some(ch => ch.endTurn > turn) || ledger.consolidationLog?.some(r => r.atTurn > turn);
}

export function needsLedgerRollback(ledger, turn, preservePinned = false, { ignoreParallel = false } = {}) {
  return needsMainRollback(ledger, turn, preservePinned)
    || (!ignoreParallel && Boolean(ledger.parallelRecords?.some(row => (row.sourceEndTurn ?? row.endTurn) > turn)));
}

/**
 * Rolls ledger back to targetTurn (0-based floor index; -1 clears back to initial state).
 * Used automatically when messages are deleted or swiped above lastExtractedTurn.
 * Pass `{ preservePinned: true }` during rescan tail-replay to keep pinned and user-locked entries.
 */
export function rollbackLedgerToTurn(ledger, targetTurn, { preservePinned = false, preserveParallel = false } = {}) {
  const shouldKeepEp = (ep, cut) => ep.endTurn <= cut || (preservePinned && isMemoryProtected(ep));
  const shouldKeepFact = (fact, cut) => fact.validFromTurn <= cut || (preservePinned && isMemoryProtected(fact));

  if (!needsMainRollback(ledger, targetTurn, preservePinned)) {
    if (preserveParallel) {
      return { rolledBack: false, parallelOnly: false, removedEpisodeIds: [], removedFactIds: [], reopenedFactIds: [] };
    }
    // Manual parallel backfill may extend beyond the main archive watermark.
    const rolledBack = removeParallelRecords(ledger, row => (row.sourceEndTurn ?? row.endTurn) > targetTurn);
    return { rolledBack, parallelOnly: rolledBack, removedEpisodeIds: [], removedFactIds: [], reopenedFactIds: [] };
  }

  const currentRpg = ledger.rpg;
  const currentAuthority = ledger.authority;
  let newLastTurn = Math.min(ledger.lastExtractedTurn, targetTurn);
  let restoredSnapshot = null;
  while (ledger.undoLog.length && ledger.undoLog.at(-1).endTurn > targetTurn) {
    const frame = ledger.undoLog.pop();
    restoredSnapshot = frame.snapshot;
    newLastTurn = frame.prevLastExtractedTurn;
  }
  const missingCheckpoint = ledger.lastExtractedTurn > targetTurn && (
    !restoredSnapshot || newLastTurn > targetTurn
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
    ledger.storyClock = cloneJson(restoredSnapshot.storyClock ?? null);
    ledger.aliases = cloneJson(restoredSnapshot.aliases);
    ledger.dossiers = cloneJson(restoredSnapshot.dossiers);
    ledger.authority = cloneJson(restoredSnapshot.authority || []);
    ledger.rpg = cloneJson(restoredSnapshot.rpg);
  } else if (targetTurn < 0) {
    filterByCut(-1);
    ledger.scene = createEmptySceneState();
    ledger.storyClock = null;
    ledger.aliases = {};
    ledger.dossiers = {};
    ledger.authority = [];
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
      ledger.storyClock = cloneJson(nearestSparse.snapshot.storyClock ?? null);
      ledger.aliases = cloneJson(nearestSparse.snapshot.aliases);
      ledger.dossiers = cloneJson(nearestSparse.snapshot.dossiers);
      ledger.authority = cloneJson(nearestSparse.snapshot.authority || []);
      ledger.rpg = cloneJson(nearestSparse.snapshot.rpg);
      ledger.undoLog = [];
    } else {
      // Even if no checkpoint exists, preserve all valid historical episodes & facts <= targetTurn!
      filterByCut(targetTurn);
      if (missingCheckpoint) {
        ledger.scene = createEmptySceneState();
        ledger.storyClock = null;
        ledger.aliases = {};
        ledger.authority = [];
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

  if (ledger.rpg !== currentRpg) {
    restoreRpgLocks(ledger.rpg, currentRpg);
    ledger.authority = currentAuthority.flatMap(row => {
      const past = ledger.authority.find(e => e.id === row.id);
      if (past) return [{ ...past, manualValue: row.manualValue }];
      return row.manualValue ? [{ ...row, value: row.manualValue, sourceTurn: null, sourceStartTurn: null }] : [];
    });
  }

  // Prune turnHashes & sparse checkpoints beyond effective cut (after all branches determine newLastTurn)
  const effectiveCut = newLastTurn;
  if (!preserveParallel) {
    removeParallelRecords(ledger, row => (row.sourceEndTurn ?? row.endTurn) > effectiveCut);
  }
  if (Array.isArray(ledger.sparseCheckpoints)) {
    ledger.sparseCheckpoints = ledger.sparseCheckpoints.filter((cp) => cp && Number.isInteger(cp.endTurn) && cp.endTurn <= effectiveCut);
  }
  if (ledger.turnHashes && typeof ledger.turnHashes === 'object') {
    for (const k of Object.keys(ledger.turnHashes)) {
      const t = Number(k);
      if (Number.isInteger(t) && t > effectiveCut) delete ledger.turnHashes[k];
    }
  }

  const retainedIds = preservePinned
    ? new Set(ledger.facts.filter(f => f.validFromTurn > effectiveCut && isMemoryProtected(f)).map(f => f.id))
    : null;
  // Restore consolidation ownership before generic timeline repair clears it.
  for (let i = (ledger.consolidationLog?.length ?? 0) - 1; i >= 0; i--) {
    const run = ledger.consolidationLog[i];
    if (run.atTurn > effectiveCut) undoConsolidationRun(ledger, run.runId, retainedIds);
  }
  // Reopen hooks resolved or marked dormant in rolled-back future batches (even if consolidationLog aged out)
  for (const ep of ledger.episodes) {
    // Deliveries belong to the message branch, not the extraction checkpoint.
    while (ep.trigger?.firedAtTurn > targetTurn) {
      const previous = ep.previousTriggerTurns?.pop();
      if (previous == null) delete ep.trigger.firedAtTurn;
      else ep.trigger.firedAtTurn = previous;
      if (!ep.previousTriggerTurns?.length) delete ep.previousTriggerTurns;
    }
    if (ep.hookResolved && !(preservePinned && ep.userLocked)
      && Number.isInteger(ep.hookResolvedAtTurn) && ep.hookResolvedAtTurn > effectiveCut) {
      ep.hookResolved = false;
      ep.hookResolvedAtTurn = null;
      delete ep.resolvedBy;
    }
    if (ep.dormant && Number.isInteger(ep.dormantAtTurn) && ep.dormantAtTurn > effectiveCut) {
      delete ep.dormant;
      delete ep.dormantAtTurn;
      delete ep.dormantBy;
    }
  }

  const reopenedFactIds = [];
  for (const fact of ledger.facts) {
    if (fact.validUntilTurn !== null && fact.validUntilTurn > effectiveCut) {
      if (fact.supersededBy && retainedIds?.has(fact.supersededBy)) continue;
      fact.validUntilTurn = null;
      fact.supersededBy = null;
      delete fact.retiredBy;
      reopenedFactIds.push(fact.id);
    }
  }

  // Prune chapters past effectiveCut so rolled-back future branches cannot survive in L3 summaries
  if (Array.isArray(ledger.chapters)) {
    ledger.chapters = ledger.chapters.filter((ch) => ch && Number.isInteger(ch.endTurn) && ch.endTurn <= effectiveCut);
  }
  if (ledger.chapterBuild && typeof ledger.chapterBuild === 'object') {
    ledger.chapterBuild.scannedThrough = Math.min(
      Number.isInteger(ledger.chapterBuild.scannedThrough) ? ledger.chapterBuild.scannedThrough : -1,
      effectiveCut,
    );
    ledger.chapterBuild.dirtyFrom = null;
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

// The privacy prompt and the scanner must agree on overlaps and the actual checkpoint replay range.
export function planRescan(ledger, start, end, maxTurn) {
  end = Math.min(maxTurn, end);
  if (end < start) throw new Error('所选楼层区间已超出当前聊天长度');
  let expanded;
  do {
    expanded = false;
    for (const ep of ledger.episodes) {
      if (isMemoryProtected(ep) || ep.startTurn > end || ep.endTurn < start) continue;
      const lo = Math.max(0, ep.startTurn), hi = Math.min(maxTurn, ep.endTurn);
      if (lo < start) { start = lo; expanded = true; }
      if (hi > end) { end = hi; expanded = true; }
    }
  } while (expanded);
  const tail = end >= ledger.lastExtractedTurn && start <= ledger.lastExtractedTurn + 1;
  const workingLedger = tail ? cloneJson(ledger) : null;
  if (tail) {
    rollbackLedgerToTurn(workingLedger, start - 1, { preservePinned: true });
    start = Math.max(0, workingLedger.lastExtractedTurn + 1);
  }
  return { start, end, workingLedger };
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
