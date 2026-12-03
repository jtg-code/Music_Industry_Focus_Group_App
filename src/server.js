'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { PUBLIC_DIR, MODELS, API_MODES } = require('./config');
const { HttpError } = require('./errors');
const settings = require('./settings');
const anthropic = require('./anthropic');
const runs = require('./runs');
const jobs = require('./jobs');

const MAX_BODY_BYTES = 64 * 1024;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Anfrage ist zu groß.');
    chunks.push(chunk);
  }
  if (!size) return {};
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Ungültiges JSON.');
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

async function serveStatic(res, pathname) {
  let relative;
  try {
    relative = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
  } catch {
    throw new HttpError(400, 'Ungültiger Pfad.');
  }
  const file = path.resolve(PUBLIC_DIR, relative);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) throw new HttpError(404, 'Nicht gefunden.');

  let data;
  try {
    data = await fs.readFile(file);
  } catch {
    throw new HttpError(404, 'Nicht gefunden.');
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
  res.end(data);
}

async function handleSettingsTest(req, res) {
  const body = await readJsonBody(req);
  const saved = await settings.readSettings();
  const apiKey = typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : saved.apiKey;
  if (!apiKey) throw new HttpError(400, 'Kein API-Key vorhanden.');

  // Geprüft wird die Rolle, die im Formular gewählt ist; ohne Angabe das gespeicherte Modell.
  const role = body.role === 'tester' ? 'tester' : 'planner';
  const model = settings.isValidModel(body.model) ? body.model : saved[`${role}Model`];

  const antwort = await anthropic.createMessage({
    apiKey,
    model,
    user: 'Antworte nur mit dem Wort OK.',
    maxTokens: 256,
  });
  return sendJson(res, 200, { ok: true, role, model, antwort: antwort.trim() });
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const { pathname, searchParams } = url;
  const isGet = req.method === 'GET';

  if (isGet && pathname === '/api/settings') {
    return sendJson(res, 200, settings.toPublic(await settings.readSettings()));
  }

  if (req.method === 'PUT' && pathname === '/api/settings') {
    const body = await readJsonBody(req);
    const updated = await settings.updateSettings(body);
    return sendJson(res, 200, settings.toPublic(updated));
  }

  if (req.method === 'POST' && pathname === '/api/settings/test') {
    return handleSettingsTest(req, res);
  }

  if (isGet && pathname === '/api/models') {
    return sendJson(res, 200, { models: MODELS, apiModes: API_MODES });
  }

  // Archiv: alle Läufe, optional gefiltert nach type, mode und status.
  if (isGet && pathname === '/api/runs') {
    const filter = runs.validateFilter({
      type: searchParams.get('type') || '',
      mode: searchParams.get('mode') || '',
      status: searchParams.get('status') || '',
    });
    return sendJson(res, 200, runs.listRuns(filter));
  }

  if (req.method === 'POST' && pathname === '/api/runs') {
    const body = await readJsonBody(req);
    const run = await jobs.startRun(body);
    return sendJson(res, 202, run);
  }

  const runMatch = pathname.match(/^\/api\/runs\/([^/]+)$/);
  if (isGet && runMatch) {
    return sendJson(res, 200, await runs.getRun(decodeURIComponent(runMatch[1])));
  }

  const reportMatch = pathname.match(/^\/reports\/([^/]+)\/?$/);
  if (isGet && reportMatch) {
    const html = await runs.readReport(decodeURIComponent(reportMatch[1]));
    res.writeHead(200, { 'content-type': MIME['.html'] });
    return res.end(html);
  }

  if (isGet && !pathname.startsWith('/api/')) {
    return serveStatic(res, pathname);
  }

  throw new HttpError(404, 'Nicht gefunden.');
}

function createServer() {
  return http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (res.headersSent) return res.end();
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) console.error(err);
      sendJson(res, status, { error: status === 500 ? 'Interner Serverfehler.' : err.message });
    });
  });
}

async function start({ port = Number(process.env.PORT ?? 3000), host = '127.0.0.1', resume = true } = {}) {
  const active = await runs.initRuns();
  if (resume) await jobs.resumeInterrupted(active);
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return server;
}

// Öffnet die Oberfläche im Standard-Browser, damit ein Doppelklick auf die EXE reicht.
function openBrowser(url) {
  const { spawn } = require('node:child_process');
  const command = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]]
      : ['xdg-open', [url]];
  spawn(command[0], command[1], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

if (require.main === module) {
  start()
    .then((server) => {
      const { port } = server.address();
      const url = `http://127.0.0.1:${port}`;
      console.log(`Zielgruppentest Studio läuft auf ${url}`);
      if (process.env.STANDALONE) openBrowser(url);
    })
    .catch((err) => {
      console.error('Start fehlgeschlagen:', err.message);
      process.exit(1);
    });
}

module.exports = { createServer, start };
