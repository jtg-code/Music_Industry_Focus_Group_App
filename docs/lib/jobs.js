// Startet Tests im Browser, speichert Zwischenstände und setzt unterbrochene Läufe nach einem Neuladen fort.

import {
  API_MODES,
  MIN_CANDIDATES,
  createApiClient,
  parseAgentConfig,
  renderReport,
  buildReportData,
  runFocusGroup,
  ApiError,
} from './core.js';
import { getSettings, createRun, updateRun, getRun, listRuns, ACTIVE_STATUSES } from './store.js';

export const MAX_MESSAGE_LENGTH = 5000;

// Keine Obergrenze: Die Zahl kommt nur aus dem Eingabefeld, geprüft wird nur die Untergrenze und die Ganzzahl.
export function resolveCandidateCount(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = typeof raw === 'string' ? Number(raw) : raw;
  if (!Number.isInteger(value) || value < MIN_CANDIDATES) {
    throw new ApiError(400, `Die Kandidatenzahl muss eine ganze Zahl ab ${MIN_CANDIDATES} sein.`);
  }
  return value;
}

export function resolveApiMode(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (!API_MODES.includes(raw)) throw new ApiError(400, 'Unbekannter API-Modus.');
  return raw;
}

async function loadConfig() {
  const res = await fetch('./config/agents.json');
  if (!res.ok) throw new Error('config/agents.json konnte nicht geladen werden.');
  return parseAgentConfig(await res.json());
}

async function loadTemplate() {
  const res = await fetch('./assets/report-template.html');
  if (!res.ok) throw new Error('Report-Vorlage konnte nicht geladen werden.');
  return res.text();
}

function clientFor(settings, apiKey) {
  return createApiClient({ apiKey, proxyUrl: settings.proxyUrl });
}

// Gemeinsame Ausführung für neue und fortgesetzte Läufe.
async function execute(id, apiKey) {
  const run = getRun(id);
  const settings = getSettings();
  try {
    const config = await loadConfig();
    const api = clientFor(settings, apiKey);
    const total = config.agenten.length;

    const { bewertungen } = await runFocusGroup({
      api,
      config,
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
          updateRun(id, {
            status: 'running',
            plan,
            asset_typ: plan.asset_typ,
            produkt_kontext: plan.produkt_kontext,
            kandidaten: plan.kandidaten,
            kandidaten_quelle: plan.kandidaten_quelle,
            progress: { done: 0, total },
          });
        },
        onAgentDone: (_agentId, done) => {
          updateRun(id, { agentResults: done, progress: { done: Object.keys(done).length, total } });
        },
        onBatchSubmitted: (batch) => {
          updateRun(id, { batch: { id: batch.id, round: batch.round }, batchCounts: null });
        },
        onBatchProgress: (_batchId, counts) => {
          updateRun(id, { batchCounts: counts });
        },
        onBatchFinished: () => {
          updateRun(id, { batch: null, batchCounts: null });
        },
      },
    });

    updateRun(id, {
      status: 'completed',
      progress: { done: total, total },
      batch: null,
      bewertungen,
    });
  } catch (err) {
    updateRun(id, { status: 'failed', error: err.message || 'Unbekannter Fehler.' });
  }
}

export function startRun({ message, candidateCount, apiMode }) {
  const text = typeof message === 'string' ? message.trim() : '';
  if (!text) throw new ApiError(400, 'Bitte beschreibe, was getestet werden soll.');
  if (text.length > MAX_MESSAGE_LENGTH) {
    throw new ApiError(400, `Die Nachricht ist zu lang (maximal ${MAX_MESSAGE_LENGTH} Zeichen).`);
  }

  const settings = getSettings();
  if (!settings.apiKey) {
    throw new ApiError(400, 'Bitte zuerst einen Anthropic-API-Key in den Einstellungen hinterlegen.');
  }
  const mode = resolveApiMode(apiMode, settings.apiMode);
  if (mode === 'batch' && !settings.proxyUrl) {
    throw new ApiError(400, 'Für den Batch-Modus bitte in den Einstellungen die Proxy-URL hinterlegen.');
  }

  const count = resolveCandidateCount(candidateCount, settings.candidateCount);
  const run = createRun({
    message: text,
    plannerModel: settings.plannerModel,
    testerModel: settings.testerModel,
    candidateCount: count,
    apiMode: mode,
  });
  // Der Key bleibt nur im Speicher dieses Laufs und wird nicht im Lauf-Eintrag gespeichert.
  execute(run.id, settings.apiKey);
  return run;
}

// Setzt Läufe fort, die beim letzten Laden noch aktiv waren. Ein bereits angelegter Batch wird nur abgeholt.
export function resumeInterrupted() {
  const settings = getSettings();
  const { runs } = listRuns({});
  for (const run of runs) {
    if (!ACTIVE_STATUSES.has(run.status)) continue;
    if (!settings.apiKey) {
      updateRun(run.id, {
        status: 'failed',
        error: 'Lauf konnte nach dem Neuladen nicht fortgesetzt werden: kein API-Key hinterlegt.',
      });
      continue;
    }
    execute(run.id, settings.apiKey);
  }
}

// Der Report wird beim Öffnen aus den gespeicherten Bewertungen erzeugt. So bleibt der Browser-Speicher klein.
export async function buildReportHtml(run) {
  const config = await loadConfig();
  const template = await loadTemplate();
  return renderReport(buildReportData(config, run.bewertungen), template);
}
