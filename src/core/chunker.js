// L1 raw dialogue chunker for hidden/archived floors.
// Splits historical messages into ~200-char sentence-aligned chunks so details missed by
// the L2 summary extractor (e.g. a minor prop on a table 300 floors ago) remain directly searchable.

import { isEligibleForMemory } from './hide-manager.js';

function quickStringHash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

/**
 * Strips common RP HTML/style/thinking noise before chunking raw prose.
 */
export function cleanRawMessageProse(rawMes) {
  return String(rawMes ?? '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function splitTextIntoChunks(text, maxChars = 220) {
  const clean = cleanRawMessageProse(text);
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];

  // Split on CJK / English sentence terminators while keeping punctuation attached
  const sentences = clean.match(/[^。！？!?；;\n]+[。！？!?；;\n]?/g) || [clean];
  const chunks = [];
  let buf = '';

  for (const seg of sentences) {
    const piece = seg.trim();
    if (!piece) continue;
    if (piece.length > maxChars) {
      if (buf) {
        chunks.push(buf);
        buf = '';
      }
      for (let i = 0; i < piece.length; i += maxChars) {
        chunks.push(piece.slice(i, i + maxChars));
      }
      continue;
    }
    if (buf && buf.length + 1 + piece.length > maxChars) {
      chunks.push(buf);
      buf = piece;
    } else {
      buf = buf ? `${buf} ${piece}` : piece;
    }
  }
  if (buf) chunks.push(buf);
  return chunks;
}

/**
 * Builds deterministic L1 raw chunks for archived turns `0..maxArchivedTurn`.
 * Includes auto-hidden / adopted hidden dialogue turns while respecting user manual hides.
 */
export function buildArchivedRawChunks(chat, maxArchivedTurn, {
  userName = '玩家',
  charName = '角色',
  maxChars = 220,
} = {}) {
  if (!Array.isArray(chat) || chat.length === 0 || maxArchivedTurn < 0) return [];
  const hi = Math.min(chat.length - 1, maxArchivedTurn);
  const out = [];

  for (let turn = 0; turn <= hi; turn++) {
    const msg = chat[turn];
    if (!isEligibleForMemory(msg, { includeHidden: false })) continue;
    const speaker = msg.is_user ? userName : (msg.name || charName);
    const parts = splitTextIntoChunks(msg.mes, maxChars);
    for (let partIdx = 0; partIdx < parts.length; partIdx++) {
      const text = parts[partIdx];
      const key = `chk:${turn}:${partIdx}`;
      out.push({
        key,
        turn,
        partIdx,
        speaker,
        isUser: Boolean(msg.is_user),
        text,
        hash: quickStringHash(`${speaker}::${text}`),
      });
    }
  }
  return out;
}
