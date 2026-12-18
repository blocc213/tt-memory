// Managed floor auto-hide: marks auto-hidden floors with `tt_memory_hidden: true`
// and strictly avoids touching user-manually-hidden (`is_system: true` without our flag) floors,
// unless explicitly adopted during a user-initiated legacy backfill.

import { dossierSources, isMemoryProtected, resolveCanonicalName } from './state.js';

export const OWNED_HIDE_FLAG = 'tt_memory_hidden';
export const ADOPTED_HIDE_FLAG = 'tt_memory_adopted';
export const USER_VISIBLE_FLAG = 'tt_memory_user_visible';

// The host serializes live messages, but readers must not see uncommitted ownership.
const pendingAdoptions = new WeakSet();

function isToolOrNarrator(message) {
  if (message.role === 'tool' || message.tool_call_id) return true;
  const extraType = message.extra?.type;
  if (extraType === 'narrator' || extraType === 'system') return true;
  return false;
}

export function isSystemArtifactMessage(message) {
  return !message || typeof message !== 'object' || message.role === 'system' || isToolOrNarrator(message);
}

export function isUserManuallyHidden(message) {
  if (!message || typeof message !== 'object') return false;
  if (pendingAdoptions.has(message)) return true;
  // Legacy L2 may reference hidden system-role messages even though they cannot be extracted.
  if (message.role !== 'system' && isToolOrNarrator(message)) return false;
  return message.is_system === true && message[OWNED_HIDE_FLAG] !== true;
}

export function isEligibleForMemory(message, { includeHidden = false } = {}) {
  if (!message || typeof message.mes !== 'string') return false;
  if (isSystemArtifactMessage(message)) return false;
  if (!includeHidden && isUserManuallyHidden(message)) return false;
  return message.mes.trim().length > 0;
}

export function isAdoptableHidden(message) {
  return isUserManuallyHidden(message) && isEligibleForMemory(message, { includeHidden: true });
}

export async function persistHideChanges(mutate, save) {
  const changes = new Map();
  const applied = new Map();
  let persisted = false;
  const beforeChange = (msg, ...keys) => {
    if (pendingAdoptions.has(msg)) throw new Error('隐藏楼层正在接管中');
    changes.set(msg, keys.map(key => [key, Object.getOwnPropertyDescriptor(msg, key)]));
    if (isUserManuallyHidden(msg)) pendingAdoptions.add(msg);
  };
  const applySnapshot = (snapshot) => {
    for (const [msg, fields] of snapshot) {
      for (const [key, descriptor] of fields) {
        if (descriptor) Object.defineProperty(msg, key, descriptor);
        else delete msg[key];
      }
    }
  };
  const restore = () => applySnapshot(changes);
  const reapply = () => applySnapshot(applied);
  const markPersisted = (flag = true) => { persisted = Boolean(flag); };
  try {
    const result = mutate(beforeChange);
    for (const [msg, fields] of changes) {
      applied.set(msg, fields.map(([key]) => [key, Object.getOwnPropertyDescriptor(msg, key)]));
    }
    if (changes.size) await save(restore, { reapply, markPersisted });
    return result;
  } catch (err) {
    if (!persisted) restore();
    throw err;
  } finally {
    for (const msg of changes.keys()) pendingAdoptions.delete(msg);
  }
}

/**
 * Adopts dialogue floors previously hidden by legacy plugins (e.g. LittleWhiteBox `xb_summary_hidden`)
 * into `tt_memory_hidden: true` when the user explicitly backfills with `includeHidden: true`.
 */
export function adoptHiddenFloorsInRange(chat, startTurn, endTurn, beforeChange = null, invalidatedTurns = null) {
  if (!Array.isArray(chat) || chat.length === 0) return 0;
  const lo = Math.max(0, startTurn);
  const hi = Math.min(chat.length - 1, endTurn);
  let adopted = 0;
  for (let i = lo; i <= hi; i++) {
    const msg = chat[i];
    if (!invalidatedTurns?.[i] && isAdoptableHidden(msg) && !pendingAdoptions.has(msg)) {
      beforeChange?.(msg, OWNED_HIDE_FLAG, ADOPTED_HIDE_FLAG);
      msg[OWNED_HIDE_FLAG] = true;
      msg[ADOPTED_HIDE_FLAG] = true;
      adopted++;
    }
  }
  return adopted;
}

