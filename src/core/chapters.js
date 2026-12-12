// L3 Chapter layer: deterministic local chapter partitioning/summarization + optional grounded LLM synopsis polisher.
// Chapters are pure derived metadata (never stored in TriviumDB, never consume ledger.nextSeq, never touch undoLog).

import { hasUnloadedFloorInRange, isEpisodeManuallyHidden, isFactVisible, isUserManuallyHidden, memoryPrivacy } from './hide-manager.js';
import { resolveCanonicalName } from './state.js';
import { fnv1aHex } from '../host/tt-host.js';
import { extractJsonObjectString, sanitizeJsonStringLiterals } from '../ai/extractor.js';
import { callLogisticsLlm } from '../ai/llm-client.js';

export const CHAPTER_MIN_SPAN_FLOORS = 50;
export const CHAPTER_MAX_EPISODES = 12;
export const CHAPTER_SHIFT_MIN_SPAN = 40;
export const CHAPTER_SHIFT_MIN_EPISODES = 6;

function clipText(str, maxChars) {
  const s = String(str ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > maxChars ? `${s.slice(0, Math.max(1, maxChars - 1))}…` : s;
}

function getSafeExtractedEpisodes(ledger, chat = null, { maxTurn = Infinity, excludeUnloaded = false } = {}) {
  const watermark = Number.isInteger(ledger?.lastExtractedTurn) ? ledger.lastExtractedTurn : -1;
  const bound = Number.isFinite(maxTurn) ? Math.min(watermark, maxTurn) : watermark;
  if (bound < 0 || !Array.isArray(ledger?.episodes) || ledger.episodes.length === 0) return [];
  const dirtyFrom = Number.isInteger(ledger?.chapterBuild?.dirtyFrom) ? ledger.chapterBuild.dirtyFrom : null;
  const { safeEpisode } = memoryPrivacy(ledger);
  return ledger.episodes
    .filter((ep) => {
      if (!ep || !Number.isInteger(ep.startTurn)) return false;
      const endT = Number.isInteger(ep.endTurn) ? ep.endTurn : ep.startTurn;
      if (endT > bound) return false;
      if (dirtyFrom !== null && endT >= dirtyFrom) return false;
      if (chat && isEpisodeManuallyHidden(ep, chat)) return false;
      if (excludeUnloaded && chat && hasUnloadedFloorInRange(chat, ep.startTurn, endT)) return false;
      return safeEpisode(ep);
    })
    .sort((a, b) => (
      (a.startTurn - b.startTurn)
      || ((a.endTurn ?? a.startTurn) - (b.endTurn ?? b.startTurn))
      || String(a.id).localeCompare(String(b.id))
    ));
}

function canonicalEntitySet(ep, aliases) {
  const set = new Set();
  for (const e of ep?.entities || []) {
    const c = resolveCanonicalName(aliases, e);
    if (c) set.add(c);
  }
  return set;
}

function hasAnyOverlap(setA, setB) {
  for (const item of setA) {
    if (setB.has(item)) return true;
  }
  return false;
}

/**
 * Generated chapters additionally depend on the exact visible public facts sent for polishing.
 * Deliberately excludes `hookResolved` so resolving a hook refreshes `openThreads`
 * without invalidating an existing LLM-polished chapter synopsis.
 */
export function computeChapterSourceFp(members, chapterFacts) {
  const payload = (members || []).map((ep) => [
    ep.id,
    ep.startTurn,
    ep.endTurn ?? ep.startTurn,
    ep.title || '',
    ep.summary || '',
    ep.importance || 'normal',
    ep.hook || '',
    Array.isArray(ep.entities) ? ep.entities : [],
  ]);
  const events = fnv1aHex(JSON.stringify(payload));
  return chapterFacts ? `${events}:${fnv1aHex(JSON.stringify(chapterFacts))}` : events;
}

function buildOpenThreads(members) {
  const threads = [];
  for (const ep of members) {
    if (ep.hook && !ep.trigger && !ep.hookResolved && ep.hookStatus !== 'abandoned') {
      threads.push({ epId: ep.id, text: clipText(ep.hook, 50) });
      if (threads.length >= 3) break;
    }
  }
  return threads;
}

function buildLocalTurningPoints(members) {
  const milestones = members.filter((ep) => ep.importance === 'milestone');
  const picked = milestones.length > 0
    ? milestones.slice(0, 3)
    : (members.length <= 2 ? members : [members[0], members[members.length - 1]]);
  return picked.map((ep) => ({
    epId: ep.id,
    text: clipText(ep.title || ep.summary, 42),
  })).filter((x) => x.text);
}

/**
 * Deterministically builds a zero-cost local chapter object from contiguous L2 episodes.
 */
export function buildLocalChapter(chapterNum, members) {
  const first = members[0];
  const last = members[members.length - 1];
  const startTurn = first.startTurn;
  const endTurn = members.reduce((mx, ep) => Math.max(mx, ep.endTurn ?? ep.startTurn), startTurn);
  const milestone = members.find((ep) => ep.importance === 'milestone' && ep.title)
    || members.find((ep) => ep.title);
  const title = clipText(milestone?.title || `第${chapterNum}章`, 22);

  // Compose a concise deterministic synopsis from milestones + endpoints (up to 3-4 beats)
  const picks = [];
  const seen = new Set();
  const addPick = (ep) => {
    if (!ep || seen.has(ep.id)) return;
    seen.add(ep.id);
    picks.push(ep);
  };
  addPick(first);
  for (const ep of members) {
    if (ep.importance === 'milestone') addPick(ep);
    if (picks.length >= 3) break;
  }
  addPick(last);
  picks.sort((a, b) => a.startTurn - b.startTurn);
  const synopsisParts = picks.map((ep) => clipText(ep.summary || ep.title, 48)).filter(Boolean);
  const synopsis = clipText(synopsisParts.join('；'), 160);

  return {
    id: `ch-${startTurn}-${endTurn}`,
    startTurn,
    endTurn,
    title,
    synopsis,
    turningPoints: buildLocalTurningPoints(members),
    openThreads: buildOpenThreads(members),
    sourceEpIds: members.map((ep) => ep.id),
    sourceFp: computeChapterSourceFp(members),
    status: 'local',
  };
}

/**
 * Partitions contiguous safe extracted episodes into sealed chapter buckets.
 * Any trailing unsealed episodes stay in the open current chapter (handled by D4 seam).
 */
export function partitionEpisodesIntoChapters(episodes, aliases = {}) {
  if (!Array.isArray(episodes) || episodes.length === 0) return [];
  const buckets = [];
  let current = [];
  let currentMaxEnd = -1;

  for (let i = 0; i < episodes.length; i++) {
    const ep = episodes[i];
    current.push(ep);
    const epEnd = ep.endTurn ?? ep.startTurn;
    if (epEnd > currentMaxEnd) currentMaxEnd = epEnd;

    const next = episodes[i + 1] || null;
    const startTurn = current[0].startTurn;
    const span = currentMaxEnd - startTurn + 1;

    // Always close on a clean non-overlapping batch boundary (never split episodes sharing endTurn or overlapping maxEnd)
    const overlapsNext = next && (
      (next.endTurn ?? next.startTurn) === currentMaxEnd
      || next.startTurn <= currentMaxEnd
    );
    if (overlapsNext) continue;

    let shouldSeal = span >= CHAPTER_MIN_SPAN_FLOORS || current.length >= CHAPTER_MAX_EPISODES;
    if (!shouldSeal && next && span >= CHAPTER_SHIFT_MIN_SPAN && current.length >= CHAPTER_SHIFT_MIN_EPISODES) {
      const tailEnts = new Set();
      for (const tailEp of current.slice(-2)) {
        for (const e of canonicalEntitySet(tailEp, aliases)) tailEnts.add(e);
      }
      const nextEnts = canonicalEntitySet(next, aliases);
      if (tailEnts.size > 0 && nextEnts.size > 0 && !hasAnyOverlap(tailEnts, nextEnts)) {
        shouldSeal = true;
      }
    }

    if (shouldSeal) {
      buckets.push(current);
      current = [];
      currentMaxEnd = -1;
    }
  }

  return buckets;
}

/**
 * Pure read-only view of effective safe chapters for a ledger/chat without mutating `ledger`.
 * Used by read-only paths (recall, stable prompt assembly, Workbench display) so in-memory ledger
 * never diverges from canonical disk state!
 */
export function getEffectiveChapters(ledger, chat = null, { maxTurn = Infinity, excludeUnloaded = false } = {}) {
  if (!ledger || typeof ledger !== 'object') return [];
  const safeEps = getSafeExtractedEpisodes(ledger, chat, { maxTurn, excludeUnloaded });
  if (safeEps.length === 0) return [];
  const buckets = partitionEpisodesIntoChapters(safeEps, ledger.aliases || {});

  const prevChapters = Array.isArray(ledger.chapters) ? ledger.chapters : [];
  const prevByKey = new Map();
  for (const ch of prevChapters) {
    if (!ch || !ch.sourceFp || !Array.isArray(ch.sourceEpIds)) continue;
    const key = `${ch.sourceFp.split(':', 1)[0]}|${ch.sourceEpIds.join(',')}`;
    prevByKey.set(key, ch);
  }

  return buckets.map((members, idx) => {
    const localCh = buildLocalChapter(idx + 1, members);
    const key = `${localCh.sourceFp}|${localCh.sourceEpIds.join(',')}`;
    const existing = prevByKey.get(key);
    if (existing && (existing.status === 'llm' || existing.status === 'user')) {
      if (existing.status === 'llm') {
        const facts = publicChapterFacts(localCh, members, ledger, chat);
        if (existing.sourceFp !== computeChapterSourceFp(members, facts)) return localCh;
      }
      return {
        ...existing,
        id: localCh.id,
        startTurn: localCh.startTurn,
        endTurn: localCh.endTurn,
        openThreads: localCh.openThreads,
        sourceEpIds: localCh.sourceEpIds,
        sourceFp: existing.status === 'user' ? localCh.sourceFp : existing.sourceFp,
      };
    }
    return localCh;
  });
}

/**
 * Deterministically synchronizes `ledger.chapters` from safe extracted L2 episodes (write-path helper).
 * Preserves existing `llm` / `user` chapters whose `sourceEpIds` and `sourceFp` still match identically
 * (and refreshes their live `openThreads`). Any hidden/edited/deleted member invalidates the chapter cleanly.
 * Never mutates `nextSeq`, `lastExtractedTurn`, `undoLog`, `sparseCheckpoints`, or `indexMeta.dirty`.
 */
export function syncLocalChapters(ledger, chat = null) {
  if (!ledger || typeof ledger !== 'object') {
    return { changed: false, chapters: [], localCount: 0, sealedThrough: -1 };
  }
  const prevChapters = Array.isArray(ledger.chapters) ? ledger.chapters : [];
  const nextChapters = getEffectiveChapters(ledger, chat);
  const changed = JSON.stringify(prevChapters) !== JSON.stringify(nextChapters);
  const sealedThrough = nextChapters.length > 0 ? nextChapters[nextChapters.length - 1].endTurn : -1;

  if (changed) {
    ledger.chapters = nextChapters;
  }
  // Only advance chapterBuild when chapters actually changed or exist (avoids spurious in-memory divergence)
  if (changed || nextChapters.length > 0) {
    const prevDirtyFrom = Number.isInteger(ledger.chapterBuild?.dirtyFrom) ? ledger.chapterBuild.dirtyFrom : null;
    ledger.chapterBuild = {
      scannedThrough: Number.isInteger(ledger.lastExtractedTurn) ? ledger.lastExtractedTurn : -1,
      dirtyFrom: prevDirtyFrom,
    };
  }

  const localCount = nextChapters.filter((c) => c.status === 'local').length;
  return { changed, chapters: nextChapters, localCount, sealedThrough };
}

/**
 * Returns the turn boundary after the last sealed chapter (`-1` if no sealed chapters exist).
 */
export function getLastSealedChapterEndTurn(ledger, currentTurn = Infinity, chat = null, { effectiveChapters = null } = {}) {
  const chapters = Array.isArray(effectiveChapters)
    ? effectiveChapters
    : getEffectiveChapters(ledger, chat, { maxTurn: currentTurn });
  let maxEnd = -1;
  for (const ch of chapters) {
    if (!ch || !Number.isInteger(ch.endTurn) || ch.endTurn > currentTurn) continue;
    if (ch.endTurn > maxEnd) maxEnd = ch.endTurn;
  }
  return maxEnd;
}

/**
 * Checks whether any member episode of a chapter is currently manually hidden.
 * Accepts optional pre-built `epById` Map to avoid O(C * E) reconstruction.
 */
export function isChapterManuallyHidden(chapter, ledger, chat, epById = null) {
  if (!chapter || !chat || !Array.isArray(chat)) return false;
  const map = epById || new Map((ledger?.episodes || []).map((ep) => [ep.id, ep]));
  for (const epId of chapter.sourceEpIds || []) {
    const ep = map.get(epId);
    if (ep && isEpisodeManuallyHidden(ep, chat)) return true;
  }
  // Fallback range scan using unified isUserManuallyHidden (never misclassifies tool/narrator system artifacts!)
  const lo = Math.max(0, chapter.startTurn ?? 0);
  const hi = Math.min(chat.length - 1, chapter.endTurn ?? lo);
  for (let i = lo; i <= hi; i++) {
    if (isUserManuallyHidden(chat[i])) return true;
  }
  return false;
}

/**
 * Validates LLM-generated chapter JSON against chapter-scoped evidence and ledger entity whitelist.
 * Rejects hallucinated out-of-chapter proper nouns or invalid turningPoint epIds.
 */
export function validatePolishedChapter(parsed, chapter, members, ledger) {
  if (!parsed || typeof parsed !== 'object') return null;
  const title = clipText(parsed.title, 24);
  const synopsis = clipText(parsed.synopsis, 220);
  if (!title || synopsis.length < 16) return null;

  const memberIdSet = new Set(chapter.sourceEpIds || []);
  const turningPoints = [];
  if (Array.isArray(parsed.turningPoints)) {
    for (const tp of parsed.turningPoints) {
      const epId = String(tp?.epId ?? '').trim();
      const text = clipText(tp?.text, 48);
      if (!epId || !memberIdSet.has(epId) || !text) {
        return null; // Reject ungrounded turning point IDs strictly
      }
      turningPoints.push({ epId, text });
      if (turningPoints.length >= 4) break;
    }
  }

  // Build chapter-allowed entity & text corpus to catch out-of-chapter entity hallucinations
  const chapterBlob = members.map((ep) => (
    `${ep.title || ''} ${ep.summary || ''} ${(ep.entities || []).join(' ')} ${(ep.quotes || []).join(' ')} ${ep.hook || ''}`
  )).join('\n');
  const chapterEnts = new Set();
  for (const ep of members) {
    for (const e of ep.entities || []) {
      const c = resolveCanonicalName(ledger?.aliases, e);
      if (c) chapterEnts.add(c);
      if (e) chapterEnts.add(String(e).trim());
    }
  }

  // Collect known ledger entities NOT in this chapter; if output mentions any of them, reject!
  const forbiddenNames = new Set();
  for (const name of Object.keys(ledger?.dossiers || {})) {
    if ([...name].length >= 2 && !chapterEnts.has(name) && !chapterBlob.includes(name)) {
      forbiddenNames.add(name);
    }
  }
  for (const [alias, canon] of Object.entries(ledger?.aliases || {})) {
    const c = resolveCanonicalName(ledger?.aliases, canon);
    if (!chapterEnts.has(c)) {
      if ([...alias].length >= 2 && !chapterBlob.includes(alias)) forbiddenNames.add(alias);
      if ([...c].length >= 2 && !chapterBlob.includes(c)) forbiddenNames.add(c);
    }
  }
  const outText = `${title}\n${synopsis}\n${turningPoints.map((t) => t.text).join('\n')}`;
  for (const bad of forbiddenNames) {
    if (outText.includes(bad)) return null;
  }

  return {
    ...chapter,
    title,
    synopsis,
    turningPoints: turningPoints.length > 0 ? turningPoints : chapter.turningPoints,
    openThreads: buildOpenThreads(members),
    status: 'llm',
    publicFactsOnly: true,
  };
}

function publicChapterFacts(chapter, members, ledger, chat) {
  const entities = new Set(members.flatMap(ep => [...canonicalEntitySet(ep, ledger.aliases)]));
  const facts = [];
  for (const f of ledger.facts) {
    if (f.validFromTurn < chapter.startTurn || f.validFromTurn > chapter.endTurn || f.validUntilTurn !== null
      || f.predicate === '心结' || f.epistemic !== 'fact' || f.knownBy?.length || !isFactVisible(f, chat, ledger)) continue;
    const subject = resolveCanonicalName(ledger.aliases, f.subject);
    if (entities.size && !entities.has(subject)) continue;
    facts.push(f.isRelation && f.target
      ? `${subject}→${resolveCanonicalName(ledger.aliases, f.target)}(${f.predicate}): ${f.object}`
      : `${subject}·${f.predicate}: ${f.object}`);
    if (facts.length === 12) break;
  }
  return facts;
}

/**
 * Optionally polishes a single `status: 'local'` chapter via the logistics LLM.
 * Feeds ONLY chapter-scoped L2 episodes and active facts (never raw transcript).
 * Any error or validation failure safely returns `{ ok: false, chapter }` leaving the local chapter intact.
 */
export async function polishChapterWithLlm(chapter, ledger, settings, {
  chat = null,
  signal = null,
  llmFn = callLogisticsLlm,
} = {}) {
  if (!chapter || !ledger || !settings) return { ok: false, chapter, reason: 'invalid_args' };
  const api = settings.logisticsApi;
  if (!api || (api.source !== 'st_current' && (!api.baseUrl || !api.model))) {
    return { ok: false, chapter, reason: 'no_api' };
  }

  const epById = new Map((ledger.episodes || []).map((ep) => [ep.id, ep]));
  const { safeEpisode } = memoryPrivacy(ledger);
  const members = (chapter.sourceEpIds || [])
    .map((id) => epById.get(id))
    .filter(ep => ep && safeEpisode(ep) && !isEpisodeManuallyHidden(ep, chat) && !hasUnloadedFloorInRange(chat, ep.startTurn, ep.endTurn));
  if (members.length === 0 || members.length !== (chapter.sourceEpIds || []).length) {
    return { ok: false, chapter, reason: 'members_changed' };
  }

  const chapterFacts = publicChapterFacts(chapter, members, ledger, chat);
  const sourceFp = computeChapterSourceFp(members, chapterFacts);

  const epLines = members.map((ep) => {
    const turnTag = ep.startTurn === ep.endTurn ? `#${ep.startTurn + 1}` : `#${ep.startTurn + 1}-${ep.endTurn + 1}`;
    const hookStr = ep.hook && !ep.trigger && !ep.hookResolved ? ` [伏笔:${ep.hook}]` : '';
    return `[${ep.id}] (${turnTag}) 《${ep.title || '事件'}》：${ep.summary}${hookStr}`;
  }).join('\n');

  const systemPrompt = [
    '你是剧情编年史整理助手。根据下面同一章节内的已归纳事件（L2 纪事），提炼一个精准章节标题和 80~160 字的紧凑梗概，以及 1~3 个关键转折点。',
    '严格规则：',
    '1. 只能使用下方事件中明确出现的人物、地点和事实，严禁引入任何未在下方出现的人名或虚构情节。',
    '2. turningPoints 每条必须引用下方真实存在的 epId（例如 "ep-12"）。',
    '3. 只输出纯 JSON 对象，不要 markdown 代码块或额外解释：',
    '{"title":"<=18字章节名","synopsis":"80~160字章节梗概","turningPoints":[{"epId":"ep-1","text":"<=36字转折点"}]}',
  ].join('\n');

  const userPrompt = [
    `章节范围：第 #${chapter.startTurn + 1} ~ #${chapter.endTurn + 1} 楼`,
    '<本章事件>',
    epLines,
    '</本章事件>',
    ...(chapterFacts.length > 0 ? ['<本章新增事实>', chapterFacts.join('\n'), '</本章新增事实>'] : []),
  ].join('\n');

  try {
    const raw = await llmFn(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      { ...api, maxTokens: Math.min(Number(api.maxTokens) || 1200, 1200) },
      { signal, timeoutMs: 25000, chat },
    );
    const jsonStr = sanitizeJsonStringLiterals(extractJsonObjectString(raw));
    const parsed = JSON.parse(jsonStr);
    const validated = validatePolishedChapter(parsed, { ...chapter, sourceFp }, members, ledger);
    if (!validated) {
      return { ok: false, chapter, reason: 'validation_failed' };
    }
    return { ok: true, chapter: validated };
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    return { ok: false, chapter, reason: err?.message || 'llm_error' };
  }
}
