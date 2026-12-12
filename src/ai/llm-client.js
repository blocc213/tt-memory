// Independent Logistics LLM & Optional Embedding HTTP client.
// Supports OpenAI-compatible (DeepSeek/SiliconFlow/OpenRouter/OneAPI), Gemini, and Claude formats,
// plus TauriTavern's native `/proxy/<url>` route to bypass browser CORS restrictions.

import { getStContext } from '../host/tt-host.js';
import { buildManualHideFingerprint } from '../core/hide-manager.js';

function redactSecrets(message, apiKey) {
  let out = String(message ?? '未知请求错误');
  if (apiKey) {
    out = out.split(apiKey).join('***').split(encodeURIComponent(apiKey)).join('***');
  }
  return out.replace(/(sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{10,})/g, '***');
}

export function normalizeBaseUrl(rawUrl, format = 'openai') {
  let url = String(rawUrl ?? '').trim().replace(/\/+$/, '');
  if (!url) {
    if (format === 'gemini') return 'https://generativelanguage.googleapis.com/v1beta';
    if (format === 'claude') return 'https://api.anthropic.com/v1';
    return 'https://api.openai.com/v1';
  }
  // Strip accidental endpoint suffixes pasted by users
  url = url
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/embeddings$/i, '')
    .replace(/\/rerank$/i, '')
    .replace(/\/messages$/i, '');
  return url;
}

function getUrlOriginKey(rawUrl, format = 'openai') {
  const norm = normalizeBaseUrl(rawUrl, format);
  try {
    return new URL(norm).origin.toLowerCase();
  } catch {
    return norm.toLowerCase();
  }
}

export function resolveEffectiveSubApi(subCfg, ...fallbacks) {
  const cfg = { ...(subCfg || {}) };
  const explicitUrl = String(cfg.baseUrl ?? '').trim();
  const explicitKey = String(cfg.apiKey ?? '').trim();
  const subFormat = cfg.format || 'openai';
  let baseUrl = explicitUrl;
  let apiKey = explicitKey;

  // Step 1: resolve destination URL first so key inheritance always validates against the final effective origin
  if (!baseUrl) {
    for (const fb of fallbacks) {
      if (!fb || typeof fb !== 'object' || fb.source === 'st_current') continue;
      const fbUrl = String(fb.baseUrl ?? '').trim();
      if (fbUrl) {
        baseUrl = fbUrl;
        break;
      }
    }
  }

  // Step 2: inherit API key only from a fallback whose effective origin (including protocol default) matches destination
  if (!apiKey) {
    const destOrigin = getUrlOriginKey(baseUrl, subFormat);
    for (const fb of fallbacks) {
      if (!fb || typeof fb !== 'object' || fb.source === 'st_current') continue;
      const fbUrl = String(fb.baseUrl ?? '').trim();
      const fbKey = String(fb.apiKey ?? '').trim();
      const fbFormat = fb.format || 'openai';
      if (!fbKey) continue;
      const fbOrigin = getUrlOriginKey(fbUrl, fbFormat);
      if (fbOrigin === destOrigin) {
        apiKey = fbKey;
        break;
      }
    }
  }
  cfg.baseUrl = baseUrl;
  cfg.apiKey = apiKey;
  return cfg;
}

function buildTransportUrl(targetUrl, useTtProxy = true) {
  if (!useTtProxy) return targetUrl;
  return `/proxy/${encodeURIComponent(targetUrl)}`;
}

/**
 * Fallback parser for relays/proxies that force SSE (`data: {...}\n\n`) even when non-streaming was requested.
 */
