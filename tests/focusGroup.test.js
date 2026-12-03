'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { HttpError } = require('../src/errors');
const {
  runFocusGroup,
  extractJson,
  validatePlan,
  validateAgentResult,
  renderReport,
  loadAgentConfig,
  batchRequestFor,
  outcomeOf,
} = require('../src/focusGroup');

const N = 3;
const PLAN = {
  asset_typ: 'Marketing-Slogans',
  produkt_kontext: 'Cloud-DAW',
  kandidaten: ['Slogan A', 'Slogan B', 'Slogan C'],
  kandidaten_quelle: 'nutzer',
};

function agentJson(favorit = 2) {
  return JSON.stringify({
    favorit,
    vorschlag: 'Eigener Vorschlag',
    bewertungen: [1, 2, 3].map((k) => ({ kandidat: k, punkte: 4 + k, begruendung: `Begründung ${k}` })),
  });
}

// Liefert einen Planer-Mock und einen Tester-Mock, die beide Modelle und Aufrufe zählen.
function fakeClient() {
  const calls = { planner: [], tester: [] };
  return {
    calls,
    createMessage: async ({ model, system, maxTokens }) => {
      if (maxTokens === 4000) {
        calls.planner.push(model);
        return '```json\n' + JSON.stringify({ ...PLAN, kandidaten_quelle: 'nutzer' }) + '\n```';
      }
      calls.tester.push({ model, system });
      return agentJson();
    },
  };
}

test('extractJson findet JSON auch in Fließtext oder Codeblöcken', () => {
  const text = 'Hier:\n```json\n{"a": 1, "b": "x}y"}\n```\nDanke.';
  assert.deepEqual(extractJson(text), { a: 1, b: 'x}y' });
});

test('validateAgentResult lehnt unvollständige oder unplausible Bewertungen ab', () => {
  const ok = JSON.parse(agentJson(2));
  assert.equal(validateAgentResult(ok, N).bewertungen.length, N);

  const missing = { ...ok, bewertungen: ok.bewertungen.slice(0, 2) };
  assert.throws(() => validateAgentResult(missing, N), /fehlen Bewertungen/);

  const outOfRange = { ...ok, bewertungen: [{ ...ok.bewertungen[0], punkte: 11 }, ...ok.bewertungen.slice(1)] };
  assert.throws(() => validateAgentResult(outOfRange, N), /zwischen 1 und 10/);

  assert.throws(() => validateAgentResult({ ...ok, favorit: 4 }, N), /favorit/);
});

test('validatePlan verlangt genau die gewünschte Kandidatenzahl', () => {
  const base = { asset_typ: 'Slogans', produkt_kontext: 'DAW', kandidaten_quelle: 'generiert' };
  assert.throws(() => validatePlan({ ...base, kandidaten: ['a', 'b'] }, 3), /genau 3 Kandidaten/);
  assert.equal(validatePlan({ ...base, kandidaten: ['a', 'b', 'c'] }, 3).kandidaten.length, 3);
});

test('renderReport verhindert, dass Nutzertext das Script-Tag schließt', () => {
  const template = '<script>const DATA = __FOCUS_GROUP_DATA__;</script>';
  const html = renderReport({ kandidaten: ['</script><img src=x onerror=alert(1)>'] }, template);
  assert.equal(html.split('</script>').length, 2);
});

test('batchRequestFor nutzt die Agenten-ID als custom_id und das Tester-Modell', async () => {
  const config = await loadAgentConfig();
  const plan = { ...PLAN, candidateCount: N };
  const req = batchRequestFor(config, config.agenten[0], plan, 'claude-haiku-5-5');
  assert.equal(req.custom_id, config.agenten[0].id);
  assert.equal(req.params.model, 'claude-haiku-5-5');
  assert.match(req.params.messages[0].content, /Slogan C/);
});

