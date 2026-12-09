// Incremental O(1)-window memory extractor, resilient JSON parser & legacy chat backfill runner.

import { isEligibleForMemory } from '../core/hide-manager.js';
import {
  applyExtractionBatch,
  getActiveFactsAtTurn,
  resolveCanonicalName,
} from '../core/state.js';
import { callLogisticsLlm, isTransientApiError } from './llm-client.js';

/**
 * Strips reasoning tags (<think>...</think>) and extracts the JSON object from LLM output.
 */
export function extractJsonObjectString(rawText) {
  let cleaned = String(rawText ?? '').trim()
    .replace(/^(?:<(think|thinking|thought)>[\s\S]*?<\/\1>\s*)+/i, '');

  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) cleaned = fenceMatch[1].trim();

  const firstBrace = cleaned.indexOf('{');
  if (firstBrace < 0) {
    throw new Error('后勤模型输出中未找到 JSON 对象');
  }

  let depth = 0;
  let inStr = false;
  let escape = false;
  for (let i = firstBrace; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inStr) {
      if (escape) escape = false;
      else if (ch === '\\') escape = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return cleaned.slice(firstBrace, i + 1);
      }
    }
  }
  throw new Error('后勤模型输出的 JSON 未闭合（可能被 maxTokens 截断）');
}

/**
 * State-machine JSON string sanitizer:
 * Repairs invalid backslash escapes (e.g. `\|`, `\'`, `\ `) and raw unescaped control
 * characters (LF/CR/TAB) INSIDE double-quoted JSON strings without touching valid escapes
 * (`\"`, `\\`, `\/`, `\b`, `\f`, `\n`, `\r`, `\t`, `\uXXXX`) or text outside strings.
 */
export function sanitizeJsonStringLiterals(jsonText) {
  const src = String(jsonText ?? '');
  let out = '';
  let inStr = false;

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (!inStr) {
      if (ch === '"') inStr = true;
      out += ch;
      continue;
    }

    if (ch === '"') {
      inStr = false;
      out += ch;
      continue;
    }

    if (ch === '\\') {
      const next = src[i + 1];
      if (next === undefined) {
        out += '\\\\';
        continue;
      }
      if ('"\\/bfnrt'.includes(next)) {
        out += ch + next;
        i++;
        continue;
      }
      if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) {
        out += src.slice(i, i + 6);
        i += 5;
        continue;
      }
      // Illegal JSON escape (e.g. `\|` or `\'`): escape the backslash itself, keep `next` for normal scan
      out += '\\\\';
      continue;
    }

    const code = ch.charCodeAt(0);
    if (code <= 0x1f) {
      if (ch === '\n') out += '\\n';
      else if (ch === '\r') out += '\\r';
      else if (ch === '\t') out += '\\t';
      else out += `\\u${code.toString(16).padStart(4, '0')}`;
      continue;
    }

    out += ch;
  }
  return out;
}

export function parseExtractionResponse(rawText, { startTurn, endTurn }) {
  const jsonStr = sanitizeJsonStringLiterals(extractJsonObjectString(rawText))
    // Repair trailing commas without changing quoted dialogue.
    .replace(/("(?:\\.|[^"\\])*")|,\s*(?=[}\]])/g, '$1');

  const parsed = JSON.parse(jsonStr);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('后勤模型返回的 JSON 不是有效对象');
  }
  const knownKeys = ['scene', 'aliases', 'dossiers', 'facts', 'episodes', 'resolvedHooks', 'rpgPatch'];
  if (!knownKeys.some((k) => Object.hasOwn(parsed, k))) {
    throw new Error('后勤模型返回的 JSON 缺少约定记忆字段');
  }
  for (const arrKey of ['aliases', 'dossiers', 'facts', 'episodes', 'resolvedHooks']) {
    if (Object.hasOwn(parsed, arrKey) && parsed[arrKey] !== null && !Array.isArray(parsed[arrKey])) {
      throw new Error(`后勤模型返回的 ${arrKey} 字段类型异常`);
    }
  }

  // Convert 1-based #floor numbers from prompt into 0-based turn indices
  const episodes = Array.isArray(parsed.episodes)
    ? parsed.episodes.filter((ep) => ep && typeof ep === 'object' && !Array.isArray(ep)).map((ep) => {
      const sFloor = Number(ep?.startFloor);
      const eFloor = Number(ep?.endFloor);
      const sTurn = Number.isInteger(sFloor) ? sFloor - 1 : startTurn;
      const eTurn = Number.isInteger(eFloor) ? eFloor - 1 : endTurn;
      return {
        ...ep,
        startTurn: Math.max(startTurn, Math.min(endTurn, sTurn)),
        endTurn: Math.max(startTurn, Math.min(endTurn, Math.max(sTurn, eTurn))),
      };
    })
    : [];

  return {
    scene: parsed.scene && typeof parsed.scene === 'object' ? parsed.scene : null,
    aliases: Array.isArray(parsed.aliases) ? parsed.aliases : [],
    dossiers: Array.isArray(parsed.dossiers) ? parsed.dossiers : [],
    facts: Array.isArray(parsed.facts) ? parsed.facts : [],
    episodes,
    resolvedHooks: Array.isArray(parsed.resolvedHooks) ? parsed.resolvedHooks : [],
    rpgPatch: parsed.rpgPatch && typeof parsed.rpgPatch === 'object' ? parsed.rpgPatch : null,
  };
}

