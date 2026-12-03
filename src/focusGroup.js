'use strict';

const fs = require('node:fs/promises');
const {
  AGENTS_FILE,
  TEMPLATE_FILE,
  MIN_CANDIDATES,
  INSTANT_CONCURRENCY,
  MAX_BATCH_ROUNDS,
  plannerMaxTokens,
  agentMaxTokens,
  BATCH_POLL_MS,
} = require('./config');
const anthropic = require('./anthropic');
const { HttpError } = require('./errors');

const REPORT_PLACEHOLDER = '__FOCUS_GROUP_DATA__';
const ATTEMPTS = 2;
const AGENT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

const PLANNER_SYSTEM = `Du bist der Planer einer Zielgruppen-Fokusgruppe. Du erhältst eine freie Nachricht und machst daraus einen strukturierten Testauftrag.

Antworte ausschließlich mit gültigem JSON in genau diesem Format, ohne Text davor oder danach:
{"asset_typ": "...", "produkt_kontext": "...", "kandidaten": ["...", "..."], "kandidaten_quelle": "nutzer"}

Regeln:
- "asset_typ": kurze Bezeichnung dessen, was getestet wird, z. B. "Marketing-Slogans", "Logo-Konzepte", "UI-Design-Entwürfe", "Ratgeber-Texte", "Feature-Set".
- "produkt_kontext": knappe, sachliche Beschreibung von Produkt bzw. Projekt, Zielgruppe und Ziel des Tests, soweit aus der Nachricht erkennbar.
- "kandidaten": die zu bewertenden Elemente. Übernimm vom Nutzer genannte Kandidaten wortgetreu und vollständig, ohne sie zu kürzen oder umzuformulieren. In diesem Fall ist "kandidaten_quelle" "nutzer".
- Hat der Nutzer keine Kandidaten genannt, erzeuge passende, deutlich voneinander verschiedene Kandidaten. In diesem Fall ist "kandidaten_quelle" "generiert".
- Die Anzahl der Kandidaten ist vorgegeben (siehe Nutzervorgabe). Liefere genau diese Anzahl. Hat der Nutzer mehr Kandidaten genannt, wähle die relevantesten aus. Hat er weniger genannt, ergänze passende, deutlich verschiedene Kandidaten.
- Bei Textassets (z. B. Ratgeber-Abschnitte) darf ein Kandidat ein vollständiger Textabschnitt sein.`;

const defaultApi = {
  createMessage: anthropic.createMessage,
  createBatch: anthropic.createBatch,
  retrieveBatch: anthropic.retrieveBatch,
  fetchBatchResults: anthropic.fetchBatchResults,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  pollMs: BATCH_POLL_MS,
};

function plannerUserMessage(message, candidateCount) {
  return `Gewünschte Anzahl Kandidaten: ${candidateCount}\n\nNachricht des Nutzers:\n${message}`;
}

async function loadAgentConfig() {
  const config = JSON.parse(await fs.readFile(AGENTS_FILE, 'utf8'));
  const agents = config.agenten;
  if (!Array.isArray(agents) || agents.length === 0) throw new Error('config/agents.json enthält keine Agenten.');
  const ids = new Set(agents.map((agent) => agent.id));
  if (ids.size !== agents.length) throw new Error('config/agents.json enthält doppelte Agenten-IDs.');
  for (const id of ids) {
    // Die ID dient im Batch als custom_id und muss deshalb der API-Syntax entsprechen.
    if (!AGENT_ID_PATTERN.test(id)) throw new Error(`Ungültige Agenten-ID: ${id}`);
  }
  return config;
}

function fillPlaceholders(text, ctx) {
  const liste = ctx.kandidaten.map((kandidat, i) => `${i + 1}. ${kandidat}`).join('\n');
  return text
    .replace(/\[ASSET_TYP\]/g, () => ctx.asset_typ)
    .replace(/\[PRODUKT_KONTEXT\]/g, () => ctx.produkt_kontext)
    .replace(/\[KANDIDATEN_LISTE\]/g, () => liste);
}

function buildAgentMessages(config, agent, ctx) {
  return {
    system: fillPlaceholders(agent.persona, ctx),
    user: fillPlaceholders(config.gemeinsame_anweisung, ctx),
  };
}

function extractJson(text) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end < start) throw new Error('Keine JSON-Antwort erkannt.');
  return JSON.parse(text.slice(start, end + 1));
}