function parseOpenAiSseFallback(rawText) {
  const src = String(rawText ?? '').trim();
  if (!/(?:^|\n)\s*data:\s*/.test(src)) return null;
  let content = '';
  let reasoning = '';
  let finishReason = null;
  let sawChunk = false;
  let sawDone = false;
  for (const rawLine of src.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload) continue;
    if (payload === '[DONE]') {
      sawDone = true;
      continue;
    }
    let chunk;
    try {
      chunk = JSON.parse(payload);
    } catch {
      continue;
    }
    sawChunk = true;
    if (chunk?.error) return { error: chunk.error };
    const choice = Array.isArray(chunk?.choices) ? chunk.choices[0] : null;
    const delta = choice?.delta || choice?.message;
    if (typeof delta?.content === 'string') content += delta.content;
    else if (Array.isArray(delta?.content)) {
      content += delta.content.filter((p) => p?.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('');
    }
    if (typeof delta?.reasoning_content === 'string') reasoning += delta.reasoning_content;
    else if (typeof delta?.reasoning === 'string') reasoning += delta.reasoning;
    if (choice?.finish_reason) finishReason = choice.finish_reason;
  }
  if (!sawChunk || (!sawDone && !finishReason)) return null;
  return {
    choices: [{
      finish_reason: finishReason,
      message: {
        content,
        ...(reasoning ? { reasoning_content: reasoning } : {}),
      },
    }],
  };
}

function extractOpenAiContentText(rawContent) {
  if (typeof rawContent === 'string') return rawContent;
  if (Array.isArray(rawContent)) {
    return rawContent
      .filter((part) => part && (part.type === 'text' || typeof part === 'string'))
      .map((part) => (typeof part === 'string' ? part : String(part.text ?? '')))
      .join('');
  }
  return '';
}

async function fetchJsonWithTimeout(targetUrl, init, { useTtProxy = true, apiKey = '', timeoutMs = 120000, signal } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`请求超时 (${Math.round(timeoutMs / 1000)}s)`)), timeoutMs);
  const onExternalAbort = () => controller.abort(signal.reason || new Error('请求已取消'));
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      throw new Error('请求已取消');
    }
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    const stHeaders = {};
    if (useTtProxy) {
      try {
        const ctxHeaders = getStContext().getRequestHeaders?.() || {};
        if (ctxHeaders['X-CSRF-Token']) stHeaders['X-CSRF-Token'] = ctxHeaders['X-CSRF-Token'];
      } catch {
        // Ignore outside browser host (e.g. unit tests)
      }
    }

    const url = buildTransportUrl(targetUrl, useTtProxy);
    let onAbortRace = null;
    const abortRace = new Promise((_, reject) => {
      onAbortRace = () => reject(controller.signal.reason || new Error('请求已取消'));
      if (controller.signal.aborted) onAbortRace();
      else controller.signal.addEventListener('abort', onAbortRace, { once: true });
    });

    let res;
    let rawText;
    try {
      res = await Promise.race([
        fetch(url, {
          ...init,
          headers: {
            ...stHeaders,
            ...(init.headers || {}),
          },
          signal: controller.signal,
        }),
        abortRace,
      ]);
      rawText = await Promise.race([res.text(), abortRace]);
    } finally {
      if (onAbortRace) controller.signal.removeEventListener('abort', onAbortRace);
    }
    let data = null;
    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch {
      data = parseOpenAiSseFallback(rawText);
    }

    if (!res.ok) {
      const detail = data?.error?.message || data?.message || rawText.slice(0, 220) || `HTTP ${res.status}`;
      const httpErr = new Error(`HTTP ${res.status}: ${redactSecrets(detail, apiKey)}`);
      httpErr.httpStatus = res.status;
      throw httpErr;
    }
    if (!data || typeof data !== 'object') throw new Error('接口未返回有效 JSON');
    if (data.error) throw new Error(redactSecrets(data.error.message || data.error, apiKey));
    return data;
  } catch (err) {
    const reason = controller.signal.aborted ? controller.signal.reason : err;
    const wrapped = new Error(
      redactSecrets(reason?.message || String(reason), apiKey),
      apiKey ? undefined : { cause: reason },
    );
    if (Number.isInteger(err?.httpStatus)) wrapped.httpStatus = err.httpStatus;
    if (signal?.aborted) wrapped.isUserAbort = true;
    throw wrapped;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}

