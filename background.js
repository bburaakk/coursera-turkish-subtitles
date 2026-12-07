'use strict';

/* =========================================================================
 * Coursera Turkish Subtitles — service worker
 *
 * What this file does:
 *   - receives the array of English subtitle lines from the content script
 *   - translates them in batches with Google AI (Gemini) or OpenRouter
 *     (DeepSeek / Nemotron), delivering results as they arrive
 *   - fetches Udemy caption files from its CDN for the content script, which
 *     cannot read that origin under the page's CORS rules
 *   - keeps a translation cache in chrome.storage.local so re-watching is free
 *
 * API keys are read only here; the content script never sees them.
 * ========================================================================= */

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const OPENROUTER_API_BASE = 'https://openrouter.ai/api/v1';
const DEFAULT_PROVIDER = 'openrouter';
const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_OPENROUTER_MODEL = 'deepseek/deepseek-v4.1-flash-1017';
const BATCH_LINES = 40;        // subtitle lines per request
const CONTEXT_LINES = 3;       // preceding lines sent as context (never translated)
const MAX_CACHE_ENTRIES = 600; // cap on the number of cached batches

// Two variants of rule 4 — the "technical terms" switch in the popup selects between them.
// Each variant gets its own cache key, otherwise flipping the switch would return the old
// translation straight from the cache and look like it had no effect.
const TERMS_RULE = {
  keep: [
    '4. Do NOT translate technical, product or brand terms. Keep them in their original Latin',
    '   script inside the Turkish sentence (for example: AI, prompt, model, dataset, API,',
    '   machine learning, Google Workspace, Gemini). Inflect only the Turkish around them so',
    '   the sentence still reads as fluent, natural Turkish.'
  ],
  adapt: [
    '4. Technical and product terms: use the form Turkish speakers actually use — either the',
    '   standard Turkish term (AI → yapay zekâ) or the Latin original when that is what people',
    '   say (prompt → prompt, machine learning → makine öğrenmesi, Google Workspace → Google Workspace, Gemini → Gemini).'
  ]
};

function buildSystemPrompt(keepTerms) {
  return [
    'You translate English subtitle lines from online course videos into natural, fluent Turkish.',
    '',
    'Input: a JSON object with "context" (previous English lines, for continuity only) and "lines"',
    '(a JSON array of English subtitle lines to translate, in order).',
    'Output: a JSON array of Turkish strings.',
    '',
    'Hard rules:',
    '1. The output array MUST contain exactly one element per element of "lines", in the same order.',
    '   Never merge, split, drop, reorder or add lines. Never translate the "context" lines.',
    '2. Each line is a subtitle fragment and a sentence usually continues across several lines.',
    '   Translate so the lines read correctly when played in sequence, but keep the fragment boundaries.',
    '3. Fluency comes first. Write the Turkish a person would actually say, not a word-by-word',
    '   rendering of the English. Use correct Turkish spelling and characters (ç, ğ, ı, İ, ö, ş, ü).'
  ].concat(keepTerms ? TERMS_RULE.keep : TERMS_RULE.adapt).concat([
    '5. Keep numbers, URLs, file names and code identifiers unchanged.',
    '6. A line that is only a marker such as "[MUSIC]" or "- " becomes a short Turkish equivalent',
    '   (for example «[müzik]») or an empty string.',
    '7. Plain text only: no numbering, no surrounding quotes, no notes, no explanations,',
    '   no markdown code fences.'
  ]).join('\n');
}

/* ---------------------------------------------------------------- utils */

// cyrb53 — fast 53-bit hash used for cache keys
function hash(str) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const FETCH_TIMEOUT_MS = 120000;

// A request that never settles would leave the overlay on "Çevriliyor…"
// forever. Abort it so the retry/error path can run and the user sees why.
async function fetchWithTimeout(url, options) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, Object.assign({}, options, { signal: ctrl.signal }));
  } finally {
    clearTimeout(timer);
  }
}

function safePost(port, msg) {
  try { port.postMessage(msg); return true; } catch (e) { return false; }
}

/* ---------------------------------------------------------------- cache */

async function cacheGet(key) {
  const got = await chrome.storage.local.get(key);
  return got[key] || null;
}