test('outcomeOf wertet erfolgreiche, fehlerhafte und abgelaufene Batch-Zeilen aus', () => {
  const good = { custom_id: 'x', result: { type: 'succeeded', message: { content: [{ type: 'text', text: agentJson() }] } } };
  assert.equal(outcomeOf(good, N).ok, true);

  const errored = { custom_id: 'x', result: { type: 'errored', error: { error: { message: 'überlastet' } } } };
  assert.match(outcomeOf(errored, N).reason, /errored: überlastet/);

  assert.match(outcomeOf({ custom_id: 'x', result: { type: 'expired' } }, N).reason, /expired/);
  assert.match(outcomeOf(undefined, N).reason, /kein Ergebnis/);
});

test('Instant-Modus: Planer nutzt plannerModel, alle 20 Tester nutzen testerModel', async () => {
  const client = fakeClient();
  const { bewertungen, html, total } = await runFocusGroup({
    apiKey: 'k',
    plannerModel: 'claude-opus-5-5',
    testerModel: 'claude-haiku-5-5',
    apiMode: 'instant',
    candidateCount: N,
    message: 'Teste Slogans',
    api: { createMessage: client.createMessage, sleep: async () => {} },
  });
  assert.equal(total, 20);
  assert.deepEqual(client.calls.planner, ['claude-opus-5-5']);
  assert.equal(client.calls.tester.length, 20);
  assert.ok(client.calls.tester.every((c) => c.model === 'claude-haiku-5-5'));
  assert.equal(Object.keys(bewertungen.agenten).length, 20);
  assert.ok(html.includes('"Slogan C"'));
});

test('Batch-Modus: nur Planer ist synchron, Tester gehen als ein Batch raus und werden ausgewertet', async () => {
  const client = fakeClient();
  const config = await loadAgentConfig();
  let submitted = null;
  const hooks = { onBatchSubmitted: [], onBatchFinished: [] };
  const api = {
    createMessage: client.createMessage,
    sleep: async () => {},
    pollMs: 0,
    createBatch: async (_key, requests) => {
      submitted = requests;
      return { id: 'msgbatch_test' };
    },
    retrieveBatch: async () => ({ id: 'msgbatch_test', processing_status: 'ended', request_counts: {} }),
    fetchBatchResults: async () =>
      submitted.map((r) => ({
        custom_id: r.custom_id,
        result: { type: 'succeeded', message: { content: [{ type: 'text', text: agentJson() }] } },
      })),
  };

  const result = await runFocusGroup({
    apiKey: 'k',
    plannerModel: 'claude-sonnet-5-5',
    testerModel: 'claude-haiku-5-5',
    apiMode: 'batch',
    candidateCount: N,
    message: 'Teste Slogans',
    api,
    hooks: {
      onBatchSubmitted: (b) => hooks.onBatchSubmitted.push(b),
      onBatchFinished: (id) => hooks.onBatchFinished.push(id),
    },
  });

  assert.equal(client.calls.tester.length, 0, 'im Batch-Modus darf kein Tester synchron laufen');
  assert.equal(submitted.length, config.agenten.length, 'alle 20 Agenten im Batch');
  assert.ok(submitted.every((r) => r.params.model === 'claude-haiku-5-5'));
  assert.equal(hooks.onBatchSubmitted.length, 1);
  assert.deepEqual(hooks.onBatchFinished, ['msgbatch_test']);
  assert.equal(Object.keys(result.bewertungen.agenten).length, 20);
});

test('Batch-Modus: fehlgeschlagene Agenten werden in einer zweiten Runde erneut eingereicht', async () => {
  const client = fakeClient();
  const submittedRounds = [];
  let round = 0;
  const api = {
    createMessage: client.createMessage,
    sleep: async () => {},
    pollMs: 0,
    createBatch: async (_key, requests) => {
      round += 1;
      submittedRounds.push(requests.map((r) => r.custom_id));
      return { id: `msgbatch_${round}` };
    },
    retrieveBatch: async () => ({ processing_status: 'ended', request_counts: {} }),
    fetchBatchResults: async (_key, batchId) => {
      const sent = submittedRounds[Number(batchId.split('_')[1]) - 1];
      // In Runde 1 schlägt der erste Agent fehl, alle anderen klappen.
      return sent.map((id, i) =>
        batchId === 'msgbatch_1' && i === 0
          ? { custom_id: id, result: { type: 'errored', error: { error: { message: 'Server' } } } }
          : { custom_id: id, result: { type: 'succeeded', message: { content: [{ type: 'text', text: agentJson() }] } } },
      );
    },
  };

  const result = await runFocusGroup({
    apiKey: 'k',
    plannerModel: 'claude-sonnet-5-5',
    testerModel: 'claude-sonnet-5-5',
    apiMode: 'batch',
    candidateCount: N,
    message: 'x',
    api,
  });

  assert.equal(submittedRounds.length, 2);
  assert.equal(submittedRounds[1].length, 1, 'nur der fehlgeschlagene Agent wird erneut eingereicht');
  assert.equal(Object.keys(result.bewertungen.agenten).length, 20);
});