export async function callLogisticsLlm(messages, apiConfig, { signal, timeoutMs, chat, refreshMessages } = {}) {
  const cfg = apiConfig || {};
  signal?.throwIfAborted();

  if (cfg.source === 'st_current') {
    const ctx = getStContext();
    const systemMsg = messages.find((m) => m.role === 'system')?.content || '';
    const userPrompt = messages.filter((m) => m.role !== 'system').map((m) => m.content).join('\n\n');
    let timer = null;
    let onAbort = null;
    try {
      const guards = [
        ctx.generateRaw({
          systemPrompt: systemMsg,
          prompt: userPrompt,
          quietToLoud: false,
        }),
      ];
      // Enforce a safe default wall-clock timeout on st_current (180s) so a hung host generateRaw never wedges extractQueue forever
      const effectiveStTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 180000;
      guards.push(new Promise((_, reject) => {
        timer = setTimeout(() => {
          // Do not call global ctx.stopGeneration() here because it could abort an unrelated user RP reply;
          // also mark noAutoRetry so extractor does not fire a second overlapping generateRaw while the first is still running!
          const timeoutErr = new Error(`请求超时 (${Math.round(effectiveStTimeoutMs / 1000)}s)`);
          timeoutErr.noAutoRetry = true;
          reject(timeoutErr);
        }, effectiveStTimeoutMs);
      }));
      if (signal) {
        guards.push(new Promise((_, reject) => {
          onAbort = () => reject(signal.reason || new Error('请求已取消'));
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }));
      }
      const reply = await Promise.race(guards);
      signal?.throwIfAborted();
      return String(reply ?? '');
    } finally {
      if (timer) clearTimeout(timer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  const httpTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 120000;

  const format = cfg.format || 'openai';
  const baseUrl = normalizeBaseUrl(cfg.baseUrl, format);
  const apiKey = String(cfg.apiKey ?? '').trim();
  const model = String(cfg.model ?? '').trim();
  if (!model) throw new Error('未填写后勤小秘书模型名称');

  const temperature = Number.isFinite(Number(cfg.temperature)) ? Number(cfg.temperature) : 0.2;
  const maxTokens = Number.isInteger(Number(cfg.maxTokens)) && Number(cfg.maxTokens) > 0
    ? Number(cfg.maxTokens)
    : 8192;

  if (format === 'gemini') {
    const endpoint = `${baseUrl}/models/${encodeURIComponent(model.replace(/^models\//, ''))}:generateContent`;
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers['x-goog-api-key'] = apiKey;
    const sysText = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const contents = messages
      .filter((m) => m.role !== 'system')
      .map((m) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: String(m.content ?? '') }],
      }));
    const body = {
      ...(sysText ? { systemInstruction: { parts: [{ text: sysText }] } } : {}),
      contents,
      generationConfig: {
        temperature,
        maxOutputTokens: maxTokens,
        responseMimeType: 'application/json',
      },
    };
    const data = await fetchJsonWithTimeout(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    }, { useTtProxy: cfg.useTtProxy !== false, apiKey, timeoutMs: httpTimeoutMs, signal });

    const cand = data?.candidates?.[0];
    const parts = cand?.content?.parts;
    const blockReason = data?.promptFeedback?.blockReason || cand?.finishReason || '';
    if (!Array.isArray(parts)) {
      if (blockReason && blockReason !== 'STOP') {
        throw new Error(`Gemini 输出被拦截或中止 (${blockReason})`);
      }
      throw new Error('Gemini 后勤接口未返回有效内容块');
    }
    const text = parts.filter((p) => p && !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
    if (!text.trim()) {
      const hadThought = parts.some((p) => p && p.thought);
      if (hadThought && blockReason === 'MAX_TOKENS') {
        throw new Error('Gemini 思考过程耗尽了输出上限（正文为空），建议更换非思考模型或调大最大输出 Token');
      }
      if (blockReason && blockReason !== 'STOP') {
        throw new Error(`Gemini 后勤接口返回了空内容 (finishReason=${blockReason})`);
      }
      throw new Error('Gemini 后勤接口返回了空内容');
    }
    return text;
  }

  if (format === 'claude') {
    const endpoint = `${baseUrl}/messages`;
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const nonSystem = messages.filter((m) => m.role !== 'system').map((m) => ({
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: String(m.content ?? ''),
    }));
    const data = await fetchJsonWithTimeout(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        temperature,
        ...(system ? { system } : {}),
        messages: nonSystem,
      }),
    }, { useTtProxy: cfg.useTtProxy !== false, apiKey, timeoutMs: httpTimeoutMs, signal });

    if (!Array.isArray(data?.content)) throw new Error('Claude 后勤接口未返回有效内容块');
    const text = data.content
      .filter((b) => b?.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('');
    if (!text.trim()) throw new Error('Claude 后勤接口返回了空内容');
    return text;
  }

  // Default: OpenAI-compatible (/chat/completions)
  const endpoint = `${baseUrl}/chat/completions`;
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const visibility = refreshMessages ? null : buildManualHideFingerprint(chat);
  let sent = false;
  const sendOpenAiRequest = ({ cap = maxTokens, useCompletionTokensParam = false, omitTemperature = false } = {}) => {
    if (sent) {
      if (refreshMessages) messages = refreshMessages();
      else if (visibility !== buildManualHideFingerprint(chat)) throw new Error('参考来源可见性已变动，取消重试');
    }
    sent = true;
    const reqBody = {
      model,
      messages,
      stream: false,
      ...(!omitTemperature ? { temperature } : {}),
      ...(cap > 0 ? (useCompletionTokensParam ? { max_completion_tokens: cap } : { max_tokens: cap }) : {}),
    };
    return fetchJsonWithTimeout(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(reqBody),
    }, { useTtProxy: cfg.useTtProxy !== false, apiKey, timeoutMs: httpTimeoutMs, signal });
  };

  let usedCompletionParam = false;
  let omittedTemp = false;
  let data;
  try {
    data = await sendOpenAiRequest({ cap: maxTokens });
  } catch (err) {
    // OpenAI o1/o3/o4/gpt-5 reasoning models return HTTP 400 on max_tokens or temperature
    const status = Number(err?.httpStatus) || Number(String(err?.message || '').match(/\bHTTP\s+(\d{3})\b/)?.[1] || 0);
    if (status === 400 && /max_tokens|max_completion_tokens|temperature/i.test(String(err?.message || ''))) {
      usedCompletionParam = /max_tokens|max_completion_tokens/i.test(String(err?.message || ''));
      omittedTemp = /temperature/i.test(String(err?.message || '')) || usedCompletionParam;
      data = await sendOpenAiRequest({
        cap: maxTokens,
        useCompletionTokensParam: usedCompletionParam,
        omitTemperature: omittedTemp,
      });
    } else {
      throw err;
    }
  }

  let choice = data?.choices?.[0];
  let content = extractOpenAiContentText(choice?.message?.content).trim();
  let hasReasoning = Boolean(choice?.message?.reasoning_content || choice?.message?.reasoning);
  let finishReason = String(choice?.finish_reason || '');

  // Reasoning/thinking models (e.g. DeepSeek 4.1 / R1 / Qwen3 Thinking) share output cap with CoT.
  // If thinking exhausted the cap leaving empty content, retry once with a 2x bounded cap (up to 32768).
  if (!content && hasReasoning && finishReason === 'length') {
    const expandedCap = Math.min(32768, Math.max(maxTokens * 2, 16384));
    data = await sendOpenAiRequest({
      cap: expandedCap,
      useCompletionTokensParam: usedCompletionParam,
      omitTemperature: omittedTemp,
    });
    choice = data?.choices?.[0];
    content = extractOpenAiContentText(choice?.message?.content).trim();
    hasReasoning = Boolean(choice?.message?.reasoning_content || choice?.message?.reasoning);
    finishReason = String(choice?.finish_reason || '');
  }

  if (!content) {
    if (hasReasoning && finishReason === 'length') {
      throw new Error('后勤模型思考过程耗尽了输出上限（仅返回了 reasoning_content，正文为空），建议改用非思考模型（如 deepseek-chat / gemini-2.5-flash）');
    }
    if (finishReason === 'content_filter') {
      throw new Error('后勤接口输出被上游安全审查拦截返回为空 (finish_reason=content_filter)');
    }
    if (hasReasoning) {
      throw new Error(`后勤模型仅返回了思考内容而正文为空${finishReason ? ` (finish_reason=${finishReason})` : ''}，建议关闭思考模式或改用非思考模型`);
    }
    throw new Error(`后勤接口返回了空内容${finishReason ? ` (finish_reason=${finishReason})` : ''}`);
  }
  return content;
}

