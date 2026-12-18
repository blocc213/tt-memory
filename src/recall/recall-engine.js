// Hybrid associative recall engine (TriviumDB cognitive pipeline + alias-aware entity/CJK RRF),
// speculative prefetch, same-turn swipe cache, and cache-friendly boundary IN_CHAT injection.

import { cleanSourceMessageText, extractJsonObjectString, extractParallelTagBlocks, isVisibleParallelRecord, sanitizeJsonStringLiterals } from '../ai/extractor.js';
import { callLogisticsLlm, embedTexts, rerankDocuments, resolveEffectiveSubApi } from '../ai/llm-client.js';
import { getEffectiveChapters } from '../core/chapters.js';
import { buildArchivedRawChunks } from '../core/chunker.js';
import { buildManualHideFingerprint, factAudience, hasUnloadedFloorInRange, isEligibleForMemory, isEpisodeManuallyHidden, isRecallableFact, memoryPrivacy, visibleModelState } from '../core/hide-manager.js';
import { assembleMemoryInjection, assembleStablePrefix } from '../core/prompt-assembler.js';
import { fnv1aHex, turnContentHash } from '../host/tt-host.js';
import {
  effectiveParallelTags,
  getActiveFactsAtTurn,
  getEffectiveHookStatus,
  getEffectiveKeepVisible,
  normalizeTrigger,
  resolveCanonicalName,
} from '../core/state.js';

const RECALL_EMBED_TIMEOUT_MS = 3500;
const RECALL_DB_TIMEOUT_MS = 2000;
const RECALL_RERANK_TIMEOUT_MS = 3500;
const RECALL_TOTAL_BUDGET_MS = 5000;
const ANAPHORA_RE = /那次|那天|那件事|上次|当初|还记得|老地方|答应过|说好的|你忘了|之前说的|那个人|那把|那枚|那封/;

// Warm-path WeakMap caches keyed by chat/ledger identity + live revision signature so 2,000-floor recall stays <15ms
const ARCHIVE_CHUNK_CACHE = new WeakMap();
const EPISODE_INDEX_CACHE = new WeakMap();
const REWRITE_COOLDOWN_MAP = new WeakMap();
const LAST_LOCAL_SCORE_MAP = new WeakMap();

function archiveInputsMatch(cached, chat, maxArchiveTurn, userName, charName) {
  if (!cached || cached.maxArchiveTurn !== maxArchiveTurn || cached.userName !== userName || cached.charName !== charName) {
    return false;
  }
  const refs = cached.refs;
  const limit = Math.min(maxArchiveTurn, chat.length - 1);
  if (refs.length !== limit + 1) return false;
  for (let i = 0; i <= limit; i++) {
    const m = chat[i];
    const r = refs[i];
    if (!m) {
      if (r !== null) return false;
      continue;
    }
    if (
      r === null
      || m.mes !== r.mes
      || Boolean(m.is_system) !== r.is_system
      || isEligibleForMemory(m) !== r.eligible
      || Boolean(m.is_user) !== r.is_user
      || (m.name || '') !== r.name
    ) {
      return false;
    }
  }
  return true;
}

function getCachedArchiveIndex(chat, maxArchiveTurn, { userName = '玩家', charName = '角色', ignoreTags } = {}) {
  const limit = Array.isArray(chat) ? Math.min(Number(maxArchiveTurn), chat.length - 1) : -1;
  if (!(limit >= 0)) {
    return { chunks: [], chunkTokensMap: new Map(), chunkTokenLenMap: new Map(), chunkDf: new Map(), tokenToChunks: new Map() };
  }
  const cached = ARCHIVE_CHUNK_CACHE.get(chat);
  const tagsKey = JSON.stringify(ignoreTags);
  if (cached?.tagsKey === tagsKey && archiveInputsMatch(cached, chat, maxArchiveTurn, userName, charName)) return cached.value;

  const refs = new Array(limit + 1);
  for (let i = 0; i <= limit; i++) {
    const m = chat[i];
    refs[i] = m
      ? {
        mes: m.mes,
        is_system: Boolean(m.is_system),
        eligible: isEligibleForMemory(m),
        is_user: Boolean(m.is_user),
        name: m.name || '',
      }
      : null;
  }

  const chunks = buildArchivedRawChunks(chat, maxArchiveTurn, { userName, charName, ignoreTags });
  const chunkTokensMap = new Map();
  const chunkTokenLenMap = new Map();
  const chunkDf = new Map();
  const tokenToChunks = new Map();
  for (const c of chunks) {
    const toks = tokenizeForRecall(c.text);
    chunkTokensMap.set(c.key, toks);
    chunkTokenLenMap.set(c.key, toks.length);
    // Count document frequency once per chunk and maintain an inverted posting list for O(hits) warm recall
    const uniq = new Set(toks);
    for (const tok of uniq) {
      chunkDf.set(tok, (chunkDf.get(tok) || 0) + 1);
      let list = tokenToChunks.get(tok);
      if (!list) tokenToChunks.set(tok, list = []);
      list.push(c);
    }
  }
  const value = { chunks, chunkTokensMap, chunkTokenLenMap, chunkDf, tokenToChunks };
  ARCHIVE_CHUNK_CACHE.set(chat, { maxArchiveTurn, userName, charName, tagsKey, refs, value });
  return value;
}

function episodeInputsMatch(cached, episodes, aliases) {
  if (!cached || cached.epSnaps.length !== episodes.length) return false;
  const aliasEntries = Object.entries(aliases || {});
  if (cached.aliasEntries.length !== aliasEntries.length) return false;
  for (let i = 0; i < aliasEntries.length; i++) {
    if (aliasEntries[i][0] !== cached.aliasEntries[i][0] || aliasEntries[i][1] !== cached.aliasEntries[i][1]) {
      return false;
    }
  }
  for (let i = 0; i < episodes.length; i++) {
    const ep = episodes[i];
    const s = cached.epSnaps[i];
    if (
      ep.id !== s.id
      || ep.title !== s.title
      || ep.summary !== s.summary
      || ep.hook !== s.hook
      || ep.startTurn !== s.startTurn
      || ep.endTurn !== s.endTurn
      || (ep.quotes || []).join('\0') !== s.quotesKey
      || (ep.entities || []).join('\0') !== s.entsKey
      || (ep.concepts || []).join('\0') !== s.conceptsKey
    ) {
      return false;
    }
  }
  return true;
}

function getCachedEpisodeIndex(ledger) {
  const episodes = ledger?.episodes || [];
  const aliases = ledger?.aliases || {};
  const cached = EPISODE_INDEX_CACHE.get(ledger);
  if (episodeInputsMatch(cached, episodes, aliases)) return cached.value;

  const epSnaps = episodes.map((ep) => ({
    id: ep.id,
    title: ep.title,
    summary: ep.summary,
    hook: ep.hook,
    startTurn: ep.startTurn,
    endTurn: ep.endTurn,
    quotesKey: (ep.quotes || []).join('\0'),
    entsKey: (ep.entities || []).join('\0'),
    conceptsKey: (ep.concepts || []).join('\0'),
  }));
  const aliasEntries = Object.entries(aliases);

  const episodeTokensMap = new Map();
  const episodeEntityDf = new Map();
  const episodeTokenDf = new Map();
  const episodeTokensByTurn = new Map();
  const references = new Map();
  for (const ep of episodes) {
    const quotes = (ep.quotes || []).map(q => referenceText(q.replace(/^[^:：]{1,32}[:：]/, ''))).filter(Boolean);
    const fragments = [ep.title, ...(ep.summary || '').split(/[，。！？；,.!?;\n]/)].map(referenceText).filter(s => s.length >= 6);
    references.set(ep.id, [...quotes, ...fragments]);
    const epToks = tokenizeForRecall(
      `${ep.title} ${ep.summary} ${(ep.quotes || []).join(' ')} ${(ep.concepts || []).join(' ')} ${ep.hook || ''}`,
    );
    episodeTokensMap.set(ep.id, epToks);

    const seenToks = new Set(epToks);
    for (const tok of seenToks) {
      episodeTokenDf.set(tok, (episodeTokenDf.get(tok) || 0) + 1);
    }

    const seenEnts = new Set();
    for (const ent of ep.entities || []) {
      const canon = resolveCanonicalName(aliases, ent);
      if (canon && !seenEnts.has(canon)) {
        seenEnts.add(canon);
        episodeEntityDf.set(canon, (episodeEntityDf.get(canon) || 0) + 1);
      }
    }

    const bodyToks = tokenizeForRecall(`${ep.title} ${ep.summary} ${(ep.quotes || []).join(' ')}`);
    const lo = Math.max(0, ep.startTurn ?? 0);
    const hi = Math.max(lo, ep.endTurn ?? lo);
    for (let t = lo; t <= hi; t++) {
      let set = episodeTokensByTurn.get(t);
      if (!set) episodeTokensByTurn.set(t, set = new Set());
      for (const tok of bodyToks) set.add(tok);
    }
  }

  const value = { episodeTokensMap, episodeEntityDf, episodeTokenDf, episodeTokensByTurn, references };
  EPISODE_INDEX_CACHE.set(ledger, { epSnaps, aliasEntries, value });
  return value;
}

