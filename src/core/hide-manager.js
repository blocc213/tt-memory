// Managed floor auto-hide: marks auto-hidden floors with `tt_memory_hidden: true`
// and strictly avoids touching user-manually-hidden (`is_system: true` without our flag) floors,
// unless explicitly adopted during a user-initiated legacy backfill.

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
  if (!ep || !Array.isArray(chat)) return false;
  const lo = Math.max(0, ep.startTurn ?? 0);
  const hi = Math.min(chat.length - 1, ep.endTurn ?? lo);
  for (let i = lo; i <= hi; i++) {
    if (isUserManuallyHidden(chat[i])) return true;
  }
  return false;
}

/**
 * Returns true if any non-artifact dialogue floor in a fact's originating batch [sourceStartTurn..validFromTurn]
 * is manually hidden by the user (falls back to validFromTurn for legacy facts without sourceStartTurn).
 */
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

export function isFactVisible(fact, chat) {
  return !isFactManuallyHidden(fact, chat)
    && !hasUnloadedFloorInRange(chat, fact.sourceStartTurn ?? fact.validFromTurn, fact.validFromTurn);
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
    && !hasUnloadedFloorInRange(chat, start, end) && !isEpisodeManuallyHidden({ startTurn: start, endTurn: end }, chat))));
  const authority = (ledger.authority || []).filter(e => visible(e.sourceStartTurn ?? e.sourceTurn, e.sourceTurn));
  const rpg = { ...ledger.rpg };
  if (ledger.mode !== 'rpg') return { authority, rpg };
  const allowed = range => !Array.isArray(range) || visible(...range);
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
  return { authority, rpg };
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
