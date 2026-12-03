'use strict';

const fs = require('node:fs/promises');
const {
  DATA_DIR,
  SETTINGS_FILE,
  MODELS,
  API_MODES,
  DEFAULT_PLANNER_MODEL,
  DEFAULT_TESTER_MODEL,
  DEFAULT_CANDIDATE_COUNT,
  DEFAULT_API_MODE,
  MIN_CANDIDATES,
  MAX_CANDIDATES,
} = require('./config');
const { HttpError } = require('./errors');

const KEY_PATTERN = /^sk-ant-[A-Za-z0-9_-]{10,}$/;

function isValidModel(id) {
  return MODELS.some((model) => model.id === id);
}

function isValidCandidateCount(value) {
  return Number.isInteger(value) && value >= MIN_CANDIDATES && value <= MAX_CANDIDATES;
}

function isValidApiMode(value) {
  return API_MODES.includes(value);
}

async function readSettings() {
  let raw = {};
  try {
    raw = JSON.parse(await fs.readFile(SETTINGS_FILE, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  return {
    apiKey: typeof raw.apiKey === 'string' ? raw.apiKey : '',
    plannerModel: isValidModel(raw.plannerModel) ? raw.plannerModel : DEFAULT_PLANNER_MODEL,
    testerModel: isValidModel(raw.testerModel) ? raw.testerModel : DEFAULT_TESTER_MODEL,
    defaultCandidateCount: isValidCandidateCount(raw.defaultCandidateCount)
      ? raw.defaultCandidateCount
      : DEFAULT_CANDIDATE_COUNT,
    defaultApiMode: isValidApiMode(raw.defaultApiMode) ? raw.defaultApiMode : DEFAULT_API_MODE,
  };
}

async function updateSettings(patch) {
  if (!patch || typeof patch !== 'object') throw new HttpError(400, 'Ungültige Eingabe.');

  const next = await readSettings();

  if (patch.apiKey !== undefined) {
    if (typeof patch.apiKey !== 'string') throw new HttpError(400, 'Ungültiger API-Key.');
    const key = patch.apiKey.trim();
    if (key && !KEY_PATTERN.test(key)) {
      throw new HttpError(400, 'Das sieht nicht nach einem Anthropic-API-Key aus (erwartet: sk-ant-…).');
    }
    // Leerer Wert bedeutet: bestehenden Key behalten (das Feld wird im Frontend nur bei Eingabe gesendet).
    if (key) next.apiKey = key;
  }

  if (patch.plannerModel !== undefined) {
    if (!isValidModel(patch.plannerModel)) throw new HttpError(400, 'Unbekanntes Planer-Modell.');
    next.plannerModel = patch.plannerModel;
  }

  if (patch.testerModel !== undefined) {
    if (!isValidModel(patch.testerModel)) throw new HttpError(400, 'Unbekanntes Tester-Modell.');
    next.testerModel = patch.testerModel;
  }

  if (patch.defaultCandidateCount !== undefined) {
    if (!isValidCandidateCount(patch.defaultCandidateCount)) {
      throw new HttpError(400, `Die Kandidatenzahl muss zwischen ${MIN_CANDIDATES} und ${MAX_CANDIDATES} liegen.`);
    }
    next.defaultCandidateCount = patch.defaultCandidateCount;
  }

  if (patch.defaultApiMode !== undefined) {
    if (!isValidApiMode(patch.defaultApiMode)) throw new HttpError(400, 'Unbekannter API-Modus.');
    next.defaultApiMode = patch.defaultApiMode;
  }

  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.writeFile(SETTINGS_FILE, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

// Der vollständige Key verlässt den Server nie; das Frontend bekommt nur eine Vorschau.
function toPublic(settings) {
  return {
    hasKey: settings.apiKey.length > 0,
    keyPreview: settings.apiKey ? `…${settings.apiKey.slice(-4)}` : '',
    plannerModel: settings.plannerModel,
    testerModel: settings.testerModel,
    defaultCandidateCount: settings.defaultCandidateCount,
    defaultApiMode: settings.defaultApiMode,
    limits: { min: MIN_CANDIDATES, max: MAX_CANDIDATES },
    models: MODELS,
  };
}

module.exports = {
  readSettings,
  updateSettings,
  toPublic,
  isValidModel,
  isValidCandidateCount,
  isValidApiMode,
};