function raceWithTimeout(promise, ms, label) {
  let timer = null;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} (${Math.round(ms / 1000)}s)`)), ms);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

export const EXTENSION_PROMPT_KEY = 'tt_memory_context';
export const EXTENSION_STABLE_PROMPT_KEY = 'tt_memory_stable';
export const STABLE_PROMPT_POSITION = 0; // extension_prompt_types.IN_PROMPT (before chat history -> prefix cache)
const IN_CHAT_POSITION = 1; // extension_prompt_types.IN_CHAT

/**
 * Extracts CJK bigrams + Latin/digit tokens for fast lexical & entity matching.
 */
export function tokenizeForRecall(text) {
  const clean = String(text ?? '').toLowerCase();
  const tokens = [];
  const latinMatches = clean.match(/[a-z0-9_]{2,}/g);
  if (latinMatches) tokens.push(...latinMatches);

  const cjkRuns = clean.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of cjkRuns) {
    if (run.length === 2) {
      tokens.push(run);
    } else {
      for (let i = 0; i < run.length - 1; i++) {
        tokens.push(run.slice(i, i + 2));
      }
    }
  }
  return tokens;
}

function isLatinWordChar(ch) {
  return Boolean(ch && /[\p{L}\p{M}\p{N}_]/u.test(ch) && !/[\u2e80-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(ch));
}

function isLatinEntitySurface(surface) {
  return /\p{Script=Latin}/u.test(surface) && !/[\u2e80-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(surface);
}

/**
 * Whole-word Unicode Latin + longest-non-overlapping CJK dictionary matcher:
 * Prevents `Ann` matching `Anna` / `éAnn`, `José` matching `Joséfine`, and prevents nested CJK prefixes
 * (e.g. `青云` inside `青云宗主`) from firing false entity matches when the longer entity is known.
 */
export function findMatchedEntitiesInText(text, candidatesMap) {
  const matched = new Set();
  if (!text || !candidatesMap || candidatesMap.size === 0) return matched;
  const entries = [...candidatesMap.entries()]
    .filter(([name]) => name && [...name].length >= 2)
    .sort((a, b) => b[0].length - a[0].length);
  if (entries.length === 0) return matched;

  const occupied = new Uint8Array(text.length);
  const lowerText = text.toLowerCase();

  for (const [surface, canon] of entries) {
    const isLatin = isLatinEntitySurface(surface);
    const haystack = isLatin ? lowerText : text;
    const needle = isLatin ? surface.toLowerCase() : surface;
    let pos = 0;
    while (pos <= haystack.length - needle.length) {
      const idx = haystack.indexOf(needle, pos);
      if (idx < 0) break;
      const end = idx + needle.length;
      pos = idx + 1;
      if (isLatin) {
        if (idx > 0 && isLatinWordChar(haystack[idx - 1])) continue;
        if (end < haystack.length && isLatinWordChar(haystack[end])) continue;
      }
      let overlaps = false;
      for (let i = idx; i < end; i++) {
        if (occupied[i]) { overlaps = true; break; }
      }
      if (overlaps) continue;
      for (let i = idx; i < end; i++) occupied[i] = 1;
      matched.add(canon);
    }
  }
  return matched;
}

/**
 * Builds recall query signals from recent 3 eligible turns + current scene roster & aliases.
 */
export function buildRecallQuery(chat, ledger, currentTurn, userName = '', model = visibleModelState(ledger, chat, currentTurn),
  allowed = factAudience(ledger, chat, currentTurn, userName, model.scene), privacy = memoryPrivacy(ledger, allowed), settings = {}) {
  const { safeEpisode, safeText, safeTurn } = privacy;
  const recentMessages = [];
  const hi = Math.min((chat?.length ?? 0) - 1, currentTurn);
  // Scan 3 recent eligible turns normally; expand to 5 turns automatically when latest message contains anaphora ("那件事/上次/老地方")
  let desiredCount = 3;
  for (let i = hi; i >= 0 && recentMessages.length < desiredCount; i--) {
    const msg = chat[i];
    if (!msg || !isEligibleForMemory(msg, { includeHidden: false })) continue;
    const cleaned = cleanSourceMessageText(msg.mes, settings);
    if (!cleaned || !safeTurn(i) || !safeText(cleaned)) continue;
    if (recentMessages.length === 0 && ANAPHORA_RE.test(cleaned)) {
      desiredCount = 5;
    }
    recentMessages.unshift({ turn: i, text: cleaned, isUser: Boolean(msg.is_user) });
  }

  const rawQueryText = recentMessages.map((m) => m.text).join('\n');
  const latestTurnText = recentMessages.at(-1)?.text || '';
  const hasAnaphora = ANAPHORA_RE.test(latestTurnText);
  const earlierRecentText = recentMessages.slice(0, -1).map((m) => m.text).join('\n');
  const focusEntities = new Set();
  const { scene, dossiers } = model;
  const rosterNameTokens = new Set();

  // 1. Present scene characters provide continuity even when dialogue uses pronouns ("她/那把伞")
  for (const p of scene.presentRoster || []) {
    for (const tok of tokenizeForRecall(p?.name || '')) rosterNameTokens.add(tok);
    if (p?.name) focusEntities.add(resolveCanonicalName(ledger.aliases, p.name));
  }

  // 2. Match known canonical names & aliases using whole-word Latin / longest-non-overlapping CJK dictionary
  const surfaceToCanon = new Map();
  for (const [alias, canon] of Object.entries(ledger.aliases || {})) {
    if (alias) surfaceToCanon.set(alias, resolveCanonicalName(ledger.aliases, canon));
  }
  for (const name of Object.keys(dossiers)) {
    if (name && !surfaceToCanon.has(name)) surfaceToCanon.set(name, resolveCanonicalName(ledger.aliases, name));
  }
  for (const ep of ledger.episodes || []) {
    if (isEpisodeManuallyHidden(ep, chat) || hasUnloadedFloorInRange(chat, ep.startTurn, ep.endTurn) || !safeEpisode(ep)) continue;
    for (const ent of ep.entities || []) {
      if (ent && !surfaceToCanon.has(ent)) surfaceToCanon.set(ent, resolveCanonicalName(ledger.aliases, ent));
    }
  }
  for (const f of ledger.facts || []) {
    if (!isRecallableFact(f, chat, ledger, currentTurn, allowed)) continue;
    if (f?.subject && !surfaceToCanon.has(f.subject)) surfaceToCanon.set(f.subject, resolveCanonicalName(ledger.aliases, f.subject));
    if (f?.target && !surfaceToCanon.has(f.target)) surfaceToCanon.set(f.target, resolveCanonicalName(ledger.aliases, f.target));
  }
  const latestMatchedEntities = findMatchedEntitiesInText(latestTurnText, surfaceToCanon);
  for (const canon of findMatchedEntitiesInText(rawQueryText, surfaceToCanon)) {
    focusEntities.add(canon);
  }

  const entityList = Array.from(focusEntities).filter(name => name && safeText(name));
  const hooks = (scene.immediateHooks || []).filter(privacy.safeHook);
  // Keep latest turn + active roster + hooks at the front so 600-char DB/embed/rerank queries never drown in T-2/T-1 boilerplate.
  // Pull earlier turn text into focusedQueryText ONLY when the latest message is very short (<25 chars)
  // OR contains anaphora ("那件事/上次/老地方") WITHOUT naming an explicit entity in the latest message!
  const needEarlierContext = latestTurnText.trim().length < 25 || (hasAnaphora && latestMatchedEntities.size === 0);
  const focusedQueryText = [
    latestTurnText.slice(-500),
    needEarlierContext ? earlierRecentText.slice(-260) : '',
    entityList.join(' '),
    ...hooks,
  ].filter(Boolean).join(' ');

  const augmentedQueryText = [
    latestTurnText.slice(-450),
    entityList.join(' '),
    ...hooks,
    earlierRecentText.slice(-260),
  ].filter(Boolean).join(' ');

  return {
    rawQueryText,
    latestTurnText,
    focusedQueryText,
    augmentedQueryText,
    hasAnaphora,
    hasDirectEntityInLatest: latestMatchedEntities.size > 0,
    focusEntities: entityList,
    rosterNameTokens,
    latestTurnTokens: new Set(tokenizeForRecall(latestTurnText)),
    dialogueTokens: new Set(tokenizeForRecall(rawQueryText)),
    queryTokens: new Set(tokenizeForRecall(augmentedQueryText)),
  };
}

// This signal flows only from the main scene to the local side channel, never back into search.
export function recallParallelRecords({ ledger, parallelRecords = ledger.parallelRecords, chat, currentTurn, settings, focusEntities = [], userName = '' }) {
  if (!parallelRecords?.length || !chat?.length) return [];
  const tags = effectiveParallelTags(settings);
  if (!tags.length) return [];
  const allowed = new Set(tags.map(tag => tag.toLowerCase()));
  const keepVisible = getEffectiveKeepVisible(ledger, settings);
  const visibleStartTurn = Math.max(0, currentTurn - Math.min(keepVisible, 6) + 1);
  const { scene } = visibleModelState(ledger, chat, currentTurn);
  const people = new Set(focusEntities);
  for (const person of scene.presentRoster || []) people.add(person.name);
  let side = '', main = '';
  for (let i = Math.min(currentTurn, chat.length - 1); i >= Math.max(0, currentTurn - 5); i--) {
    if (!isEligibleForMemory(chat[i])) continue;
    for (const block of extractParallelTagBlocks(chat[i].mes, tags, settings.ignoreTags)) side += `\n${block.text}`;
    main += `\n${cleanSourceMessageText(chat[i].mes, settings)}`;
  }
  const ranked = [];
  for (const row of parallelRecords) {
    if (row.endTurn > currentTurn || !allowed.has(row.tag.toLowerCase())) continue;
    if (row.startTurn >= visibleStartTurn && !chat[row.startTurn]?.is_system) continue;
    let score = 1 / (1 + (currentTurn - row.endTurn) / 20);
    if (row.entities.some(name => name !== userName && (people.has(name) || main.includes(name)))) score += 3;
    if (row.location && (main.includes(row.location) || scene.timeAndPlace?.includes(row.location))) score += 2.5;
    if (row.entities.some(name => side.includes(name))) score += 1;
    ranked.push({ row, score });
  }
  const userCanon = userName ? resolveCanonicalName(ledger.aliases, userName) : '';
  const pool = ranked
    .sort((a, b) => b.score - a.score || b.row.endTurn - a.row.endTurn)
    .map(item => ({
      ...item,
      actors: item.row.entities.map(n => resolveCanonicalName(ledger.aliases, n)).filter(n => n && n !== userCanon),
    }));
  const actorCounts = new Map();
  const hits = [], hashes = new Map();
  while (hits.length < 4 && pool.length > 0) {
    let bestIdx = 0;
    let bestEff = -Infinity;
    for (let i = 0; i < pool.length; i++) {
      const { score, actors, row } = pool[i];
      const maxSeen = actors.reduce((m, a) => Math.max(m, actorCounts.get(a) || 0), 0);
      const eff = score * Math.pow(0.35, maxSeen);
      if (eff > bestEff || (eff === bestEff && row.endTurn > pool[bestIdx].row.endTurn)) {
        bestEff = eff;
        bestIdx = i;
      }
    }
    const [picked] = pool.splice(bestIdx, 1);
    if (!isVisibleParallelRecord(picked.row, chat, currentTurn, settings, hashes)) continue;
    hits.push(picked.row);
    for (const a of picked.actors) actorCounts.set(a, (actorCounts.get(a) || 0) + 1);
  }
  return hits;
}

function referenceText(text) {
  return String(text || '').replace(/[\s\p{P}]/gu, '');
}

function citationWeights(chat, currentTurn, index, settings) {
  const replies = [];
  for (let turn = Math.min(currentTurn, (chat?.length ?? 0) - 1); turn >= Math.max(0, currentTurn - 25); turn--) {
    const m = chat[turn];
    if (!isEligibleForMemory(m) || m.is_system || m.is_user || m.role === 'user') continue;
    replies.push({ turn, text: referenceText(cleanSourceMessageText(m.mes, settings)) });
  }
  const weights = new Map();
  return ep => {
    if (weights.has(ep)) return weights.get(ep);
    const end = ep.endTurn ?? ep.startTurn;
    let weight = ep.importance === 'milestone' && currentTurn - end > 25 ? 1.12 : 1;
    const refs = index.references.get(ep.id);
    for (const reply of replies) {
      if (reply.turn <= end) break;
      if (refs?.some(s => reply.text.includes(s))) {
        weight = currentTurn - reply.turn <= 12 ? 0.45 : 0.72;
        break;
      }
    }
    weights.set(ep, weight);
    return weight;
  };
}

function atLocation(timeAndPlace, target) {
  if (typeof timeAndPlace !== 'string' || /前往|途中|在途|路上|赶往|尚未|还没|未到|未抵达|即将|准备|计划|离开|不在/.test(timeAndPlace)) return false;
  const place = timeAndPlace.split(/[·｜|，,；;：:]/).at(-1).trim();
  return place === target || place.replace(/^(?:已(?:经)?)?(?:抵达|到达|进入|身处|位于|在)\s*/, '') === target;
}

// Read only sourced roster changes. An empty initial scene is not evidence of a departure.
function hasReturned(ledger, ep, target, chat, currentTurn, canon) {
  let absent = false;
  let before = ledger.scene.sources?.presentRoster?.[1];
  if (!Number.isInteger(before) || before <= (ep.trigger.firedAtTurn ?? ep.endTurn) || before > currentTurn) return false;
  for (let i = ledger.undoLog.length - 1; i >= 0; i--) {
    const scene = ledger.undoLog[i].snapshot.scene;
    const range = scene.sources?.presentRoster;
    if (!Array.isArray(range) || range[1] >= before) continue;
    before = range[1];
    if (hasUnloadedFloorInRange(chat, ...range) || isEpisodeManuallyHidden({ startTurn: range[0], endTurn: before }, chat)) return false;
    if (scene.presentRoster.some(p => canon(p.name) === target)) {
      if (absent) return true;
      if (before <= ep.trigger.firedAtTurn) return false;
    } else {
      if (before < ep.endTurn) return false;
      absent = true;
    }
  }
  return false;
}

// Dialogue (including recentText), facts and rumors are never evidence of a state transition.
export function evaluateHookTriggers(ledger, {
  chat, currentTurn, userName = '玩家', visibleState = visibleModelState(ledger, chat, currentTurn),
  safeEpisode = memoryPrivacy(ledger, factAudience(ledger, chat, currentTurn, userName, visibleState.scene)).safeEpisode,
}) {
  const canon = name => resolveCanonicalName(ledger.aliases, name);
  const { authority = [], scene, rpg } = visibleState;
  const activeRpg = ledger.mode === 'rpg' ? rpg : null;
  return ledger.episodes.filter(ep => {
    if (!ep.trigger || getEffectiveHookStatus(ep) !== 'open' || ep.endTurn > currentTurn || !safeEpisode(ep)
      || (chat && (!chat.length || isEpisodeManuallyHidden(ep, chat) || hasUnloadedFloorInRange(chat, ep.startTurn, ep.endTurn)))) return false;
    const t = normalizeTrigger(ep.trigger, true);
    if (!t || (t.firedAtTurn <= currentTurn && currentTurn - t.firedAtTurn < 30)) return false;
    if (t.type === 'location_enter') return atLocation(scene?.timeAndPlace, t.target);
    if (t.type === 'entity_return') return currentTurn - ep.endTurn >= 10
      && scene.presentRoster?.some(p => canon(p.name) === canon(t.target))
      && hasReturned(ledger, ep, canon(t.target), chat, currentTurn, canon);
    const subject = canon(t.subject);
    const player = !subject || subject === canon('玩家') || subject === canon(userName);
    if (t.type === 'item_gain') return activeRpg?.inventory?.some(item => item.name === t.target && Number(item.qty) > 0
      && (!subject || (player && (!item.owner || canon(item.owner) === canon(userName) || item.owner === '玩家')) || canon(item.owner) === subject));
    const matches = v => v != null && String(v).trim() === String(t.value);
    if (player) return authority.some(e => e.key === t.key && matches(e.value))
      || [activeRpg?.stats, activeRpg?.resources].some(fields => fields && Object.hasOwn(fields, t.key) && matches(fields[t.key]));
    const field = ({ 境界: 'realm', 状态: 'status', 好感: 'affinity', 称号: 'title' })[t.key] || t.key;
    return ['realm', 'status', 'affinity', 'title'].includes(field)
      && activeRpg?.companions?.some(c => canon(c.name) === subject && matches(c[field]));
  });
}

function canRecallEpisode(ep, currentTurn, visibleStartTurn, chat) {
  if (!ep || (ep.endTurn ?? ep.startTurn) > currentTurn) return false;
  if (chat && (isEpisodeManuallyHidden(ep, chat) || hasUnloadedFloorInRange(chat, ep.startTurn, ep.endTurn))) return false;
  const isHiddenFloor = Boolean(chat?.[ep.startTurn]?.is_system);
  return isHiddenFloor || ep.pinned || Boolean(ep.hook && !ep.hookResolved) || ep.startTurn < visibleStartTurn;
}

/**
 * Participant-keyed lookup for open commitments/promises (immune to age/semantic-similarity drift at 2,000+ floors).
 * Ranks by highest entity specificity (IDF) so returning NPCs surface their dormant promises ahead of omnipresent protagonist noise.
 */
function selectParticipantOpenHooks(ledger, queryInfo, {
  currentTurn,
  visibleStartTurn,
  chat = null,
  epIndex = null,
  weight,
  safeEpisode,
  limit = 2,
} = {}) {
  const focusEntities = queryInfo?.focusEntities || [];
  if (focusEntities.length === 0 || limit <= 0) return [];
  const episodes = ledger?.episodes || [];
  const totalEps = Math.max(1, episodes.length);
  const idx = epIndex || getCachedEpisodeIndex(ledger);
  const focusSet = new Set(focusEntities);
  const dialogueToks = queryInfo.dialogueTokens || new Set(tokenizeForRecall(queryInfo.rawQueryText));

  const scored = [];
  for (const ep of episodes) {
    if (ep.trigger || getEffectiveHookStatus(ep) !== 'open') continue;
    if (!canRecallEpisode(ep, currentTurn, visibleStartTurn, chat) || !safeEpisode(ep)) continue;
    let bestEntityIdf = 0;
    let matchedSpecific = false;
    let matchedAny = false;
    for (const ent of ep.entities || []) {
      const canon = resolveCanonicalName(ledger.aliases, ent);
      if (!focusSet.has(canon)) continue;
      matchedAny = true;
      const df = idx.episodeEntityDf.get(canon) || 1;
      const idf = Math.log((totalEps + 1) / (df + 1)) + 0.5;
      // Treat entity as specific if it appears in <= 45% of episodes (or total episodes is still small)
      if (totalEps <= 12 || (df / totalEps) <= 0.45) {
        matchedSpecific = true;
        if (idf > bestEntityIdf) bestEntityIdf = idf;
      }
    }
    if (!matchedAny) continue;
    const hookToks = tokenizeForRecall(`${ep.title} ${ep.hook}`);
    const tokDf = idx.episodeTokenDf;
    let lexicalOverlap = 0;
    for (const t of new Set(hookToks)) {
      if (!dialogueToks.has(t)) continue;
      // Ignore omnipresent high-DF bigrams (e.g. "我们"/"一起") when corpus is large so stale hooks don't hijack banter
      if (totalEps >= 15 && tokDf && ((tokDf.get(t) || 0) / totalEps) > 0.35) continue;
      lexicalOverlap++;
    }
    if (!matchedSpecific && lexicalOverlap === 0) continue;
    const dormantFactor = ep.dormant ? 0.45 : 1.0;
    const score = (bestEntityIdf * 2.0 + lexicalOverlap * 1.4 + (ep.importance === 'milestone' ? 0.5 : 0)) * dormantFactor;
    scored.push({ ep, score: score * weight(ep) });
  }
  return scored
    .sort((a, b) => (b.score - a.score) || (a.ep.startTurn - b.ep.startTurn))
    .slice(0, limit)
    .map((x) => x.ep);
}

/**
 * Fast local associative scorer (IDF-weighted entity match + CJK bigram + 1-hop entity/concept diffusion)
 * acting both as zero-API recall engine and RRF partner to TriviumDB's Rust searchAdvanced.
 */
export function scoreEpisodesLocally(ledger, queryInfo, {
  currentTurn,
  visibleStartTurn,
  chat = null,
  topK = 8,
  epIndex = null,
  safeEpisode = memoryPrivacy(ledger, factAudience(ledger, chat, currentTurn, '', visibleModelState(ledger, chat, currentTurn).scene)).safeEpisode,
  weight = citationWeights(chat, currentTurn, epIndex || getCachedEpisodeIndex(ledger)),
}) {
  const candidates = (ledger.episodes || []).filter(ep => canRecallEpisode(ep, currentTurn, visibleStartTurn, chat) && safeEpisode(ep));

  if (candidates.length === 0) return [];

  const idx = epIndex || getCachedEpisodeIndex(ledger);
  const totalEps = Math.max(1, (ledger.episodes || []).length);
  const focusSet = new Set(queryInfo.focusEntities);
  const qTokens = queryInfo.queryTokens;
  const dialogueToks = queryInfo.dialogueTokens || new Set(tokenizeForRecall(queryInfo.rawQueryText));
  const latestToks = queryInfo.latestTurnTokens || dialogueToks;
  const tokDf = idx.episodeTokenDf;
  const useTokIdf = Boolean(tokDf && totalEps >= 6);

  // Stage 1: Direct IDF-weighted lexical + IDF-weighted entity + grounded hook + local L3 chapter routing boost
  const chapterBoostByEpId = new Map();
  const safeChapters = getEffectiveChapters(ledger, chat, { maxTurn: currentTurn });
  if (safeChapters.length > 0 && dialogueToks.size > 0) {
    const chScored = [];
    for (const ch of safeChapters) {
      const chText = `${ch.title || ''} ${ch.synopsis || ''} ${(ch.turningPoints || []).map((t) => t.text).join(' ')} ${(ch.openThreads || []).map((t) => t.text).join(' ')}`;
      const chToks = new Set(tokenizeForRecall(chText));
      let hits = 0;
      for (const tok of chToks) {
        if (!dialogueToks.has(tok)) continue;
        const df = useTokIdf ? (tokDf.get(tok) || 1) : 1;
        const idf = useTokIdf ? Math.log(1 + (totalEps - df + 0.5) / (df + 0.5)) : 1.0;
        hits += idf * (latestToks.has(tok) ? 1.3 : 0.85);
      }
      if (hits > 1.2) {
        chScored.push({ ch, score: hits / Math.sqrt(chToks.size + 8) });
      }
    }
    chScored.sort((a, b) => b.score - a.score);
    for (const { ch, score } of chScored.slice(0, 2)) {
      const boost = Math.min(0.95, score * 0.65);
      for (const epId of ch.sourceEpIds || []) {
        chapterBoostByEpId.set(epId, Math.max(chapterBoostByEpId.get(epId) || 0, boost));
      }
    }
  }

  const directScores = new Map();
  for (const ep of candidates) {
    let score = chapterBoostByEpId.get(ep.id) || 0;
    let hasSpecificFocusEntity = false;
    for (const ent of ep.entities || []) {
      const canon = resolveCanonicalName(ledger.aliases, ent);
      if (focusSet.has(canon)) {
        const df = idx.episodeEntityDf.get(canon) || 1;
        const idfWeight = 2.4 / (1 + Math.log2(1 + df / 8));
        score += idfWeight;
        if (totalEps <= 12 || (df / totalEps) <= 0.45) hasSpecificFocusEntity = true;
      }
    }
    const epTokens = idx.episodeTokensMap.get(ep.id) || tokenizeForRecall(
      `${ep.title} ${ep.summary} ${(ep.quotes || []).join(' ')} ${(ep.concepts || []).join(' ')} ${ep.hook || ''}`,
    );
    let weightedHits = 0;
    let specificDialogueHits = 0;
    const seenEpToks = new Set();
    for (const tok of epTokens) {
      if (seenEpToks.has(tok)) continue;
      seenEpToks.add(tok);
      if (!qTokens.has(tok) && !dialogueToks.has(tok)) continue;
      const df = useTokIdf ? (tokDf.get(tok) || 1) : 1;
      const idf = useTokIdf ? Math.log(1 + (totalEps - df + 0.5) / (df + 0.5)) : 1.0;
      const turnMult = latestToks.has(tok) ? 1.35 : (dialogueToks.has(tok) ? 1.0 : 0.55);
      weightedHits += idf * turnMult;
      if (dialogueToks.has(tok) && (!useTokIdf || (df / totalEps) <= 0.35)) {
        specificDialogueHits++;
      }
    }
    if (epTokens.length > 0) {
      score += (weightedHits / Math.sqrt(epTokens.length + 6)) * 4.2;
    }
    // Only boost open hooks on specific entity or low-DF dialogue overlap (never generic high-DF banter)
    if (!ep.trigger && getEffectiveHookStatus(ep) === 'open' && !ep.dormant && (hasSpecificFocusEntity || specificDialogueHits > 0)) {
      score += 0.9;
    }
    if (ep.importance === 'milestone') score += 0.75;
    else if (ep.importance === 'high') score += 0.35;
    if (ep.pinned) score += 10.0;

    directScores.set(ep.id, score);
  }

  // Stage 2: 1-hop global associative diffusion across shared entities/concepts/causal links
  // (No 80-floor cutoff! Distant Chekhov's guns bridge directly via shared entity/concept!)
  const seeds = [...candidates]
    .sort((a, b) => (directScores.get(b.id) || 0) - (directScores.get(a.id) || 0))
    .slice(0, 4)
    .filter((ep) => (directScores.get(ep.id) || 0) > 1.2);

  const seedConceptWeights = new Map();
  const seedCausalTargets = new Set();
  for (const seed of seeds) {
    const base = directScores.get(seed.id) || 0;
    for (const c of seed.concepts || []) {
      seedConceptWeights.set(c, Math.max(seedConceptWeights.get(c) || 0, base * 0.28));
    }
    for (const ent of seed.entities || []) {
      const canon = resolveCanonicalName(ledger.aliases, ent);
      if (!focusSet.has(canon)) {
        seedConceptWeights.set(`ent:${canon}`, Math.max(seedConceptWeights.get(`ent:${canon}`) || 0, base * 0.22));
      }
    }
    for (const causeId of seed.causedBy || []) seedCausalTargets.add(causeId);
  }

  const finalScored = candidates.map((ep) => {
    let score = directScores.get(ep.id) || 0;
    for (const c of ep.concepts || []) {
      score += seedConceptWeights.get(c) || 0;
    }
    for (const ent of ep.entities || []) {
      const canon = resolveCanonicalName(ledger.aliases, ent);
      score += seedConceptWeights.get(`ent:${canon}`) || 0;
    }
    if (seedCausalTargets.has(ep.id)) score += 1.8;
    return { ep, score: score * weight(ep), base: score };
  });

  return finalScored
    .filter((x) => x.score > 0.65)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map((x) => {
      LAST_LOCAL_SCORE_MAP.set(x.ep, x.base);
      return x.ep;
    });
}

/**
 * Opt-in experimental anaphora ID-whitelist query rewrite (default OFF).
 * Strictly conjunctive trigger: explicit toggle + anaphora without explicit entity + low local confidence
 * + >=2.5s remaining deadline + 3-turn cooldown + non-st_current logistics API.
 * Output is restricted to closed entity/chapter ID whitelists to eliminate prompt-injection surface.
 */
async function runExperimentalAnaphoraRewrite({
  ledger,
  queryInfo,
  localHits,
  currentTurn,
  visibleStartTurn,
  chat,
  settings,
  deadline,
  verifyStillCurrent,
  privacy,
  llmFn = callLogisticsLlm,
}) {
  if (!settings?.experimentalQueryRewrite) return [];
  if (!queryInfo?.hasAnaphora || queryInfo.hasDirectEntityInLatest) return [];
  const topLocalScore = Math.max(0, ...localHits.map(ep => LAST_LOCAL_SCORE_MAP.get(ep) || 0));
  if (localHits.length > 0 && topLocalScore >= 2.2) return [];
  const remMs = deadline - Date.now();
  if (remMs < 2500) return [];
  const lastTurn = REWRITE_COOLDOWN_MAP.get(ledger);
  if (Number.isInteger(lastTurn) && Math.abs(currentTurn - lastTurn) < 3) return [];
  const api = settings.logisticsApi;
  if (!api || api.source === 'st_current' || !api.baseUrl || !api.model) return [];
  if (!verifyStillCurrent()) return [];

  // Request-side privacy guard: only include entities with visible, loaded dossier sources & safe chapters!
  const entityWhitelist = Object.keys(visibleModelState(ledger, chat, currentTurn).dossiers).filter(privacy.safeText).slice(-40);
  const safeChapters = getEffectiveChapters(ledger, chat, { maxTurn: currentTurn, excludeUnloaded: true })
    .filter(ch => privacy.safeText(ch.title)).slice(-30);
  if (entityWhitelist.length === 0 && safeChapters.length === 0) return [];

  REWRITE_COOLDOWN_MAP.set(ledger, currentTurn);
  const timeoutMs = Math.min(1500, Math.max(400, remMs - 800));
  const entitySet = new Set(entityWhitelist);
  const chapterById = new Map(safeChapters.map((c) => [c.id, c]));

  const sys = '你是记忆指代消歧选择器。只从给定白名单中挑选与当前对话隐晦指代最相关的实体名和章节ID，严禁编造白名单以外的任何词。只输出 JSON：{"entities":[],"chapterIds":[]}';
  const usr = [
    `当前对话：${queryInfo.rawQueryText.slice(-360)}`,
    entityWhitelist.length ? `实体白名单：${entityWhitelist.join('、')}` : '',
    safeChapters.length ? `章节白名单：\n${safeChapters.map((c) => `${c.id}: 《${c.title}》`).join('\n')}` : '',
  ].filter(Boolean).join('\n');

  const messages = [{ role: 'system', content: sys }, { role: 'user', content: usr }];
  const refreshMessages = () => {
    if (!verifyStillCurrent()) throw new Error('召回来源已变动');
    return messages;
  };
  try {
    const raw = await llmFn(messages, { ...api, maxTokens: 160 }, { timeoutMs, refreshMessages });
    const parsed = JSON.parse(sanitizeJsonStringLiterals(extractJsonObjectString(raw)));
    const pickedEntities = new Set(
      (Array.isArray(parsed?.entities) ? parsed.entities : [])
        .map((e) => resolveCanonicalName(ledger.aliases, e))
        .filter((e) => entitySet.has(e))
        .slice(0, 3),
    );
    const pickedChapterEpIds = new Set();
    for (const cid of (Array.isArray(parsed?.chapterIds) ? parsed.chapterIds : []).slice(0, 2)) {
      const ch = chapterById.get(String(cid || '').trim());
      if (ch) {
        for (const epId of ch.sourceEpIds || []) pickedChapterEpIds.add(epId);
      }
    }
    if (pickedEntities.size === 0 && pickedChapterEpIds.size === 0) return [];

    const scored = [];
    for (const ep of ledger.episodes || []) {
      if (!canRecallEpisode(ep, currentTurn, visibleStartTurn, chat) || !privacy.safeEpisode(ep)) continue;
      let w = pickedChapterEpIds.has(ep.id) ? 1.5 : 0;
      for (const e of ep.entities || []) {
        if (pickedEntities.has(resolveCanonicalName(ledger.aliases, e))) w += 1.2;
      }
      if (w > 0) scored.push({ ep, w });
    }
    return scored
      .sort((a, b) => (b.w - a.w) || (b.ep.startTurn - a.ep.startTurn))
      .slice(0, 6)
      .map((x) => x.ep);
  } catch {
    return [];
  }
}

function canRecallRawChunk(chunk, currentTurn, fullVisibleStartTurn, chat) {
  if (!chunk || chunk.turn > currentTurn) return false;
  if (chat && !isEligibleForMemory(chat[chunk.turn])) return false;
  const isHiddenFloor = Boolean(chat?.[chunk.turn]?.is_system);
  return isHiddenFloor || chunk.turn < fullVisibleStartTurn;
}

/**
 * Scores archived L1 verbatim dialogue chunks for specific detail overlap with recent dialogue.
 * Requires specific content token overlap (beyond omnipresent scene character names) and boosts
 * details that were omitted by the turn's L2 episode summary.
 */
export function scoreRawChunksLocally(eligibleChunks, ledger, queryInfo, {
  topK = 8,
  chunkTokensMap = null,
  chunkTokenLenMap = null,
  chunkDf = null,
  tokenToChunks = null,
  totalCorpusChunks = 0,
  episodeTokensByTurn = null,
} = {}) {
  if (!Array.isArray(eligibleChunks) || eligibleChunks.length === 0) return [];
  const rawTokens = queryInfo.dialogueTokens || new Set(tokenizeForRecall(queryInfo.rawQueryText));
  if (rawTokens.size === 0) return [];
  const latestTokens = queryInfo.latestTurnTokens || rawTokens;

  const rosterNameTokens = queryInfo.rosterNameTokens || new Set();
  const specificQueryTokens = new Set([...rawTokens].filter((t) => !rosterNameTokens.has(t)));
  if (specificQueryTokens.size === 0) return [];

  const epTokByTurn = episodeTokensByTurn || getCachedEpisodeIndex(ledger).episodeTokensByTurn;
  const corpusSize = Math.max(totalCorpusChunks, eligibleChunks.length);
  const useDfStats = Boolean(chunkDf && corpusSize >= 10);
  const rareDfCeiling = Math.max(3, Math.ceil(corpusSize * 0.02));
  const latestTextLen = (queryInfo.latestTurnText || '').trim().length;
  const preferLatestOnly = latestTextLen >= 25 && [...latestTokens].some((t) => specificQueryTokens.has(t));

  // Fast O(queryTokens × postingList) inverted-index accumulation on large corpora (avoids scanning 2,000+ chunks × 150 tokens)
  if (tokenToChunks && chunkTokenLenMap && useDfStats && eligibleChunks.length > 64) {
    const eligibleSet = new Set(eligibleChunks);
    const accMap = new Map();
    const activeTokens = preferLatestOnly
      ? [...specificQueryTokens].filter((tok) => latestTokens.has(tok) || (chunkDf.get(tok) || 0) <= rareDfCeiling)
      : [...specificQueryTokens];

    for (const tok of activeTokens) {
      const df = chunkDf.get(tok) || 0;
      if (!df || (df / corpusSize) > 0.25) continue;
      const list = tokenToChunks.get(tok);
      if (!list) continue;
      const idf = Math.log((corpusSize + 1) / (df + 0.5));
      const ratio = df / corpusSize;
      const isRare = tok.length >= 2 && df <= rareDfCeiling && ratio <= 0.10;
      const isLong = tok.length >= 3;
      const turnWeight = latestTokens.has(tok) ? 1.8 : 0.4;

      for (const chunk of list) {
        if (!eligibleSet.has(chunk)) continue;
        let acc = accMap.get(chunk);
        if (!acc) {
          acc = { idfSum: 0, specificHits: 0, novelHits: 0, hasLongTokenHit: false, hasRarePropHit: false };
          accMap.set(chunk, acc);
        }
        const covered = Boolean(epTokByTurn.get(chunk.turn)?.has(tok));
        const noveltyWeight = covered ? 0.30 : 1.75;
        acc.idfSum += idf * turnWeight * noveltyWeight;
        acc.specificHits++;
        if (isLong) acc.hasLongTokenHit = true;
        if (!covered) {
          acc.novelHits++;
          if (isRare) acc.hasRarePropHit = true;
        }
      }
    }

    const scored = [];
    for (const [chunk, acc] of accMap.entries()) {
      if (acc.specificHits < 2 && !acc.hasLongTokenHit && !acc.hasRarePropHit) continue;
      const tokLen = chunkTokenLenMap.get(chunk.key) || 1;
      const score = (acc.idfSum / Math.sqrt(tokLen + 8)) * 3.5
        + (acc.hasRarePropHit ? 2.6 : 0)
        + (acc.novelHits > 0 ? 0.6 : 0);
      if (score >= 0.85) scored.push({ chunk, score });
    }
    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, topK)
      .map((x) => x.chunk);
  }

  const scored = [];
  for (const chunk of eligibleChunks) {
    const cTokens = chunkTokensMap?.get(chunk.key) || tokenizeForRecall(chunk.text);
    if (cTokens.length === 0) continue;
    const matchedRaw = new Set();
    const matchedSpecific = new Set();
    const novelSpecific = new Set();
    let idfSum = 0;
    let hasLongTokenHit = false;
    let hasRarePropHit = false;
    const coveredEpToks = epTokByTurn.get(chunk.turn);

    for (const tok of cTokens) {
      if (!rawTokens.has(tok)) continue;
      matchedRaw.add(tok);
      if (!specificQueryTokens.has(tok) || matchedSpecific.has(tok)) continue;
      matchedSpecific.add(tok);
      if (tok.length >= 3) hasLongTokenHit = true;

      let idf = 1.6;
      let isRare = false;
      if (useDfStats) {
        const df = chunkDf.get(tok) || 1;
        const ratio = df / corpusSize;
        if (ratio > 0.25) {
          idf = 0.08;
        } else {
          idf = Math.log((corpusSize + 1) / (df + 0.5));
          isRare = tok.length >= 2 && df <= rareDfCeiling && ratio <= 0.10;
        }
      }
      const covered = Boolean(coveredEpToks && coveredEpToks.has(tok));
      const turnWeight = latestTokens.has(tok) ? 1.8 : 0.45;
      const noveltyWeight = covered ? 0.35 : 1.7;
      idfSum += idf * turnWeight * noveltyWeight;
      if (!covered) {
        novelSpecific.add(tok);
        if (isRare) hasRarePropHit = true;
      }
    }

    const rawHits = matchedRaw.size;
    const specificHits = matchedSpecific.size;
    const novelHits = novelSpecific.size;
    if (specificHits < 2 && !hasLongTokenHit && !hasRarePropHit) continue;
    const score = ((idfSum + rawHits * 0.2) / Math.sqrt(cTokens.length + 8)) * 3.5
      + (hasRarePropHit ? 2.6 : 0)
      + (novelHits > 0 ? 0.6 : 0);
    if (score >= 0.85) {
      scored.push({ chunk, score });
    }
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map((x) => x.chunk);
}

function dedupeChunksAgainstEpisodes(chunks, selectedEpisodes) {
  if (!Array.isArray(chunks) || chunks.length === 0) return [];
  const norm = (s) => String(s ?? '').replace(/[\s「」『』“”"'，。！？、；：,.!?;:]/g, '');
  const coveredBlobs = (selectedEpisodes || []).map((ep) => norm(
    `${ep.summary || ''} ${(ep.quotes || []).join(' ')}`,
  )).filter(Boolean);

  return chunks.filter((c) => {
    const nc = norm(c.text);
    if (!nc) return false;
    return !coveredBlobs.some((blob) => blob.includes(nc));
  });
}

function isRealVector(vec, expectedDim) {
  return Array.isArray(vec)
    && expectedDim > 1
    && vec.length === expectedDim
    && vec.some((x) => Number.isFinite(x) && Math.abs(x) > 1e-9);
}

/**
 * Local relevance scorer for active facts (non-relation traits, secrets, abilities, and relations)
 * so directly queried facts surface even when dossiers or omnipresent characters crowd the block.
 */
export function scoreFactsLocally(ledger, queryInfo, {
  currentTurn,
  chat = null,
  topK = 8,
  userName = '',
  allowed = factAudience(ledger, chat, currentTurn, userName, visibleModelState(ledger, chat, currentTurn).scene),
} = {}) {
  const activeFacts = getActiveFactsAtTurn(ledger, currentTurn).filter(f => isRecallableFact(f, chat, ledger, currentTurn, allowed));
  if (activeFacts.length === 0) return [];
  const dialogueToks = queryInfo.dialogueTokens || new Set(tokenizeForRecall(queryInfo.rawQueryText));
  const latestToks = queryInfo.latestTurnTokens || dialogueToks;
  const focusSet = new Set(queryInfo.focusEntities || []);
  const total = activeFacts.length;

  const factTokDf = new Map();
  const factTokensList = activeFacts.map((f) => {
    const toks = new Set(tokenizeForRecall(`${f.subject} ${f.target || ''} ${f.predicate} ${f.object} ${f.trend || ''}`));
    for (const t of toks) factTokDf.set(t, (factTokDf.get(t) || 0) + 1);
    return toks;
  });

  const scored = [];
  for (let i = 0; i < activeFacts.length; i++) {
    const f = activeFacts[i];
    const subj = resolveCanonicalName(ledger.aliases, f.subject);
    const tgt = f.target ? resolveCanonicalName(ledger.aliases, f.target) : '';
    let lexScore = 0;
    let specificHits = 0;
    for (const tok of factTokensList[i]) {
      if (!dialogueToks.has(tok)) continue;
      const df = factTokDf.get(tok) || 1;
      const idf = total >= 5 ? Math.log(1 + (total - df + 0.5) / (df + 0.5)) : 1.0;
      lexScore += idf * (latestToks.has(tok) ? 1.5 : 0.8);
      if (total < 10 || (df / total) <= 0.45) specificHits++;
    }
    if (specificHits === 0) continue;
    const entityBoost = (focusSet.has(subj) ? 1.2 : 0) + (tgt && focusSet.has(tgt) ? 1.0 : 0);
    scored.push({ fact: f, score: lexScore + entityBoost + (f.pinned ? 1.0 : 0) });
  }
  return scored
    .sort((a, b) => (b.score - a.score) || ((b.fact.validFromTurn || 0) - (a.fact.validFromTurn || 0)))
    .slice(0, topK)
    .map((x) => x.fact);
}

/**
 * Combines TriviumDB's native cognitive searchAdvanced (Vector + BM25 + 2-hop Graph PPR +
 * DPP diversity + Refractory Fatigue) with local alias/hook associative scoring via RRF,
 * plus L1 verbatim chunk fallback and optional cross-encoder Reranker diagnostics.
 */
export async function recallRelevantEpisodes({
  db,
  ledger,
  chat,
  currentTurn,
  settings,
  userName = '玩家',
  charName = '角色',
  topK = 6,
  maxRawChunks = 3,
  rerankFn = rerankDocuments,
  onStage = null,
  deadlineMs = null,
  verifyStillCurrent: isCurrent = () => true,
}) {
  const deadline = Number.isFinite(deadlineMs) ? deadlineMs : (Date.now() + RECALL_TOTAL_BUDGET_MS);
  const tagsKey = JSON.stringify(settings.ignoreTags);
  const verifyStillCurrent = () => isCurrent() && JSON.stringify(settings.ignoreTags) === tagsKey;
  const keepVisible = getEffectiveKeepVisible(ledger, settings);
  // Only skip echoing episodes from the immediate unhidden recent tail (last ~6 turns)
  // unless the floor was already auto-hidden (`is_system === true`).
  const immediateTailWindow = Math.min(keepVisible, 6);
  const visibleStartTurn = Math.max(0, currentTurn - immediateTailWindow + 1);
  const fullVisibleStartTurn = Math.max(0, currentTurn - keepVisible + 1);

  const effectiveEmbApi = resolveEffectiveSubApi(settings.embeddingApi, settings.logisticsApi);
  const effectiveRerankApi = resolveEffectiveSubApi(settings.rerankApi, effectiveEmbApi, settings.logisticsApi);

  onStage?.({
    stage: 'searching',
    useVec: Boolean(effectiveEmbApi?.enabled && effectiveEmbApi?.dims > 0),
  });
  if (!verifyStillCurrent()) return null;

  const rerankEnabled = Boolean(effectiveRerankApi?.enabled && effectiveRerankApi?.model);
  const candidateLimit = rerankEnabled
    ? Math.max(18, topK * 3)
    : Math.max(topK * 2, 10);
  const enableRawChunks = settings.enableRawChunkFallback !== false && maxRawChunks > 0;
  const rawCandidateLimit = rerankEnabled ? Math.max(8, maxRawChunks * 3) : Math.max(6, maxRawChunks * 2);

  const model = visibleModelState(ledger, chat, currentTurn);
  const allowed = factAudience(ledger, chat, currentTurn, userName, model.scene);
  const privacy = memoryPrivacy(ledger, allowed, chat);
  const queryInfo = buildRecallQuery(chat, ledger, currentTurn, userName, model, allowed, privacy, settings);
  const epIndex = getCachedEpisodeIndex(ledger);
  const weight = citationWeights(chat, currentTurn, epIndex, settings);
  const participantHooks = selectParticipantOpenHooks(ledger, queryInfo, {
    currentTurn,
    visibleStartTurn,
    chat,
    epIndex,
    weight,
    safeEpisode: privacy.safeEpisode,
    limit: 2,
  });

  const localHits = scoreEpisodesLocally(ledger, queryInfo, {
    currentTurn,
    visibleStartTurn,
    chat,
    topK: candidateLimit,
    epIndex,
    weight,
    safeEpisode: privacy.safeEpisode,
  });

  const manualHideFp = buildManualHideFingerprint(chat, currentTurn);
  const archiveIndex = (enableRawChunks && Array.isArray(chat) && ledger.lastExtractedTurn >= 0)
    ? getCachedArchiveIndex(chat, Math.min(currentTurn, ledger.lastExtractedTurn), {
      userName: userName || '玩家',
      charName: charName || '角色',
      ignoreTags: settings.ignoreTags,
    })
    : { chunks: [], chunkTokensMap: new Map(), chunkTokenLenMap: new Map(), chunkDf: new Map(), tokenToChunks: new Map() };
  const eligibleChunks = archiveIndex.chunks.filter(c => canRecallRawChunk(c, currentTurn, fullVisibleStartTurn, chat)
    && privacy.safeChunk(c));
  const chunkByKey = new Map(eligibleChunks.map((c) => [c.key, c]));
  const localChunkHits = enableRawChunks
    ? scoreRawChunksLocally(eligibleChunks, ledger, queryInfo, {
      topK: rawCandidateLimit,
      chunkTokensMap: archiveIndex.chunkTokensMap,
      chunkTokenLenMap: archiveIndex.chunkTokenLenMap,
      chunkDf: archiveIndex.chunkDf,
      tokenToChunks: archiveIndex.tokenToChunks,
      totalCorpusChunks: archiveIndex.chunks.length,
      episodeTokensByTurn: epIndex.episodeTokensByTurn,
    })
    : [];

  const localFactHits = scoreFactsLocally(ledger, queryInfo, {
    currentTurn,
    allowed,
    chat,
    topK: 8,
  });

  let dbInvalid = false;
  let dbEpisodeIds = [];
  let dbChunkKeys = [];
  let dbFactIds = [];
  let hasRealQueryVec = false;
  let hasRealChunkVec = false;
  if (db && ((ledger.episodes?.length || 0) > 0 || (ledger.facts?.length || 0) > 0 || eligibleChunks.length > 0)) {
    try {
      let queryVec = null;
      const expectedDim = Number(db.dim) || Number(ledger.indexMeta?.dim) || 0;
      const embTimeout = Math.min(RECALL_EMBED_TIMEOUT_MS, deadline - Date.now());
      const needQueryVec = (ledger.episodes?.length || 0) > 0
        || (ledger.facts?.length || 0) > 0
        || (eligibleChunks.length > 0 && Boolean(effectiveEmbApi?.embedRawChunks));
      if (needQueryVec && effectiveEmbApi?.enabled && effectiveEmbApi?.dims > 0 && expectedDim > 1 && (queryInfo.focusedQueryText || queryInfo.augmentedQueryText).trim() && embTimeout >= 400) {
        try {
          const vecs = await embedTexts([queryInfo.focusedQueryText || queryInfo.augmentedQueryText], effectiveEmbApi, {
            timeoutMs: embTimeout,
          });
          if (isRealVector(vecs[0], expectedDim)) {
            queryVec = vecs[0];
            hasRealQueryVec = true;
          }
        } catch (err) {
          console.warn('[TT-Memory] Query embedding failed, using text search:', err?.message || err);
        }
        if (!verifyStillCurrent()) return null;
      }

      // Split TriviumDB searchAdvanced per kind so episodes, facts, and raw_chunks have separate quotas
      // and NEVER enable DPP on non-vector/placeholder branches (avoids TriviumDB dpp_greedy degeneracy on identical e0 vectors!).
      const dbTimeout = Math.min(RECALL_DB_TIMEOUT_MS, deadline - Date.now());
      if (dbTimeout >= 250) {
        const searchCommon = {
          queryText: queryInfo.augmentedQueryText.slice(0, 600),
          recallK: Math.max(24, topK * 6),
          rerankK: Math.max(16, topK * 4),
          expandDepth: 2,
          edgeDirection: 'both',
          enableAdvancedPipeline: true,
          enableTextHybridSearch: true,
          enableDpp: hasRealQueryVec,
          enableRefractoryFatigue: true,
        };
        const queries = [];
        if ((ledger.episodes?.length || 0) > 0) {
          queries.push(
            db.searchAdvanced(queryVec, {
              ...searchCommon,
              enableDpp: hasRealQueryVec,
              topK: candidateLimit,
              payloadFilter: { kind: 'episode', recallable: true, startTurn: { $lte: currentTurn } },
            }).then((adv) => ({ kind: 'episode', adv })),
          );
        }
        if ((ledger.facts?.length || 0) > 0) {
          // Reuse existing v1.2.4 fact nodes with 0 rebuild (legacy fact payloads do not carry `recallable: true`).
          // Use topK=24 so retired historical facts in DB cannot crowd out active facts before activeFactById filtering!
          queries.push(
            db.searchAdvanced(queryVec, {
              ...searchCommon,
              enableDpp: hasRealQueryVec,
              topK: 24,
              payloadFilter: { kind: 'fact' },
            }).then((adv) => ({ kind: 'fact', adv })),
          );
        }
        if (eligibleChunks.length > 0) {
          const rawQueryText = (queryInfo.latestTurnText || queryInfo.rawQueryText || queryInfo.augmentedQueryText).slice(-500);
          // Only pass vector similarity & DPP to L1 raw_chunk search when raw chunks are explicitly embedded!
          const chunkQueryVec = effectiveEmbApi?.embedRawChunks && hasRealQueryVec ? queryVec : null;
          hasRealChunkVec = Boolean(chunkQueryVec);
          queries.push(
            db.searchAdvanced(chunkQueryVec, {
              ...searchCommon,
              enableDpp: hasRealChunkVec,
              queryText: rawQueryText,
              topK: rawCandidateLimit,
              payloadFilter: { kind: 'raw_chunk', recallable: true, startTurn: { $lte: currentTurn } },
            }).then((adv) => ({ kind: 'raw_chunk', adv })),
          );
        }
        const settled = await raceWithTimeout(Promise.allSettled(queries), dbTimeout, 'TriviumDB 检索超时');
        dbInvalid = settled.length > 0 && settled.every(({ status, reason }) => status === 'rejected'
          && (reason?.status === 404 || /\b404\b|\bnot open(?:ed)?\b/i.test(String(reason?.message ?? reason))));
        for (const item of settled) {
          if (item.status !== 'fulfilled') continue;
          const r = item.value;
          const hits = Array.isArray(r?.adv?.hits) ? r.adv.hits : [];
          if (r.kind === 'episode') {
            dbEpisodeIds = [...new Set(hits.map((h) => h?.payload?.epId).filter(Boolean))];
          } else if (r.kind === 'fact') {
            dbFactIds = [...new Set(hits.map((h) => h?.payload?.factId).filter(Boolean))];
          } else if (r.kind === 'raw_chunk') {
            dbChunkKeys = [...new Set(hits.map((h) => h?.payload?.chunkKey).filter(Boolean))];
          }
        }
      }
    } catch (err) {
      console.warn('[TT-Memory] TriviumDB searchAdvanced fallback to local recall:', err?.message || err);
    }
  }
  if (!verifyStillCurrent()) return null;

  // Fuse DB fact hits + local fact relevance hits via RRF, strictly re-validating against live active facts & manual hide
  const activeFactById = new Map(
    getActiveFactsAtTurn(ledger, currentTurn)
      .filter(f => isRecallableFact(f, chat, ledger, currentTurn, allowed))
      .map((f) => [f.id, f]),
  );
  const factRrfScores = new Map();
  const K = 20;
  dbFactIds.forEach((id, rank) => {
    if (!activeFactById.has(id)) return;
    factRrfScores.set(id, (factRrfScores.get(id) || 0) + 1.1 / (K + rank + 1));
  });
  localFactHits.forEach((f, rank) => {
    if (!activeFactById.has(f.id)) return;
    factRrfScores.set(f.id, (factRrfScores.get(f.id) || 0) + 1.0 / (K + rank + 1));
  });
  const recalledFactIds = Array.from(factRrfScores.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([id]) => id);

  // Reciprocal Rank Fusion (RRF) over TriviumDB hits + local associative hits
  const epById = new Map((ledger.episodes || []).map((ep) => [ep.id, ep]));
  const rrfScores = new Map();

  dbEpisodeIds.forEach((id, rank) => {
    const ep = epById.get(id);
    if (!canRecallEpisode(ep, currentTurn, visibleStartTurn, chat) || !privacy.safeEpisode(ep)) return;
    rrfScores.set(id, (rrfScores.get(id) || 0) + 1.15 / (K + rank + 1));
  });

  localHits.forEach((ep, rank) => {
    rrfScores.set(ep.id, (rrfScores.get(ep.id) || 0) + 1.0 / (K + rank + 1));
  });

  // Optional opt-in anaphora ID-whitelist rewrite (default OFF; RRF weight 0.8, never replaces original query)
  const rewriteHits = await runExperimentalAnaphoraRewrite({
    ledger,
    queryInfo,
    localHits,
    currentTurn,
    visibleStartTurn,
    chat,
    settings,
    deadline,
    verifyStillCurrent: () => verifyStillCurrent() && buildManualHideFingerprint(chat, currentTurn) === manualHideFp,
    privacy,
  });
  if (!verifyStillCurrent()) return null;
  rewriteHits.forEach((ep, rank) => {
    rrfScores.set(ep.id, (rrfScores.get(ep.id) || 0) + 0.8 / (K + rank + 1));
  });

  // Local-only order already includes citation weight. Fusion otherwise discards the magnitude.
  if (dbEpisodeIds.length || rewriteHits.length) {
    for (const [id, score] of rrfScores) rrfScores.set(id, score * weight(epById.get(id)));
  }
  const rrfCandidates = Array.from(rrfScores.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, candidateLimit)
    .map(([id]) => epById.get(id))
    .filter(Boolean);

  // Two-gate filter for pure DB-only raw chunks:
  // Gate 1 (Pre-Rerank): DB-only chunks without local hit require THIS chunk to have specific low-DF token overlap or real L1 vector!
  const localChunkKeySet = new Set(localChunkHits.map((c) => c.key));
  const { rosterNameTokens } = queryInfo;
  const latestSpecificTokens = new Set(
    [...(queryInfo.dialogueTokens || [])].filter((t) => !rosterNameTokens.has(t)),
  );
  const totalChunks = Math.max(1, archiveIndex.chunks.length);
  const dbChunkSpecificHitCount = new Map();
  const chunkRrfScores = new Map();
  dbChunkKeys.forEach((key, rank) => {
    const c = chunkByKey.get(key);
    if (!c) return;
    if (!localChunkKeySet.has(key)) {
      // Banter turns with no specific intent never pull DB-only ancient chunks
      if (latestSpecificTokens.size === 0) return;
      const cToks = new Set(archiveIndex.chunkTokensMap.get(key) || tokenizeForRecall(c.text));
      let lowDfHits = 0;
      for (const t of latestSpecificTokens) {
        if (!cToks.has(t)) continue;
        const df = archiveIndex.chunkDf?.get(t) || 1;
        if (totalChunks < 8 || (df / totalChunks) <= 0.35) lowDfHits++;
      }
      dbChunkSpecificHitCount.set(key, lowDfHits);
      if (!hasRealChunkVec && lowDfHits < 1) return;
    }
    chunkRrfScores.set(key, (chunkRrfScores.get(key) || 0) + 1.0 / (K + rank + 1));
  });
  localChunkHits.forEach((c, rank) => {
    chunkRrfScores.set(c.key, (chunkRrfScores.get(c.key) || 0) + 1.2 / (K + rank + 1));
  });
  const rrfChunkCandidates = Array.from(chunkRrfScores.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, rawCandidateLimit)
    .map(([key]) => chunkByKey.get(key))
    .filter(Boolean);

  let rankedEpisodes = rrfCandidates;
  let rankedLimit = topK;
  // Gate 2 (No-Rerank fallback): pure DB-only chunks require real L1 vector, local hit, or >=2 specific low-DF overlaps IN THIS CHUNK!
  let rankedChunkPool = rrfChunkCandidates
    .filter((c) => localChunkKeySet.has(c.key) || hasRealChunkVec || (dbChunkSpecificHitCount.get(c.key) || 0) >= 2)
    .slice(0, maxRawChunks + 3);

  const minScore = Number.isFinite(Number(settings.rerankApi?.minScore))
    ? Number(settings.rerankApi.minScore)
    : 0.05;
  const rerankReport = {
    enabled: rerankEnabled,
    model: rerankEnabled ? String(settings.rerankApi.model) : '',
    status: rerankEnabled ? 'idle' : 'off',
    candidateEpisodes: rrfCandidates.length,
    candidateChunks: rrfChunkCandidates.length,
    keptEpisodes: 0,
    keptChunks: Math.min(maxRawChunks, rankedChunkPool.length),
    topScore: null,
    minScore,
    error: '',
  };

  const combined = [
    ...rrfCandidates.map((ep) => ({
      type: 'episode',
      item: ep,
      doc: [
        ep.title ? `《${ep.title}》` : '',
        ep.summary,
        ...(ep.quotes || []).map((q) => `「${q}」`),
        !ep.trigger && getEffectiveHookStatus(ep) === 'open' ? `伏笔：${ep.hook}` : '',
      ].filter(Boolean).join(' '),
    })),
    ...rrfChunkCandidates.map((c) => ({
      type: 'chunk',
      item: c,
      doc: `(#${c.turn + 1} ${c.speaker}) ${c.text}`,
    })),
  ];

  const liveCombined = combined.filter((entry) => (
    entry.type === 'episode'
      ? canRecallEpisode(entry.item, currentTurn, visibleStartTurn, chat)
      : canRecallRawChunk(entry.item, currentTurn, fullVisibleStartTurn, chat)
  ));

  if (rerankEnabled && liveCombined.length >= 1 && typeof rerankFn === 'function') {
    const rerankTimeout = Math.min(RECALL_RERANK_TIMEOUT_MS, deadline - Date.now());
    if (buildManualHideFingerprint(chat, currentTurn) !== manualHideFp) {
      // Manual /hide occurred mid-flight: abort remote rerank so newly hidden recent dialogue is NEVER sent as query!
      rerankReport.status = 'skipped';
    } else if (rerankTimeout < 500) {
      rerankReport.status = 'error';
      rerankReport.error = '总召回耗时接近上限，本次跳过精排直接采用 RRF 排序';
    } else {
      onStage?.({
        stage: 'reranking',
        candidateCount: liveCombined.length,
        model: effectiveRerankApi.model,
      });
      if (!verifyStillCurrent()) return null;
      try {
        // Unified focused reranker query leads with latest turn + active roster/hooks so T-2/T-1 boilerplate cannot dilute current-turn props
        const rerankQuery = (queryInfo.focusedQueryText || queryInfo.latestTurnText || queryInfo.rawQueryText).slice(0, 600);
        const desiredTop = Math.min(topK, Math.max(1, Math.floor(Number(effectiveRerankApi.topN)) || topK));
        const needPool = liveCombined.some(x => x.type === 'chunk' || x.item.pinned || x.item.trigger
          || participantHooks.includes(x.item) || weight(x.item) !== 1);
        const requestTopN = needPool ? liveCombined.length : Math.min(liveCombined.length, desiredTop);

        const ranked = await rerankFn(rerankQuery, liveCombined.map((x) => x.doc), {
          ...effectiveRerankApi,
          topN: requestTopN,
        }, { timeoutMs: rerankTimeout });

        const seen = new Set();
        const valid = ranked
          .filter((r) => Number.isInteger(r?.index) && r.index >= 0 && r.index < liveCombined.length && Number.isFinite(r.score))
          .sort((a, b) => b.score - a.score)
          .filter((r) => {
            if (seen.has(r.index)) return false;
            seen.add(r.index);
            return true;
          });
        if (!valid.length) throw new Error('重排接口未返回有效评分或索引');

        rankedEpisodes = valid
          .filter((r) => liveCombined[r.index].type === 'episode' && r.score >= minScore)
          .sort((a, b) => b.score * weight(liveCombined[b.index].item) - a.score * weight(liveCombined[a.index].item))
          .map((r) => liveCombined[r.index].item);
        rankedLimit = desiredTop;

        // Preserve RRF omitted-detail rank as a bounded tie-breaker when cross-encoder scores on L1 chunks are close
        const chunkRrfRank = new Map(rrfChunkCandidates.map((c, idx) => [c.key, idx]));
        const scoreSpan = valid.length >= 2 ? Math.max(0, valid[0].score - valid[valid.length - 1].score) : 0;
        const tieScale = (valid[0].score > 1.5 || valid[valid.length - 1].score < 0)
          ? Math.max(0.08, scoreSpan * 0.08)
          : 0.08;
        // Gate 2 (Post-Rerank): pure DB-only raw chunks require a stricter rerank threshold (>=0.25) when calibrated [0,1]
        const dbOnlyMinScore = (valid[0].score <= 1.2 && valid[valid.length - 1].score >= -0.05)
          ? Math.max(minScore, 0.25)
          : minScore;
        rankedChunkPool = valid
          .filter((r) => {
            if (liveCombined[r.index].type !== 'chunk') return false;
            const c = liveCombined[r.index].item;
            const floor = localChunkKeySet.has(c.key) ? minScore : dbOnlyMinScore;
            return r.score >= floor;
          })
          .map((r) => {
            const item = liveCombined[r.index].item;
            const rank = chunkRrfRank.get(item.key) ?? rrfChunkCandidates.length;
            return { item, fused: r.score + tieScale / (1 + rank) };
          })
          .sort((a, b) => b.fused - a.fused)
          .slice(0, maxRawChunks + 3)
          .map((x) => x.item);

        rerankReport.status = 'applied';
        rerankReport.topScore = Number(valid[0].score.toFixed(4));
      } catch (err) {
        rerankReport.status = 'error';
        rerankReport.error = String(err?.message || err);
        console.warn('[TT-Memory] Rerank failed, falling back to RRF ranking:', err?.message || err);
      }
      if (!verifyStillCurrent()) return null;
    }
  }

  // Re-validate against live chat in case manual-hide flags changed while awaiting async DB/Reranker
  const liveState = buildManualHideFingerprint(chat, currentTurn) === manualHideFp ? model : visibleModelState(ledger, chat, currentTurn);
  const liveAllowed = liveState === model ? allowed : factAudience(ledger, chat, currentTurn, userName, liveState.scene);
  const live = liveState === model ? privacy : memoryPrivacy(ledger, liveAllowed, chat);
  const triggeredHooks = evaluateHookTriggers(ledger, { chat, currentTurn, userName, visibleState: liveState, safeEpisode: live.safeEpisode });
  const liveEpisode = ep => canRecallEpisode(ep, currentTurn, visibleStartTurn, chat) && live.safeEpisode(ep);
  const liveParticipantHooks = participantHooks.filter(liveEpisode);
  // Keep the public Top-K and the live, score-qualified tail for cross-section deduplication.
  const episodePool = [...triggeredHooks, ...liveParticipantHooks];
  const seenEpIds = new Set(episodePool.map(ep => ep.id));
  let selectedCount = episodePool.length;
  for (const [rank, ep] of rankedEpisodes.entries()) {
    if (seenEpIds.has(ep.id) || !liveEpisode(ep)) continue;
    episodePool.push(ep);
    if (rank < rankedLimit) selectedCount++;
  }
  const finalEpisodes = episodePool.slice(0, Math.min(topK, selectedCount));
  rankedChunkPool = rankedChunkPool.filter(c => canRecallRawChunk(c, currentTurn, fullVisibleStartTurn, chat)
    && live.safeChunk(c));
  const finalRawChunks = rankedChunkPool.slice(0, maxRawChunks);
  rerankReport.keptEpisodes = finalEpisodes.length;
  rerankReport.keptChunks = finalRawChunks.length;

  return {
    dbInvalid,
    episodes: finalEpisodes,
    episodePool,
    topK,
    rankedLimit,
    participantHooks: liveParticipantHooks,
    triggeredHooks,
    rawChunks: finalRawChunks,
    rawChunkPool: rankedChunkPool,
    recalledFactIds: recalledFactIds.filter(id => {
      const f = activeFactById.get(id);
      return isRecallableFact(f, chat, ledger, currentTurn, liveAllowed);
    }),
    rerankReport,
    focusEntities: queryInfo.focusEntities,
    recentQueryText: queryInfo.rawQueryText,
    visibleStartTurn,
    queryPreview: queryInfo.augmentedQueryText.slice(0, 200),
  };
}

