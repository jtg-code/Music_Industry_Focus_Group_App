import { MODELS, MIN_CANDIDATES, createApiClient } from './lib/core.js';
import { getSettings, saveSettings, keyPreview, listRuns, deleteRun, CHANGE_EVENT } from './lib/store.js';
import { startRun, resumeInterrupted, buildReportHtml, MAX_MESSAGE_LENGTH } from './lib/jobs.js';

const POLL_MS = 2000;
const ACTIVE = new Set(['planning', 'running']);
const STATUS_LABEL = {
  planning: 'Planung läuft',
  running: 'Bewertung läuft',
  completed: 'Abgeschlossen',
  failed: 'Fehlgeschlagen',
};
const MODE_LABEL = { instant: 'Instant', batch: 'Batch' };
const HINTS = {
  instant: 'Instant: Ergebnisse kommen direkt, ca. 1–2 Minuten. Standardpreis.',
  batch: 'Batch: Die Bewertungen laufen asynchron über die Batch-API. Das ist rund 50 % günstiger, dauert aber meist bis zu einer Stunde. Planung läuft weiterhin sofort. Benötigt die Proxy-URL in den Einstellungen.',
};

const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmtDate = (iso) => new Date(iso).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' });

// ---------- Navigation ----------
function showView(name) {
  document.querySelectorAll('.view').forEach((el) => el.classList.toggle('hidden', el.id !== `view-${name}`));
  document.querySelectorAll('.tab').forEach((el) => el.classList.toggle('active', el.dataset.view === name));
  if (name === 'settings') loadSettings();
  if (name === 'archive') refreshArchive();
  if (name === 'tests') refreshActive();
}
document.querySelectorAll('.tab').forEach((btn) => btn.addEventListener('click', () => showView(btn.dataset.view)));

// ---------- Schalter (Instant / Batch) ----------
function setSwitch(container, value, attr) {
  container.querySelectorAll('.switch-opt').forEach((btn) => {
    btn.setAttribute('aria-checked', String(btn.dataset[attr] === value));
  });
}
function currentSwitch(container, attr) {
  return container.querySelector('.switch-opt[aria-checked="true"]')?.dataset[attr] ?? 'instant';
}
function bindSwitch(container, attr, onChange) {
  container.querySelectorAll('.switch-opt').forEach((btn) => {
    btn.addEventListener('click', () => {
      setSwitch(container, btn.dataset[attr], attr);
      onChange?.(btn.dataset[attr]);
    });
  });
}

const modeSwitch = $('.composer .switch');
const modeHint = $('#mode-hint');
bindSwitch(modeSwitch, 'mode', (mode) => (modeHint.textContent = HINTS[mode]));

// ---------- Einstellungen ----------
const plannerSel = $('#planner-model');
const testerSel = $('#tester-model');
const candidatesSetting = $('#default-candidates');
const defaultModeSwitch = $('#view-settings .switch');
const proxyInput = $('#proxy-url');

function loadSettings() {
  const settings = getSettings();
  const options = MODELS.map((m) => `<option value="${esc(m.id)}">${esc(m.label)}</option>`).join('');
  plannerSel.innerHTML = options;
  testerSel.innerHTML = options;
  plannerSel.value = settings.plannerModel;
  testerSel.value = settings.testerModel;
  candidatesSetting.min = MIN_CANDIDATES;
  candidatesSetting.value = settings.candidateCount;
  proxyInput.value = settings.proxyUrl;
  setSwitch(defaultModeSwitch, settings.apiMode, 'defaultMode');
  setSwitch(modeSwitch, settings.apiMode, 'mode');
  modeHint.textContent = HINTS[settings.apiMode];
  $('#key-status').textContent = settings.apiKey
    ? `Ein Key ist gespeichert (${keyPreview(settings.apiKey)}). Leer lassen, um ihn zu behalten.`
    : 'Noch kein Key hinterlegt.';
}

