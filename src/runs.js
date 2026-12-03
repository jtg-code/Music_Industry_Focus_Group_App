'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { RUNS_DIR, API_MODES } = require('./config');
const { HttpError } = require('./errors');

const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ACTIVE_STATUSES = new Set(['planning', 'running']);
const STATUSES = new Set(['planning', 'running', 'completed', 'failed']);

const runs = new Map();
const writeChains = new Map();

function runDir(id) {
  if (!ID_PATTERN.test(id)) throw new HttpError(404, 'Test nicht gefunden.');
  return path.join(RUNS_DIR, id);
}

// Schreibvorgänge pro Lauf laufen hintereinander, damit der jeweils letzte Stand gewinnt.
function persist(run) {
  const json = JSON.stringify(run, null, 2);
  const previous = writeChains.get(run.id) ?? Promise.resolve();
  const next = previous.then(async () => {
    await fs.mkdir(runDir(run.id), { recursive: true });
    await fs.writeFile(path.join(runDir(run.id), 'run.json'), json, 'utf8');
  });
  writeChains.set(run.id, next.catch(() => {}));
  return next;
}

async function loadRun(id) {
  let raw;
  try {
    raw = await fs.readFile(path.join(runDir(id), 'run.json'), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') throw new HttpError(404, 'Test nicht gefunden.');
    throw err;
  }
  const run = JSON.parse(raw);
  runs.set(id, run);
  return run;
}

async function getRun(id) {
  return runs.get(id) ?? loadRun(id);
}

function getRunSync(id) {
  const run = runs.get(id);
  if (!run) throw new Error(`Unbekannter Test: ${id}`);
  return run;
}

function matchesFilter(run, filter) {
  if (filter.type && run.asset_typ !== filter.type) return false;
  if (filter.mode && run.apiMode !== filter.mode) return false;
  if (filter.status && run.status !== filter.status) return false;
  return true;
}

// Das Archiv: alle Läufe, neueste zuerst. Filter sind optional und werden kombiniert.
function listRuns(filter = {}) {
  const all = [...runs.values()];
  const types = [...new Set(all.map((run) => run.asset_typ).filter(Boolean))].sort((a, b) =>
    a.localeCompare(b, 'de'),
  );
  const list = all
    .filter((run) => matchesFilter(run, filter))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { runs: list, types, modes: API_MODES };
}

function validateFilter(query) {
  const filter = {};
  if (query.type) filter.type = query.type;
  if (query.mode) {
    if (!API_MODES.includes(query.mode)) throw new HttpError(400, 'Unbekannter API-Modus im Filter.');
    filter.mode = query.mode;
  }
  if (query.status) {
    if (!STATUSES.has(query.status)) throw new HttpError(400, 'Unbekannter Status im Filter.');
    filter.status = query.status;
  }
  return filter;
}

async function createRun(fields) {
  const id = randomUUID();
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
    // Zwischenstände für die Fortsetzung nach einem Neustart.
    plan: null,
    agentResults: {},
    batch: null,
    batchCounts: null,
    error: null,
    reportUrl: null,
    ...fields,
  };
  runs.set(id, run);
  await persist(run);
  return run;
}

// Der Speicherstand ist sofort aktuell; das Schreiben auf die Festplatte läuft im Hintergrund.
function updateRun(id, patch) {
  const current = runs.get(id);
  if (!current) throw new Error(`Unbekannter Test: ${id}`);
  const run = { ...current, ...patch, updatedAt: new Date().toISOString() };
  runs.set(id, run);
  persist(run).catch((err) => console.error('Test-Status konnte nicht gespeichert werden:', err.message));
  return run;
}

async function initRuns() {
  let entries = [];
  try {
    entries = await fs.readdir(RUNS_DIR, { withFileTypes: true });
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || !ID_PATTERN.test(entry.name)) continue;
    try {
      await loadRun(entry.name);
    } catch (err) {
      console.warn(`Test ${entry.name} übersprungen: ${err.message}`);
    }
  }

  // Unterbrochene Läufe werden von jobs.resumeInterrupted() fortgesetzt.
  return [...runs.values()].filter((run) => ACTIVE_STATUSES.has(run.status));
}

async function saveReport(id, bewertungen, html) {
  const dir = runDir(id);
  await fs.writeFile(path.join(dir, 'bewertungen.json'), JSON.stringify(bewertungen, null, 2), 'utf8');
  await fs.writeFile(path.join(dir, 'index.html'), html, 'utf8');
}

async function readReport(id) {
  try {
    return await fs.readFile(path.join(runDir(id), 'index.html'), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') throw new HttpError(404, 'Report ist (noch) nicht verfügbar.');
    throw err;
  }
}

module.exports = {
  initRuns,
  createRun,
  updateRun,
  getRun,
  getRunSync,
  listRuns,
  validateFilter,
  saveReport,
  readReport,
  flush: (id) => writeChains.get(id) ?? Promise.resolve(),
};