async function cacheSet(key, texts) {
  await chrome.storage.local.set({ [key]: { texts, ts: Date.now() } });
  pruneCache().catch(() => {});
}

let pruning = false;
async function pruneCache() {
  if (pruning) return;
  pruning = true;
  try {
    const all = await chrome.storage.local.get(null);
    const keys = Object.keys(all).filter((k) => k.startsWith('trb:'));
    if (keys.length <= MAX_CACHE_ENTRIES) return;
    keys.sort((a, b) => (all[a].ts || 0) - (all[b].ts || 0));
    await chrome.storage.local.remove(keys.slice(0, keys.length - MAX_CACHE_ENTRIES));
  } finally {
    pruning = false;
  }
}

/* ------------------------------------------------------------ providers */

function describeError(provider, status, data) {
  const m = data?.error?.message;
  if (m) return m;

  if (provider === 'openrouter') {
    if (status === 401) return 'OpenRouter anahtarı geçersiz veya eksik.';
    if (status === 402) return 'OpenRouter kredisi yetersiz.';
    if (status === 404) return 'Bu model OpenRouter üzerinde bulunamadı.';
    if (status === 429) {
      return 'OpenRouter hız sınırı. Ücretsiz modelde günlük sınır dolmuş olabilir; biraz sonra tekrar deneyin ya da Gemini\'ye geçin.';
    }
    return 'OpenRouter HTTP hatası ' + status;
  }

  if (status === 400) return 'Geçersiz istek (API anahtarını veya model adını kontrol edin).';
  if (status === 403) return 'Erişim reddedildi — API anahtarı geçersiz veya etkinleştirilmemiş.';
  if (status === 404) return 'Bu model anahtarınız için kullanılamıyor.';
  if (status === 429) return 'Google AI hız sınırı (ücretsiz kota). Biraz sonra tekrar deneyin.';
  return 'HTTP hatası ' + status;
}

// Both providers are asked for the same JSON array; parse it defensively because
// some OpenRouter models wrap the array in a markdown code block or an object.
function parseLines(raw) {
  let out;
  try {
    out = JSON.parse(raw);
  } catch (e) {
    const m = String(raw || '').match(/\[[\s\S]*\]/);
    if (!m) throw new Error('Model yanıtı ayrıştırılamadı.');
    try { out = JSON.parse(m[0]); } catch (e2) { throw new Error('Model yanıtı ayrıştırılamadı.'); }
  }
  // Some models double-encode the array as a string or wrap it in an object.
  if (typeof out === 'string') {
    try { out = JSON.parse(out); } catch (e) {}
  }
  if (out && !Array.isArray(out)) {
    for (const k of ['lines', 'translations', 'subtitles', 'result']) {
      if (Array.isArray(out[k])) { out = out[k]; break; }
    }
  }
  if (!Array.isArray(out)) throw new Error('Model yanıtı bir dizi değildi.');
  return out.map((x) => (typeof x === 'string' ? x : String(x ?? '')));
}

function extractGeminiText(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts.map((p) => p.text || '').join('');
}

function extractOpenRouterText(data) {
  const msg = data?.choices?.[0]?.message;
  if (!msg) return '';
  const c = msg.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map((p) => (typeof p === 'string' ? p : (p && p.text) || '')).join('');
  }
  return '';
}

/* ------------------------------------------------------------ Gemini API */

async function callGemini(apiKey, model, lines, context, keepTerms) {
  const body = {
    systemInstruction: { parts: [{ text: buildSystemPrompt(keepTerms) }] },
    contents: [{
      role: 'user',
      parts: [{ text: JSON.stringify({ context, lines }) }]
    }],
    generationConfig: {
      temperature: 0.3,
      responseMimeType: 'application/json',
      responseSchema: { type: 'ARRAY', items: { type: 'STRING' } }
    }
  };

  const res = await fetchWithTimeout(
    GEMINI_API_BASE + '/models/' + encodeURIComponent(model) + ':generateContent',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body)
    }
  );

  let data = null;
  try { data = await res.json(); } catch (e) { /* non-JSON body */ }

  if (!res.ok) {
    const err = new Error(describeError('gemini', res.status, data));
    err.status = res.status;
    const retryAfter = Number(res.headers.get('retry-after'));
    if (Number.isFinite(retryAfter) && retryAfter > 0) err.retryAfter = retryAfter;
    throw err;
  }

  return parseLines(extractGeminiText(data));
}

