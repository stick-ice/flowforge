/**
 * dev.js — Start Vite dev server then launch Electron.
 *
 * Vite handles all module resolution (three, chart.js, etc.) so
 * native-ES-module / importmap limitations don't apply.
 */

const { spawn }  = require('child_process');
const http       = require('http');
const path       = require('path');

const VITE_PORT  = 5173;
const ROOT       = path.resolve(__dirname, '..');
const IS_WIN     = process.platform === 'win32';

// ── 1. Start Vite dev server ───────────────────────────────────────────────
const vite = spawn('npx', ['vite'], {
  cwd:   ROOT,
  stdio: 'inherit',
  shell: IS_WIN,
});

vite.on('error', err => { console.error('[dev] Vite起動エラー:', err); process.exit(1); });

// ── 2. Poll until Vite is ready, then launch Electron ─────────────────────
function waitForVite(retriesLeft) {
  if (retriesLeft <= 0) {
    console.error('[dev] Viteサーバーが起動しませんでした');
    vite.kill();
    process.exit(1);
  }

  const req = http.get(`http://localhost:${VITE_PORT}`, res => {
    if (res.statusCode < 500) launchElectron();
    else setTimeout(() => waitForVite(retriesLeft - 1), 400);
  });
  req.on('error', () => setTimeout(() => waitForVite(retriesLeft - 1), 400));
  req.end();
}

function launchElectron() {
  // require('electron') returns the path to the electron binary
  const electronBin = require('electron');

  const electron = spawn(electronBin, [ROOT], {
    stdio: 'inherit',
    env: { ...process.env, VITE_DEV: '1' },
  });

  electron.on('error', err => { console.error('[dev] Electron起動エラー:', err); });
  electron.on('close', () => {
    vite.kill('SIGTERM');
    process.exit(0);
  });
}

// Give Vite 200 ms to start its process, then begin polling
setTimeout(() => waitForVite(40), 200);
