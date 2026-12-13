// Non-destructive background Sleep Consolidation ("睡眠整理")
// Whitelist-only ops: retire_duplicate, supersede, resolve_hook, mark_dormant, reappraise.
// ZERO physical deletion. Strict pinned/userLocked immunity, batch anomaly fuse, and 1-click undo via runId.

import { hasUnloadedFloorInRange, isEpisodeManuallyHidden, isFactVisible } from './hide-manager.js';
import { applyFactUpdate, getActiveFactsAtTurn, getEffectiveHookStatus, isMemoryProtected, normalizePredicate,
  perspectiveKey, perspectiveLabel, quoteEvidence, resolveCanonicalName, verifiedQuotes } from './state.js';
import { collectEligibleTurnsInRange, extractionTurn, extractJsonObjectString, sanitizeJsonStringLiterals } from '../ai/extractor.js';
import { callLogisticsLlm } from '../ai/llm-client.js';

export const MAX_RETIRE_PER_RUN = 8;
export const MAX_RESOLVE_PER_RUN = 3;
export const DORMANT_AGE_FLOORS = 150;
const DORMANT_DAYS = 30;

function storyAge(ledger, ep, turn) {
  const clock = ledger.storyClock;
  if (!clock || clock.lastDelta === 'unknown' || clock.updatedAtTurn !== turn || !Number.isFinite(ep.storyDay)) return null;
  return clock.dayIndex - ep.storyDay;
}

function milestoneQuotes(ep, chat, userName, charName, ignoreTags) {
  if (ep.importance !== 'milestone' || !ep.quotes?.length || isMemoryProtected(ep) || !chat?.length
    || isEpisodeManuallyHidden(ep, chat) || hasUnloadedFloorInRange(chat, ep.startTurn, ep.endTurn)) return [];
  // Imported and edited cards can't be trusted on the strength of a nonempty quotes array.
  const evidence = collectEligibleTurnsInRange(chat, ep.startTurn, ep.endTurn)
    .map(item => quoteEvidence(extractionTurn(item, false, userName || item.msg.name, charName, ignoreTags)));
  return verifiedQuotes(ep.quotes, evidence, ep.startTurn, ep.endTurn);
}

function normalizeForSubstr(str) {
  return String(str ?? '').replace(/\s+/g, '');
}

function normalizeObjectText(str) {
  return String(str ?? '').replace(/[\s，。！？、；：,.!?;:「」『』（）()]/g, '').toLowerCase();
}

function isHookEvidenceRelated(hookEp, quote, evidenceEp, aliases = {}) {
  let seed = String(hookEp.hook || '');
  if (seed.length < 6 && hookEp.title) seed = `${seed}${hookEp.title}`;
  for (const rawEnt of hookEp.entities || []) {
    const canon = resolveCanonicalName(aliases, rawEnt);
    if (canon && canon.length >= 2) seed = seed.split(canon).join('');
    if (rawEnt && String(rawEnt).length >= 2) seed = seed.split(String(rawEnt)).join('');
  }
  const cleanSeed = seed.replace(/[\s，。！？、；：,.!?;:「」『』（）()的了在和与将把对被]/g, '');
  const bigrams = new Set();
  for (let i = 0; i + 1 < cleanSeed.length; i++) bigrams.add(cleanSeed.slice(i, i + 2));
  if (bigrams.size === 0) return false;

  const evText = `${quote || ''} ${evidenceEp.title || ''} ${evidenceEp.summary || ''} ${(evidenceEp.quotes || []).join(' ')}`;
  const needed = Math.min(2, bigrams.size);
  let hits = 0;
  for (const bg of bigrams) {
    if (evText.includes(bg)) {
      hits++;
      if (hits >= needed) return true;
    }
  }
  return false;
}

/**
 * Selects safe, unlocked candidate facts and hooks for sleep consolidation.
 * Never includes `pinned || userLocked` or manually-hidden records.
 */