/**
 * Returns true if `chat` is a real non-empty array and any floor in `[startTurn..endTurn]` is
 * out of bounds or unloaded (`null` / `undefined`), so privacy-sensitive paths never treat unknown floors as visible.
 */
export function hasUnloadedFloorInRange(chat, startTurn, endTurn = startTurn) {
  if (!Array.isArray(chat) || chat.length === 0) return false;
  const lo = Number.isInteger(startTurn) ? startTurn : 0;
  const hi = Number.isInteger(endTurn) ? endTurn : lo;
  if (lo < 0 || hi >= chat.length) return true;
  for (let i = lo; i <= hi; i++) {
    if (!chat[i]) return true;
  }
  return false;
}

export function isEpisodeManuallyHidden(ep, chat) {
  return Boolean(ep && hasManualHideInRange(chat, ep.startTurn ?? 0, ep.endTurn ?? ep.startTurn ?? 0));
}

export function hasManualHideInRange(chat, startTurn, endTurn = startTurn) {
  if (!Array.isArray(chat)) return false;
  const lo = Math.max(0, startTurn);
  const hi = Math.min(chat.length - 1, endTurn);
  for (let i = lo; i <= hi; i++) {
    if (isUserManuallyHidden(chat[i])) return true;
  }
  return false;
}

export function isFactManuallyHidden(fact, chat) {
  if (!fact || !Array.isArray(chat)) return false;
  const end = Number.isInteger(fact.validFromTurn) ? fact.validFromTurn : -1;
  const lo = Math.max(0, Number.isInteger(fact.sourceStartTurn) ? Math.min(fact.sourceStartTurn, end) : end);
  const hi = Math.min(chat.length - 1, end);
  for (let i = lo; i <= hi; i++) {
    if (isUserManuallyHidden(chat[i])) return true;
  }
  return false;
}

// Keep unloaded sources distinct from hidden ones: paid nodes survive partial history loads.
export function factVisibility(fact, chat, ledger, turn = Infinity) {
  if (isFactManuallyHidden(fact, chat)) return 'hidden';
  if (fact.predicate === '心结') {
    const ep = fact.sourceEpisodeId && ledger?.episodes.find(e => e.id === fact.sourceEpisodeId);
    if (!ep || ep.endTurn > turn || isEpisodeManuallyHidden(ep, chat)) return 'hidden';
    if (chat?.length === 0 || hasUnloadedFloorInRange(chat, ep.startTurn, ep.endTurn)) return 'unloaded';
  }
  return hasUnloadedFloorInRange(chat, fact.sourceStartTurn ?? fact.validFromTurn, fact.validFromTurn) ? 'unloaded' : 'visible';
}

export function isFactVisible(fact, chat, ledger, turn) {
  return factVisibility(fact, chat, ledger, turn) === 'visible';
}

function isAutoHeartKnot(f) {
  return f.predicate === '心结' && f.epistemic === 'belief' && Boolean(f.sourceEpisodeId) && !isMemoryProtected(f);
}

function hasVisibleFactSource(f, chat, ledger, turn) {
  // Manual knots have a floor but no milestone. Keep the vector index's evidence rules unchanged.
  if (f.predicate === '心结' && !f.sourceEpisodeId) {
    return !isFactManuallyHidden(f, chat) && !hasUnloadedFloorInRange(chat, f.sourceStartTurn ?? f.validFromTurn, f.validFromTurn);
  }
  return isFactVisible(f, chat, ledger, turn);
}

export function isRecallableFact(f, chat, ledger, turn, allowed) {
  return !isAutoHeartKnot(f) && hasVisibleFactSource(f, chat, ledger, turn) && allowed(f);
}

