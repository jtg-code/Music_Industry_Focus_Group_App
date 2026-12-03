'use strict';

(function () {
  const MAX_LENGTH = 5000;
  const POLL_MS = 2000;
  const ACTIVE = new Set(['planning', 'running']);
  const STATUS_LABEL = {
    planning: 'Planung läuft',
    running: 'Bewertung läuft',
    completed: 'Abgeschlossen',
    failed: 'Fehlgeschlagen',
  };
  const MODE_LABEL = { instant: 'Instant', batch: 'Batch' };

  const $ = (sel) => document.querySelector(sel);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const fmtDate = (iso) => new Date(iso).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' });

  async function api(path, options = {}) {
    const res = await fetch(path, {
      ...options,
      headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Anfrage fehlgeschlagen (HTTP ${res.status}).`);
    return data;
  }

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
  // Ein Schalter ist eine Gruppe aus Buttons; der aktive hat aria-checked="true".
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
  const HINTS = {
    instant: 'Instant: Ergebnisse kommen direkt, ca. 1–2 Minuten. Standardpreis.',
    batch: 'Batch: Die 20 Bewertungen laufen asynchron über die Batch-API. Das ist rund 50 % günstiger, dauert aber meist bis zu einer Stunde. Planung läuft weiterhin sofort.',
  };
  bindSwitch(modeSwitch, 'mode', (mode) => (modeHint.textContent = HINTS[mode]));
  modeHint.textContent = HINTS.instant;

  // ---------- Einstellungen ----------
  const plannerSel = $('#planner-model');
  const testerSel = $('#tester-model');
  const candidatesSetting = $('#default-candidates');
  const defaultModeSwitch = $('#view-settings .switch');

  async function loadSettings() {
    const data = await api('/api/settings');
    const options = data.models.map((m) => `<option value="${esc(m.id)}">${esc(m.label)}</option>`).join('');
    plannerSel.innerHTML = options;
    testerSel.innerHTML = options;
    plannerSel.value = data.plannerModel;
    testerSel.value = data.testerModel;
    candidatesSetting.min = data.limits.min;
    candidatesSetting.max = data.limits.max;
    candidatesSetting.value = data.defaultCandidateCount;
    setSwitch(defaultModeSwitch, data.defaultApiMode, 'defaultMode');
    // Der Standard-Modus wird auch im Testformular vorausgewählt, solange der Nutzer dort nichts geändert hat.
    setSwitch(modeSwitch, data.defaultApiMode, 'mode');
    modeHint.textContent = HINTS[data.defaultApiMode];
    $('#key-status').textContent = data.hasKey
      ? `Ein Key ist gespeichert (${data.keyPreview}). Leer lassen, um ihn zu behalten.`
      : 'Noch kein Key hinterlegt.';
  }

  bindSwitch(defaultModeSwitch, 'defaultMode');

  function setSettingsMessage(text, bad = false) {
    const el = $('#settings-message');
    el.textContent = text;
    el.classList.toggle('bad', bad);
    el.classList.remove('hidden');
  }

  $('#settings-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const key = $('#api-key').value.trim();
    const body = {
      plannerModel: plannerSel.value,
      testerModel: testerSel.value,
      defaultCandidateCount: Number(candidatesSetting.value),
      defaultApiMode: currentSwitch(defaultModeSwitch, 'defaultMode'),
    };
    if (key) body.apiKey = key;
    try {
      await api('/api/settings', { method: 'PUT', body: JSON.stringify(body) });
      $('#api-key').value = '';
      await loadSettings();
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
      const key = $('#api-key').value.trim();
      const data = await api('/api/settings/test', {
        method: 'POST',
        body: JSON.stringify({ apiKey: key || undefined, model: select.value, role }),
      });
      setSettingsMessage(`${label}: Verbindung OK (${data.model}).`);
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
    countEl.textContent = `${messageEl.value.length} / ${MAX_LENGTH}`;
  });

  $('#run-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const text = messageEl.value.trim();
    const errEl = $('#run-error');
    errEl.classList.add('hidden');
    if (!text) return;

    const payload = { message: text, apiMode: currentSwitch(modeSwitch, 'mode') };
    const countRaw = $('#candidate-count').value.trim();
    if (countRaw) payload.candidateCount = Number(countRaw);

    const btn = $('#run-submit');
    btn.disabled = true;
    try {
      await api('/api/runs', { method: 'POST', body: JSON.stringify(payload) });
      messageEl.value = '';
      countEl.textContent = `0 / ${MAX_LENGTH}`;
      await refreshActive();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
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
    const models = run.plannerModel
      ? ` · Planer: ${esc(run.plannerModel)} · Tester: ${esc(run.testerModel)}`
      : '';

    let progress = '';
    if (ACTIVE.has(run.status) && total) {
      const batchNote = run.apiMode === 'batch' && run.batchCounts
        ? ` · Batch: ${run.batchCounts.succeeded ?? 0} fertig, ${run.batchCounts.processing ?? 0} in Arbeit`
        : run.apiMode === 'batch' && run.batch
          ? ' · Batch eingereicht, wartet auf Ergebnis'
          : '';
      progress = `<div class="bar"><i style="width:${pct}%"></i></div><div class="run-meta">${done} / ${total} Agenten${batchNote}</div>`;
    }
    const actions = run.status === 'completed' && run.reportUrl
      ? `<div class="run-actions"><a class="button" href="${esc(run.reportUrl)}" target="_blank" rel="noopener">Report öffnen</a></div>`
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

  // ---------- Laufende Tests (Polling) ----------
  let pollTimer = null;

  async function refreshActive() {
    const { runs } = await api('/api/runs');
    const active = runs.filter((r) => ACTIVE.has(r.status));
    $('#active-runs').innerHTML = active.map(runCard).join('');
    $('#active-empty').classList.toggle('hidden', active.length > 0);
    if (active.length && !pollTimer) {
      pollTimer = setInterval(() => refreshActive().catch(() => {}), POLL_MS);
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

  function archiveQuery() {
    const params = new URLSearchParams();
    if (typeSel.value) params.set('type', typeSel.value);
    if (modeFilter.value) params.set('mode', modeFilter.value);
    if (statusFilter.value) params.set('status', statusFilter.value);
    const qs = params.toString();
    return qs ? `?${qs}` : '';
  }

  function fillTypeOptions(types, selected) {
    typeSel.innerHTML = `<option value="">Alle</option>` + types.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('');
    typeSel.value = types.includes(selected) ? selected : '';
  }

  async function refreshArchive() {
    const data = await api(`/api/runs${archiveQuery()}`);
    // Die Typliste bleibt stabil, damit die Auswahl nicht beim Filtern verschwindet.
    if (!typesLoaded || data.types.length) {
      fillTypeOptions(data.types, typeSel.value);
      typesLoaded = true;
    }
    $('#archive-list').innerHTML = data.runs.map(runCard).join('');
    $('#archive-empty').classList.toggle('hidden', data.runs.length > 0);
    $('#archive-count').textContent = `${data.runs.length} Test${data.runs.length === 1 ? '' : 's'}`;
  }

  [typeSel, modeFilter, statusFilter].forEach((el) => el.addEventListener('change', () => refreshArchive().catch(showArchiveError)));
  $('#filter-reset').addEventListener('click', () => {
    typeSel.value = '';
    modeFilter.value = '';
    statusFilter.value = '';
    refreshArchive().catch(showArchiveError);
  });

  function showArchiveError(err) {
    $('#archive-count').textContent = `Archiv konnte nicht geladen werden: ${err.message}`;
  }

  refreshActive().catch((err) => {
    $('#active-empty').textContent = `Tests konnten nicht geladen werden: ${err.message}`;
    $('#active-empty').classList.remove('hidden');
  });
})();