export function sortModelsByKind(models, preferKind = 'chat') {
  const unique = Array.from(new Set((models || []).map((m) => String(m || '').trim()).filter(Boolean)));
  const embRe = /embed|bge-m3|bge-large|bge-base|bge-small|m3e|gte-|text-embedding|jina-embeddings/i;
  const rerankRe = /rerank/i;

  const scoreModel = (id) => {
    if (preferKind === 'embedding') return embRe.test(id) ? 0 : (rerankRe.test(id) ? 2 : 1);
    if (preferKind === 'rerank') return rerankRe.test(id) ? 0 : (embRe.test(id) ? 2 : 1);
    // chat: deprioritize pure embedding/reranker models
    return (embRe.test(id) || rerankRe.test(id)) ? 1 : 0;
  };

  return unique.sort((a, b) => {
    const sa = scoreModel(a);
    const sb = scoreModel(b);
    if (sa !== sb) return sa - sb;
    return a.localeCompare(b);
  });
}

export async function fetchModelList(apiConfig, { preferKind = 'chat' } = {}) {
  const cfg = apiConfig || {};
  const format = cfg.format || 'openai';
  const baseUrl = normalizeBaseUrl(cfg.baseUrl, format);
  const apiKey = String(cfg.apiKey ?? '').trim();

  if (format === 'gemini') {
    const headers = {};
    if (apiKey) headers['x-goog-api-key'] = apiKey;
    const raw = [];
    const seenTokens = new Set();
    let pageToken = '';
    for (let page = 0; page < 5; page++) {
      const endpoint = pageToken
        ? `${baseUrl}/models?pageToken=${encodeURIComponent(pageToken)}`
        : `${baseUrl}/models`;
      const data = await fetchJsonWithTimeout(endpoint, { method: 'GET', headers }, {
        useTtProxy: cfg.useTtProxy !== false,
        apiKey,
        timeoutMs: 25000,
      });
      const chunk = (Array.isArray(data?.models) ? data.models : [])
        .map((m) => String(m?.name || m?.id || '').replace(/^models\//, ''))
        .filter(Boolean);
      raw.push(...chunk);
      const nextToken = typeof data?.nextPageToken === 'string' ? data.nextPageToken : '';
      if (!nextToken || seenTokens.has(nextToken)) break;
      seenTokens.add(nextToken);
      pageToken = nextToken;
    }
    const models = sortModelsByKind(raw, preferKind);
    if (!models.length) throw new Error('模型列表为空');
    return models;
  }

  // SiliconFlow supports ?sub_type=embedding / rerank / chat, while standard OpenAI ignores unknown query or returns all
  const headers = {};
  if (apiKey) {
    if (format === 'claude') {
      headers['x-api-key'] = apiKey;
      headers['anthropic-version'] = '2023-06-01';
    } else {
      headers.Authorization = `Bearer ${apiKey}`;
    }
  }
  const raw = [];
  const seenAfter = new Set();
  let afterId = '';
  const maxPages = format === 'claude' ? 5 : 1;
  for (let page = 0; page < maxPages; page++) {
    const endpoint = afterId
      ? `${baseUrl}/models?after_id=${encodeURIComponent(afterId)}`
      : `${baseUrl}/models`;
    const data = await fetchJsonWithTimeout(endpoint, { method: 'GET', headers }, {
      useTtProxy: cfg.useTtProxy !== false,
      apiKey,
      timeoutMs: 25000,
    });

    const list = Array.isArray(data?.data)
      ? data.data
      : (Array.isArray(data?.models) ? data.models : (Array.isArray(data) ? data : []));
    raw.push(
      ...list
        .map((m) => (typeof m === 'string' ? m : (m?.id || m?.name || '')))
        .filter(Boolean),
    );
    const nextAfter = format === 'claude' && data?.has_more && typeof data?.last_id === 'string' ? data.last_id : '';
    if (!nextAfter || seenAfter.has(nextAfter)) break;
    seenAfter.add(nextAfter);
    afterId = nextAfter;
  }
  const models = sortModelsByKind(raw, preferKind);
  if (!models.length) throw new Error('模型列表为空');
  return models;
}

export async function fetchLogisticsModels(apiConfig) {
  return fetchModelList(apiConfig, { preferKind: 'chat' });
}

export async function testLogisticsConnection(apiConfig) {
  const cfg = apiConfig || {};
  if (cfg.source !== 'st_current' && !String(cfg.baseUrl ?? '').trim() && !String(cfg.apiKey ?? '').trim()) {
    throw new Error('请先填写后勤接口的 API 地址 (Base URL) 与密钥 (API Key)');
  }
  const reply = await callLogisticsLlm([
    { role: 'system', content: '直接返回 JSON {"ok":true}，不要思考过程，不要附加任何文字。' },
    { role: 'user', content: '连接测试' },
  ], cfg, { timeoutMs: 30000 });
  return { ok: true, preview: reply.slice(0, 80) };
}

export function l2Normalize(vec) {
  if (!Array.isArray(vec) || vec.length === 0) throw new Error('向量接口返回了空向量');
  let scale = 0;
  for (const value of vec) {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('向量接口返回了非有限数值');
    scale = Math.max(scale, Math.abs(value));
  }
  if (scale === 0) throw new Error('向量接口返回了零向量');
  let sumSq = 0;
  for (const value of vec) sumSq += (value / scale) ** 2;
  const norm = Math.sqrt(sumSq);
  return vec.map((value) => (value / scale) / norm);
}

async function embedSingleBatch(texts, embeddingConfig, { signal, timeoutMs = 60000 } = {}) {
  const cfg = embeddingConfig || {};
  const format = cfg.format || 'openai';
  const baseUrl = normalizeBaseUrl(cfg.baseUrl, format);
  const apiKey = String(cfg.apiKey ?? '').trim();
  const model = String(cfg.model ?? '').trim();
  if (!model) throw new Error('未填写向量 Embedding 模型名称');

  if (format === 'gemini') {
    const endpoint = `${baseUrl}/models/${encodeURIComponent(model.replace(/^models\//, ''))}:batchEmbedContents`;
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers['x-goog-api-key'] = apiKey;
    const requests = texts.map((t) => ({
      model: model.startsWith('models/') ? model : `models/${model}`,
      content: { parts: [{ text: String(t || ' ') }] },
    }));
    const data = await fetchJsonWithTimeout(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ requests }),
    }, { useTtProxy: cfg.useTtProxy !== false, apiKey, timeoutMs, signal });

    const embeddings = Array.isArray(data?.embeddings)
      ? data.embeddings.map((e) => l2Normalize(e?.values))
      : [];
    if (embeddings.length !== texts.length || embeddings.some((vec) => vec.length !== embeddings[0]?.length)) {
      throw new Error('Gemini 向量接口返回数量或维度异常');
    }
    return embeddings;
  }

  // OpenAI-compatible (/embeddings: SiliconFlow, OpenAI, OpenRouter, Ollama, OneAPI)
  const endpoint = `${baseUrl}/embeddings`;
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const data = await fetchJsonWithTimeout(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      input: texts.map((t) => String(t || ' ')),
    }),
  }, { useTtProxy: cfg.useTtProxy !== false, apiKey, timeoutMs, signal });

  const list = Array.isArray(data?.data) ? [...data.data] : [];
  if (list.some((item) => item?.index != null)) {
    const indices = new Set(list.map((item) => item?.index));
    if (indices.size !== texts.length || list.some((item) => !Number.isInteger(item?.index) || item.index < 0 || item.index >= texts.length)) {
      throw new Error('向量接口返回索引异常');
    }
    list.sort((a, b) => a.index - b.index);
  }
  const embeddings = list.map((item) => l2Normalize(item?.embedding));
  if (embeddings.length !== texts.length || embeddings.some((vec) => vec.length !== embeddings[0]?.length)) {
    throw new Error('向量接口返回数量或维度异常');
  }
  return embeddings;
}