/* -------------------------------------------------------- OpenRouter API */

async function callOpenRouter(apiKey, model, lines, context, keepTerms) {
  const body = {
    model,
    messages: [
      { role: 'system', content: buildSystemPrompt(keepTerms) },
      { role: 'user', content: JSON.stringify({ context, lines }) }
    ],
    temperature: 0.3,
    max_tokens: 4096,
    // Subtitle translation needs no chain of thought. OpenRouter models often
    // reason at "high" effort by default (DeepSeek does), spending the whole
    // max_tokens budget thinking and returning an empty or truncated answer.
    // Turning it off keeps translation fast and the output intact.
    reasoning: { enabled: false },
    stream: false
  };

  const res = await fetchWithTimeout(OPENROUTER_API_BASE + '/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + apiKey,
      'HTTP-Referer': 'https://github.com/bburaakk/coursera-turkish-subtitles',
      'X-Title': 'Canli Turkce Altyazi'
    },
    body: JSON.stringify(body)
  });

  let data = null;
  try { data = await res.json(); } catch (e) { /* non-JSON body */ }

  if (!res.ok) {
    const err = new Error(describeError('openrouter', res.status, data));
    err.status = res.status;
    const retryAfter = Number(res.headers.get('retry-after'));
    if (Number.isFinite(retryAfter) && retryAfter > 0) err.retryAfter = retryAfter;
    throw err;
  }

  const raw = extractOpenRouterText(data);
  if (!raw) {
    // finish_reason "length" with no text means the model spent the whole
    // max_tokens budget (usually on reasoning) and never wrote an answer.
    const reason = data?.choices?.[0]?.finish_reason;
    throw new Error(reason === 'length'
      ? 'Model yanıtı max_tokens sınırında kesildi.'
      : 'OpenRouter boş yanıt döndürdü.');
  }
  return parseLines(raw);
}

function callModel(provider, apiKey, model, lines, context, keepTerms) {
  return provider === 'gemini'
    ? callGemini(apiKey, model, lines, context, keepTerms)
    : callOpenRouter(apiKey, model, lines, context, keepTerms);
}

// Align the output length with the input: pad when short, truncate when long.
function align(out, lines) {
  if (out.length === lines.length) return out;
  const fixed = out.slice(0, lines.length);
  while (fixed.length < lines.length) fixed.push('');
  return fixed;
}

async function translateBatch(provider, apiKey, model, lines, context, keepTerms, onRetry) {
  const key = 'trb:' + provider + ':' + model + ':' +
    (keepTerms ? 'k1' : 'k0') + ':' + hash(JSON.stringify(lines));
  const hit = await cacheGet(key);
  if (hit && Array.isArray(hit.texts) && hit.texts.length === lines.length) {
    return { texts: hit.texts, cached: true };
  }

  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      let out = await callModel(provider, apiKey, model, lines, context, keepTerms);
      if (out.length !== lines.length && attempt === 0) {
        // one more attempt with the same input — the second usually aligns
        out = await callModel(provider, apiKey, model, lines, context, keepTerms);
      }
      const texts = align(out, lines);
      // Some OpenRouter models answer with an empty array (or a batch of
      // empty strings) instead of failing. Caching that would leave the video
      // with no Turkish subtitles and no error, forever. Treat it as a failure.
      if (lines.some((l) => l) && !texts.some((t) => t)) {
        throw new Error('Model boş çeviri döndürdü.');
      }
      await cacheSet(key, texts);
      return { texts, cached: false };
    } catch (e) {
      lastErr = e;
      // only transient errors are worth retrying
      if (e.status === 429 || e.status === 500 || e.status === 503 || !e.status) {
        // A 429 usually says how long to wait in Retry-After; ignoring it
        // made the retries hit the same limit again.
        const wait = e.retryAfter
          ? Math.min(120, Math.max(1, e.retryAfter)) * 1000
          : [5000, 15000, 30000][attempt];
        if (onRetry) onRetry(wait);
        await sleep(wait);
        continue;
      }
      throw e;
    }
  }
  throw lastErr || new Error('Çeviri başarısız oldu.');
}