function toInt(value) {
  if (typeof value === 'string' && /^\s*-?\d+\s*$/.test(value)) return Number(value);
  return value;
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function validatePlan(raw, candidateCount) {
  const asset_typ = nonEmptyString(raw?.asset_typ);
  const produkt_kontext = nonEmptyString(raw?.produkt_kontext);
  if (!asset_typ) throw new Error('Planung ohne asset_typ.');
  if (!produkt_kontext) throw new Error('Planung ohne produkt_kontext.');

  const kandidaten = Array.isArray(raw.kandidaten)
    ? raw.kandidaten.map(nonEmptyString).filter(Boolean)
    : [];
  if (kandidaten.length !== candidateCount) {
    throw new Error(`Es müssen genau ${candidateCount} Kandidaten geplant werden (erhalten: ${kandidaten.length}).`);
  }

  return {
    asset_typ,
    produkt_kontext,
    kandidaten,
    kandidaten_quelle: raw.kandidaten_quelle === 'nutzer' ? 'nutzer' : 'generiert',
  };
}

function validateAgentResult(raw, n) {
  if (!raw || typeof raw !== 'object') throw new Error('Antwort ist kein JSON-Objekt.');

  const favorit = toInt(raw.favorit);
  if (!Number.isInteger(favorit) || favorit < 1 || favorit > n) {
    throw new Error(`favorit muss eine Zahl von 1 bis ${n} sein.`);
  }

  const vorschlag = nonEmptyString(raw.vorschlag);
  if (!vorschlag) throw new Error('Eigener Vorschlag fehlt.');

  if (!Array.isArray(raw.bewertungen)) throw new Error('bewertungen fehlt oder ist kein Array.');

  const byCandidate = new Map();
  for (const entry of raw.bewertungen) {
    const kandidat = toInt(entry?.kandidat);
    const punkte = toInt(entry?.punkte);
    if (!Number.isInteger(kandidat) || kandidat < 1 || kandidat > n) {
      throw new Error(`Ungültige Kandidatennummer: ${entry?.kandidat}`);
    }
    if (!Number.isInteger(punkte) || punkte < 1 || punkte > 10) {
      throw new Error(`Punkte für Kandidat ${kandidat} müssen zwischen 1 und 10 liegen.`);
    }
    const begruendung = nonEmptyString(entry.begruendung);
    if (!begruendung) throw new Error(`Begründung für Kandidat ${kandidat} fehlt.`);
    if (byCandidate.has(kandidat)) throw new Error(`Kandidat ${kandidat} wurde doppelt bewertet.`);
    byCandidate.set(kandidat, { kandidat, punkte, begruendung });
  }

  if (byCandidate.size !== n) {
    throw new Error(`Es fehlen Bewertungen (erwartet ${n}, erhalten ${byCandidate.size}).`);
  }

  return {
    favorit,
    vorschlag,
    bewertungen: [...byCandidate.values()].sort((a, b) => a.kandidat - b.kandidat),
  };
}

// Wiederholt nur Parse- und Validierungsfehler. API-Fehler (HttpError) brechen sofort ab.
async function withRetry(task) {
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      return await task();
    } catch (err) {
      if (err instanceof HttpError || attempt >= ATTEMPTS) throw err;
    }
  }
}

async function planRequest({ apiKey, model, message, candidateCount, api }) {
  return withRetry(async () => {
    const text = await api.createMessage({
      apiKey,
      model,
      system: PLANNER_SYSTEM,
      user: plannerUserMessage(message, candidateCount),
      maxTokens: plannerMaxTokens(candidateCount),
    });
    return validatePlan(extractJson(text), candidateCount);
  });
}