export async function embedTexts(texts, embeddingConfig, { batchSize = 32, signal, timeoutMs = 60000 } = {}) {
  if (!Array.isArray(texts) || texts.length === 0) return [];
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error('向量批次大小必须为正整数');
  const all = [];
  for (let i = 0; i < texts.length; i += batchSize) {
    const slice = texts.slice(i, i + batchSize);
    const vecs = await embedSingleBatch(slice, embeddingConfig, { signal, timeoutMs });
    if (all.length && vecs.some((vec) => vec.length !== all[0].length)) throw new Error('向量接口跨批次维度不一致');
    all.push(...vecs);
  }
  return all;
}

export async function testEmbeddingConnection(embeddingConfig) {
  const cfg = embeddingConfig || {};
  if (!String(cfg.baseUrl ?? '').trim() && !String(cfg.apiKey ?? '').trim()) {
    throw new Error('请先填写向量接口的 Base URL 与 API Key（若上方选了复用酒馆主连接，此处需单独填写）');
  }
  const vecs = await embedTexts(['岁时记向量连接测试'], cfg, { timeoutMs: 15000 });
  const dims = vecs[0]?.length || 0;
  if (!dims) throw new Error('未能获取有效向量维度');
  return { ok: true, dims };
}

/**
 * Calls OpenAI/Cohere/SiliconFlow/Jina/vLLM/OneAPI compatible `/rerank` endpoint.
 * Returns `Array<{ index: number, score: number }>` sorted by score descending.
 */