export function buildConsolidationCandidates(ledger, chat = null) {
  const watermark = Number.isInteger(ledger?.lastExtractedTurn) ? ledger.lastExtractedTurn : -1;
  if (watermark < 0) return { candidateFacts: [], candidateHooks: [], recentEpisodes: [] };

  const activeFacts = getActiveFactsAtTurn(ledger, watermark).filter((f) => (
    !isMemoryProtected(f)
    && isFactVisible(f, chat, ledger, watermark)
  ));
  // Group active facts by canonical subject so duplicate/contradictory pairs stay together
  const bySubject = new Map();
  for (const f of activeFacts) {
    const subj = resolveCanonicalName(ledger.aliases, f.subject);
    if (!subj) continue;
    if (!bySubject.has(subj)) bySubject.set(subj, []);
    bySubject.get(subj).push(f);
  }
  const candidateFacts = [];
  for (const list of bySubject.values()) {
    if (list.length < 2) continue;
    for (const f of list.slice(-8)) {
      candidateFacts.push(f);
      if (candidateFacts.length >= 40) break;
    }
    if (candidateFacts.length >= 40) break;
  }

  const candidateHooks = (ledger.episodes || [])
    .filter((ep) => (
      ep
      && ep.hook
      && getEffectiveHookStatus(ep) === 'open'
      && !isMemoryProtected(ep)
      && (ep.endTurn ?? ep.startTurn) <= watermark
      && !(chat && isEpisodeManuallyHidden(ep, chat))
      && !(chat && hasUnloadedFloorInRange(chat, ep.startTurn, ep.endTurn))
    ))
    .slice(-24);

  const recentEpisodes = (ledger.episodes || [])
    .filter((ep) => (
      ep
      && (ep.endTurn ?? ep.startTurn) <= watermark
      && !(chat && isEpisodeManuallyHidden(ep, chat))
      && !(chat && hasUnloadedFloorInRange(chat, ep.startTurn, ep.endTurn))
    ))
    .slice(-30);

  return { candidateFacts, candidateHooks, recentEpisodes };
}

/**
 * Validates and applies a proposed consolidation batch onto `ledger` atomically.
 * Enforces:
 * - Whitelist ops only (`retire_duplicate`, `supersede`, `resolve_hook`, `mark_dormant`, `reappraise`)
 * - Absolute immunity for `pinned || userLocked`
 * - Anomaly fuse (> MAX_RETIRE_PER_RUN or > MAX_RESOLVE_PER_RUN aborts entire batch with 0 changes)
 * - Grounded evidence check for `resolve_hook` (turn order + quote substring >= 4 chars + entity/bigram overlap)
 */