test('Batch-Modus: bleibt ein Agent nach allen Runden fehlerhaft, bricht der Lauf mit Grund ab', async () => {
  const client = fakeClient();
  const api = {
    createMessage: client.createMessage,
    sleep: async () => {},
    pollMs: 0,
    createBatch: async () => ({ id: 'msgbatch_x' }),
    retrieveBatch: async () => ({ processing_status: 'ended', request_counts: {} }),
    fetchBatchResults: async () => [],
  };
  await assert.rejects(
    runFocusGroup({
      apiKey: 'k',
      plannerModel: 'claude-sonnet-5-5',
      testerModel: 'claude-sonnet-5-5',
      apiMode: 'batch',
      candidateCount: N,
      message: 'x',
      api,
    }),
    /Batch-Bewertung unvollständig/,
  );
});

test('Ein bereits eingereichter Batch wird nach Neustart nur abgeholt, nicht neu angelegt', async () => {
  const client = fakeClient();
  const config = await loadAgentConfig();
  let created = 0;
  const api = {
    createMessage: client.createMessage,
    sleep: async () => {},
    pollMs: 0,
    createBatch: async () => {
      created += 1;
      return { id: 'msgbatch_new' };
    },
    retrieveBatch: async (_key, id) => {
      assert.equal(id, 'msgbatch_alt');
      return { processing_status: 'ended', request_counts: {} };
    },
    fetchBatchResults: async () =>
      config.agenten.map((agent) => ({
        custom_id: agent.id,
        result: { type: 'succeeded', message: { content: [{ type: 'text', text: agentJson() }] } },
      })),
  };

  await runFocusGroup({
    apiKey: 'k',
    plannerModel: 'claude-sonnet-5-5',
    testerModel: 'claude-sonnet-5-5',
    apiMode: 'batch',
    candidateCount: N,
    message: 'x',
    savedPlan: { ...PLAN, kandidaten: PLAN.kandidaten },
    resumeBatch: { id: 'msgbatch_alt', round: 1 },
    api,
  });
  assert.equal(created, 0);
  assert.equal(client.calls.planner.length, 0, 'gespeicherter Plan wird nicht neu geplant');
});

test('Instant-Modus setzt nach Neustart nur fehlende Agenten fort', async () => {
  const client = fakeClient();
  const config = await loadAgentConfig();
  const saved = {};
  const first = config.agenten[0];
  saved[first.id] = JSON.parse(agentJson());
  const result = await runFocusGroup({
    apiKey: 'k',
    plannerModel: 'claude-sonnet-5-5',
    testerModel: 'claude-sonnet-5-5',
    apiMode: 'instant',
    candidateCount: N,
    message: 'x',
    savedPlan: PLAN,
    savedDone: saved,
    api: { createMessage: client.createMessage, sleep: async () => {} },
  });
  assert.equal(client.calls.tester.length, 19);
  assert.equal(Object.keys(result.bewertungen.agenten).length, 20);
});

test('Ein API-Fehler bricht den Lauf sofort ab, ohne Wiederholung', async () => {
  let calls = 0;
  const createMessage = async () => {
    calls += 1;
    throw new HttpError(401, 'invalid x-api-key');
  };
  await assert.rejects(
    runFocusGroup({ apiKey: 'x', plannerModel: 'm', testerModel: 'm', candidateCount: N, message: 't', api: { createMessage } }),
    (err) => err instanceof HttpError && err.status === 401,
  );
  assert.equal(calls, 1);
});
