// Independent Logistics LLM & Optional Embedding HTTP client.
// Supports OpenAI-compatible (DeepSeek/SiliconFlow/OpenRouter/OneAPI), Gemini, and Claude formats,
// plus TauriTavern's native `/proxy/<url>` route to bypass browser CORS restrictions.

import { getStContext } from '../host/tt-host.js';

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

function buildTransportUrl(targetUrl, useTtProxy = true) {
  if (!useTtProxy) return targetUrl;
  return `/proxy/${encodeURIComponent(targetUrl)}`;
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
    const res = await fetch(url, {
      ...init,
      headers: {
        ...stHeaders,
        ...(init.headers || {}),
      },
      signal: controller.signal,
    });

    const rawText = await res.text();
    let data = null;
    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch {
      data = null;
    }

    if (!res.ok) {
      const detail = data?.error?.message || data?.message || rawText.slice(0, 220) || `HTTP ${res.status}`;
      throw new Error(`HTTP ${res.status}: ${redactSecrets(detail, apiKey)}`);
    }
    if (!data || typeof data !== 'object') throw new Error('接口未返回有效 JSON');
    if (data.error) throw new Error(redactSecrets(data.error.message || data.error, apiKey));
    return data;
  } catch (err) {
    const reason = controller.signal.aborted ? controller.signal.reason : err;
    throw new Error(redactSecrets(reason?.message || String(reason), apiKey));
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}

export async function callLogisticsLlm(messages, apiConfig, { signal } = {}) {
  const cfg = apiConfig || {};
  signal?.throwIfAborted();

  if (cfg.source === 'st_current') {
    const ctx = getStContext();
    const systemMsg = messages.find((m) => m.role === 'system')?.content || '';
    const userPrompt = messages.filter((m) => m.role !== 'system').map((m) => m.content).join('\n\n');
    const reply = await ctx.generateRaw({
      systemPrompt: systemMsg,
      prompt: userPrompt,
      quietToLoud: false,
    });
    signal?.throwIfAborted();
    return String(reply ?? '');
  }

  const format = cfg.format || 'openai';
  const baseUrl = normalizeBaseUrl(cfg.baseUrl, format);
  const apiKey = String(cfg.apiKey ?? '').trim();
  const model = String(cfg.model ?? '').trim();
  if (!model) throw new Error('未填写后勤小秘书模型名称');

  const temperature = Number.isFinite(Number(cfg.temperature)) ? Number(cfg.temperature) : 0.2;
  const maxTokens = Number.isInteger(Number(cfg.maxTokens)) && Number(cfg.maxTokens) > 0
    ? Number(cfg.maxTokens)
    : 2800;

  if (format === 'gemini') {
    const endpoint = `${baseUrl}/models/${encodeURIComponent(model.replace(/^models\//, ''))}:generateContent?key=${encodeURIComponent(apiKey)}`;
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
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, { useTtProxy: cfg.useTtProxy !== false, apiKey, signal });

    const parts = data?.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts)) throw new Error('Gemini 后勤接口未返回有效内容块');
    const text = parts.filter((p) => p && !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
    if (!text.trim()) throw new Error('Gemini 后勤接口返回了空内容');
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
    }, { useTtProxy: cfg.useTtProxy !== false, apiKey, signal });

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
  const data = await fetchJsonWithTimeout(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
    }),
  }, { useTtProxy: cfg.useTtProxy !== false, apiKey, signal });

  const content = data?.choices?.[0]?.message?.content;
  if (!content) throw new Error('后勤接口返回了空内容');
  return String(content);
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
    const endpoint = `${baseUrl}/models?key=${encodeURIComponent(apiKey)}`;
    const data = await fetchJsonWithTimeout(endpoint, { method: 'GET' }, {
      useTtProxy: cfg.useTtProxy !== false,
      apiKey,
      timeoutMs: 25000,
    });
    const raw = (Array.isArray(data?.models) ? data.models : [])
      .map((m) => String(m?.name || m?.id || '').replace(/^models\//, ''))
      .filter(Boolean);
    const models = sortModelsByKind(raw, preferKind);
    if (!models.length) throw new Error('模型列表为空');
    return models;
  }

  // SiliconFlow supports ?sub_type=embedding / rerank / chat, while standard OpenAI ignores unknown query or returns all
  const endpoint = `${baseUrl}/models`;
  const headers = {};
  if (apiKey) {
    if (format === 'claude') {
      headers['x-api-key'] = apiKey;
      headers['anthropic-version'] = '2023-06-01';
    } else {
      headers.Authorization = `Bearer ${apiKey}`;
    }
  }
  const data = await fetchJsonWithTimeout(endpoint, { method: 'GET', headers }, {
    useTtProxy: cfg.useTtProxy !== false,
    apiKey,
    timeoutMs: 25000,
  });

  const list = Array.isArray(data?.data)
    ? data.data
    : (Array.isArray(data?.models) ? data.models : (Array.isArray(data) ? data : []));
  const raw = list
    .map((m) => (typeof m === 'string' ? m : (m?.id || m?.name || '')))
    .filter(Boolean);
  const models = sortModelsByKind(raw, preferKind);
  if (!models.length) throw new Error('模型列表为空');
  return models;
}

