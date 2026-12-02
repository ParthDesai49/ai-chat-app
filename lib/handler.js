'use strict';

/*
 * Backend logic for the AI chat assistant.
 *
 *   POST /api/chat    { messages: [{ role: "user"|"assistant", content: "..." }] }
 *                  -> { reply: "...", model: "..." }   or   { error: "code", message: "..." }
 *   GET  /api/health  -> { ok, configured, provider, models }
 *
 * The AI API key lives only in environment variables on the server.
 * The browser never sees it.
 *
 * Works unchanged as a Vercel serverless function (api/*.js) and under server.js (Node / Render).
 */

const MAX_MESSAGES = 30; // how much history is sent to the AI
const MAX_USER_CHARS = 4000; // matches maxlength in the browser
const MAX_ASSISTANT_CHARS = 8000; // old AI replies are trimmed to this
const MAX_BODY_BYTES = 200 * 1024;
const TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS) || 25000; // total budget for one answer
const RATE_LIMIT = Number(process.env.RATE_LIMIT_PER_MIN) || 20; // requests / minute / IP

const SYSTEM_PROMPT =
  'You are a friendly, helpful AI assistant in a chat app. Answer clearly and accurately. ' +
  'Keep answers reasonably short unless the user asks for detail. ' +
  'You may use simple Markdown: short lists, **bold**, `inline code` and fenced code blocks. ' +
  'If you are not sure about something, say so instead of guessing. ' +
  'Reply in the same language the user writes in.';

/* ---------- provider configuration ---------- */

const PRESETS = {
  groq: {
    kind: 'openai',
    base: 'https://api.groq.com/openai/v1',
    keyVars: ['GROQ_API_KEY'],
    tokenParam: 'max_completion_tokens',
    models: ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'openai/gpt-oss-20b'],
  },
  gemini: {
    kind: 'gemini',
    base: 'https://generativelanguage.googleapis.com/v1beta',
    keyVars: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    models: ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-flash-latest'],
  },
  openai: {
    kind: 'openai',
    base: 'https://api.openai.com/v1',
    keyVars: ['OPENAI_API_KEY'],
    tokenParam: 'max_completion_tokens',
    models: ['gpt-4o-mini'],
  },
  // any other OpenAI-compatible service (OpenRouter, Together, ...): set AI_BASE_URL, AI_API_KEY, AI_MODEL
  custom: {
    kind: 'openai',
    base: '',
    keyVars: [],
    tokenParam: 'max_tokens',
    models: [],
  },
};