/* ------------------------------------------------------------ port jobs */

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'coursera-tr-sub') return;

  let cancelled = false;
  port.onDisconnect.addListener(() => { cancelled = true; });

  port.onMessage.addListener((msg) => {
    if (msg && msg.type === 'translate') {
      runJob(port, msg, () => cancelled).catch((e) => {
        safePost(port, { type: 'error', code: 'internal', message: String(e && e.message || e) });
      });
    }
  });
});

async function runJob(port, msg, isCancelled) {
  const lines = Array.isArray(msg.lines) ? msg.lines : [];
  if (!lines.length) { safePost(port, { type: 'done', total: 0 }); return; }

  const cfg = await chrome.storage.local.get([
    'provider', 'keepTerms',
    'geminiKey', 'geminiModel', 'openrouterKey', 'openrouterModel',
    'apiKey', 'model'
  ]);

  const provider = cfg.provider === 'gemini' ? 'gemini' : DEFAULT_PROVIDER;
  const apiKey = provider === 'gemini'
    ? (cfg.geminiKey || cfg.apiKey || '')
    : (cfg.openrouterKey || '');
  const model = provider === 'gemini'
    ? (cfg.geminiModel || cfg.model || DEFAULT_GEMINI_MODEL)
    : (cfg.openrouterModel || DEFAULT_OPENROUTER_MODEL);
  const keepTerms = cfg.keepTerms !== false;

  if (!apiKey) {
    safePost(port, {
      type: 'error',
      code: 'nokey',
      message: provider === 'gemini'
        ? 'Google AI anahtarı ayarlanmamış.'
        : 'OpenRouter anahtarı ayarlanmamış.'
    });
    return;
  }

  // OpenRouter models can take a long time over a large group (reasoning,
  // queueing, slower providers). Smaller groups finish sooner and the overlay
  // gets a translation after every one.
  const batchLines = provider === 'openrouter' ? 20 : BATCH_LINES;

  const batches = [];
  for (let i = 0; i < lines.length; i += batchLines) {
    batches.push({ from: i, lines: lines.slice(i, i + batchLines) });
  }

  // Start with the batch being watched, move forward, then wrap around to the earlier ones
  const startB = Math.min(batches.length - 1, Math.max(0, Math.floor((msg.startIndex || 0) / batchLines)));
  const order = [];
  for (let k = 0; k < batches.length; k++) order.push(batches[(startB + k) % batches.length]);

  safePost(port, { type: 'start', total: batches.length });

  let done = 0;
  for (const b of order) {
    if (isCancelled()) return;
    const context = lines.slice(Math.max(0, b.from - CONTEXT_LINES), b.from);
    try {
      const { texts, cached } = await translateBatch(
        provider, apiKey, model, b.lines, context, keepTerms,
        (waitMs) => safePost(port, { type: 'retry', wait: Math.round(waitMs / 1000) })
      );
      if (isCancelled()) return;
      done++;
      if (!safePost(port, { type: 'batch', from: b.from, texts, done, total: batches.length, cached })) return;
    } catch (e) {
      safePost(port, {
        type: 'error',
        code: e.status === 429 ? 'rate' : 'api',
        message: String(e && e.message || e),
        done,
        total: batches.length
      });
      return;
    }
  }
  safePost(port, { type: 'done', total: batches.length });
}