// Focus includes names mentioned in passing; only the visible roster and actual speaker grant access.
export function factAudience(ledger, chat, turn, userName, scene) {
  const canon = name => resolveCanonicalName(ledger.aliases, name);
  const present = new Set((scene.presentRoster || []).map(p => canon(p.name)).filter(Boolean));
  const missingRoster = !scene.presentRoster && Boolean(ledger.scene?.sources?.presentRoster || ledger.scene?.presentRoster?.length);
  const sender = chat?.[turn];
  const speakers = new Set([canon('玩家'), canon(userName)]);
  if (isEligibleForMemory(sender) && !sender.is_system) speakers.add(canon(sender.name));
  return f => {
    if (f.predicate === '心结') return present.has(canon(f.knownBy?.[0] || f.subject)) && hasVisibleFactSource(f, chat, ledger, turn);
    if (!['secret', 'belief'].includes(f.epistemic)) return true;
    if (!missingRoster && (!present.size || !f.knownBy?.length)) return true;
    return Boolean(f.knownBy?.some(name => present.has(canon(name)) || speakers.has(canon(name))));
  };
}

export function publicFact(f) {
  return (!f.epistemic || f.epistemic === 'fact') && !f.knownBy?.length && f.predicate !== '心结';
}

// Check unabridged sources, not snippets generated from them. A batch can also contain unrelated public events.
export function memoryPrivacy(ledger, allowed = publicFact, chat = null) {
  // A retired inference is not a secret: never restrict its source episode or consolidation floor.
  const restricted = (ledger.facts || []).filter(f => !isAutoHeartKnot(f) && !allowed(f));
  const overlaps = (f, start, end) => start <= f.validFromTurn && end >= (f.sourceStartTurn ?? f.validFromTurn);
  const safeTurn = turn => !restricted.some(f => overlaps(f, turn, turn));
  const related = (f, text, sameSource) => {
    if (!f.object) return false;
    if (text.includes(f.object)) return true;
    // Abbreviated hooks may retain only a name from the source, or a longer phrase copied elsewhere.
    const width = sameSource ? 2 : 4;
    for (let i = width; i <= f.object.length; i++) {
      if (text.includes(f.object.slice(i - width, i))) return true;
    }
    return false;
  };
  const safeText = text => !restricted.some(f => related(f, text, false));
  const safeChunk = c => !restricted.length || (safeTurn(c.turn) && safeText(c.text)
    && safeText(c.speaker || '') && safeText(chat?.[c.turn]?.mes || ''));
  const safeEpisode = ep => {
    if (!restricted.length) return true;
    const text = [ep.title, ep.summary, ep.hook, ...(ep.quotes || []), ...(ep.concepts || []), ...(ep.entities || [])].join('\n');
    const canon = name => resolveCanonicalName(ledger.aliases, name);
    return !restricted.some(f => {
      if (f.sourceEpisodeId && f.sourceEpisodeId === ep.id) return true;
      // Same-batch facts have no event ID. Link by participant even when the summary paraphrases the fact.
      if (ep.startTurn >= (f.sourceStartTurn ?? f.validFromTurn) && ep.endTurn <= f.validFromTurn
        && ep.entities?.some(name => canon(name) === canon(f.subject) || (f.target && canon(name) === canon(f.target)))) return true;
      return related(f, text, overlaps(f, ep.startTurn, ep.endTurn ?? ep.startTurn));
    });
  };
  const range = ledger.scene?.sources?.immediateHooks;
  const safeHook = hook => !restricted.some(f => related(f, hook, Array.isArray(range) && overlaps(f, ...range)));
  return { safeText, safeTurn, safeChunk, safeEpisode, safeHook };
}

export function buildManualHideFingerprint(chat, currentTurn = Infinity) {
  if (!Array.isArray(chat)) return '';
  const hi = Math.min(chat.length - 1, Math.max(0, currentTurn));
  const hidden = [];
  for (let i = 0; i <= hi; i++) {
    if (!chat[i] || isUserManuallyHidden(chat[i])) hidden.push(i);
  }
  return `${hi}:${hidden.join(',')}`;
}

