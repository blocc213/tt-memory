// Canonical dual-mode memory state, bi-temporal fact updates, RPG patcher & exact floor rollback.

export const GENERIC_ALIAS_BLOCKLIST = new Set([
  '我', '你', '他', '她', '它', '我们', '你们', '他们', '她们',
  '主角', '玩家', '用户', '对方', '那人', '少女', '少年', '男人', '女人',
  '先生', '小姐', '夫人', '老婆', '老公', '妻子', '丈夫', '大人', '主人',
  '师兄', '师姐', '师弟', '师妹', '师尊', '师父', '前辈', '老板', '医生',
]);

export const DEFAULT_GLOBAL_SETTINGS = Object.freeze({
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
  tokenBudget: {
    scene: 360,
    rpg: 460,
    relations: 560,
    episodes: 1300,
  },
  logisticsApi: {
    source: 'custom', // 'custom' | 'st_current'
    format: 'openai', // 'openai' | 'gemini' | 'claude'
    useTtProxy: true,
    baseUrl: '',
    apiKey: '',
    model: '',
    temperature: 0.2,
    maxTokens: 2800,
  },
  embeddingApi: {
    enabled: false,
    format: 'openai', // 'openai' | 'gemini'
    useTtProxy: true,
    baseUrl: '',
    apiKey: '',
    model: '',
    dims: 0,
  },
});

export function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function mergeGlobalSettings(saved = {}) {
  const base = cloneJson(DEFAULT_GLOBAL_SETTINGS);
  if (!saved || typeof saved !== 'object') return base;
  return {
    ...base,
    ...saved,
    tokenBudget: { ...base.tokenBudget, ...(saved.tokenBudget || {}) },
    logisticsApi: { ...base.logisticsApi, ...(saved.logisticsApi || {}) },
    embeddingApi: { ...base.embeddingApi, ...(saved.embeddingApi || {}) },
  };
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
    undoLog: [], // [{ endTurn, prevLastExtractedTurn, snapshot }]
    indexMeta: {
      namespace: '',
      dim: 1,
      profileHash: 'lexical',
      dirty: true,
      nodeMap: {}, // { logicalKey: nodeId }
    },
  };
}

