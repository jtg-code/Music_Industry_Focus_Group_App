// Einstellungen und Testläufe liegen im localStorage des Browsers. Jeder Lauf hat einen eigenen Schlüssel,
// damit Zwischenstände nicht den gesamten Archivbestand neu schreiben.

import { API_MODES, DEFAULTS } from './core.js';

const SETTINGS_KEY = 'zts.settings';
const RUN_PREFIX = 'zts.run.';
const STATUSES = new Set(['planning', 'running', 'completed', 'failed']);
export const ACTIVE_STATUSES = new Set(['planning', 'running']);

export const CHANGE_EVENT = 'zts-change';

function notify() {
  globalThis.dispatchEvent?.(new Event(CHANGE_EVENT));
}

function readJson(key, fallback) {
  try {
    const raw = globalThis.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  try {
    globalThis.localStorage.setItem(key, JSON.stringify(value));
  } catch (err) {
    if (err?.name === 'QuotaExceededError') {
      throw new Error('Der Browser-Speicher ist voll. Lösche alte Tests im Archiv oder exportiere sie.');
    }
    throw err;
  }
}

export function getSettings() {
  return { ...DEFAULTS, apiKey: '', proxyUrl: '', ...readJson(SETTINGS_KEY, {}) };
}

export function saveSettings(patch) {
  const next = { ...getSettings(), ...patch };
  writeJson(SETTINGS_KEY, next);
  notify();
  return next;
}

export function keyPreview(key) {
  if (!key) return '';
  if (key.length <= 12) return '…';
  return `${key.slice(0, 7)}…${key.slice(-4)}`;
}

export function createRun(fields) {
  const id = globalThis.crypto.randomUUID();
  const now = new Date().toISOString();
  const run = {
    id,
    status: 'planning',
    createdAt: now,
    updatedAt: now,
    message: '',
    plannerModel: null,
    testerModel: null,
    apiMode: 'instant',
    candidateCount: null,
    asset_typ: null,
    produkt_kontext: null,
    kandidaten: [],
    kandidaten_quelle: null,
    progress: { done: 0, total: 0 },
    plan: null,
    agentResults: {},
    batch: null,
    batchCounts: null,
    bewertungen: null,
    error: null,
    ...fields,
  };
  writeJson(RUN_PREFIX + id, run);
  notify();
  return run;
}

export function getRun(id) {
  return readJson(RUN_PREFIX + id, null);
}

export function updateRun(id, patch) {
  const current = getRun(id);
  if (!current) throw new Error(`Unbekannter Test: ${id}`);
  const run = { ...current, ...patch, updatedAt: new Date().toISOString() };
  writeJson(RUN_PREFIX + id, run);
  notify();
  return run;
}

export function listRuns(filter = {}) {
  const all = [];
  for (let i = 0; i < globalThis.localStorage.length; i += 1) {
    const key = globalThis.localStorage.key(i);
    if (key?.startsWith(RUN_PREFIX)) {
      const run = readJson(key, null);
      if (run?.id) all.push(run);
    }
  }
  const types = [...new Set(all.map((run) => run.asset_typ).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, 'de'),
  );
  const runs = all
    .filter((run) => (!filter.type || run.asset_typ === filter.type))
    .filter((run) => (!filter.mode || run.apiMode === filter.mode))
    .filter((run) => (!filter.status || run.status === filter.status))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { runs, types };
}

export function validateFilter(filter) {
  if (filter.mode && !API_MODES.includes(filter.mode)) throw new Error('Unbekannter API-Modus im Filter.');
  if (filter.status && !STATUSES.has(filter.status)) throw new Error('Unbekannter Status im Filter.');
  return filter;
}

export function deleteRun(id) {
  globalThis.localStorage.removeItem(RUN_PREFIX + id);
  notify();
}