// Both model prompts must see the same state, including after a manual hide or partial history load.
export function visibleModelState(ledger, chat, turn = Infinity) {
  const visible = (start, end) => end == null || (end <= turn && (!Array.isArray(chat) || (chat.length > 0
    && !hasUnloadedFloorInRange(chat, start, end) && !hasManualHideInRange(chat, start, end))));
  const authority = (ledger.authority || []).filter(e => visible(e.sourceStartTurn ?? e.sourceTurn, e.sourceTurn));
  const rpg = { ...ledger.rpg };
  const allowed = range => !Array.isArray(range) || visible(...range);
  const { sources: sceneSources, ...scene } = ledger.scene || {};
  for (const [key, range] of Object.entries(sceneSources || {})) {
    if (range === 'unknown' || !allowed(range)) delete scene[key];
  }
  const dossiers = {};
  for (const [name, d] of Object.entries(ledger.dossiers || {})) {
    const sources = dossierSources(d);
    const core = allowed(sources.core) ? d.core : '';
    const summary = allowed(sources.summary) ? d.summary : '';
    const tags = (d.tags || []).filter(tag => allowed(sources[`tag:${tag}`]));
    if (!core && !summary && !tags.length && !allowed(sources.name)) continue;
    dossiers[name] = { name, core, summary, tags };
  }
  if (ledger.mode !== 'rpg') return { authority, rpg, scene, dossiers };
  if (!allowed(rpg.sources?.worldLabel)) rpg.worldLabel = '';
  rpg.lockedFields = { ...rpg.lockedFields };
  for (const kind of ['stats', 'resources']) {
    rpg[kind] = Object.fromEntries(Object.entries(rpg[kind] || {}).filter(([k]) => allowed(rpg.sources?.[kind]?.[k])));
    rpg.lockedFields[kind] = (rpg.lockedFields[kind] || []).filter(k => Object.hasOwn(rpg[kind], k));
  }
  for (const kind of ['inventory', 'quests', 'companions']) {
    rpg[kind] = (rpg[kind] || []).flatMap(({ sources, ...row }) => {
      for (const [field, range] of Object.entries(sources || {})) if (!allowed(range)) delete row[field];
      if (!(row.name || (kind === 'quests' && row.title)) || (kind === 'inventory' && row.qty == null)
        || (kind === 'quests' && !row.status)) return [];
      return [row];
    });
  }
  return { authority, rpg, scene, dossiers };
}

/**
 * Reconciles auto-hide state across `chat` array in-place.
 * Returns `{ changedCount, autoHiddenCount, hideThroughTurn }`.
 */
