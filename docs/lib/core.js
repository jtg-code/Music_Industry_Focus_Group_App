// Kernlogik der Zielgruppentest-App. Läuft vollständig im Browser (GitHub Pages).
// Die Node-Tests importieren dieses Modul direkt, damit es nur einmal gepflegt werden muss.

export const API_VERSION = '2026-10-21';
export const ANTHROPIC_URL = 'https://api.anthropic.com';

export const MODELS = [
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5 – ausgewogen (Standard)' },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5 – höchste Qualität' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5 – schnell & günstig' },
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2 – stärkstes Reasoning' },
];

export const API_MODES = ['instant', 'batch'];
export const DEFAULTS = {
  plannerModel: 'claude-sonnet-5-5',
  testerModel: 'claude-sonnet-5-5',
  candidateCount: 5,
  apiMode: 'instant',
};

// Nach oben gibt es bewusst keine Grenze. Mit mehr Kandidaten wachsen Prompt und Antwort,
// deshalb skalieren die Token-Limits mit der Kandidatenzahl.
export const MIN_CANDIDATES = 2;
export const INSTANT_CONCURRENCY = 4;
// Schlägt ein Agent im Batch fehl, wird er einmal in einem neuen Batch wiederholt.
export const MAX_BATCH_ROUNDS = 2;
export const BATCH_POLL_MS = 60000;
export const REPORT_PLACEHOLDER = '__FOCUS_GROUP_DATA__';

const ATTEMPTS = 2;
const MAX_ATTEMPTS = 4;
const AGENT_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const RETRY_ON_ALL = new Set([408, 429, 500, 502, 503, 504, 529]);
// Beim Anlegen eines Batches wird nur bei Ablehnung wiederholt, bei 5xx könnte er schon existieren.
const RETRY_ON_CREATE = new Set([429, 529]);

export const PLANNER_SYSTEM = `Du bist der Planer einer Zielgruppen-Fokusgruppe. Du erhältst eine freie Nachricht und machst daraus einen strukturierten Testauftrag.

Antworte ausschließlich mit gültigem JSON in genau diesem Format, ohne Text davor oder danach:
{"asset_typ": "...", "produkt_kontext": "...", "kandidaten": ["...", "..."], "kandidaten_quelle": "nutzer"}

Regeln:
- "asset_typ": kurze Bezeichnung dessen, was getestet wird, z. B. "Marketing-Slogans", "Logo-Konzepte", "UI-Design-Entwürfe", "Ratgeber-Texte", "Feature-Set".
- "produkt_kontext": knappe, sachliche Beschreibung von Produkt bzw. Projekt, Zielgruppe und Ziel des Tests, soweit aus der Nachricht erkennbar.
- "kandidaten": die zu bewertenden Elemente. Übernimm vom Nutzer genannte Kandidaten wortgetreu und vollständig, ohne sie zu kürzen oder umzuformulieren. In diesem Fall ist "kandidaten_quelle" "nutzer".
- Hat der Nutzer keine Kandidaten genannt, erzeuge passende, deutlich voneinander verschiedene Kandidaten. In diesem Fall ist "kandidaten_quelle" "generiert".
- Die Anzahl der Kandidaten ist vorgegeben (siehe Nutzervorgabe). Liefere genau diese Anzahl. Hat der Nutzer mehr Kandidaten genannt, wähle die relevantesten aus. Hat er weniger genannt, ergänze passende, deutlich verschiedene Kandidaten.
- Bei Textassets (z. B. Ratgeber-Abschnitte) darf ein Kandidat ein vollständiger Textabschnitt sein.`;

// Planer-Antwort: ca. 30 Token pro Kandidat, mit Puffer.
export function plannerMaxTokens(n) {
  return Math.min(32000, Math.max(4000, 400 + n * 120));
}

// Tester-Antwort: pro Kandidat eine Bewertung mit Begründung plus Vorschlag.
export function agentMaxTokens(n) {
  return Math.min(32000, Math.max(8000, 1500 + n * 200));
}

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function parseAgentConfig(config) {
  const agents = config?.agenten;
  if (!Array.isArray(agents) || agents.length === 0) throw new Error('config/agents.json enthält keine Agenten.');
  const ids = new Set(agents.map((agent) => agent.id));
  if (ids.size !== agents.length) throw new Error('config/agents.json enthält doppelte Agenten-IDs.');
  for (const id of ids) {
    // Die ID dient im Batch als custom_id und muss deshalb der API-Syntax entsprechen.
    if (!AGENT_ID_PATTERN.test(id)) throw new Error(`Ungültige Agenten-ID: ${id}`);
  }
  return config;
}