async function mapWithConcurrency(items, limit, worker) {
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      await worker(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
}

// ---------- Instant-Modus ----------

async function evaluateAgentInstant({ agent, config, plan, apiKey, model, api }) {
  return withRetry(async () => {
    const { system, user } = buildAgentMessages(config, agent, plan);
    const text = await api.createMessage({ apiKey, model, system, user, maxTokens: agentMaxTokens(plan.kandidaten.length) });
    return validateAgentResult(extractJson(text), plan.kandidaten.length);
  });
}

// ---------- Batch-Modus ----------

function batchRequestFor(config, agent, plan, model) {
  const { system, user } = buildAgentMessages(config, agent, plan);
  return {
    custom_id: agent.id,
    params: {
      model,
      max_tokens: agentMaxTokens(plan.kandidaten.length),
      system,
      messages: [{ role: 'user', content: user }],
    },
  };
}

// Bewertet eine Zeile aus der Batch-Ergebnisdatei. Ergebnis ist entweder { ok, value } oder { ok, reason }.
function outcomeOf(line, n) {
  const result = line?.result;
  if (!result) return { ok: false, reason: 'kein Ergebnis im Batch' };
  if (result.type !== 'succeeded') {
    const detail = result.error?.error?.message;
    return { ok: false, reason: detail ? `${result.type}: ${detail}` : result.type };
  }
  try {
    const text = (result.message?.content ?? [])
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('');
    return { ok: true, value: validateAgentResult(extractJson(text), n) };
  } catch (err) {
    return { ok: false, reason: err.message };
  }
}

async function waitForBatch({ api, apiKey, batchId, onCounts }) {
  for (;;) {
    const batch = await api.retrieveBatch(apiKey, batchId);
    onCounts?.(batch.request_counts ?? null);
    if (batch.processing_status === 'ended') return batch;
    await api.sleep(api.pollMs);
  }
}

async function runBatchTesters({ pending, config, plan, apiKey, model, api, resumeBatch, hooks, onResult }) {
  let remaining = pending;
  const reasons = new Map();
  const startRound = resumeBatch?.round ?? 1;

  for (let round = startRound; round <= MAX_BATCH_ROUNDS && remaining.length > 0; round += 1) {
    let batchId;
    if (resumeBatch && round === startRound) {
      // Batch wurde vor einem Neustart bereits angelegt; nur noch abholen.
      batchId = resumeBatch.id;
    } else {
      const created = await api.createBatch(
        apiKey,
        remaining.map((agent) => batchRequestFor(config, agent, plan, model)),
      );
      batchId = created.id;
      hooks.onBatchSubmitted?.({ id: batchId, round, total: remaining.length });
    }

    const ended = await waitForBatch({
      api,
      apiKey,
      batchId,
      onCounts: (counts) => hooks.onBatchProgress?.(batchId, counts),
    });
    const lines = await api.fetchBatchResults(apiKey, batchId);
    const byId = new Map(lines.map((line) => [line.custom_id, line]));

    const next = [];
    for (const agent of remaining) {
      const outcome = outcomeOf(byId.get(agent.id), plan.kandidaten.length);
      if (outcome.ok) {
        onResult(agent.id, outcome.value);
      } else {
        reasons.set(agent.id, outcome.reason);
        next.push(agent);
      }
    }
    hooks.onBatchFinished?.(batchId, ended.request_counts ?? null);
    remaining = next;
  }

  if (remaining.length > 0) {
    const details = remaining.map((agent) => `${agent.name} (${reasons.get(agent.id)})`).join('; ');
    throw new Error(`Batch-Bewertung unvollständig: ${details}`);
  }
}

// ---------- Report ----------

function buildReportData(config, bewertungen) {
  return {
    asset_typ: bewertungen.asset_typ,
    produkt_kontext: bewertungen.produkt_kontext,
    kandidaten: bewertungen.kandidaten,
    agenten: config.agenten.map((agent) => {
      const entry = bewertungen.agenten[agent.id];
      const { system, user } = buildAgentMessages(config, agent, bewertungen);
      return {
        id: agent.id,
        name: agent.name,
        titel: agent.titel,
        rolle: agent.rolle,
        prompt: `${system}\n\n${user}`,
        favorit: entry.favorit,
        vorschlag: entry.vorschlag,
        bewertungen: entry.bewertungen,
      };
    }),
  };
}

function renderReport(data, template) {
  if (template.split(REPORT_PLACEHOLDER).length !== 2) {
    throw new Error('Report-Template ist ungültig.');
  }
  // "<" wird escaped, damit eingebetteter Text kein <script>-Tag schließen kann.
  const json = JSON.stringify(data, null, 2).replace(/</g, '\\u003c');
  return template.replace(REPORT_PLACEHOLDER, () => json);
}

/**
 * Führt einen Test aus: Planung (immer synchron), 20 Tester-Bewertungen im gewählten API-Modus,
 * Report-Erzeugung.
 *
 * Fortsetzbar: `savedPlan`, `savedDone` und `resumeBatch` stellen einen unterbrochenen Lauf wieder her.
 * `hooks` melden Zwischenstände, damit der Aufrufer sie persistieren kann.
 */
async function runFocusGroup({
  apiKey,
  plannerModel,
  testerModel,
  apiMode = 'instant',
  candidateCount,
  message,
  savedPlan = null,
  savedDone = {},
  resumeBatch = null,
  api: apiOverrides = {},
  hooks = {},
}) {
  if (apiMode !== 'instant' && apiMode !== 'batch') throw new Error(`Unbekannter API-Modus: ${apiMode}`);
  const api = { ...defaultApi, ...apiOverrides };

  let plan = savedPlan;
  if (!plan) {
    plan = await planRequest({ apiKey, model: plannerModel, message, candidateCount, api });
    hooks.onPlan?.(plan);
  }

  const config = await loadAgentConfig();
  const total = config.agenten.length;
  hooks.onConfigLoaded?.(total);

  const done = { ...savedDone };
  const pending = config.agenten.filter((agent) => !done[agent.id]);
  const onResult = (agentId, result) => {
    done[agentId] = result;
    hooks.onAgentDone?.(agentId, done);
  };

  if (pending.length > 0 && apiMode === 'batch') {
    await runBatchTesters({
      pending,
      config,
      plan,
      apiKey,
      model: testerModel,
      api,
      resumeBatch,
      hooks,
      onResult,
    });
  } else if (pending.length > 0) {
    await mapWithConcurrency(pending, INSTANT_CONCURRENCY, async (agent) => {
      const result = await evaluateAgentInstant({ agent, config, plan, apiKey, model: testerModel, api });
      onResult(agent.id, result);
    });
  }

  const agenten = Object.fromEntries(config.agenten.map((agent) => [agent.id, done[agent.id]]));
  const bewertungen = { ...plan, agenten };
  const template = await fs.readFile(TEMPLATE_FILE, 'utf8');
  const html = renderReport(buildReportData(config, bewertungen), template);
  return { bewertungen, html, total };
}

module.exports = {
  runFocusGroup,
  loadAgentConfig,
  validatePlan,
  validateAgentResult,
  extractJson,
  buildAgentMessages,
  batchRequestFor,
  outcomeOf,
  buildReportData,
  renderReport,
  MIN_CANDIDATES,
};
