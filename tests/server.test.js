'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const dataDir = path.join(os.tmpdir(), `zielgruppentest-${process.pid}-${Date.now()}`);
process.env.DATA_DIR = dataDir;

const { start } = require('../src/server');
const { updateSettings, toPublic } = require('../src/settings');
const runs = require('../src/runs');
const { resolveCandidateCount, resolveApiMode } = require('../src/jobs');
const { plannerMaxTokens, agentMaxTokens } = require('../src/config');

const SECRET = 'sk-ant-api03-geheimer-schluessel-9876';
let server;
let base;

before(async () => {
  server = await start({ port: 0, host: '127.0.0.1', resume: false });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(dataDir, { recursive: true, force: true });
});

test('Der gespeicherte Key wird nie an den Browser ausgeliefert', async () => {
  const put = await fetch(`${base}/api/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ apiKey: SECRET, plannerModel: 'claude-opus-5-5', testerModel: 'claude-haiku-5-5' }),
  });
  assert.equal(put.status, 200);
  assert.ok(!(await put.text()).includes(SECRET));

  const data = await (await fetch(`${base}/api/settings`)).json();
  assert.equal(data.hasKey, true);
  assert.equal(data.keyPreview, '…9876');
  assert.equal(data.plannerModel, 'claude-opus-5-5');
  assert.equal(data.testerModel, 'claude-haiku-5-5');
  assert.ok(!JSON.stringify(data).includes(SECRET));
});

test('Ein Key ohne sk-ant-Format wird abgelehnt', async () => {
  await assert.rejects(updateSettings({ apiKey: 'kein-key' }), /sk-ant/);
});

test('Planer- und Tester-Modell werden getrennt validiert', async () => {
  await assert.rejects(updateSettings({ plannerModel: 'gpt-4' }), /Planer-Modell/);
  await assert.rejects(updateSettings({ testerModel: 'gpt-4' }), /Tester-Modell/);
});

test('Kandidatenzahl außerhalb von 2 bis 10 wird abgelehnt', async () => {
  await assert.rejects(updateSettings({ defaultCandidateCount: 1 }), /ganze Zahl ab 2/);
  await assert.rejects(updateSettings({ defaultCandidateCount: 0 }), /ganze Zahl ab 2/);
  await assert.rejects(updateSettings({ defaultCandidateCount: 2.5 }), /ganze Zahl ab 2/);
});

test('Ein unbekannter API-Modus wird abgelehnt, ein gültiger gespeichert', async () => {
  await assert.rejects(updateSettings({ defaultApiMode: 'turbo' }), /API-Modus/);
  const saved = await updateSettings({ defaultApiMode: 'batch' });
  assert.equal(saved.defaultApiMode, 'batch');
});

test('toPublic gibt nie den vollständigen Key zurück', () => {
  const pub = toPublic({
    apiKey: SECRET,
    plannerModel: 'claude-sonnet-5-5',
    testerModel: 'claude-sonnet-5-5',
    defaultCandidateCount: 5,
    defaultApiMode: 'instant',
  });
  assert.ok(!JSON.stringify(pub).includes(SECRET));
});

test('Token-Limits wachsen mit der Kandidatenzahl, damit große Antworten nicht abgeschnitten werden', () => {
  assert.ok(agentMaxTokens(40) > agentMaxTokens(5));
  assert.ok(plannerMaxTokens(40) > plannerMaxTokens(5));
  assert.equal(agentMaxTokens(10000), 32000, 'nach oben begrenzt');
});

test('Kandidatenzahl und API-Modus pro Test: Eingabe überschreibt, leer nimmt den Standard', () => {
  assert.equal(resolveCandidateCount(undefined, 5), 5);
  assert.equal(resolveCandidateCount('7', 5), 7);
  assert.equal(resolveCandidateCount('50', 5), 50, 'keine Obergrenze');
  assert.throws(() => resolveCandidateCount('1', 5), /ganze Zahl ab 2/);
  assert.equal(resolveApiMode(undefined, 'instant'), 'instant');
  assert.equal(resolveApiMode('batch', 'instant'), 'batch');
  assert.throws(() => resolveApiMode('stream', 'instant'), /API-Modus/);
});

test('Ein Testauftrag ohne gespeicherten Key wird mit klarer Meldung abgelehnt', async () => {
  await fs.rm(path.join(dataDir, 'settings.json'), { force: true });
  const res = await fetch(`${base}/api/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: 'Teste Slogans' }),
  });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /API-Key/);
});

test('Ein leerer Testauftrag wird abgelehnt', async () => {
  const res = await fetch(`${base}/api/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: '   ' }),
  });
  assert.equal(res.status, 400);
});

test('Archiv-Filter nach Typ, API-Modus und Status kombinieren sich', async () => {
  const make = (fields) => runs.createRun({ message: 'm', plannerModel: 'p', testerModel: 't', candidateCount: 3, ...fields });
  const a = await make({ apiMode: 'batch', asset_typ: 'Logo-Konzepte', status: 'planning' });
  const b = await make({ apiMode: 'instant', asset_typ: 'Logo-Konzepte', status: 'planning' });
  await make({ apiMode: 'batch', asset_typ: 'Slogans', status: 'planning' });
  await runs.flush(a.id);
  await runs.flush(b.id);

  const byMode = runs.listRuns({ mode: 'batch' }).runs.map((r) => r.id);
  assert.ok(byMode.includes(a.id) && !byMode.includes(b.id));

  const byType = runs.listRuns({ type: 'Logo-Konzepte' }).runs.map((r) => r.id);
  assert.deepEqual(byType.sort(), [a.id, b.id].sort());

  const both = runs.listRuns({ type: 'Logo-Konzepte', mode: 'batch' }).runs.map((r) => r.id);
  assert.deepEqual(both, [a.id]);
});

test('Archiv-HTTP-Route liefert Filterwerte und lehnt unbekannte Filter ab', async () => {
  const all = await (await fetch(`${base}/api/runs`)).json();
  assert.ok(Array.isArray(all.runs));
  assert.ok(all.types.includes('Logo-Konzepte'));
  assert.deepEqual(all.modes, ['instant', 'batch']);

  const bad = await fetch(`${base}/api/runs?mode=stream`);
  assert.equal(bad.status, 400);
});

test('Unbekannte Test-IDs liefern 404 und Pfad-Traversal wird blockiert', async () => {
  const run = await fetch(`${base}/api/runs/00000000-0000-4000-8000-000000000000`);
  assert.equal(run.status, 404);

  const traversal = await fetch(`${base}/..%2Fpackage.json`);
  assert.equal(traversal.status, 404);
});
