'use strict';

const runs = require('./runs');
const { readSettings, isValidCandidateCount, isValidApiMode } = require('./settings');
const { runFocusGroup } = require('./focusGroup');
const { HttpError } = require('./errors');
const { MIN_CANDIDATES, MAX_CANDIDATES } = require('./config');

const MAX_MESSAGE_LENGTH = 5000;

function resolveCandidateCount(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = typeof raw === 'string' ? Number(raw) : raw;
  if (!isValidCandidateCount(value)) {
    throw new HttpError(400, `Die Kandidatenzahl muss zwischen ${MIN_CANDIDATES} und ${MAX_CANDIDATES} liegen.`);
  }
  return value;
}

function resolveApiMode(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (!isValidApiMode(raw)) throw new HttpError(400, 'Unbekannter API-Modus.');
  return raw;
}

async function startRun(body = {}) {
  const message = typeof body.message === 'string' ? body.message.trim() : '';
  if (!message) throw new HttpError(400, 'Bitte beschreibe, was getestet werden soll.');
  if (message.length > MAX_MESSAGE_LENGTH) {
    throw new HttpError(400, `Die Nachricht ist zu lang (maximal ${MAX_MESSAGE_LENGTH} Zeichen).`);
  }

  const settings = await readSettings();
  if (!settings.apiKey) {
    throw new HttpError(400, 'Bitte zuerst einen Anthropic-API-Key in den Einstellungen hinterlegen.');
  }

  const candidateCount = resolveCandidateCount(body.candidateCount, settings.defaultCandidateCount);
  const apiMode = resolveApiMode(body.apiMode, settings.defaultApiMode);
  const { plannerModel, testerModel } = settings;

  const run = await runs.createRun({ message, plannerModel, testerModel, candidateCount, apiMode });
  // Der Key wird nur im Speicher für diesen Lauf gehalten und nie in run.json geschrieben.
  execute(run.id, { apiKey: settings.apiKey });
  return run;
}

// Gemeinsame Ausführung für neue und fortgesetzte Läufe.
async function execute(id, { apiKey }) {
  const run = runs.getRunSync(id);
  try {
    const { bewertungen, html, total } = await runFocusGroup({
      apiKey,
      plannerModel: run.plannerModel,
      testerModel: run.testerModel,
      apiMode: run.apiMode,
      candidateCount: run.candidateCount,
      message: run.message,
      savedPlan: run.plan,
      savedDone: run.agentResults,
      resumeBatch: run.batch,
      hooks: {
        onPlan: (plan) => {
          runs.updateRun(id, {
            status: 'running',
            plan,
            asset_typ: plan.asset_typ,
            produkt_kontext: plan.produkt_kontext,
            kandidaten: plan.kandidaten,
            kandidaten_quelle: plan.kandidaten_quelle,
          });
        },
        onConfigLoaded: (total) => {
          runs.updateRun(id, { status: 'running', progress: { done: countDone(id), total } });
        },
        onAgentDone: (_agentId, done) => {
          const { total } = runs.getRunSync(id).progress;
          runs.updateRun(id, { agentResults: done, progress: { done: Object.keys(done).length, total } });
        },
        onBatchSubmitted: (batch) => {
          runs.updateRun(id, { batch: { id: batch.id, round: batch.round }, batchCounts: null });
        },
        onBatchProgress: (_batchId, counts) => {
          runs.updateRun(id, { batchCounts: counts });
        },
        onBatchFinished: () => {
          runs.updateRun(id, { batch: null, batchCounts: null });
        },
      },
    });

    await runs.saveReport(id, bewertungen, html);
    runs.updateRun(id, {
      status: 'completed',
      progress: { done: total, total },
      batch: null,
      reportUrl: `/reports/${id}/`,
    });
  } catch (err) {
    if (!(err instanceof HttpError)) console.error(`Test ${id} fehlgeschlagen:`, err);
    runs.updateRun(id, { status: 'failed', error: err.message || 'Unbekannter Fehler.' });
  }
}

function countDone(id) {
  return Object.keys(runs.getRunSync(id).agentResults ?? {}).length;
}

// Setzt Läufe fort, die beim letzten Serverlauf noch aktiv waren.
// Ein Batch, der bereits angelegt wurde, wird nur noch abgeholt und nicht erneut eingereicht.
async function resumeInterrupted(activeRuns) {
  const { apiKey } = await readSettings();
  for (const run of activeRuns) {
    if (!apiKey) {
      runs.updateRun(run.id, {
        status: 'failed',
        error: 'Lauf konnte nach dem Neustart nicht fortgesetzt werden: kein API-Key hinterlegt.',
      });
      continue;
    }
    execute(run.id, { apiKey });
  }
}

module.exports = { startRun, resumeInterrupted, resolveCandidateCount, resolveApiMode, MAX_MESSAGE_LENGTH };