/**
 * Computes cache-friendly IN_CHAT injection depth:
 * Places memory right above the visible recent dialogue window (`boundary` mode)
 * so earlier prompt prefix cache stays stable while memory remains in the recency zone.
 */
export function computeInjectionDepth(chat, ledger, settings) {
  if (settings.injectionPlacement === 'tail') {
    return Math.max(1, Math.min(20, Number(settings.tailDepth) || 2));
  }
  const keepVisible = getEffectiveKeepVisible(ledger, settings);
  if (!Array.isArray(chat) || chat.length === 0) return 2;

  // Count contiguous visible tail; anchor at the hidden/visible seam when hidden floors exist, else cap at keepVisible
  let visibleCount = 0;
  let sawHiddenSeam = false;
  for (let i = chat.length - 1; i >= 0; i--) {
    if (!chat[i]?.is_system) {
      visibleCount++;
    } else if (visibleCount > 0) {
      sawHiddenSeam = true;
      break;
    }
  }
  return sawHiddenSeam
    ? Math.max(2, visibleCount)
    : Math.max(2, Math.min(keepVisible, visibleCount || keepVisible));
}

/**
 * Stateful recall coordinator managing speculative prefetch, same-turn swipe reuse,
 * and last-injection diagnostics for the Workbench UI preview tab.
 */