export async function rerankDocuments(query, documents, rerankConfig, { signal, timeoutMs = 25000 } = {}) {
  if (!Array.isArray(documents) || documents.length === 0) return [];
  const cfg = rerankConfig || {};
  const baseUrl = normalizeBaseUrl(cfg.baseUrl, 'openai');
  const apiKey = String(cfg.apiKey ?? '').trim();
  const model = String(cfg.model ?? '').trim();
  if (!model) throw new Error('未填写重排 Reranker 模型名称');

  const topN = Math.min(documents.length, Math.max(1, Math.floor(Number(cfg.topN)) || 6));
  const endpoint = `${baseUrl}/rerank`;
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const data = await fetchJsonWithTimeout(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      query: String(query || '').slice(0, 1600),
      documents: documents.map((d) => String(d || ' ')),
      top_n: topN,
      return_documents: false,
    }),
  }, { useTtProxy: cfg.useTtProxy !== false, apiKey, timeoutMs, signal });

  const rawResults = Array.isArray(data?.results)
    ? data.results
    : (Array.isArray(data?.data) ? data.data : []);

  if (rawResults.length === 0) {
    throw new Error('重排接口未返回有效 results 列表');
  }

  const seen = new Set();
  const ranked = rawResults
    .map((r) => ({ index: r?.index, score: r?.relevance_score ?? r?.score }))
    .filter((r) => Number.isInteger(r.index) && r.index >= 0 && r.index < documents.length && Number.isFinite(r.score))
    .sort((a, b) => b.score - a.score)
    .filter((r) => {
      if (seen.has(r.index)) return false;
      seen.add(r.index);
      return true;
    });
  if (!ranked.length) throw new Error('重排接口未返回有效评分或索引');
  return ranked.slice(0, topN);
}

