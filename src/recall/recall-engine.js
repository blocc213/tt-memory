// Hybrid associative recall engine (TriviumDB cognitive pipeline + alias-aware entity/CJK RRF),
// speculative prefetch, same-turn swipe cache, and cache-friendly boundary IN_CHAT injection.

import { cleanSourceMessageText } from '../ai/extractor.js';
import { embedTexts, rerankDocuments, resolveEffectiveSubApi } from '../ai/llm-client.js';
import { buildArchivedRawChunks } from '../core/chunker.js';
import { isEligibleForMemory, isEpisodeManuallyHidden, isUserManuallyHidden, OWNED_HIDE_FLAG } from '../core/hide-manager.js';
import { assembleMemoryInjection } from '../core/prompt-assembler.js';
import {
  getEffectiveKeepVisible,
  resolveCanonicalName,
} from '../core/state.js';

const RECALL_EMBED_TIMEOUT_MS = 3500;
const RECALL_DB_TIMEOUT_MS = 2000;
const RECALL_RERANK_TIMEOUT_MS = 3500;
const RECALL_TOTAL_BUDGET_MS = 5000;

// Warm-path WeakMap caches keyed by chat/ledger identity + live revision signature so 2,000-floor recall stays <15ms
const ARCHIVE_CHUNK_CACHE = new WeakMap();
const EPISODE_INDEX_CACHE = new WeakMap();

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
      || Boolean(m[OWNED_HIDE_FLAG]) !== r.owned
      || Boolean(m.is_user) !== r.is_user
      || (m.name || '') !== r.name
    ) {
      return false;
    }
  }
  return true;
}