bindSwitch(defaultModeSwitch, 'defaultMode');

function setSettingsMessage(text, bad = false) {
  const el = $('#settings-message');
  el.textContent = text;
  el.classList.toggle('bad', bad);
  el.classList.remove('hidden');
}

$('#settings-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const key = $('#api-key').value.trim();
  const count = Number(candidatesSetting.value);
  if (!Number.isInteger(count) || count < MIN_CANDIDATES) {
    setSettingsMessage(`Die Kandidatenzahl muss eine ganze Zahl ab ${MIN_CANDIDATES} sein.`, true);
    return;
  }
  const patch = {
    plannerModel: plannerSel.value,
    testerModel: testerSel.value,
    candidateCount: count,
    apiMode: currentSwitch(defaultModeSwitch, 'defaultMode'),
    proxyUrl: proxyInput.value.trim().replace(/\/+$/, ''),
  };
  if (key) patch.apiKey = key;
  try {
    saveSettings(patch);
    $('#api-key').value = '';
    loadSettings();
    setSettingsMessage('Einstellungen gespeichert.');
  } catch (err) {
    setSettingsMessage(err.message, true);
  }
});

async function testRole(role, btn) {
  const select = role === 'planner' ? plannerSel : testerSel;
  const label = role === 'planner' ? 'Planer' : 'Tester';
  btn.disabled = true;
  setSettingsMessage(`Teste ${label} …`);
  try {
    const key = $('#api-key').value.trim() || getSettings().apiKey;
    if (!key) throw new Error('Bitte zuerst einen API-Key eingeben.');
    const api = createApiClient({ apiKey: key });
    const text = await api.createMessage({
      model: select.value,
      user: 'Antworte mit dem Wort OK.',
      maxTokens: 10,
    });
    setSettingsMessage(`${label}: Verbindung OK (${select.value}). Antwort: ${text.trim() || '–'}`);
  } catch (err) {
    setSettingsMessage(err.message, true);
  } finally {
    btn.disabled = false;
  }
}
$('#test-planner').addEventListener('click', (e) => testRole('planner', e.currentTarget));
$('#test-tester').addEventListener('click', (e) => testRole('tester', e.currentTarget));

// ---------- Neuer Test ----------
const messageEl = $('#message');
const countEl = $('#char-count');
messageEl.addEventListener('input', () => {
  countEl.textContent = `${messageEl.value.length} / ${MAX_MESSAGE_LENGTH}`;
});

$('#run-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const errEl = $('#run-error');
  errEl.classList.add('hidden');
  try {
    startRun({
      message: messageEl.value,
      apiMode: currentSwitch(modeSwitch, 'mode'),
      candidateCount: $('#candidate-count').value.trim(),
    });
    messageEl.value = '';
    countEl.textContent = `0 / ${MAX_MESSAGE_LENGTH}`;
    refreshActive();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  }
});