export function normalizeLedger(raw, fallbackMode = 'story') {
  const base = createEmptyLedger(fallbackMode);
  if (!raw || typeof raw !== 'object') return base;
  return {
    ...base,
    ...raw,
    mode: raw.mode === 'rpg' ? 'rpg' : (raw.mode === 'story' ? 'story' : base.mode),
    scene: { ...base.scene, ...(raw.scene || {}) },
    aliases: { ...(raw.aliases || {}) },
    dossiers: { ...(raw.dossiers || {}) },
    facts: Array.isArray(raw.facts) ? raw.facts : [],
    episodes: Array.isArray(raw.episodes) ? raw.episodes : [],
    rpg: { ...base.rpg, ...(raw.rpg || {}) },
    undoLog: Array.isArray(raw.undoLog) ? raw.undoLog : [],
    indexMeta: { ...base.indexMeta, ...(raw.indexMeta || {}) },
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
  while (aliases && aliases[current] && !visited.has(current)) {
    visited.add(current);
    current = cleanName(aliases[current]);
  }
  return current || cleaned;
}

export function registerAlias(ledger, fromAlias, toCanonical) {
  const from = cleanName(fromAlias);
  const to = resolveCanonicalName(ledger.aliases, toCanonical);
  if (!from || !to || from === to) return false;
  if (GENERIC_ALIAS_BLOCKLIST.has(from) || from.length < 2) return false;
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

export function normalizePredicate(predicate, target = null) {
  const p = cleanName(predicate).replace(/^当前/, '');
  if (!p) return target ? `对${target}的态度` : '状态';
  return p;
}

/**
 * Bi-temporal fact & relation update:
 * Never overwrites past values in-place. Marks superseded active fact with validUntilTurn = turn
 * and appends the new active fact starting at validFromTurn = turn.
 */
export function applyFactUpdate(ledger, rawFact, turn) {
  const subject = resolveCanonicalName(ledger.aliases, rawFact.subject);
  const target = rawFact.target ? resolveCanonicalName(ledger.aliases, rawFact.target) : null;
  const isRelation = Boolean(rawFact.isRelation || target);
  const predicate = normalizePredicate(rawFact.predicate, target);
  const object = String(rawFact.object ?? '').trim();
  const trend = rawFact.trend ? cleanName(rawFact.trend) : null;

  if (!subject || !predicate || (!object && !rawFact.retract)) return null;

  const activeIdx = ledger.facts.findIndex((f) => (
    f.validUntilTurn === null
    && resolveCanonicalName(ledger.aliases, f.subject) === subject
    && f.predicate === predicate
    && (f.target ? resolveCanonicalName(ledger.aliases, f.target) : null) === target
  ));

  if (rawFact.retract) {
    if (activeIdx >= 0) {
      ledger.facts[activeIdx].validUntilTurn = turn;
      ledger.indexMeta.dirty = true;
      return ledger.facts[activeIdx];
    }
    return null;
  }

  if (activeIdx >= 0) {
    const existing = ledger.facts[activeIdx];
    if (existing.object === object && (existing.trend || null) === trend) {
      return existing;
    }
  }

  const newId = allocId(ledger, 'fact');
  let previousId = null;
  if (activeIdx >= 0) {
    ledger.facts[activeIdx].validUntilTurn = turn;
    ledger.facts[activeIdx].supersededBy = newId;
    previousId = ledger.facts[activeIdx].id;
  }

  const created = {
    id: newId,
    subject,
    predicate,
    object,
    isRelation,
    target,
    trend,
    validFromTurn: turn,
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
  if (patch.stats && typeof patch.stats === 'object') {
    for (const [k, v] of Object.entries(patch.stats)) {
      const key = cleanName(k);
      if (!key) continue;
      if (v === null || v === '') delete rpg.stats[key];
      else rpg.stats[key] = v;
    }
  }
  if (patch.resources && typeof patch.resources === 'object') {
    for (const [k, v] of Object.entries(patch.resources)) {
      const key = cleanName(k);
      if (!key) continue;
      if (v === null || v === '') delete rpg.resources[key];
      else rpg.resources[key] = v;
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
export function applyExtractionBatch(ledger, extraction, { startTurn, endTurn }) {
  if (!Number.isInteger(endTurn) || endTurn < 0) {
    throw new Error(`Invalid endTurn: ${endTurn}`);
  }

  const snapshot = {
    scene: cloneJson(ledger.scene),
    aliases: cloneJson(ledger.aliases),
    dossiers: cloneJson(ledger.dossiers),
    rpg: cloneJson(ledger.rpg),
  };

  if (Array.isArray(extraction?.aliases)) {
    for (const pair of extraction.aliases) {
      if (pair?.alias && pair?.canonical) {
        registerAlias(ledger, pair.alias, pair.canonical);
      }
    }
  }

  if (extraction?.scene && typeof extraction.scene === 'object') {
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
      if (!name) continue;
      const prev = ledger.dossiers[name] || { name, summary: '', tags: [], updatedAtTurn: endTurn };
      const mergedTags = Array.from(new Set([
        ...(prev.tags || []),
        ...(Array.isArray(d.tags) ? d.tags.map(cleanName).filter(Boolean) : []),
      ])).slice(0, 12);
      ledger.dossiers[name] = {
        name,
        summary: typeof d.summary === 'string' && d.summary.trim() ? d.summary.trim() : prev.summary,
        tags: mergedTags,
        updatedAtTurn: endTurn,
      };
    }
  }

  const createdFacts = [];
  if (Array.isArray(extraction?.facts)) {
    for (const f of extraction.facts) {
      const created = applyFactUpdate(ledger, f, endTurn);
      if (created) createdFacts.push(created);
    }
  }

  if (Array.isArray(extraction?.resolvedHooks)) {
    const resolvedSet = new Set(extraction.resolvedHooks.map((x) => cleanName(x)).filter(Boolean));
    for (const ep of ledger.episodes) {
      if (ep.hook && (resolvedSet.has(ep.id) || resolvedSet.has(ep.hook))) {
        ep.hookResolved = true;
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
        title: cleanName(rawEp.title) || summary.slice(0, 18),
        summary,
        quotes,
        startTurn: epStart,
        endTurn: epEnd,
        entities,
        concepts,
        hook: String(rawEp.hook ?? '').trim(),
        hookResolved: false,
        importance,
        pinned: Boolean(rawEp.pinned),
        causedBy: Array.isArray(rawEp.causedBy) ? rawEp.causedBy.filter((id) => typeof id === 'string') : [],
      };
      ledger.episodes.push(ep);
      createdEpisodes.push(ep);
    }
  }

  if (extraction?.rpgPatch && typeof extraction.rpgPatch === 'object') {
    applyRpgPatch(ledger, extraction.rpgPatch);
  }

  ledger.undoLog.push({
    prevLastExtractedTurn: ledger.lastExtractedTurn,
    startTurn,
    endTurn,
    snapshot,
  });
  if (ledger.undoLog.length > 60) {
    ledger.undoLog.splice(0, ledger.undoLog.length - 60);
  }

  ledger.lastExtractedTurn = Math.max(ledger.lastExtractedTurn, endTurn);
  ledger.indexMeta.dirty = true;

  return { createdFacts, createdEpisodes };
}

/**
 * Rolls ledger back to targetTurn (0-based floor index; -1 clears back to initial state).
 * Used automatically when messages are deleted or swiped above lastExtractedTurn.
 */
export function rollbackLedgerToTurn(ledger, targetTurn) {
  if (targetTurn >= ledger.lastExtractedTurn) {
    return { rolledBack: false, removedEpisodeIds: [], removedFactIds: [], reopenedFactIds: [] };
  }

  const removedEpisodeIds = ledger.episodes
    .filter((ep) => ep.startTurn > targetTurn)
    .map((ep) => ep.id);
  ledger.episodes = ledger.episodes.filter((ep) => ep.startTurn <= targetTurn);
  for (const ep of ledger.episodes) {
    if (ep.endTurn > targetTurn) ep.endTurn = targetTurn;
  }

  const removedFactIds = ledger.facts
    .filter((f) => f.validFromTurn > targetTurn)
    .map((f) => f.id);
  ledger.facts = ledger.facts.filter((f) => f.validFromTurn <= targetTurn);

  const reopenedFactIds = [];
  for (const f of ledger.facts) {
    if (f.validUntilTurn !== null && f.validUntilTurn > targetTurn) {
      f.validUntilTurn = null;
      f.supersededBy = null;
      reopenedFactIds.push(f.id);
    }
  }

  // Restore scene/aliases/dossiers/rpg from the earliest undo frame whose endTurn > targetTurn
  let restoredSnapshot = null;
  let newLastTurn = Math.min(ledger.lastExtractedTurn, targetTurn);
  while (ledger.undoLog.length > 0 && ledger.undoLog[ledger.undoLog.length - 1].endTurn > targetTurn) {
    const popped = ledger.undoLog.pop();
    restoredSnapshot = popped.snapshot;
    newLastTurn = Math.min(targetTurn, popped.prevLastExtractedTurn);
  }

  if (restoredSnapshot) {
    ledger.scene = cloneJson(restoredSnapshot.scene);
    ledger.aliases = cloneJson(restoredSnapshot.aliases);
    ledger.dossiers = cloneJson(restoredSnapshot.dossiers);
    ledger.rpg = cloneJson(restoredSnapshot.rpg);
  } else if (targetTurn < 0) {
    ledger.scene = createEmptySceneState();
    ledger.aliases = {};
    ledger.dossiers = {};
    ledger.rpg = createEmptyRpgState();
    newLastTurn = -1;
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