export function applyConsolidationProposals(ledger, proposals, {
  atTurn = ledger?.lastExtractedTurn ?? 0,
  chat = null,
  runId = `cons-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
  allowedFactIds = null,
  allowedHookIds = null,
  allowedEvidenceIds = null,
  userName, charName, ignoreTags,
} = {}) {
  if (!ledger || !Array.isArray(proposals) || proposals.length === 0) {
    return { applied: 0, runId: null, abortedReason: null, ops: [] };
  }

  const factWhitelist = allowedFactIds ? new Set(allowedFactIds) : null;
  const hookWhitelist = allowedHookIds ? new Set(allowedHookIds) : null;
  const evidenceWhitelist = allowedEvidenceIds ? new Set(allowedEvidenceIds) : null;
  const factById = new Map((ledger.facts || []).map((f) => [f.id, f]));
  const epById = new Map((ledger.episodes || []).map((e) => [e.id, e]));
  const validated = [];
  const touchedTargets = new Set();
  const retiredFactIds = new Set();
  const keeperFactIds = new Set();
  let retireCount = 0;
  let resolveCount = 0;
  const holders = new Set();

  for (const raw of proposals) {
    if (!raw || typeof raw !== 'object') continue;
    const op = String(raw.op || '').trim();

    if (op === 'retire_duplicate' || op === 'supersede') {
      const targetId = String(raw.targetFactId || '').trim();
      const keeperId = String(raw.keepFactId || raw.newerFactId || '').trim();
      if (!targetId || !keeperId || targetId === keeperId || touchedTargets.has(`f:${targetId}`)) continue;
      if (factWhitelist && (!factWhitelist.has(targetId) || !factWhitelist.has(keeperId))) continue;
      // Prevent cyclic/mutual double-retire (e.g. A->B and B->A in the same batch leaving neither active!)
      if (keeperFactIds.has(targetId) || retiredFactIds.has(keeperId)) continue;
      const target = factById.get(targetId);
      const keeper = factById.get(keeperId);
      if (!target || !keeper) continue;
      if (perspectiveKey(target) !== perspectiveKey(keeper)) continue;
      if (target.validUntilTurn !== null || keeper.validUntilTurn !== null) continue;
      if (isMemoryProtected(target)) continue;
      if (!isFactVisible(target, chat, ledger, atTurn) || !isFactVisible(keeper, chat, ledger, atTurn)) continue;
      const tSubj = resolveCanonicalName(ledger.aliases, target.subject);
      const kSubj = resolveCanonicalName(ledger.aliases, keeper.subject);
      if (tSubj !== kSubj) continue;
      const tTgt = target.target ? resolveCanonicalName(ledger.aliases, target.target) : null;
      const kTgt = keeper.target ? resolveCanonicalName(ledger.aliases, keeper.target) : null;
      if (tTgt !== kTgt) continue;
      const tPred = normalizePredicate(target.predicate, tTgt, ledger.aliases);
      const kPred = normalizePredicate(keeper.predicate, kTgt, ledger.aliases);
      if (op === 'retire_duplicate') {
        // Duplicate retirement requires identical/contained normalized object OR identical canonical slot
        const tObj = normalizeObjectText(target.object);
        const kObj = normalizeObjectText(keeper.object);
        const objEquivalent = Boolean(tObj && kObj && (tObj === kObj || kObj.includes(tObj) || tObj.includes(kObj)));
        if (!objEquivalent && tPred !== kPred) continue;
      } else {
        // Supersede requires compatible canonical predicate AND non-older keeper
        if (tPred !== kPred) continue;
        if (keeper.validFromTurn < target.validFromTurn) continue;
      }
      retireCount++;
      touchedTargets.add(`f:${targetId}`);
      retiredFactIds.add(targetId);
      keeperFactIds.add(keeperId);
      validated.push({ kind: op, target, keeper, targetId, keeperId });
    } else if (op === 'reappraise') {
      if (holders.size >= 2 || !evidenceWhitelist?.has(raw.sourceEpisodeId)
        || typeof raw.holder !== 'string' || typeof raw.object !== 'string') continue;
      const ep = epById.get(raw.sourceEpisodeId);
      const canon = name => resolveCanonicalName(ledger.aliases, name);
      const holder = canon(raw.holder);
      const object = raw.object.trim();
      if (!ep || ep.endTurn > atTurn || !holder || holders.has(holder) || !object || object.length > 160
        || !milestoneQuotes(ep, chat, userName, charName, ignoreTags).some(q => canon(q.match(/^([^:：]{1,32})[:：].+$/s)?.[1]) === holder)) continue;
      const previous = ledger.facts.filter(f => f.validUntilTurn === null && f.epistemic === 'belief' && f.predicate === '心结'
        && !f.target && canon(f.subject) === holder);
      const old = previous[0];
      if (previous.length > 1 || (old && (old.knownBy?.length !== 1 || canon(old.knownBy[0]) !== holder
        || old.object === object || old.validFromTurn > atTurn || isMemoryProtected(old) || !isFactVisible(old, chat, ledger, atTurn)
        || retiredFactIds.has(old.id) || keeperFactIds.has(old.id)))) continue;
      if (old) {
        retiredFactIds.add(old.id);
        touchedTargets.add(`f:${old.id}`);
      }
      holders.add(holder);
      validated.push({ kind: op, holder, object, old, ep });
    } else if (op === 'resolve_hook') {
      const targetEpId = String(raw.targetEpId || '').trim();
      const evidenceEpId = String(raw.evidenceEpId || '').trim();
      const quote = String(raw.quote || '').trim();
      if (!targetEpId || !evidenceEpId || targetEpId === evidenceEpId || touchedTargets.has(`e:${targetEpId}`)) continue;
      if (hookWhitelist && !hookWhitelist.has(targetEpId)) continue;
      if (evidenceWhitelist && !evidenceWhitelist.has(evidenceEpId)) continue;
      const targetEp = epById.get(targetEpId);
      const evidenceEp = epById.get(evidenceEpId);
      if (!targetEp || !evidenceEp) continue;
      if (!targetEp.hook || getEffectiveHookStatus(targetEp) !== 'open') continue;
      if (isMemoryProtected(targetEp)) continue;
      if (chat && (isEpisodeManuallyHidden(targetEp, chat) || isEpisodeManuallyHidden(evidenceEp, chat))) continue;
      // Evidence must start strictly AFTER hook episode finished!
      const hookEnd = targetEp.endTurn ?? targetEp.startTurn;
      if (evidenceEp.startTurn <= hookEnd || (evidenceEp.endTurn ?? evidenceEp.startTurn) > atTurn) continue;
      // Strict quote grounding: >= 4 non-space chars must literally exist in evidenceEp text AND relate to hook content
      const normQuote = normalizeForSubstr(quote);
      const evidenceBlob = normalizeForSubstr(
        `${evidenceEp.title || ''} ${evidenceEp.summary || ''} ${(evidenceEp.quotes || []).join(' ')}`,
      );
      if (normQuote.length < 4 || !evidenceBlob.includes(normQuote)) continue;
      if (!isHookEvidenceRelated(targetEp, quote, evidenceEp, ledger.aliases)) continue;
      resolveCount++;
      touchedTargets.add(`e:${targetEpId}`);
      validated.push({ kind: 'resolve_hook', targetEp, evidenceEp, targetId: targetEpId });
    } else if (op === 'mark_dormant') {
      const targetEpId = String(raw.targetEpId || '').trim();
      if (!targetEpId || touchedTargets.has(`e:${targetEpId}`)) continue;
      if (hookWhitelist && !hookWhitelist.has(targetEpId)) continue;
      const targetEp = epById.get(targetEpId);
      if (!targetEp || !targetEp.hook || getEffectiveHookStatus(targetEp) !== 'open') continue;
      if (targetEp.dormant || isMemoryProtected(targetEp)) continue;
      if (chat && isEpisodeManuallyHidden(targetEp, chat)) continue;
      const days = storyAge(ledger, targetEp, atTurn);
      if (days == null ? atTurn - (targetEp.endTurn ?? targetEp.startTurn) < DORMANT_AGE_FLOORS : days < DORMANT_DAYS) continue;
      touchedTargets.add(`e:${targetEpId}`);
      validated.push({ kind: 'mark_dormant', targetEp, targetId: targetEpId });
    }
  }

  // Batch anomaly fuse: abort entire batch before touching a single record!
  if (retireCount > MAX_RETIRE_PER_RUN || resolveCount > MAX_RESOLVE_PER_RUN) {
    return {
      applied: 0,
      runId: null,
      abortedReason: retireCount > MAX_RETIRE_PER_RUN ? 'too_many_retires' : 'too_many_resolves',
      ops: [],
    };
  }
  if (validated.length === 0) {
    return { applied: 0, runId: null, abortedReason: null, ops: [] };
  }

  const logOps = [];
  for (const item of validated) {
    if (item.kind === 'retire_duplicate' || item.kind === 'supersede') {
      const f = item.target;
      logOps.push({
        kind: item.kind,
        targetId: f.id,
        prev: { validUntilTurn: f.validUntilTurn, supersededBy: f.supersededBy },
      });
      f.validUntilTurn = Math.max(f.validFromTurn, atTurn);
      f.supersededBy = item.keeperId;
      f.retiredBy = runId;
    } else if (item.kind === 'reappraise') {
      const { holder, object, old, ep } = item;
      const fact = applyFactUpdate(ledger, { subject: holder, predicate: '心结', object, epistemic: 'belief',
        knownBy: old?.knownBy ?? [holder], expectedFactId: old?.id }, atTurn, { reappraisal: true });
      if (!fact) continue;
      fact.knownBy = [holder];
      fact.sourceEpisodeId = ep.id;
      logOps.push({ kind: item.kind, targetId: fact.id });
    } else if (item.kind === 'resolve_hook') {
      const ep = item.targetEp;
      logOps.push({
        kind: 'resolve_hook',
        targetId: ep.id,
        prev: {
          hookResolved: Boolean(ep.hookResolved),
          hookResolvedAtTurn: ep.hookResolvedAtTurn ?? null,
          hookStatus: ep.hookStatus || null,
          dormant: Boolean(ep.dormant),
          dormantAtTurn: Number.isInteger(ep.dormantAtTurn) ? ep.dormantAtTurn : null,
          dormantBy: ep.dormantBy ?? null,
        },
      });
      ep.hookResolved = true;
      ep.hookResolvedAtTurn = item.evidenceEp.endTurn ?? item.evidenceEp.startTurn;
      ep.resolvedBy = runId;
      if (ep.dormant) delete ep.dormant;
      if (ep.dormantAtTurn !== undefined) delete ep.dormantAtTurn;
      if (ep.dormantBy) delete ep.dormantBy;
    } else if (item.kind === 'mark_dormant') {
      const ep = item.targetEp;
      logOps.push({
        kind: 'mark_dormant',
        targetId: ep.id,
        prev: {
          dormant: Boolean(ep.dormant),
          dormantAtTurn: Number.isInteger(ep.dormantAtTurn) ? ep.dormantAtTurn : null,
        },
      });
      ep.dormant = true;
      ep.dormantAtTurn = atTurn;
      ep.dormantBy = runId;
    }
  }

  if (!logOps.length) return { applied: 0, runId: null, abortedReason: null, ops: [] };
  ledger.consolidationLog ||= [];
  ledger.consolidationLog.push({
    runId,
    timestamp: Date.now(),
    atTurn,
    ops: logOps,
  });
  if (ledger.consolidationLog.length > 60) {
    ledger.consolidationLog.splice(0, ledger.consolidationLog.length - 60);
  }
  if (ledger.indexMeta) ledger.indexMeta.dirty = true;

  return { applied: logOps.length, runId, abortedReason: null, ops: logOps };
}

/**
 * Queries the logistics LLM for safe non-destructive consolidation proposals,
 * then validates and returns the raw proposals (caller applies inside commitChatMutation).
 */
export async function proposeSleepConsolidation(ledger, settings, {
  chat = null,
  signal = null,
  userName, charName,
  llmFn = callLogisticsLlm,
} = {}) {
  const api = settings?.logisticsApi;
  if (!api || (api.source !== 'st_current' && (!api.baseUrl || !api.model))) {
    return { ok: false, proposals: [], reason: 'no_api' };
  }
  const { candidateFacts, candidateHooks, recentEpisodes } = buildConsolidationCandidates(ledger, chat);
  if (candidateFacts.length === 0 && candidateHooks.length === 0) {
    return { ok: true, proposals: [], reason: 'nothing_to_do' };
  }

  // Include existing beliefs in an already scheduled pass; never start a call solely for reappraisal.
  const prior = ledger.facts.filter(f => f.predicate === '心结' && f.validUntilTurn === null && !isMemoryProtected(f)
    && isFactVisible(f, chat, ledger, ledger.lastExtractedTurn) && !candidateFacts.includes(f)).slice(-8);
  const factLines = [...candidateFacts, ...prior].map((f) => (
    f.isRelation && f.target
      ? `[${f.id}] (#${f.validFromTurn + 1}起) ${perspectiveLabel(f)}${resolveCanonicalName(ledger.aliases, f.subject)} → ${resolveCanonicalName(ledger.aliases, f.target)} (${f.predicate}): ${f.object}`
      : `[${f.id}] (#${f.validFromTurn + 1}起) ${perspectiveLabel(f)}${resolveCanonicalName(ledger.aliases, f.subject)}·${f.predicate}: ${f.object}`
  )).join('\n');

  const hookLines = candidateHooks.map(ep => {
    const days = storyAge(ledger, ep, ledger.lastExtractedTurn);
    return `[${ep.id}] (#${ep.startTurn + 1}) 伏笔：${ep.hook} (关联:${(ep.entities || []).join('/') || '无'}${ep.dormant ? ', 已休眠' : ''}${days == null ? '' : `，已过约${days}天`})`;
  }).join('\n');

  const epLines = recentEpisodes.map(ep => {
    const quotes = milestoneQuotes(ep, chat, userName, charName, settings.ignoreTags);
    const evidence = quotes.length ? ` [里程碑；原话：${quotes.join(' / ')}]` : '';
    return `[${ep.id}] (#${ep.startTurn + 1}-${(ep.endTurn ?? ep.startTurn) + 1}) 《${ep.title}》：${ep.summary}${evidence}`;
  }).join('\n');

  const systemPrompt = [
    '你是长篇记忆库的后台维护整理员。请仅做极保守、有明确依据的整理，宁缺毋滥；没有明确冗余或回收证据时返回 {"ops":[]}。',
    '只允许以下 5 种非破坏性操作：',
    '1. {"op":"retire_duplicate","targetFactId":"旧或重复factId","keepFactId":"保留的同主体factId","reason":"简述"}',
    '2. {"op":"supersede","targetFactId":"已过时factId","newerFactId":"更新后的同主体冲突factId","reason":"简述"}',
    '3. {"op":"resolve_hook","targetEpId":"伏笔epId","evidenceEpId":"晚于伏笔且明确解决它的证据epId","quote":"从证据事件原文逐字复制的>=4字短句","reason":"简述"}',
    '4. {"op":"mark_dormant","targetEpId":"长期未推进的旧伏笔epId"}（剧情已过30天，时间未知时按150楼；仅标休眠）',
    '5. {"op":"reappraise","sourceEpisodeId":"有原话的里程碑ID","holder":"该里程碑原话的发言者","object":"原话与后续情节支持的心结或看法变化"}。至多两人，禁止推测或把个人理解当事实。',
    '客观事实、个人认知、传闻与秘辛必须分开；标签或知情人不同的事实禁止合并或相互取代。',
    '严格约束：单次 retire+supersede 不可超过 8 条，resolve_hook 不可超过 3 条；只输出纯 JSON 对象 {"ops":[...]}。',
  ].join('\n');

  const userPrompt = [
    `当前已归档至：#${(ledger.lastExtractedTurn ?? 0) + 1} 楼`,
    ...(factLines ? ['<候选现行事实>', factLines, '</候选现行事实>'] : []),
    ...(hookLines ? ['<候选未完伏笔>', hookLines, '</候选未完伏笔>'] : []),
    ...(epLines ? ['<近期纪事与再评价证据>', epLines, '</近期纪事与再评价证据>'] : []),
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
    const ops = Array.isArray(parsed?.ops) ? parsed.ops : [];
    return {
      ok: true,
      proposals: ops,
      reason: null,
      allowedFactIds: candidateFacts.map((f) => f.id),
      allowedHookIds: candidateHooks.map((e) => e.id),
      allowedEvidenceIds: recentEpisodes.map((e) => e.id),
    };
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    return { ok: false, proposals: [], reason: err?.message || 'llm_error' };
  }
}