export function reconcileAutoHide(chat, {
  enabled,
  lastExtractedTurn,
  keepVisibleTurns,
  hysteresis = 0,
}, beforeChange = null) {
  if (!Array.isArray(chat) || chat.length === 0) {
    return { changedCount: 0, autoHiddenCount: 0, hideThroughTurn: -1 };
  }

  const maxTurn = chat.length - 1;
  const effectiveExtracted = Math.min(Number(lastExtractedTurn) ?? -1, maxTurn);
  const keep = Math.max(2, Number(keepVisibleTurns) || 20);
  let hideThroughTurn = enabled && effectiveExtracted >= 0
    ? effectiveExtracted - keep
    : -1;

  // Hysteresis batching: once auto-hide is active, only advance the hide frontier when at least `hysteresis`
  // new floors have accumulated past the previous frontier (reduces chat-history prompt cache invalidation ~3x).
  const hyst = Math.max(0, Number(hysteresis) || 0);
  if (enabled && hyst > 0 && hideThroughTurn >= 0) {
    let prevFrontier = -1;
    for (let i = 0; i <= maxTurn; i++) {
      const m = chat[i];
      if (m && typeof m === 'object' && m[OWNED_HIDE_FLAG] === true && m.is_system === true && m[ADOPTED_HIDE_FLAG] !== true) {
        prevFrontier = i;
      }
    }
    if (prevFrontier >= 0 && hideThroughTurn > prevFrontier && (hideThroughTurn - prevFrontier) < hyst) {
      hideThroughTurn = prevFrontier;
    }
  }

  let changedCount = 0;
  let autoHiddenCount = 0;

  for (let i = 0; i <= maxTurn; i++) {
    const msg = chat[i];
    if (!msg || typeof msg !== 'object') continue;

    // Sacred rule: never touch system/tool artifacts or floors manually hidden/unhidden by the user
    if (isSystemArtifactMessage(msg) || isUserManuallyHidden(msg)) continue;
    if (msg[OWNED_HIDE_FLAG] === true && msg.is_system !== true) {
      beforeChange?.(msg, OWNED_HIDE_FLAG, ADOPTED_HIDE_FLAG, USER_VISIBLE_FLAG);
      // User manually unhid an auto-hidden floor in ST: respect their override instead of fighting it!
      delete msg[OWNED_HIDE_FLAG];
      delete msg[ADOPTED_HIDE_FLAG];
      msg[USER_VISIBLE_FLAG] = true;
      changedCount++;
      continue;
    }
    if (msg[USER_VISIBLE_FLAG] === true) continue;

    const shouldHide = enabled && i <= hideThroughTurn;
    if (shouldHide) {
      if (msg.is_system !== true || msg[OWNED_HIDE_FLAG] !== true) {
        beforeChange?.(msg, 'is_system', OWNED_HIDE_FLAG);
        msg.is_system = true;
        msg[OWNED_HIDE_FLAG] = true;
        changedCount++;
      }
      autoHiddenCount++;
    } else if (msg[OWNED_HIDE_FLAG] === true) {
      if (msg[ADOPTED_HIDE_FLAG] === true) {
        // Adopted floors were already hidden before tt-memory; never force them visible!
        continue;
      }
      beforeChange?.(msg, 'is_system', OWNED_HIDE_FLAG);
      msg.is_system = false;
      delete msg[OWNED_HIDE_FLAG];
      changedCount++;
    }
  }

  return { changedCount, autoHiddenCount, hideThroughTurn };
}

export function restoreAllAutoHidden(chat, beforeChange = null) {
  return reconcileAutoHide(chat, {
    enabled: false,
    lastExtractedTurn: -1,
    keepVisibleTurns: 0,
  }, beforeChange);
}

/**
 * Releases tt-memory ownership on reset: restores tt-memory-owned hidden floors back to visible,
 * while keeping legacy adopted floors hidden (`is_system: true`) but stripping ownership flags
 * so normal extraction won't read them unless the user explicitly chooses `includeHidden`.
 */
export function releaseAllManagedHideFlags(chat, beforeChange = null) {
  if (!Array.isArray(chat) || chat.length === 0) return { changedCount: 0, releasedAdopted: 0 };
  let changedCount = 0;
  let releasedAdopted = 0;
  for (const msg of chat) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg[USER_VISIBLE_FLAG] === true || msg[ADOPTED_HIDE_FLAG] === true || msg[OWNED_HIDE_FLAG] === true) {
      beforeChange?.(msg, 'is_system', OWNED_HIDE_FLAG, ADOPTED_HIDE_FLAG, USER_VISIBLE_FLAG);
    }
    if (msg[USER_VISIBLE_FLAG] === true) delete msg[USER_VISIBLE_FLAG];
    if (msg[ADOPTED_HIDE_FLAG] === true) {
      delete msg[OWNED_HIDE_FLAG];
      delete msg[ADOPTED_HIDE_FLAG];
      releasedAdopted++;
    } else if (msg[OWNED_HIDE_FLAG] === true) {
      msg.is_system = false;
      delete msg[OWNED_HIDE_FLAG];
      changedCount++;
    }
  }
  return { changedCount, releasedAdopted };
}