function getConfig(env = process.env) {
  const keyFor = (name) =>
    env.AI_API_KEY || (PRESETS[name] ? PRESETS[name].keyVars.map((v) => env[v]).find(Boolean) : undefined);

  let name = (env.AI_PROVIDER || '').trim().toLowerCase();
  if (!name) {
    name = ['groq', 'gemini', 'openai'].find((n) => keyFor(n) && PRESETS[n].keyVars.some((v) => env[v])) || '';
  }
  if (!name && env.AI_API_KEY) name = env.AI_BASE_URL ? 'custom' : 'groq';

  const preset = PRESETS[name];
  if (!preset) {
    return { name: name || 'none', configured: false, models: [], reason: name ? 'unknown provider' : 'no API key' };
  }

  const base = String(env.AI_BASE_URL || preset.base || '').replace(/\/+$/, '');
  const fromEnv = String(env.AI_MODEL || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const models = fromEnv.length ? fromEnv : preset.models;
  const key = keyFor(name);

  return {
    name,
    kind: preset.kind,
    tokenParam: preset.tokenParam,
    base,
    models,
    key,
    configured: Boolean(key && base && models.length),
    reason: key ? (base && models.length ? '' : 'missing base URL or model') : 'no API key',
  };
}

/* ---------- errors ---------- */

const ERRORS = {
  rate_limited: [429, 'The AI service is busy right now. Please wait a few seconds and try again.'],
  too_many_requests: [429, 'You are sending messages too quickly. Please wait a moment and try again.'],
  timeout: [504, 'The AI took too long to respond. Please try again.'],
  server_config: [500, "The AI service isn't set up correctly (the API key was rejected). Please tell the site owner."],
  not_configured: [500, 'This app has no AI API key configured yet. Please tell the site owner.'],
  model_unavailable: [502, "The AI model isn't available right now. Please try again later."],
  upstream: [502, 'The AI service had a problem. Please try again in a moment.'],
  empty: [502, 'The AI sent back an empty answer. Please try again.'],
  bad_request: [400, 'That message could not be understood.'],
  too_large: [413, 'That message is too large.'],
  method_not_allowed: [405, 'Use POST.'],
  internal: [500, 'Something went wrong on the server. Please try again.'],
};

class AIError extends Error {
  constructor(code, detail) {
    super(detail || code);
    this.code = code;
  }
}

function classifyUpstream(status, bodyText) {
  if (status === 401 || status === 403) return 'auth';
  if (status === 400 && /api[_ ]?key/i.test(bodyText || '')) return 'auth'; // e.g. Gemini: "API key not valid"
  if (status === 404) return 'model_not_found';
  if (status === 429) return 'rate_limited';
  if (status === 400 && /model/i.test(bodyText || '')) return 'model_not_found';
  if (status >= 500) return 'upstream';
  return 'bad_upstream';
}

/* ---------- calling the AI ---------- */

function stripThinking(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .trim();
}

async function failFromResponse(res, who) {
  let body = '';
  try {
    body = (await res.text()).slice(0, 500);
  } catch (e) {
    /* ignore */
  }
  console.error(`[ai] ${who} -> HTTP ${res.status}: ${body.replace(/\s+/g, ' ')}`);
  throw new AIError(classifyUpstream(res.status, body), `HTTP ${res.status}`);
}

async function callOpenAI(cfg, model, messages, signal) {
  const body = {
    model,
    messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...messages],
  };
  body[cfg.tokenParam || 'max_tokens'] = 1500;

  const res = await fetch(`${cfg.base}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.key}` },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) await failFromResponse(res, `${cfg.name}/${model}`);

  const data = await res.json();
  const text = stripThinking(data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content);
  if (!text) throw new AIError('empty');
  return text;
}

