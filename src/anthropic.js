'use strict';

const { API_VERSION } = require('./config');
const { HttpError } = require('./errors');

const MAX_ATTEMPTS = 4;
const RETRY_ON_ALL = new Set([408, 429, 500, 502, 503, 504, 529]);
// Beim Anlegen eines Batches wird nur bei Ablehnung (Rate Limit / Überlastung) wiederholt.
// Bei 5xx könnte der Batch bereits angelegt sein, ein Retry würde ihn doppeln.
const RETRY_ON_CREATE = new Set([429, 529]);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function baseUrl() {
  return process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com';
}

function backoffMs(attempt, retryAfter) {
  const seconds = Number(retryAfter);
  if (retryAfter && Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds, 60) * 1000;
  return 1000 * 2 ** attempt;
}

async function readErrorMessage(res) {
  const fallback = `Anthropic-API-Fehler (HTTP ${res.status}).`;
  try {
    const data = await res.json();
    return data?.error?.message || fallback;
  } catch {
    return fallback;
  }
}

async function request({ apiKey, method, path, body, retryOn, raw = false }) {
  let lastError = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    let res;
    try {
      res = await fetch(`${baseUrl()}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': API_VERSION,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (err) {
      lastError = new HttpError(502, `Netzwerkfehler beim Aufruf der Anthropic-API: ${err.message}`);
      if (attempt < MAX_ATTEMPTS) await sleep(backoffMs(attempt));
      continue;
    }

    if (res.ok) return raw ? res.text() : res.json();

    const message = await readErrorMessage(res);
    if (!retryOn.has(res.status)) {
      // Ungültiger Key, falsches Modell o. Ä. lassen sich durch Wiederholen nicht beheben.
      throw new HttpError(res.status >= 400 && res.status < 500 ? res.status : 502, message);
    }
    lastError = new HttpError(502, message);
    if (attempt < MAX_ATTEMPTS) await sleep(backoffMs(attempt, res.headers.get('retry-after')));
  }
  throw lastError;
}

// Synchroner Aufruf der Messages-API (Planer und Instant-Tester).
async function createMessage({ apiKey, model, system, user, maxTokens = 8000 }) {
  const body = { model, max_tokens: maxTokens, messages: [{ role: 'user', content: user }] };
  if (system) body.system = system;
  const data = await request({ apiKey, method: 'POST', path: '/v1/messages', body, retryOn: RETRY_ON_ALL });
  return (data.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('');
}

// Legt einen Message Batch an. Jeder Eintrag: { custom_id, params }.
async function createBatch(apiKey, requests) {
  return request({
    apiKey,
    method: 'POST',
    path: '/v1/messages/batches',
    body: { requests },
    retryOn: RETRY_ON_CREATE,
  });
}

async function retrieveBatch(apiKey, batchId) {
  return request({
    apiKey,
    method: 'GET',
    path: `/v1/messages/batches/${encodeURIComponent(batchId)}`,
    retryOn: RETRY_ON_ALL,
  });
}

// Liefert die Ergebnisse als JSONL, eine Zeile pro Anfrage, ausgewertet als Array.
async function fetchBatchResults(apiKey, batchId) {
  const text = await request({
    apiKey,
    method: 'GET',
    path: `/v1/messages/batches/${encodeURIComponent(batchId)}/results`,
    retryOn: RETRY_ON_ALL,
    raw: true,
  });
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

module.exports = { createMessage, createBatch, retrieveBatch, fetchBatchResults };