function plannerUserMessage(message, candidateCount) {
  return `Gewünschte Anzahl Kandidaten: ${candidateCount}\n\nNachricht des Nutzers:\n${message}`;
}

function fillPlaceholders(text, ctx) {
  const liste = ctx.kandidaten.map((kandidat, i) => `${i + 1}. ${kandidat}`).join('\n');
  return text
    .replace(/\[ASSET_TYP\]/g, () => ctx.asset_typ)
    .replace(/\[PRODUKT_KONTEXT\]/g, () => ctx.produkt_kontext)
    .replace(/\[KANDIDATEN_LISTE\]/g, () => liste);
}

export function buildAgentMessages(config, agent, ctx) {
  return {
    system: fillPlaceholders(agent.persona, ctx),
    user: fillPlaceholders(config.gemeinsame_anweisung, ctx),
  };
}

export function extractJson(text) {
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

export function validatePlan(raw, candidateCount) {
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

export function validateAgentResult(raw, n) {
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

// Wiederholt nur Parse- und Validierungsfehler. API-Fehler (ApiError) brechen sofort ab.
async function withRetry(task) {
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      return await task();
    } catch (err) {
      if (err instanceof ApiError || attempt >= ATTEMPTS) throw err;
    }
  }
}

async function planRequest({ api, model, message, candidateCount }) {
  return withRetry(async () => {
    const text = await api.createMessage({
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

async function evaluateAgentInstant({ agent, config, plan, model, api }) {
  return withRetry(async () => {
    const { system, user } = buildAgentMessages(config, agent, plan);
    const text = await api.createMessage({
      model,
      system,
      user,
      maxTokens: agentMaxTokens(plan.kandidaten.length),
    });
    return validateAgentResult(extractJson(text), plan.kandidaten.length);
  });
}

// ---------- Batch-Modus ----------

export function batchRequestFor(config, agent, plan, model) {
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
export function outcomeOf(line, n) {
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

async function waitForBatch({ api, batchId, onCounts }) {
  for (;;) {
    const batch = await api.retrieveBatch(batchId);
    onCounts?.(batch.request_counts ?? null);
    if (batch.processing_status === 'ended') return batch;
    await api.sleep(api.pollMs);
  }
}

async function runBatchTesters({ pending, config, plan, model, api, resumeBatch, hooks, onResult }) {
  let remaining = pending;
  const reasons = new Map();
  const startRound = resumeBatch?.round ?? 1;

  for (let round = startRound; round <= MAX_BATCH_ROUNDS && remaining.length > 0; round += 1) {
    let batchId;
    if (resumeBatch && round === startRound) {
      // Der Batch wurde vor dem Neuladen bereits angelegt; nur noch abholen.
      batchId = resumeBatch.id;
    } else {
      const created = await api.createBatch(remaining.map((agent) => batchRequestFor(config, agent, plan, model)));
      batchId = created.id;
      hooks.onBatchSubmitted?.({ id: batchId, round, total: remaining.length });
    }

    const ended = await waitForBatch({
      api,
      batchId,
      onCounts: (counts) => hooks.onBatchProgress?.(batchId, counts),
    });
    const lines = await api.fetchBatchResults(batchId);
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

/**
 * Führt einen Test aus: Planung (immer synchron), alle Tester-Bewertungen im gewählten API-Modus.
 *
 * Fortsetzbar: `savedPlan`, `savedDone` und `resumeBatch` stellen einen unterbrochenen Lauf wieder her.
 * `hooks` melden Zwischenstände, damit der Aufrufer sie speichern kann.
 */
export async function runFocusGroup({
  api,
  config,
  plannerModel,
  testerModel,
  apiMode = 'instant',
  candidateCount,
  message,
  savedPlan = null,
  savedDone = {},
  resumeBatch = null,
  hooks = {},
}) {
  if (!API_MODES.includes(apiMode)) throw new Error(`Unbekannter API-Modus: ${apiMode}`);

  let plan = savedPlan;
  if (!plan) {
    plan = await planRequest({ api, model: plannerModel, message, candidateCount });
    hooks.onPlan?.(plan);
  }

  const done = { ...savedDone };
  const pending = config.agenten.filter((agent) => !done[agent.id]);
  const onResult = (agentId, result) => {
    done[agentId] = result;
    hooks.onAgentDone?.(agentId, done);
  };

  if (pending.length > 0 && apiMode === 'batch') {
    await runBatchTesters({ pending, config, plan, model: testerModel, api, resumeBatch, hooks, onResult });
  } else if (pending.length > 0) {
    await mapWithConcurrency(pending, INSTANT_CONCURRENCY, async (agent) => {
      const result = await evaluateAgentInstant({ agent, config, plan, model: testerModel, api });
      onResult(agent.id, result);
    });
  }

  const agenten = Object.fromEntries(config.agenten.map((agent) => [agent.id, done[agent.id]]));
  return { bewertungen: { ...plan, agenten }, plan };
}

// ---------- Report ----------

export function buildReportData(config, bewertungen) {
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

export function renderReport(data, template) {
  if (template.split(REPORT_PLACEHOLDER).length !== 2) {
    throw new Error('Report-Template ist ungültig.');
  }
  // "<" wird escaped, damit eingebetteter Text kein <script>-Tag schließen kann.
  const json = JSON.stringify(data, null, 2).replace(/</g, '\\u003c');
  return template.replace(REPORT_PLACEHOLDER, () => json);
}

// ---------- HTTP-Client ----------

function backoffMs(attempt, retryAfter) {
  const seconds = Number(retryAfter);
  if (retryAfter && Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds, 60) * 1000;
  return 1000 * 2 ** attempt;
}

async function errorMessage(res) {
  const fallback = `Anthropic-API-Fehler (HTTP ${res.status}).`;
  try {
    const data = await res.json();
    return data?.error?.message || fallback;
  } catch {
    return fallback;
  }
}

function parseJsonl(text) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/**
 * Erzeugt den API-Client. Instant-Aufrufe gehen direkt an Anthropic (CORS wird unterstützt).
 * Batch-Aufrufe gehen über den Proxy, weil die Batch-Endpunkte keine CORS-Header liefern.
 */
export function createApiClient({
  apiKey,
  proxyUrl = '',
  fetchImpl = (...args) => globalThis.fetch(...args),
  sleep = defaultSleep,
  pollMs = BATCH_POLL_MS,
}) {
  const headers = {
    'content-type': 'application/json',
    'x-api-key': apiKey,
    'anthropic-version': API_VERSION,
    'anthropic-dangerous-direct-browser-access': 'true',
  };

  async function request(base, method, path, body, { retryOn, retryNetwork, raw = false }) {
    let lastError = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
      let res;
      try {
        res = await fetchImpl(`${base}${path}`, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch (err) {
        lastError = new ApiError(502, `Netzwerk- oder CORS-Fehler beim Aufruf von ${base}${path}: ${err.message}`);
        if (!retryNetwork) throw lastError;
        if (attempt < MAX_ATTEMPTS) await sleep(backoffMs(attempt));
        continue;
      }

      if (res.ok) return raw ? res.text() : res.json();

      const message = await errorMessage(res);
      if (!retryOn.has(res.status)) {
        // Ungültiger Key, falsches Modell o. Ä. lassen sich durch Wiederholen nicht beheben.
        throw new ApiError(res.status >= 400 && res.status < 500 ? res.status : 502, message);
      }
      lastError = new ApiError(502, message);
      if (attempt < MAX_ATTEMPTS) await sleep(backoffMs(attempt, res.headers.get('retry-after')));
    }
    throw lastError;
  }

  const proxy = proxyUrl.replace(/\/+$/, '');
  const requireProxy = () => {
    if (!proxy) throw new ApiError(400, 'Für den Batch-Modus ist eine Proxy-URL in den Einstellungen nötig.');
    return proxy;
  };

  return {
    sleep,
    pollMs,
    createMessage: async ({ model, system, user, maxTokens }) => {
      const body = { model, max_tokens: maxTokens, messages: [{ role: 'user', content: user }] };
      if (system) body.system = system;
      const data = await request(ANTHROPIC_URL, 'POST', '/v1/messages', body, {
        retryOn: RETRY_ON_ALL,
        retryNetwork: true,
      });
      return (data.content ?? [])
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('');
    },
    createBatch: async (requests) =>
      request(requireProxy(), 'POST', '/v1/messages/batches', { requests }, {
        retryOn: RETRY_ON_CREATE,
        retryNetwork: false,
      }),
    retrieveBatch: async (batchId) =>
      request(requireProxy(), 'GET', `/v1/messages/batches/${encodeURIComponent(batchId)}`, undefined, {
        retryOn: RETRY_ON_ALL,
        retryNetwork: true,
      }),
    fetchBatchResults: async (batchId) => {
      const text = await request(requireProxy(), 'GET', `/v1/messages/batches/${encodeURIComponent(batchId)}/results`, undefined, {
        retryOn: RETRY_ON_ALL,
        retryNetwork: true,
        raw: true,
      });
      return parseJsonl(text);
    },
  };
}