export async function testRerankConnection(rerankConfig) {
  const cfg = rerankConfig || {};
  if (!String(cfg.baseUrl ?? '').trim() && !String(cfg.apiKey ?? '').trim()) {
    throw new Error('请先填写重排接口的 Base URL 与 API Key（若上方选了复用酒馆主连接，此处需单独填写）');
  }
  const ranked = await rerankDocuments(
    '破庙借伞',
    ['两人在客栈喝茶闲聊', '暴雨夜在破庙借出一把青竹油纸伞'],
    { ...cfg, topN: 2 },
    { timeoutMs: 15000 },
  );
  const top = ranked[0];
  if (!top) throw new Error('重排返回结果为空');
  return { ok: true, topIndex: top.index, topScore: Number(top.score.toFixed(4)) };
}

/**
 * Classifies whether an extraction / API failure is transient and safe to auto-retry once
 * (e.g. rate limit 429, gateway 502/503/504, timeout, network hiccup, empty/malformed LLM JSON).
 * Permanent config/auth errors (400/401/403/404) and user cancellations NEVER retry.
 */
export function isTransientApiError(err, { isParseError = false } = {}) {
  if (!err) return false;
  if (err.isUserAbort || err.noAutoRetry || err.name === 'AbortError') return false;
  const msg = String(err.message || err);
  if (/已取消|用户已停止|未填写.*模型名称/.test(msg)) return false;
  if (isParseError) return true;

  const status = Number(err.httpStatus) || Number(msg.match(/\bHTTP\s+(\d{3})\b/)?.[1] || 0);
  if (status > 0) {
    return [408, 409, 425, 429, 500, 502, 503, 504, 520, 522, 524].includes(status);
  }
  return /请求超时|timeout|timed out|Failed to fetch|NetworkError|ECONNRESET|socket hang up|返回了空内容|未返回有效 JSON|未返回有效内容块/i.test(msg);
}