/* --------------------------------------------------------- popup helpers */

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  if (msg.type === 'listModels') {
    (async () => {
      const cfg = await chrome.storage.local.get(['provider', 'geminiKey', 'apiKey']);
      const provider = msg.provider === 'gemini' || msg.provider === 'openrouter'
        ? msg.provider
        : (cfg.provider === 'gemini' ? 'gemini' : DEFAULT_PROVIDER);
      try {
        if (provider === 'gemini') {
          const apiKey = cfg.geminiKey || cfg.apiKey;
          if (!apiKey) return sendResponse({ ok: false, error: 'Önce Gemini anahtarını kaydedin.' });
          const res = await fetch(GEMINI_API_BASE + '/models?pageSize=200', {
            headers: { 'x-goog-api-key': apiKey }
          });
          const data = await res.json();
          if (!res.ok) return sendResponse({ ok: false, error: describeError('gemini', res.status, data) });
          const models = (data.models || [])
            .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
            .map((m) => String(m.name || '').replace(/^models\//, ''))
            .filter((n) => /gemini/i.test(n) && !/embedding|aqa|vision/i.test(n))
            .sort();
          return sendResponse({ ok: true, models });
        }

        const res = await fetch(OPENROUTER_API_BASE + '/models');
        const data = await res.json();
        if (!res.ok) return sendResponse({ ok: false, error: describeError('openrouter', res.status, data) });
        const models = (data.data || [])
          .map((m) => String(m.id || ''))
          .filter((id) => id && (id.includes('deepseek') || id.includes('nemotron') || id.endsWith(':free')))
          .sort();
        sendResponse({ ok: true, models });
      } catch (e) {
        sendResponse({ ok: false, error: String(e && e.message || e) });
      }
    })();
    return true;
  }

  if (msg.type === 'testKey') {
    (async () => {
      const cfg = await chrome.storage.local.get([
        'provider', 'keepTerms',
        'geminiKey', 'geminiModel', 'openrouterKey', 'openrouterModel',
        'apiKey', 'model'
      ]);
      const provider = msg.provider === 'gemini' || msg.provider === 'openrouter'
        ? msg.provider
        : (cfg.provider === 'gemini' ? 'gemini' : DEFAULT_PROVIDER);
      const apiKey = provider === 'gemini'
        ? (cfg.geminiKey || cfg.apiKey || '')
        : (cfg.openrouterKey || '');
      const model = provider === 'gemini'
        ? (cfg.geminiModel || cfg.model || DEFAULT_GEMINI_MODEL)
        : (cfg.openrouterModel || DEFAULT_OPENROUTER_MODEL);

      if (!apiKey) {
        return sendResponse({
          ok: false,
          error: provider === 'gemini' ? 'Önce Gemini anahtarını kaydedin.' : 'Önce OpenRouter anahtarını kaydedin.'
        });
      }
      try {
        const out = await callModel(
          provider,
          apiKey,
          model,
          ['Hello and welcome to this course.'],
          [],
          cfg.keepTerms !== false
        );
        sendResponse({ ok: true, sample: out[0] || '' });
      } catch (e) {
        sendResponse({ ok: false, error: String(e && e.message || e) });
      }
    })();
    return true;
  }

  if (msg.type === 'clearCache') {
    (async () => {
      const all = await chrome.storage.local.get(null);
      const keys = Object.keys(all).filter((k) => k.startsWith('trb:'));
      if (keys.length) await chrome.storage.local.remove(keys);
      sendResponse({ ok: true, removed: keys.length });
    })();
    return true;
  }

  if (msg.type === 'cacheStats') {
    (async () => {
      const all = await chrome.storage.local.get(null);
      const keys = Object.keys(all).filter((k) => k.startsWith('trb:'));
      sendResponse({ ok: true, count: keys.length });
    })();
    return true;
  }

  // Udemy serves caption files from its CDN, a different origin from the
  // page. Only that CDN is fetched, so this cannot be used as an open proxy.
  if (msg.type === 'fetchVtt') {
    (async () => {
      let url;
      try {
        url = new URL(msg.url);
      } catch (e) {
        return sendResponse({ ok: false, error: 'Geçersiz altyazı adresi.' });
      }
      if (url.protocol !== 'https:' || !/(^|\.)udemycdn\.com$/i.test(url.hostname)) {
        return sendResponse({ ok: false, error: 'İzin verilmeyen altyazı adresi.' });
      }
      try {
        const res = await fetch(url.toString());
        if (!res.ok) return sendResponse({ ok: false, error: 'HTTP ' + res.status });
        sendResponse({ ok: true, text: await res.text() });
      } catch (e) {
        sendResponse({ ok: false, error: String((e && e.message) || e) });
      }
    })();
    return true;
  }
});