/**
 * Builds an O(1) bounded prompt for incremental extraction so prompt size NEVER grows O(N)
 * at 1000+ floors, while keeping canonical names, active facts, and open Chekhov's guns visible.
 */
export function buildExtractionMessages(ledger, chatSlice, {
  startTurn,
  endTurn,
  userName = '玩家',
  charName = '角色',
  cardBrief = '',
}) {
  const isRpg = ledger.mode === 'rpg';
  const sliceText = chatSlice
    .map(({ turn, msg }) => {
      const speaker = msg.is_user ? userName : (msg.name || charName);
      return `[#${turn + 1} ${speaker}]\n${String(msg.mes || '').trim()}`;
    })
    .join('\n\n');

  // Collect known entities & filter active facts to those appearing in slice or present scene
  const knownNames = new Set(Object.keys(ledger.dossiers || {}));
  const relevantNames = new Set();
  for (const [alias, canon] of Object.entries(ledger.aliases || {})) {
    knownNames.add(canon);
    if (alias && sliceText.includes(alias)) relevantNames.add(resolveCanonicalName(ledger.aliases, canon));
  }
  for (const p of ledger.scene?.presentRoster || []) {
    if (p?.name) knownNames.add(resolveCanonicalName(ledger.aliases, p.name));
  }

  for (const name of knownNames) {
    if (sliceText.includes(name)) relevantNames.add(name);
  }
  for (const p of ledger.scene?.presentRoster || []) {
    if (p?.name) relevantNames.add(resolveCanonicalName(ledger.aliases, p.name));
  }

  const activeFacts = getActiveFactsAtTurn(ledger, startTurn);
  const referenceFacts = activeFacts
    .filter((f) => relevantNames.size === 0 || relevantNames.has(f.subject) || (f.target && relevantNames.has(f.target)))
    .slice(-30)
    .map((f) => (f.isRelation && f.target
      ? `${f.subject} -> ${f.target} (${f.predicate}): ${f.object}${f.trend ? ` [${f.trend}]` : ''}`
      : `${f.subject}·${f.predicate}: ${f.object}`));

  const openHooks = (ledger.episodes || [])
    .filter((ep) => ep.hook && !ep.hookResolved)
    .slice(-20)
    .map((ep) => `${ep.id}: ${ep.hook} (#${ep.startTurn + 1})`);

  const aliasPairs = Object.entries(ledger.aliases || {})
    .slice(0, 40)
    .map(([a, c]) => `${a}=${c}`)
    .join('，');

  const rpgContext = isRpg
    ? `\n<当前RPG状态面板>\n${JSON.stringify(ledger.rpg)}\n${!ledger.rpg.initialized && cardBrief ? `角色卡初始设定参考：${cardBrief.slice(0, 800)}` : ''}\n</当前RPG状态面板>`
    : '';

  const rpgSchemaInstruction = isRpg
    ? `,
  "rpgPatch": {
    "worldLabel": "世界观状态名(如 江湖行囊/跑团状态，不变可省略)",
    "stats": { "属性或状态名": "最新值(没变的不要输出，删除填null)" },
    "resources": { "货币/体力/好感等数值名": "最新值或数字" },
    "inventoryChanges": [
      { "name": "物品名", "op": "set|delta|remove", "qty": 1, "desc": "简短说明" }
    ],
    "questChanges": [
      { "name": "任务或目标名", "status": "active|done|failed", "desc": "当前进展" }
    ]
  }`
    : '';

  const systemPrompt = `你是长篇角色扮演（RP）的幕后记忆归档官。请阅读新增对话楼层 (#${startTurn + 1}~#${endTurn + 1})，只提取真实发生的具体剧情、人物状态与关系变化，输出严格合法的 JSON（不要输出任何 Markdown 解释文字）。

核心准则：
1. 【拒绝空洞套话】禁止写“两人进行了深入交流/感情升温”这类废话！必须写清具象细节（谁做了什么具体动作、答应了什么条件、交换了什么信物、暴露了什么秘密）。
2. 【保留关键原话】如果有决定关系、立下约定、埋下伏笔或极具张力的台词，原样摘录 1~2 句短原话放进 quotes（每句不超过 35 字）。
3. 【标准人名与别名】所有人物优先使用已知标准真名；若揭晓了某外号/称呼对应某真名，写入 aliases（禁止把“他/她/老婆/先生/师兄”这类泛称当成独占别名）。
4. 【关系与事实只记变化】facts 只输出本批次新增或发生改变的关系/核心设定。关系事实必须填 isRelation: true 和 target（对方标准名），trend 从 "破裂|敌视|戒备|陌生|缓和|信赖|亲密|生死相托" 中选最贴切的一项。没有变化则 facts 返回 []。
5. 【现场快照准确】scene 反映截至 #${endTurn + 1} 楼结束那一刻的真实时间地点、在场人物及即时衣着/伤势状态（已离场的人移出 presentRoster）。${isRpg ? '\n6. 【RPG数值结算】当前为 RPG/养成模式，请在 rpgPatch 中按世界观结算本批次发生变动的属性、资源、物品增减与任务进展（未开启过面板时请根据剧情与设定初始化核心字段）。' : ''}`;

  const userPrompt = `<已知参考上下文>
主角名：${userName} | 主要角色：${charName}
已知别名映射：${aliasPairs || '暂无'}
当前现场快照：${JSON.stringify(ledger.scene)}
相关人物现行事实与关系：
${referenceFacts.length ? referenceFacts.join('\n') : '暂无'}
未回收伏笔清单（若本批次已解决/揭晓，请把对应 ep-ID 填入 resolvedHooks）：
${openHooks.length ? openHooks.join('\n') : '暂无'}
</已知参考上下文>${rpgContext}

<新增对话楼层 #${startTurn + 1} 至 #${endTurn + 1}>
${sliceText}
</新增对话楼层>

请严格按以下 JSON 结构输出：
{
  "scene": {
    "timeAndPlace": "当前具体时间与地点",
    "atmosphere": "简短现场气氛",
    "presentRoster": [
      { "name": "标准人名", "attire": "当前衣着/外貌细节", "status": "当前动作/身体或情绪状态" }
    ],
    "immediateHooks": ["眼前正在发生、下一轮紧接着要处理的悬念(最多3条)"]
  },
  "aliases": [
    { "alias": "新出现的专有别称", "canonical": "对应标准真名" }
  ],
  "dossiers": [
    { "name": "标准人名", "summary": "一句话更新人物核心画像与近期处境(无实质变化可省略)", "tags": ["身份或性格标签"] }
  ],
  "facts": [
    {
      "subject": "主体标准名",
      "isRelation": true,
      "target": "对象标准名(非关系类填null)",
      "predicate": "对某人的态度/身份/秘密/持有物/伤势等具体属性",
      "object": "具体内容",
      "trend": "信赖"
    }
  ],
  "episodes": [
    {
      "title": "6~12字具体事件标题",
      "startFloor": ${startTurn + 1},
      "endFloor": ${endTurn + 1},
      "summary": "60~160字具象经过（包含地点、关键动作、因果或筹码）",
      "quotes": ["关键原话摘录(可选)"],
      "entities": ["出场或提及的人物/关键道具/地点"],
      "concepts": ["主题检索词，如 借伞/契约/旧伤"],
      "hook": "若埋下后续伏笔或未兑现承诺则简写，否则留空字符串",
      "importance": "milestone|high|normal"
    }
  ],
  "resolvedHooks": ["已在本批次闭环的旧伏笔 ep-ID"]${rpgSchemaInstruction}
}`;

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userPrompt },
  ];
}

