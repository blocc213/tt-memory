// Managed floor auto-hide: marks auto-hidden floors with `tt_memory_hidden: true`
// and strictly avoids touching user-manually-hidden (`is_system: true` without our flag) floors.

export const OWNED_HIDE_FLAG = 'tt_memory_hidden';

export function isUserManuallyHidden(message) {
  return Boolean(message && message.is_system === true && message[OWNED_HIDE_FLAG] !== true);
}

export function isEligibleForMemory(message) {
  if (!message || typeof message.mes !== 'string') return false;
  if (isUserManuallyHidden(message)) return false;
  if (message.extra?.type === 'narrator' && message.is_system && !message[OWNED_HIDE_FLAG]) return false;
  return message.mes.trim().length > 0;
}

/**
 * Reconciles auto-hide state across `chat` array in-place.
 * Returns `{ changedCount, autoHiddenCount, hideThroughTurn }`.
 */
export function reconcileAutoHide(chat, {
  enabled,
  lastExtractedTurn,
  keepVisibleTurns,
}) {
  if (!Array.isArray(chat) || chat.length === 0) {
    return { changedCount: 0, autoHiddenCount: 0, hideThroughTurn: -1 };
  }

  const maxTurn = chat.length - 1;
  const effectiveExtracted = Math.min(Number(lastExtractedTurn) ?? -1, maxTurn);
  const hideThroughTurn = enabled && effectiveExtracted >= 0
    ? effectiveExtracted - Math.max(2, Number(keepVisibleTurns) || 20)
    : -1;

  let changedCount = 0;
  let autoHiddenCount = 0;

  for (let i = 0; i <= maxTurn; i++) {
    const msg = chat[i];
    if (!msg || typeof msg !== 'object') continue;

    // Sacred rule: never touch floors manually hidden by the user
    if (isUserManuallyHidden(msg)) continue;

    const shouldHide = enabled && i <= hideThroughTurn;
    if (shouldHide) {
      if (msg.is_system !== true || msg[OWNED_HIDE_FLAG] !== true) {
        msg.is_system = true;
        msg[OWNED_HIDE_FLAG] = true;
        changedCount++;
      }
      autoHiddenCount++;
    } else if (msg[OWNED_HIDE_FLAG] === true) {
      msg.is_system = false;
      delete msg[OWNED_HIDE_FLAG];
      changedCount++;
    }
  }

  return { changedCount, autoHiddenCount, hideThroughTurn };
}

export function restoreAllAutoHidden(chat) {
  return reconcileAutoHide(chat, {
    enabled: false,
    lastExtractedTurn: -1,
    keepVisibleTurns: 0,
  });
}
