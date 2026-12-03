'use strict';

// Baut eine eigenständige Anwendung (Node Single Executable Application) für das aktuelle System.
// Ausgabe: dist/zielgruppentest-studio/ mit der Programmdatei, public/, config/ und assets/.
// Die Datei startet unter Windows und Linux ohne installiertes Node.

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const BUNDLE = path.join(DIST, 'server.bundle.cjs');
const BLOB = path.join(DIST, 'sea-prep.blob');
const SEA_CONFIG = path.join(DIST, 'sea-config.json');
const isWindows = process.platform === 'win32';
const exeName = isWindows ? 'zielgruppentest-studio.exe' : 'zielgruppentest-studio';
const OUT = path.join(DIST, 'zielgruppentest-studio');
// Festgelegter Marker der Node-SEA-Dokumentation, an dem postject den Blob einsetzt.
const SENTINEL = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

async function bundle() {
  const { build } = require('esbuild');
  await build({
    entryPoints: [path.join(ROOT, 'src', 'server.js')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node24',
    outfile: BUNDLE,
    // Setzt die Pfadlogik in src/config.js auf den Ordner neben der EXE.
    define: { 'process.env.STANDALONE': '"1"' },
  });
}

function makeBlob() {
  fs.writeFileSync(SEA_CONFIG, JSON.stringify({ main: BUNDLE, output: BLOB, disableExperimentalSEAWarning: true }));
  execFileSync(process.execPath, ['--experimental-sea-config', SEA_CONFIG], { stdio: 'inherit' });
}

async function injectBinary() {
  await fsp.mkdir(OUT, { recursive: true });
  const target = path.join(OUT, exeName);
  await fsp.copyFile(process.execPath, target);
  if (!isWindows) await fsp.chmod(target, 0o755);

  const postject = path.join(ROOT, 'node_modules', '.bin', isWindows ? 'postject.cmd' : 'postject');
  const args = [target, 'NODE_SEA_BLOB', BLOB, '--sentinel-fuse', SENTINEL];
  if (process.platform === 'darwin') args.push('--macho-segment-name', 'NODE_SEA');
  execFileSync(postject, args, { stdio: 'inherit', shell: isWindows });
}

async function copyAssets() {
  // Oberfläche, Personas und Report-Vorlage liegen neben der EXE, damit man sie anpassen kann.
  for (const dir of ['public', 'config', 'assets']) {
    await fsp.cp(path.join(ROOT, dir), path.join(OUT, dir), { recursive: true });
  }
  await fsp.writeFile(
    path.join(OUT, 'README.txt'),
    `Zielgruppentest Studio\n\nStart: ${exeName} (öffnet http://127.0.0.1:3000).\nDaten liegen im Ordner data/ neben der Programmdatei.\nDer API-Key bleibt lokal und wird nur an die Anthropic-API gesendet.\n`,
    'utf8',
  );
}

async function main() {
  await fsp.rm(DIST, { recursive: true, force: true });
  await fsp.mkdir(DIST, { recursive: true });
  await bundle();
  makeBlob();
  await injectBinary();
  await copyAssets();
  console.log(`Fertig: ${path.join(OUT, exeName)}`);
}

main().catch((err) => {
  console.error('Build fehlgeschlagen:', err.message);
  process.exit(1);
});