export class RecallCoordinator {
  constructor(onInvalidDb = null) {
    this.onInvalidDb = onInvalidDb;
    this.inflightPrefetch = null;
    this.lastCommit = null; // { signature, text, tokens, depth, episodes, focusEntities, timestamp }
    this.lastPreview = null;
    this.revision = 0;
    this.requestId = 0;
  }

  buildMainSignature(stableId, currentTurn, ledger, settings, chat, userName) {
    const rawFlag = settings?.enableRawChunkFallback !== false ? 'raw1' : 'raw0';
    const rrFlag = settings?.rerankApi?.enabled && settings?.rerankApi?.model
      ? `rr:${settings.rerankApi.model}`
      : 'rr:off';
    const scaleFlag = `sc:${settings?.memoryScale || 'standard'}`;
    const rwFlag = settings?.experimentalQueryRewrite ? 'rw1' : 'rw0';
    const chList = Array.isArray(ledger?.chapters) ? ledger.chapters : [];
    const chFlag = `ch:${chList.length}:${chList.at(-1)?.sourceFp || ''}:${chList.at(-1)?.status || ''}`;
    const mhFlag = `mh:${buildManualHideFingerprint(chat, currentTurn)}`;
    const window = [];
    for (let i = Math.max(0, currentTurn - 25); i <= currentTurn && i < chat?.length; i++) {
      const msg = chat[i];
      window.push(msg && !msg.is_system && isEligibleForMemory(msg) ? turnContentHash(msg) : '');
    }
    const { scene } = visibleModelState(ledger, chat, currentTurn);
    const audience = JSON.stringify([userName, chat?.[currentTurn]?.name, scene.presentRoster, scene.timeAndPlace, window, settings?.ignoreTags]);
    // A checkpoint-free swipe can keep the same watermark but has no trusted scene, aliases or RPG state.
    const checkpoint = ledger.undoLog?.at(-1)?.endTurn ?? ledger.sparseCheckpoints?.at(-1)?.endTurn ?? -1;
    return `${stableId}::${currentTurn}::${ledger.mode}::${ledger.lastExtractedTurn}::${ledger.nextSeq}::${checkpoint}::${rawFlag}::${rrFlag}::${scaleFlag}::${rwFlag}::${chFlag}::${mhFlag}::${audience}`;
  }

