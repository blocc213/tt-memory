// Independent Logistics LLM & Optional Embedding HTTP client.
// Supports OpenAI-compatible (DeepSeek/SiliconFlow/OpenRouter/OneAPI), Gemini, and Claude formats,
// plus TauriTavern's native `/proxy/<url>` route to bypass browser CORS restrictions.

import { getStContext } from '../host/tt-host.js';

function redactSecrets(message, apiKey) {
  let out = String(message ?? '未知请求错误');
  if (apiKey && apiKey.length >= 6) {
    out = out.split(apiKey).join('***');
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
    return data;
  } catch (err) {
    throw new Error(redactSecrets(err?.message || String(err), apiKey));
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}

export async function callLogisticsLlm(messages, apiConfig, { signal } = {}) {
  const cfg = apiConfig || {};

  if (cfg.source === 'st_current') {
    const ctx = getStContext();
    const systemMsg = messages.find((m) => m.role === 'system')?.content || '';
    const userPrompt = messages.filter((m) => m.role !== 'system').map((m) => m.content).join('\n\n');
    const reply = await ctx.generateRaw({
      systemPrompt: systemMsg,
      prompt: userPrompt,
      quietToLoud: false,
    });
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
    const endpoint = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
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

    const parts = data?.candidates?.[0]?.content?.parts || [];
    const text = parts.filter((p) => !p.thought).map((p) => p.text || '').join('');
    if (!text) throw new Error('Gemini 后勤接口返回了空内容');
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

    const text = (data?.content || [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text || '')
      .join('');
    if (!text) throw new Error('Claude 后勤接口返回了空内容');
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

export async function fetchLogisticsModels(apiConfig) {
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
    return (data?.models || [])
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter(Boolean);
  }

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
  return (data?.data || []).map((m) => m.id).filter(Boolean);
}

export async function testLogisticsConnection(apiConfig) {
  const reply = await callLogisticsLlm([
    { role: 'system', content: '只返回 JSON: {"ok":true}' },
    { role: 'user', content: '连接测试' },
  ], apiConfig);
  return { ok: true, preview: reply.slice(0, 80) };
}

export function l2Normalize(vec) {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = Number(vec[i]) || 0;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm <= 1e-12) return vec.map(() => 0);
  return vec.map((v) => (Number(v) || 0) / norm);
}

async function embedSingleBatch(texts, embeddingConfig, { signal } = {}) {
  const cfg = embeddingConfig || {};
  const format = cfg.format || 'openai';
  const baseUrl = normalizeBaseUrl(cfg.baseUrl, format);
  const apiKey = String(cfg.apiKey ?? '').trim();
  const model = String(cfg.model ?? '').trim();
  if (!model) throw new Error('未填写向量 Embedding 模型名称');

  if (format === 'gemini') {
    const endpoint = `${baseUrl}/models/${encodeURIComponent(model)}:batchEmbedContents?key=${encodeURIComponent(apiKey)}`;
    const requests = texts.map((t) => ({
      model: model.startsWith('models/') ? model : `models/${model}`,
      content: { parts: [{ text: String(t || ' ') }] },
    }));
    const data = await fetchJsonWithTimeout(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requests }),
    }, { useTtProxy: cfg.useTtProxy !== false, apiKey, timeoutMs: 60000, signal });

    const embeddings = (data?.embeddings || []).map((e) => l2Normalize(e.values || []));
    if (embeddings.length !== texts.length || !embeddings[0]?.length) {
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

  const list = Array.isArray(data?.data)
    ? [...data.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    : [];
  const embeddings = list.map((item) => l2Normalize(item.embedding || []));
  if (embeddings.length !== texts.length || !embeddings[0]?.length) {
    throw new Error('向量接口返回数量或维度异常');
  }
  return embeddings;
}

export async function embedTexts(texts, embeddingConfig, { batchSize = 16, signal } = {}) {
  if (!Array.isArray(texts) || texts.length === 0) return [];
  const all = [];
  for (let i = 0; i < texts.length; i += batchSize) {
    const slice = texts.slice(i, i + batchSize);
    const vecs = await embedSingleBatch(slice, embeddingConfig, { signal });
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