function getCachedArchiveIndex(chat, maxArchiveTurn, { userName = '玩家', charName = '角色' } = {}) {
  if (!Array.isArray(chat) || maxArchiveTurn < 0) {
    return { chunks: [], chunkTokensMap: new Map(), chunkTokenLenMap: new Map(), chunkDf: new Map(), tokenToChunks: new Map() };
  }
  const cached = ARCHIVE_CHUNK_CACHE.get(chat);
  if (archiveInputsMatch(cached, chat, maxArchiveTurn, userName, charName)) return cached.value;

  const limit = Math.min(maxArchiveTurn, chat.length - 1);
  const refs = new Array(limit + 1);
  for (let i = 0; i <= limit; i++) {
    const m = chat[i];
    refs[i] = m
      ? {
        mes: m.mes,
        is_system: Boolean(m.is_system),
        owned: Boolean(m[OWNED_HIDE_FLAG]),
        is_user: Boolean(m.is_user),
        name: m.name || '',
      }
      : null;
  }

  const chunks = buildArchivedRawChunks(chat, maxArchiveTurn, { userName, charName });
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
  ARCHIVE_CHUNK_CACHE.set(chat, { maxArchiveTurn, userName, charName, refs, value });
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
  const episodeTokensByTurn = new Map();
  for (const ep of episodes) {
    const epToks = tokenizeForRecall(
      `${ep.title} ${ep.summary} ${(ep.quotes || []).join(' ')} ${(ep.concepts || []).join(' ')} ${ep.hook || ''}`,
    );
    episodeTokensMap.set(ep.id, epToks);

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

  const value = { episodeTokensMap, episodeEntityDf, episodeTokensByTurn };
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
const IN_CHAT_POSITION = 1;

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

/**
 * Builds recall query signals from recent 3 eligible turns + current scene roster & aliases.
 */
export function buildRecallQuery(chat, ledger, currentTurn) {
  const recentMessages = [];
  const hi = Math.min((chat?.length ?? 0) - 1, currentTurn);
  for (let i = hi; i >= 0 && recentMessages.length < 3; i--) {
    const msg = chat[i];
    if (!msg || !isEligibleForMemory(msg, { includeHidden: false })) continue;
    const cleaned = cleanSourceMessageText(msg.mes);
    if (!cleaned) continue;
    recentMessages.unshift({ turn: i, text: cleaned, isUser: Boolean(msg.is_user) });
  }

  const rawQueryText = recentMessages.map((m) => m.text).join('\n');
  const latestTurnText = recentMessages.at(-1)?.text || '';
  const earlierRecentText = recentMessages.slice(0, -1).map((m) => m.text).join('\n');
  const focusEntities = new Set();

  // 1. Present scene characters provide continuity even when dialogue uses pronouns ("她/那把伞")
  for (const p of ledger.scene?.presentRoster || []) {
    if (p?.name) focusEntities.add(resolveCanonicalName(ledger.aliases, p.name));
  }

  // 2. Match known canonical names & aliases mentioned in recent dialogue (require >=2 chars for substring match to avoid noise)
  const knownAliases = Object.entries(ledger.aliases || {});
  for (const [alias, canon] of knownAliases) {
    if (alias && [...alias].length >= 2 && rawQueryText.includes(alias)) {
      focusEntities.add(resolveCanonicalName(ledger.aliases, canon));
    }
  }
  for (const name of Object.keys(ledger.dossiers || {})) {
    if (name && [...name].length >= 2 && rawQueryText.includes(name)) {
      focusEntities.add(resolveCanonicalName(ledger.aliases, name));
    }
  }
  for (const ep of ledger.episodes || []) {
    for (const ent of ep.entities || []) {
      if (ent && [...ent].length >= 2 && rawQueryText.includes(ent)) {
        focusEntities.add(resolveCanonicalName(ledger.aliases, ent));
      }
    }
  }

  const entityList = Array.from(focusEntities).filter(Boolean);
  // Keep latest turn + active roster + hooks at the front so 600-char DB/embed/rerank queries never drown in T-2/T-1 boilerplate.
  // Only pull earlier turn text into focusedQueryText when the latest message is very short (e.g. "嗯？" / "然后呢？").
  const needEarlierContext = latestTurnText.trim().length < 25;
  const focusedQueryText = [
    latestTurnText.slice(-500),
    needEarlierContext ? earlierRecentText.slice(-220) : '',
    entityList.join(' '),
    ...(ledger.scene?.immediateHooks || []),
  ].filter(Boolean).join(' ');

  const augmentedQueryText = [
    latestTurnText.slice(-450),
    entityList.join(' '),
    ...(ledger.scene?.immediateHooks || []),
    earlierRecentText.slice(-240),
  ].filter(Boolean).join(' ');

  return {
    rawQueryText,
    latestTurnText,
    focusedQueryText,
    augmentedQueryText,
    focusEntities: entityList,
    latestTurnTokens: new Set(tokenizeForRecall(latestTurnText)),
    dialogueTokens: new Set(tokenizeForRecall(rawQueryText)),
    queryTokens: new Set(tokenizeForRecall(augmentedQueryText)),
  };
}

function canRecallEpisode(ep, currentTurn, visibleStartTurn, chat) {
  if (!ep || (ep.endTurn ?? ep.startTurn) > currentTurn) return false;
  if (chat && isEpisodeManuallyHidden(ep, chat)) return false;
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
    if (!ep.hook || ep.hookResolved) continue;
    if (!canRecallEpisode(ep, currentTurn, visibleStartTurn, chat)) continue;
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
    let lexicalOverlap = 0;
    for (const t of hookToks) {
      if (dialogueToks.has(t)) lexicalOverlap++;
    }
    if (!matchedSpecific && lexicalOverlap === 0) continue;
    const score = bestEntityIdf * 2.0 + lexicalOverlap * 1.4 + (ep.importance === 'milestone' ? 0.5 : 0);
    scored.push({ ep, score });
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
}) {
  const candidates = (ledger.episodes || []).filter((ep) => canRecallEpisode(ep, currentTurn, visibleStartTurn, chat));

  if (candidates.length === 0) return [];

  const idx = epIndex || getCachedEpisodeIndex(ledger);
  const totalEps = Math.max(1, (ledger.episodes || []).length);
  const focusSet = new Set(queryInfo.focusEntities);
  const qTokens = queryInfo.queryTokens;
  const dialogueToks = queryInfo.dialogueTokens || new Set(tokenizeForRecall(queryInfo.rawQueryText));

  // Stage 1: Direct lexical + IDF-weighted entity + grounded hook score
  const directScores = new Map();
  for (const ep of candidates) {
    let score = 0;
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
    let hits = 0;
    let dialogueHits = 0;
    for (const tok of epTokens) {
      if (qTokens.has(tok)) hits++;
      if (dialogueToks.has(tok)) dialogueHits++;
    }
    if (epTokens.length > 0) {
      score += (hits / Math.sqrt(epTokens.length + 6)) * 4.2;
    }
    // Only boost open hooks that relate to an active specific participant or actual dialogue tokens (never self-match or flood)
    if (ep.hook && !ep.hookResolved && (hasSpecificFocusEntity || dialogueHits > 0)) {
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
    return { ep, score };
  });

  return finalScored
    .filter((x) => x.score > 0.65)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map((x) => x.ep);
}

function canRecallRawChunk(chunk, currentTurn, fullVisibleStartTurn, chat) {
  if (!chunk || chunk.turn > currentTurn) return false;
  if (chat && isUserManuallyHidden(chat[chunk.turn])) return false;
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

  const rosterNameTokens = new Set();
  for (const p of ledger.scene?.presentRoster || []) {
    for (const tok of tokenizeForRecall(p?.name || '')) rosterNameTokens.add(tok);
  }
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
}) {
  const deadline = Number.isFinite(deadlineMs) ? deadlineMs : (Date.now() + RECALL_TOTAL_BUDGET_MS);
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

  const rerankEnabled = Boolean(effectiveRerankApi?.enabled && effectiveRerankApi?.model);
  const candidateLimit = rerankEnabled
    ? Math.max(18, topK * 3)
    : Math.max(topK * 2, 10);
  const enableRawChunks = settings.enableRawChunkFallback !== false && maxRawChunks > 0;
  const rawCandidateLimit = rerankEnabled ? Math.max(8, maxRawChunks * 3) : Math.max(6, maxRawChunks * 2);

  const queryInfo = buildRecallQuery(chat, ledger, currentTurn);
  const epIndex = getCachedEpisodeIndex(ledger);
  const participantHooks = selectParticipantOpenHooks(ledger, queryInfo, {
    currentTurn,
    visibleStartTurn,
    chat,
    epIndex,
    limit: 2,
  });

  const localHits = scoreEpisodesLocally(ledger, queryInfo, {
    currentTurn,
    visibleStartTurn,
    chat,
    topK: candidateLimit,
    epIndex,
  });

  const manualHideFp = buildManualHideFingerprint(chat, currentTurn);
  const archiveIndex = (enableRawChunks && Array.isArray(chat) && ledger.lastExtractedTurn >= 0)
    ? getCachedArchiveIndex(chat, Math.min(currentTurn, ledger.lastExtractedTurn), {
      userName: userName || '玩家',
      charName: charName || '角色',
      manualHideFp,
    })
    : { chunks: [], chunkTokensMap: new Map(), chunkTokenLenMap: new Map(), chunkDf: new Map(), tokenToChunks: new Map() };
  const eligibleChunks = archiveIndex.chunks.filter((c) => canRecallRawChunk(c, currentTurn, fullVisibleStartTurn, chat));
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

  let dbEpisodeIds = [];
  let dbChunkKeys = [];
  if (db && ((ledger.episodes?.length || 0) > 0 || eligibleChunks.length > 0)) {
    try {
      let queryVec = null;
      const expectedDim = Number(db.dim) || Number(ledger.indexMeta?.dim) || 0;
      const embTimeout = Math.min(RECALL_EMBED_TIMEOUT_MS, deadline - Date.now());
      const needQueryVec = (ledger.episodes?.length || 0) > 0
        || (eligibleChunks.length > 0 && Boolean(effectiveEmbApi?.embedRawChunks));
      if (needQueryVec && effectiveEmbApi?.enabled && effectiveEmbApi?.dims > 0 && expectedDim > 1 && (queryInfo.focusedQueryText || queryInfo.augmentedQueryText).trim() && embTimeout >= 400) {
        try {
          const vecs = await embedTexts([queryInfo.focusedQueryText || queryInfo.augmentedQueryText], effectiveEmbApi, {
            timeoutMs: embTimeout,
          });
          if (vecs[0]?.length === expectedDim) queryVec = vecs[0];
        } catch (err) {
          console.warn('[TT-Memory] Query embedding failed, using text search:', err?.message || err);
        }
      }

      // Split TriviumDB searchAdvanced per kind so raw_chunks and episodes have separate quotas and never starve each other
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
          enableDpp: true,
          enableRefractoryFatigue: true,
        };
        const queries = [];
        if ((ledger.episodes?.length || 0) > 0) {
          queries.push(
            db.searchAdvanced(queryVec, {
              ...searchCommon,
              topK: candidateLimit,
              payloadFilter: { kind: 'episode', recallable: true, startTurn: { $lte: currentTurn } },
            }).then((adv) => ({ kind: 'episode', adv })),
          );
        }
        if (eligibleChunks.length > 0) {
          const rawQueryText = (queryInfo.latestTurnText || queryInfo.rawQueryText || queryInfo.augmentedQueryText).slice(-500);
          // Only pass vector similarity to L1 raw_chunk search when raw chunks are explicitly embedded;
          // by default L1 chunks use zero-cost BM25 + graph evidence edges + local inverted IDF!
          const chunkQueryVec = effectiveEmbApi?.embedRawChunks ? queryVec : null;
          queries.push(
            db.searchAdvanced(chunkQueryVec, {
              ...searchCommon,
              queryText: rawQueryText,
              topK: rawCandidateLimit,
              payloadFilter: { kind: 'raw_chunk', recallable: true, startTurn: { $lte: currentTurn } },
            }).then((adv) => ({ kind: 'raw_chunk', adv })),
          );
        }
        const settled = await raceWithTimeout(Promise.allSettled(queries), dbTimeout, 'TriviumDB 检索超时');
        for (const item of settled) {
          if (item.status !== 'fulfilled') continue;
          const r = item.value;
          const hits = Array.isArray(r?.adv?.hits) ? r.adv.hits : [];
          if (r.kind === 'episode') {
            dbEpisodeIds = [...new Set(hits.map((h) => h?.payload?.epId).filter(Boolean))];
          } else if (r.kind === 'raw_chunk') {
            dbChunkKeys = [...new Set(hits.map((h) => h?.payload?.chunkKey).filter(Boolean))];
          }
        }
      }
    } catch (err) {
      console.warn('[TT-Memory] TriviumDB searchAdvanced fallback to local recall:', err?.message || err);
    }
  }

  // Reciprocal Rank Fusion (RRF) over TriviumDB hits + local associative hits
  const epById = new Map((ledger.episodes || []).map((ep) => [ep.id, ep]));
  const rrfScores = new Map();
  const K = 20;

  dbEpisodeIds.forEach((id, rank) => {
    const ep = epById.get(id);
    if (!canRecallEpisode(ep, currentTurn, visibleStartTurn, chat)) return;
    rrfScores.set(id, (rrfScores.get(id) || 0) + 1.15 / (K + rank + 1));
  });

  localHits.forEach((ep, rank) => {
    rrfScores.set(ep.id, (rrfScores.get(ep.id) || 0) + 1.0 / (K + rank + 1));
  });

  const rrfCandidates = Array.from(rrfScores.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, candidateLimit)
    .map(([id]) => epById.get(id))
    .filter(Boolean);

  const chunkRrfScores = new Map();
  dbChunkKeys.forEach((key, rank) => {
    if (!chunkByKey.has(key)) return;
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

  let finalEpisodes = rrfCandidates.slice(0, topK);
  let rankedChunkPool = rrfChunkCandidates.slice(0, maxRawChunks + 3);

  const minScore = Number.isFinite(Number(settings.rerankApi?.minScore))
    ? Number(settings.rerankApi.minScore)
    : 0.05;
  const rerankReport = {
    enabled: rerankEnabled,
    model: rerankEnabled ? String(settings.rerankApi.model) : '',
    status: rerankEnabled ? 'idle' : 'off',
    candidateEpisodes: rrfCandidates.length,
    candidateChunks: rrfChunkCandidates.length,
    keptEpisodes: finalEpisodes.length,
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
        ep.hook && !ep.hookResolved ? `伏笔：${ep.hook}` : '',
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
    if (rerankTimeout < 500) {
      rerankReport.status = 'error';
      rerankReport.error = '总召回耗时接近上限，本次跳过精排直接采用 RRF 排序';
    } else {
      onStage?.({
        stage: 'reranking',
        candidateCount: liveCombined.length,
        model: effectiveRerankApi.model,
      });
      try {
        // Unified focused reranker query leads with latest turn + active roster/hooks so T-2/T-1 boilerplate cannot dilute current-turn props
        const rerankQuery = (queryInfo.focusedQueryText || queryInfo.latestTurnText || queryInfo.rawQueryText).slice(0, 600);
        const desiredTop = Math.min(topK, Math.max(1, Math.floor(Number(effectiveRerankApi.topN)) || topK));
        const hasLiveChunks = liveCombined.some((x) => x.type === 'chunk');
        const requestTopN = hasLiveChunks
          ? liveCombined.length
          : Math.min(liveCombined.length, desiredTop);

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

        finalEpisodes = valid
          .filter((r) => liveCombined[r.index].type === 'episode' && r.score >= minScore)
          .slice(0, desiredTop)
          .map((r) => liveCombined[r.index].item);

        // Preserve RRF omitted-detail rank as a bounded tie-breaker when cross-encoder scores on L1 chunks are close
        const chunkRrfRank = new Map(rrfChunkCandidates.map((c, idx) => [c.key, idx]));
        const scoreSpan = valid.length >= 2 ? Math.max(0, valid[0].score - valid[valid.length - 1].score) : 0;
        const tieScale = (valid[0].score > 1.5 || valid[valid.length - 1].score < 0)
          ? Math.max(0.08, scoreSpan * 0.08)
          : 0.08;
        rankedChunkPool = valid
          .filter((r) => liveCombined[r.index].type === 'chunk' && r.score >= minScore)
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
    }
  }

  // Re-validate against live chat in case manual-hide flags changed while awaiting async DB/Reranker
  const liveParticipantHooks = participantHooks.filter((ep) => canRecallEpisode(ep, currentTurn, visibleStartTurn, chat));
  const seenEpIds = new Set(liveParticipantHooks.map((ep) => ep.id));
  finalEpisodes = [
    ...liveParticipantHooks,
    ...finalEpisodes.filter((ep) => !seenEpIds.has(ep.id) && canRecallEpisode(ep, currentTurn, visibleStartTurn, chat)),
  ].slice(0, topK);
  rankedChunkPool = rankedChunkPool.filter((c) => canRecallRawChunk(c, currentTurn, fullVisibleStartTurn, chat));
  const finalRawChunks = rankedChunkPool.slice(0, maxRawChunks);
  rerankReport.keptEpisodes = finalEpisodes.length;
  rerankReport.keptChunks = finalRawChunks.length;

  return {
    episodes: finalEpisodes,
    participantHooks: liveParticipantHooks,
    rawChunks: finalRawChunks,
    rawChunkPool: rankedChunkPool,
    rerankReport,
    focusEntities: queryInfo.focusEntities,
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

function buildManualHideFingerprint(chat, currentTurn) {
  if (!Array.isArray(chat) || chat.length === 0) return '';
  const hi = Math.min(chat.length - 1, Math.max(0, currentTurn));
  const hidden = [];
  for (let i = 0; i <= hi; i++) {
    if (isUserManuallyHidden(chat[i])) hidden.push(i);
  }
  return hidden.join(',');
}

/**
 * Stateful recall coordinator managing speculative prefetch, same-turn swipe reuse,
 * and last-injection diagnostics for the Workbench UI preview tab.
 */
export class RecallCoordinator {
  constructor() {
    this.inflightPrefetch = null;
    this.lastCommit = null; // { signature, text, tokens, depth, episodes, focusEntities, timestamp }
    this.lastPreview = null;
    this.revision = 0;
    this.requestId = 0;
  }

  buildTurnSignature(stableId, currentTurn, ledger, settings = null, chat = null) {
    const rawFlag = settings?.enableRawChunkFallback !== false ? 'raw1' : 'raw0';
    const rrFlag = settings?.rerankApi?.enabled && settings?.rerankApi?.model
      ? `rr:${settings.rerankApi.model}`
      : 'rr:off';
    const mhFlag = `mh:${buildManualHideFingerprint(chat, currentTurn)}`;
    return `${stableId}::${currentTurn}::${ledger.mode}::${ledger.lastExtractedTurn}::${ledger.nextSeq}::${rawFlag}::${rrFlag}::${mhFlag}`;
  }

  invalidate() {
    this.revision++;
    this.requestId++;
    this.inflightPrefetch = null;
    this.lastCommit = null;
    this.lastPreview = null;
  }

  startPrefetch(params) {
    const sig = this.buildTurnSignature(params.stableId, params.currentTurn, params.ledger, params.settings, params.chat);
    if (this.lastCommit?.signature === sig || this.inflightPrefetch?.signature === sig) return;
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
    chat,
    currentTurn,
    settings,
    userName = '',
    charName = '',
    isPreview = false,
    onStage = null,
    deadlineMs = null,
  }) {
    const revision = this.revision;
    const requestId = isPreview ? this.requestId : ++this.requestId;
    const startedAt = Date.now();
    const startSig = this.buildTurnSignature(stableId, currentTurn, ledger, settings, chat);

    const recalled = await recallRelevantEpisodes({
      db,
      ledger,
      chat,
      currentTurn,
      settings,
      userName: userName || '玩家',
      charName: charName || '角色',
      onStage,
      deadlineMs,
    });

    let effectiveUserName = userName;
    if (!effectiveUserName && Array.isArray(chat)) {
      for (let i = Math.min(chat.length - 1, currentTurn); i >= 0; i--) {
        if (chat[i]?.is_user && chat[i]?.name) {
          effectiveUserName = chat[i].name;
          break;
        }
      }
    }

    const assembled = assembleMemoryInjection({
      ledger,
      recalledEpisodes: recalled.episodes,
      participantHooks: recalled.participantHooks || [],
      recalledRawChunks: recalled.rawChunkPool || recalled.rawChunks,
      focusEntities: recalled.focusEntities,
      currentTurn,
      settings,
      chat,
      userName: effectiveUserName,
    });

    const emittedEpisodes = assembled.emittedEpisodes || recalled.episodes;
    const emittedRawChunks = assembled.emittedRawChunks || [];
    const depth = computeInjectionDepth(chat, ledger, settings);
    const result = {
      signature: startSig,
      text: assembled.text,
      tokens: assembled.tokens,
      sections: assembled.sections,
      depth,
      episodes: emittedEpisodes,
      rawChunks: emittedRawChunks,
      rerankReport: recalled.rerankReport
        ? { ...recalled.rerankReport, keptEpisodes: emittedEpisodes.length, keptChunks: emittedRawChunks.length }
        : null,
      focusEntities: recalled.focusEntities,
      elapsedMs: Math.max(1, Date.now() - startedAt),
      timestamp: Date.now(),
    };
    if (!isPreview && this.revision === revision && this.requestId === requestId) {
      this.lastCommit = result;
      this.lastPreview = result;
    } else if (isPreview && this.revision === revision) {
      this.lastPreview = result;
    }
    return result;
  }

  async prepareForGeneration(params, generationType = '') {
    const { stableId, ledger, currentTurn, settings, setPromptFn } = params;
    if (!settings?.enabled || !ledger) {
      this.invalidate();
      setPromptFn?.('');
      return null;
    }

    const sig = this.buildTurnSignature(stableId, currentTurn, ledger, settings, params.chat);
    const revision = this.revision;

    let result = null;
    if (this.lastCommit?.signature === sig) {
      result = this.lastCommit;
    } else if (this.inflightPrefetch?.signature === sig) {
      result = await this.inflightPrefetch.promise;
    } else {
      this.startPrefetch(params);
      result = await this.inflightPrefetch.promise;
    }
    if (this.revision !== revision) {
      if (!this.lastCommit) setPromptFn?.('');
      return null;
    }
    const postSig = this.buildTurnSignature(stableId, currentTurn, ledger, settings, params.chat);
    if (result && result.signature !== postSig) {
      this.startPrefetch(params);
      result = await this.inflightPrefetch?.promise;
      if (this.revision !== revision) {
        if (!this.lastCommit) setPromptFn?.('');
        return null;
      }
      const finalSig = this.buildTurnSignature(stableId, currentTurn, ledger, settings, params.chat);
      if (result && result.signature !== finalSig) {
        if (!this.lastCommit) setPromptFn?.('');
        return null;
      }
    }
    if (result && result !== this.lastCommit) {
      if (!this.lastCommit) setPromptFn?.('');
      return null;
    }
    if (!result) {
      if (!this.lastCommit) setPromptFn?.('');
      return null;
    }

    setPromptFn?.(
      result.text,
      IN_CHAT_POSITION,
      result.depth,
      settings.injectionRole ?? 0,
    );
    return result;
  }
}