export function collectEligibleTurnsInRange(chat, startTurn, endTurn, { includeHidden = false } = {}) {
  const out = [];
  if (!Array.isArray(chat)) return out;
  const hi = Math.min(chat.length - 1, endTurn);
  for (let i = Math.max(0, startTurn); i <= hi; i++) {
    const msg = chat[i];
    if (isEligibleForMemory(msg, { includeHidden })) {
      out.push({ turn: i, msg });
    }
  }
  return out;
}

function abortableSleep(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('请求已取消'));
      return;
    }
    let timer = null;
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason || new Error('请求已取消'));
    };
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Runs one extraction batch against `[startTurn..endTurn]` with 1 automatic retry
 * (up to 2 total attempts) on transient API/network errors or malformed LLM JSON.
 */
export async function extractRangeIntoLedger({
  ledger,
  chat,
  startTurn,
  endTurn,
  settings,
  userName,
  charName,
  cardBrief,
  verifyStillCurrent = () => true,
  includeHidden = false,
  isMidRangeRepair = false,
  retryDelayMs = 2000,
  onRetry = null,
  signal,
}) {
  signal?.throwIfAborted();
  if (!verifyStillCurrent()) return { abortedStale: true };
  if (!Array.isArray(chat) || !Number.isInteger(startTurn) || !Number.isInteger(endTurn) || startTurn < 0 || endTurn < startTurn || endTurn >= chat.length) {
    throw new Error('抽取楼层范围无效');
  }
  for (let turn = startTurn; turn <= endTurn; turn++) {
    if (!chat[turn]) throw new Error('抽取范围包含未加载楼层');
  }
  const slice = collectEligibleTurnsInRange(chat, startTurn, endTurn, { includeHidden });
  if (slice.length === 0) {
    if (!isMidRangeRepair) {
      ledger.lastExtractedTurn = Math.max(ledger.lastExtractedTurn, endTurn);
    }
    return { skipped: true, eligibleCount: 0, episodesCount: 0, factsCount: 0 };
  }

  const messages = buildExtractionMessages(ledger, slice, {
    startTurn,
    endTurn,
    userName,
    charName,
    cardBrief,
  });

  const maxAttempts = 2;
  let firstErr = null;
  let lastErr = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal?.throwIfAborted();
    if (!verifyStillCurrent()) return { abortedStale: true };

    let rawReply;
    try {
      rawReply = await callLogisticsLlm(messages, settings.logisticsApi, { signal });
    } catch (apiErr) {
      signal?.throwIfAborted();
      if (!verifyStillCurrent()) return { abortedStale: true };
      firstErr ||= apiErr;
      lastErr = apiErr;
      if (attempt < maxAttempts && isTransientApiError(apiErr, { isParseError: false })) {
        onRetry?.({ nextAttempt: attempt + 1, maxAttempts, error: apiErr, startTurn, endTurn });
        await abortableSleep(retryDelayMs, signal);
        continue;
      }
      throw apiErr;
    }

    signal?.throwIfAborted();
    if (!verifyStillCurrent()) return { abortedStale: true };

    let parsed;
    try {
      parsed = parseExtractionResponse(rawReply, { startTurn, endTurn });
    } catch (parseErr) {
      firstErr ||= parseErr;
      lastErr = parseErr;
      if (attempt < maxAttempts && isTransientApiError(parseErr, { isParseError: true })) {
        onRetry?.({ nextAttempt: attempt + 1, maxAttempts, error: parseErr, startTurn, endTurn });
        await abortableSleep(Math.min(retryDelayMs, 800), signal);
        continue;
      }
      throw parseErr;
    }

    const applied = applyExtractionBatch(ledger, parsed, { startTurn, endTurn, isMidRangeRepair });
    return {
      skipped: false,
      eligibleCount: slice.length,
      episodesCount: applied.createdEpisodes.length,
      factsCount: applied.createdFacts.length,
      parsed,
      applied,
    };
  }
  throw lastErr || firstErr || new Error('后勤抽取失败');
}