  parallelSignature(currentTurn, ledger, settings, chat) {
    if (!settings?.parallelMemory?.injectionEnabled || !ledger.parallelRecords?.length) return '';
    const tags = new Set(effectiveParallelTags(settings).map(tag => tag.toLowerCase()));
    const hashes = new Map(), visible = [], recent = [];
    for (const row of ledger.parallelRecords) {
      if (tags.has(row.tag.toLowerCase()) && isVisibleParallelRecord(row, chat, currentTurn, settings, hashes)) visible.push(row.id);
    }
    for (let i = Math.max(0, currentTurn - 5); i <= currentTurn && i < chat?.length; i++) {
      if (chat[i]?.is_system && isEligibleForMemory(chat[i])) recent.push(turnContentHash(chat[i]));
    }
    return `::par:${ledger.parallelRev}:${fnv1aHex(JSON.stringify([settings.parallelMemory, recent, [...hashes], visible]))}`;
  }

  buildTurnSignature(stableId, currentTurn, ledger, settings = null, chat = null, userName = '', parallelLedger = ledger) {
    return this.buildMainSignature(stableId, currentTurn, ledger, settings, chat, userName)
      + this.parallelSignature(currentTurn, parallelLedger || ledger, settings, chat);
  }

  invalidate() {
    this.revision++;
    this.requestId++;
    this.inflightPrefetch = null;
    this.lastCommit = null;
    this.lastPreview = null;
  }