async function callGemini(cfg, model, messages, signal) {
  const body = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: messages.map((m) => ({
      role: m.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: m.content }],
    })),
    generationConfig: { maxOutputTokens: 4096 },
  };

  const res = await fetch(`${cfg.base}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.key },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) await failFromResponse(res, `${cfg.name}/${model}`);

  const data = await res.json();
  const cand = data && data.candidates && data.candidates[0];
  const parts = (cand && cand.content && cand.content.parts) || [];
  const text = stripThinking(parts.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join(''));
  if (text) return text;

  const blocked = (data && data.promptFeedback && data.promptFeedback.blockReason) || (cand && /SAFETY|BLOCK|PROHIBITED/i.test(cand.finishReason || ''));
  if (blocked) throw new AIError('blocked');
  throw new AIError('empty');
}

async function complete(cfg, messages) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  const seen = new Set();
  try {
    for (const model of cfg.models) {
      try {
        const text = await (cfg.kind === 'gemini' ? callGemini : callOpenAI)(cfg, model, messages, controller.signal);
        return { text, model };
      } catch (e) {
        if (controller.signal.aborted) throw new AIError('timeout');
        if (e instanceof AIError) {
          if (e.code === 'blocked') throw e; // the question itself was refused: other models won't differ
          seen.add(e.code); // anything else (bad key for this model, 404, 429, 5xx, empty): try the next model
        } else {
          console.error(`[ai] ${cfg.name}/${model} network error:`, e && e.message);
          seen.add('upstream');
        }
      }
    }
    // every model failed: report the most useful reason
    if (seen.has('rate_limited')) throw new AIError('rate_limited');
    if (seen.has('upstream')) throw new AIError('upstream');
    if (seen.has('empty')) throw new AIError('empty');
    if (seen.has('auth')) throw new AIError('auth');
    if (seen.has('bad_upstream')) throw new AIError('upstream');
    throw new AIError('model_unavailable');
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- request helpers ---------- */

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function send(res, status, obj, extraHeaders) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  if (extraHeaders) for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  res.end(JSON.stringify(obj));
}

function sendError(res, code, extra) {
  const [status, message] = ERRORS[code] || ERRORS.internal;
  send(res, status, { error: code, message }, extra);
}

// very small in-memory limiter (best effort; each serverless instance has its own memory)
const hits = new Map();
function limited(req) {
  const fwd = String((req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim();
  const ip = fwd || (req.socket && req.socket.remoteAddress) || 'unknown';
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 60000);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) {
    for (const [k, v] of hits) if (!v.some((t) => now - t < 60000)) hits.delete(k);
  }
  return recent.length > RATE_LIMIT;
}

async function readJson(req) {
  let pre;
  try {
    pre = req.body; // Vercel parses JSON itself (and throws on invalid JSON)
  } catch (e) {
    throw new AIError('bad_request');
  }
  if (pre !== undefined && pre !== null) {
    try {
      if (typeof pre === 'string') return JSON.parse(pre);
      if (Buffer.isBuffer(pre)) return JSON.parse(pre.toString('utf8'));
    } catch (e) {
      throw new AIError('bad_request');
    }
    return pre;
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) tooLarge = true;
      else chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) return reject(new AIError('too_large'));
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'));
      } catch (e) {
        reject(new AIError('bad_request'));
      }
    });
    req.on('error', () => reject(new AIError('bad_request')));
  });
}

// Validate + clean the conversation. Returns an array that starts and ends with a "user" message.
function normalizeMessages(input) {
  if (!input || !Array.isArray(input.messages)) throw new AIError('bad_request');

  const cleaned = [];
  for (const m of input.messages.slice(-MAX_MESSAGES)) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant') || typeof m.content !== 'string') continue;
    const content = m.content.trim();
    if (!content) continue;
    if (m.role === 'user' && content.length > MAX_USER_CHARS) throw new AIError('too_large');
    cleaned.push({ role: m.role, content: m.role === 'assistant' ? content.slice(0, MAX_ASSISTANT_CHARS) : content });
  }

  while (cleaned.length && cleaned[0].role !== 'user') cleaned.shift();

  // merge consecutive messages from the same side (e.g. a user message that never got an answer)
  const merged = [];
  for (const m of cleaned) {
    const last = merged[merged.length - 1];
    if (last && last.role === m.role) last.content += '\n\n' + m.content;
    else merged.push({ ...m });
  }

  if (!merged.length || merged[merged.length - 1].role !== 'user') throw new AIError('bad_request');
  return merged;
}

/* ---------- route handlers ---------- */

async function chat(req, res) {
  try {
    if (req.method !== 'POST') return sendError(res, 'method_not_allowed', { Allow: 'POST' });

    const cfg = getConfig();
    if (!cfg.configured) {
      console.error(`[ai] not configured: ${cfg.reason}`);
      return sendError(res, 'not_configured');
    }
    if (limited(req)) return sendError(res, 'too_many_requests', { 'Retry-After': '30' });

    const messages = normalizeMessages(await readJson(req));

    try {
      const { text, model } = await complete(cfg, messages);
      return send(res, 200, { reply: text, model });
    } catch (e) {
      if (e instanceof AIError && e.code === 'blocked') {
        return send(res, 200, {
          reply: "Sorry, I can't help with that request. Could you try rephrasing it?",
          model: cfg.models[0],
        });
      }
      if (e instanceof AIError && e.code === 'auth') return sendError(res, 'server_config');
      if (e instanceof AIError && ERRORS[e.code]) return sendError(res, e.code);
      console.error('[ai] unexpected error:', e && e.message);
      return sendError(res, 'upstream');
    }
  } catch (e) {
    if (e instanceof AIError && ERRORS[e.code]) return sendError(res, e.code);
    console.error('[api] internal error:', e && e.stack);
    return sendError(res, 'internal');
  }
}

async function health(req, res) {
  const cfg = getConfig();
  send(res, 200, {
    ok: true,
    configured: cfg.configured,
    provider: cfg.name,
    models: cfg.models,
    problem: cfg.configured ? undefined : cfg.reason,
  });
}

module.exports = { chat, health, getConfig, normalizeMessages, SECURITY_HEADERS };