// ---------- Karten ----------
function runCard(run) {
  const total = run.progress?.total || 0;
  const done = run.progress?.done || 0;
  const pct = total ? Math.round((done / total) * 100) : 0;
  const title = run.asset_typ ? esc(run.asset_typ) : 'Wird geplant …';
  const candidates = run.kandidaten?.length ? `${run.kandidaten.length} Kandidaten` : '';
  const source = run.kandidaten_quelle === 'generiert' ? ' (generiert)' : '';
  const models = run.plannerModel ? ` · Planer: ${esc(run.plannerModel)} · Tester: ${esc(run.testerModel)}` : '';

  let progress = '';
  if (ACTIVE.has(run.status) && total) {
    const batchNote = run.apiMode === 'batch' && run.batchCounts
      ? ` · Batch: ${run.batchCounts.succeeded ?? 0} fertig, ${run.batchCounts.processing ?? 0} in Arbeit`
      : run.apiMode === 'batch' && run.batch
        ? ' · Batch eingereicht, wartet auf Ergebnis'
        : '';
    progress = `<div class="bar"><i style="width:${pct}%"></i></div><div class="run-meta">${done} / ${total} Agenten${batchNote}</div>`;
  }
  const actions = run.status === 'completed'
    ? `<div class="run-actions"><button type="button" data-report="${esc(run.id)}">Report öffnen</button> <button type="button" data-delete="${esc(run.id)}">Löschen</button></div>`
    : '';
  const error = run.status === 'failed' ? `<div class="run-error">${esc(run.error)}</div>` : '';

  return `<article class="run">
    <div class="run-head">
      <div>
        <div class="run-title">${title}</div>
        <div class="run-meta">${fmtDate(run.createdAt)}${candidates ? ` · ${candidates}${source}` : ''}${models}</div>
      </div>
      <div class="badges">
        <span class="badge mode">${esc(MODE_LABEL[run.apiMode] || run.apiMode)}</span>
        <span class="badge ${esc(run.status)}">${esc(STATUS_LABEL[run.status] || run.status)}</span>
      </div>
    </div>
    <div class="run-msg">${esc(run.message)}</div>
    ${progress}${error}${actions}
  </article>`;
}

// Klicks auf "Report öffnen" und "Löschen" in einer Liste.
function bindCardActions(container) {
  container.querySelectorAll('[data-report]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const run = listRuns({}).runs.find((r) => r.id === btn.dataset.report);
      if (!run) return;
      const html = await buildReportHtml(run);
      const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
      window.open(url, '_blank', 'noopener');
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    });
  });
  container.querySelectorAll('[data-delete]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!confirm('Diesen Test aus dem Archiv löschen?')) return;
      deleteRun(btn.dataset.delete);
      refreshArchive();
      refreshActive();
    });
  });
}

// ---------- Laufende Tests ----------
let pollTimer = null;

function refreshActive() {
  const active = listRuns({}).runs.filter((r) => ACTIVE.has(r.status));
  $('#active-runs').innerHTML = active.map(runCard).join('');
  bindCardActions($('#active-runs'));
  $('#active-empty').classList.toggle('hidden', active.length > 0);
  if (active.length && !pollTimer) {
    pollTimer = setInterval(refreshActive, POLL_MS);
  } else if (!active.length && pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

// ---------- Archiv ----------
const typeSel = $('#filter-type');
const modeFilter = $('#filter-mode');
const statusFilter = $('#filter-status');
let typesLoaded = false;

function refreshArchive() {
  const { runs, types } = listRuns({
    type: typeSel.value || undefined,
    mode: modeFilter.value || undefined,
    status: statusFilter.value || undefined,
  });
  // Die Typliste bleibt stabil, damit die Auswahl nicht beim Filtern verschwindet.
  if (!typesLoaded || types.length) {
    const selected = typeSel.value;
    typeSel.innerHTML = '<option value="">Alle</option>' + types.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('');
    typeSel.value = types.includes(selected) ? selected : '';
    typesLoaded = true;
  }
  $('#archive-list').innerHTML = runs.map(runCard).join('');
  bindCardActions($('#archive-list'));
  $('#archive-empty').classList.toggle('hidden', runs.length > 0);
  $('#archive-count').textContent = `${runs.length} Test${runs.length === 1 ? '' : 's'}`;
}

[typeSel, modeFilter, statusFilter].forEach((el) => el.addEventListener('change', refreshArchive));
$('#filter-reset').addEventListener('click', () => {
  typeSel.value = '';
  modeFilter.value = '';
  statusFilter.value = '';
  refreshArchive();
});

// Andere Tabs oder Fenster ändern den Speicher; die Ansichten aktualisieren sich dann mit.
globalThis.addEventListener(CHANGE_EVENT, () => {
  refreshActive();
  if (!$('#view-archive').classList.contains('hidden')) refreshArchive();
});

// Läufe, die beim letzten Laden noch liefen, werden hier fortgesetzt.
resumeInterrupted();
refreshActive();