  startPrefetch(params) {
    const sig = this.buildTurnSignature(params.stableId, params.currentTurn, params.ledger, params.settings, params.chat, params.userName, params.parallelLedger);
    if ((this.lastCommit?.signature === sig && !this.lastCommit.dbInvalid) || this.inflightPrefetch?.signature === sig) return;
    const pending = { signature: sig, promise: null };
    pending.promise = this.executeRecall(params)
      .catch((err) => {
        console.warn('[TT-Memory] Recall prefetch failed:', err?.message || err);
        return null;
      })
      .finally(() => {
        if (this.inflightPrefetch === pending) this.inflightPrefetch = null;
      });
    this.inflightPrefetch = pending;
  }

  async executeRecall({
    db,
    stableId,
    ledger,
    parallelLedger = ledger,
    chat,
    currentTurn,
    settings,
    userName = '',
    charName = '',
    isPreview = false,
    useStableChannel = false,
    onStage = null,
    deadlineMs = null,
  }) {
    const revision = this.revision;
    const requestId = isPreview ? this.requestId : ++this.requestId;
    const startedAt = Date.now();
    const mainSignature = this.buildMainSignature(stableId, currentTurn, ledger, settings, chat, userName);
    let effectiveUserName = userName;
    if (!effectiveUserName && Array.isArray(chat)) {
      for (let i = Math.min(chat.length - 1, currentTurn); i >= 0; i--) {
        if (chat[i]?.is_user && chat[i]?.name) {
          effectiveUserName = chat[i].name;
          break;
        }
      }
    }

    const recalled = await recallRelevantEpisodes({
      db,
      ledger,
      chat,
      currentTurn,
      settings,
      userName: effectiveUserName || '玩家',
      charName: charName || '角色',
      onStage,
      deadlineMs,
      verifyStillCurrent: () => this.revision === revision,
    });
    if (!recalled || this.revision !== revision) return null;
    if (recalled.dbInvalid) this.onInvalidDb?.(db);

    const stable = useStableChannel
      ? assembleStablePrefix({ ledger, settings, chat, maxTurn: currentTurn })
      : { text: '', tokens: 0, hash: '', pinnedEpisodeIds: [], pinnedFactIds: [], budgetTokens: 0 };
    const stableSurplusTokens = useStableChannel
      ? Math.max(0, (stable.budgetTokens || 0) - (stable.tokens || 0))
      : 0;

    const liveParallel = parallelLedger || ledger;
    const parallelRecords = settings.parallelMemory?.injectionEnabled
      ? recallParallelRecords({ ledger, parallelRecords: liveParallel.parallelRecords, chat, currentTurn, settings, focusEntities: recalled.focusEntities, userName: effectiveUserName }) : [];
    const assembled = assembleMemoryInjection({
      ledger,
      recalledEpisodes: recalled.episodePool,
      topK: recalled.topK,
      rankedLimit: recalled.rankedLimit,
      participantHooks: recalled.participantHooks || [],
      triggeredHooks: recalled.triggeredHooks,
      recalledRawChunks: recalled.rawChunkPool || recalled.rawChunks,
      recalledFactIds: recalled.recalledFactIds || [],
      recalledParallelRecords: parallelRecords,
      stablePinnedEpisodeIds: stable.pinnedEpisodeIds,
      stablePinnedFactIds: stable.pinnedFactIds,
      stableText: stable.text,
      stableSurplusTokens,
      focusEntities: recalled.focusEntities,
      recentQueryText: recalled.recentQueryText || '',
      currentTurn,
      settings,
      chat,
      userName: effectiveUserName,
    });

    const emittedEpisodes = assembled.emittedEpisodes || recalled.episodes;
    const emittedRawChunks = assembled.emittedRawChunks || [];
    const depth = computeInjectionDepth(chat, ledger, settings);
    const result = {
      // Parallel edits during main retrieval are already reflected in the synchronous selection above.
      signature: mainSignature + this.parallelSignature(currentTurn, liveParallel, settings, chat),
      dbInvalid: recalled.dbInvalid,
      text: assembled.text,
      tokens: assembled.tokens,
      stableText: stable.text,
      stableTokens: stable.tokens,
      stableHash: stable.hash,
      totalTokens: (assembled.tokens || 0) + (stable.tokens || 0),
      sections: {
        ...assembled.sections,
        stable: stable.text,
      },
      depth,
      episodes: emittedEpisodes,
      parallelRecords,
      triggeredHookIds: assembled.triggeredHookIds || [],
      rawChunks: emittedRawChunks,
      rerankReport: recalled.rerankReport
        ? { ...recalled.rerankReport, keptEpisodes: emittedEpisodes.length, keptChunks: emittedRawChunks.length }
        : null,
      focusEntities: recalled.focusEntities,
      elapsedMs: Math.max(1, Date.now() - startedAt),
      timestamp: Date.now(),
    };
    if (!isPreview && this.requestId === requestId) {
      this.lastCommit = result;
      this.lastPreview = result;
    } else if (isPreview) {
      this.lastPreview = result;
    }
    return result;
  }

