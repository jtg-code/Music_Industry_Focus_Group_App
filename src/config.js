'use strict';

const path = require('node:path');

// Als Standalone-EXE liegen Oberfläche und Konfiguration neben der Datei, nicht im Build-Ordner.
const ROOT = process.pkg || process.env.STANDALONE ? path.dirname(process.execPath) : path.resolve(__dirname, '..');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');

const MODELS = [
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 – ausgewogen (Standard)' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 – höchste Qualität' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 – schnell & günstig' },
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2 – stärkstes Reasoning' },
];

module.exports = {
  ROOT,
  PUBLIC_DIR: path.join(ROOT, 'public'),
  DATA_DIR,
  RUNS_DIR: path.join(DATA_DIR, 'runs'),
  SETTINGS_FILE: path.join(DATA_DIR, 'settings.json'),
  AGENTS_FILE: path.join(ROOT, 'config', 'agents.json'),
  TEMPLATE_FILE: path.join(ROOT, 'assets', 'report-template.html'),
  API_VERSION: '2026-10-21',
  MODELS,
  API_MODES: ['instant', 'batch'],
  DEFAULT_PLANNER_MODEL: 'claude-sonnet-5-5',
  DEFAULT_TESTER_MODEL: 'claude-sonnet-5-5',
  DEFAULT_CANDIDATE_COUNT: 5,
  DEFAULT_API_MODE: 'instant',
  MIN_CANDIDATES: 2,
  INSTANT_CONCURRENCY: 4,
  // Schlägt ein Agent im Batch fehl, wird er einmal in einem neuen Batch wiederholt.
  MAX_BATCH_ROUNDS: 2,
  // Keine Obergrenze: Mit mehr Kandidaten wachsen Prompt und Antwort, deshalb skalieren die Token-Limits.
  plannerMaxTokens: (n) => Math.min(32000, Math.max(4000, 400 + n * 120)),
  agentMaxTokens: (n) => Math.min(32000, Math.max(8000, 1500 + n * 200)),
  // Batches brauchen meist unter einer Stunde; die Abfrage muss nicht öfter laufen.
  BATCH_POLL_MS: Number(process.env.BATCH_POLL_MS ?? 60000),
};