/**
 * Translates cryptic HTTP / CORS / JSON / dimension errors into plain Chinese cause + actionable fix.
 * Preserves the original error snippet so technical context and test assertions are never lost.
 */
export function explainApiError(err, scopeLabel = '接口请求') {
  const raw = String(err?.message || err || '未知错误').trim();
  const status = Number(err?.httpStatus) || Number(raw.match(/\bHTTP\s+(\d{3})\b/)?.[1] || 0);

  let hint = '';
  if (/endpoint_authorization_required/i.test(raw)) {
    hint = 'TauriTavern 后端代理要求授权该接口域名，请重试并在浏览器确认弹窗中点「确定」放行，或取消勾选「通过 tt-server 代理请求」改用直连';
  } else if (status === 401 || status === 403 || /invalid.*api.*key|unauthorized|authentication|insufficient_quota|余额不足/i.test(raw)) {
    hint = '密钥 (API Key) 填写有误、已过期或账户额度不足，请检查密钥与余额';
  } else if (status === 404 || /model_not_found|does not exist/i.test(raw)) {
    hint = '接口地址或模型名不存在（OpenAI 兼容地址末尾通常需带 /v1，或点击「拉取模型」重新选择）';
  } else if (status === 429 || /rate.?limit|too many requests/i.test(raw)) {
    hint = '请求过于频繁触发上游限流 (429)，可调大记账间隔/每批扫描楼层数，或稍后点重试';
  } else if (status >= 500 && status < 600) {
    hint = '上游中转站或模型服务器暂时繁忙/抽风 (5xx)，稍后点击重试或更换稳定节点即可';
  } else if (status === 400) {
    hint = '请求参数被上游拒绝 (400)，请确认「接口协议格式」(OpenAI/Gemini/Claude) 与所填地址匹配';
  } else if (/Failed to fetch|NetworkError|CORS|Load failed/i.test(raw)) {
    hint = '网络连接失败或被浏览器跨域拦截，请勾选「走 tt-server 后端代理」并检查网络与地址拼写';
  } else if (/请求超时|timeout/i.test(raw)) {
    hint = '上游模型响应超时，建议后台小秘书改用响应更快的轻量模型（如 flash / deepseek-chat），或调小单批楼层数';
  } else if (/思考过程耗尽|reasoning_content|仅返回了思考内容/i.test(raw)) {
    hint = '所选思考/推理模型把输出额度全耗在内部思考里导致正文为空；建议后台小秘书改用非思考模型（如 deepseek-chat / gemini-2.5-flash），或在代理端关闭深度思考';
  } else if (/content_filter|安全审查|安全策略|SAFETY|PROHIBITED/i.test(raw)) {
    hint = '上游模型安全审查拦截了该段剧情导致返回为空，建议更换对 RP 友好的后勤模型或中转节点';
  } else if (/未找到 JSON|JSON 未闭合|JSON 不是有效对象|Unexpected token|JSON/i.test(raw)) {
    hint = '模型返回的格式残缺或被截断，点击重试即可；若频繁出现建议换指令遵循更好的模型';
  } else if (/维度|dimension/i.test(raw)) {
    hint = '向量维度与当前索引不一致，请在接口页点击「测试向量」后再点「重建向量索引」';
  }

  return hint ? `${scopeLabel}失败：${hint}（原始信息：${raw}）` : `${scopeLabel}失败：${raw}`;
}