  async prepareForGeneration(params, generationType = '') {
    const { stableId, ledger, currentTurn, settings, setPromptFn, setStablePromptFn } = params;
    const clearBoth = () => {
      setPromptFn?.('');
      setStablePromptFn?.('');
    };
    if (!settings?.enabled || !ledger) {
      this.invalidate();
      clearBoth();
      return null;
    }

    const effectiveParams = {
      ...params,
      useStableChannel: Boolean(setStablePromptFn || params.useStableChannel),
    };
    const sig = this.buildTurnSignature(stableId, currentTurn, ledger, settings, params.chat, params.userName, params.parallelLedger);
    const revision = this.revision;

    let result = null;
    if (this.lastCommit?.signature === sig && !this.lastCommit.dbInvalid) {
      result = this.lastCommit;
    } else if (this.inflightPrefetch?.signature === sig) {
      result = await this.inflightPrefetch.promise;
    } else {
      this.startPrefetch(effectiveParams);
      result = await this.inflightPrefetch.promise;
    }
    if (this.revision !== revision) {
      if (!this.lastCommit) clearBoth();
      return null;
    }
    const postSig = this.buildTurnSignature(stableId, currentTurn, ledger, settings, params.chat, params.userName, params.parallelLedger);
    if (result && result.signature !== postSig) {
      this.startPrefetch(effectiveParams);
      result = await this.inflightPrefetch?.promise;
      if (this.revision !== revision) {
        if (!this.lastCommit) clearBoth();
        return null;
      }
      const finalSig = this.buildTurnSignature(stableId, currentTurn, ledger, settings, params.chat, params.userName, params.parallelLedger);
      if (result && result.signature !== finalSig) {
        clearBoth();
        return null;
      }
    }
    if (!result || result !== this.lastCommit) {
      clearBoth();
      return null;
    }

    setStablePromptFn?.(
      result.stableText || '',
      STABLE_PROMPT_POSITION,
      0,
      settings.injectionRole ?? 0,
    );
    setPromptFn?.(
      result.text,
      IN_CHAT_POSITION,
      result.depth,
      settings.injectionRole ?? 0,
    );
    return result;
  }
}