export async function fetchLogisticsModels(apiConfig) {
  return fetchModelList(apiConfig, { preferKind: 'chat' });
}

export async function testLogisticsConnection(apiConfig) {
  const reply = await callLogisticsLlm([
    { role: 'system', content: '只返回 JSON: {"ok":true}' },
    { role: 'user', content: '连接测试' },
  ], apiConfig);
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

async function embedSingleBatch(texts, embeddingConfig, { signal } = {}) {
  const cfg = embeddingConfig || {};
  const format = cfg.format || 'openai';
  const baseUrl = normalizeBaseUrl(cfg.baseUrl, format);
  const apiKey = String(cfg.apiKey ?? '').trim();
  const model = String(cfg.model ?? '').trim();
  if (!model) throw new Error('未填写向量 Embedding 模型名称');

  if (format === 'gemini') {
    const endpoint = `${baseUrl}/models/${encodeURIComponent(model.replace(/^models\//, ''))}:batchEmbedContents?key=${encodeURIComponent(apiKey)}`;
    const requests = texts.map((t) => ({
      model: model.startsWith('models/') ? model : `models/${model}`,
      content: { parts: [{ text: String(t || ' ') }] },
    }));
    const data = await fetchJsonWithTimeout(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requests }),
    }, { useTtProxy: cfg.useTtProxy !== false, apiKey, timeoutMs: 60000, signal });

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
  }, { useTtProxy: cfg.useTtProxy !== false, apiKey, timeoutMs: 60000, signal });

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

export async function embedTexts(texts, embeddingConfig, { batchSize = 16, signal } = {}) {
  if (!Array.isArray(texts) || texts.length === 0) return [];
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error('向量批次大小必须为正整数');
  const all = [];
  for (let i = 0; i < texts.length; i += batchSize) {
    const slice = texts.slice(i, i + batchSize);
    const vecs = await embedSingleBatch(slice, embeddingConfig, { signal });
    if (all.length && vecs.some((vec) => vec.length !== all[0].length)) throw new Error('向量接口跨批次维度不一致');
    all.push(...vecs);
  }
  return all;
}

export async function testEmbeddingConnection(embeddingConfig) {
  const vecs = await embedTexts(['岁时记向量连接测试'], embeddingConfig);
  const dims = vecs[0]?.length || 0;
  if (!dims) throw new Error('未能获取有效向量维度');
  return { ok: true, dims };
}

/**
 * Calls OpenAI/Cohere/SiliconFlow/Jina/vLLM/OneAPI compatible `/rerank` endpoint.
 * Returns `Array<{ index: number, score: number }>` sorted by score descending.
 */
export async function rerankDocuments(query, documents, rerankConfig, { signal } = {}) {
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
  }, { useTtProxy: cfg.useTtProxy !== false, apiKey, timeoutMs: 35000, signal });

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
  const ranked = await rerankDocuments(
    '破庙借伞',
    ['两人在客栈喝茶闲聊', '暴雨夜在破庙借出一把青竹油纸伞'],
    { ...rerankConfig, topN: 2 },
  );
  const top = ranked[0];
  if (!top) throw new Error('重排返回结果为空');
  return { ok: true, topIndex: top.index, topScore: Number(top.score.toFixed(4)) };
}
