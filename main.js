const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const chokidar = require('chokidar');

let mainWindow;
const processes = new Map();
const watchers = new Map();

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
    title: 'FlowForge - OpenFOAM GUI',
    backgroundColor: '#0f0f1a',
  });
  if (app.isPackaged) {
    mainWindow.loadFile(path.join(__dirname, 'dist', 'renderer', 'index.html'));
  } else {
    // Dev: load from the Vite dev server (started by scripts/dev.js).
    // Vite handles bare-specifier resolution (three, chart.js, etc.)
    // which native file:// ES modules cannot do without an importmap.
    mainWindow.loadURL('http://localhost:5173');
  }
  // mainWindow.webContents.openDevTools();
}

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
  for (const [, proc] of processes) { try { proc.kill(); } catch (_) {} }
  for (const [, watcher] of watchers) { try { watcher.close(); } catch (_) {} }
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

// ─── Dialog ───────────────────────────────────────────────────────────────────

ipcMain.handle('dialog:openFile', async (_e, options) =>
  dialog.showOpenDialog(mainWindow, options));

ipcMain.handle('dialog:openDir', async (_e, options) =>
  dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory'],
    ...options,
  }));

// ─── File System ──────────────────────────────────────────────────────────────

ipcMain.handle('fs:readFile', async (_e, filePath) => {
  try {
    return { success: true, content: fs.readFileSync(filePath, 'utf8') };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('fs:readBase64', async (_e, filePath) => {
  try {
    const buf = fs.readFileSync(filePath);
    return { success: true, data: buf.toString('base64'), size: buf.length };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('fs:writeFile', async (_e, filePath, content) => {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, 'utf8');
    return { success: true };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('fs:mkdir', async (_e, dirPath) => {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    return { success: true };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('fs:readdir', async (_e, dirPath) => {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    return {
      success: true,
      entries: entries.map(e => ({ name: e.name, isDir: e.isDirectory() })),
    };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('fs:exists', async (_e, p) => fs.existsSync(p));

ipcMain.handle('fs:remove', async (_e, p) => {
  try {
    fs.rmSync(p, { recursive: true, force: true });
    return { success: true };
  } catch (e) { return { success: false, error: e.message }; }
});

// ─── Process Management ───────────────────────────────────────────────────────

ipcMain.handle('process:spawn', async (_e, { id, cmd, args, cwd }) => {
  try {
    // detached: true puts the child into its own process group so that
    // killProcessGroup() can send a signal to the shell AND all its
    // descendants (solver workers, mpirun children, etc.) in one shot.
    const proc = spawn(cmd, args || [], { cwd: cwd || process.cwd(), shell: true, detached: true });
    processes.set(id, proc);

    proc.stdout.on('data', d =>
      mainWindow.webContents.send('process:stdout', { id, data: d.toString() }));
    proc.stderr.on('data', d =>
      mainWindow.webContents.send('process:stderr', { id, data: d.toString() }));
    proc.on('exit', (code, signal) => {
      processes.delete(id);
      mainWindow.webContents.send('process:exit', { id, code, signal });
    });
    proc.on('error', err =>
      mainWindow.webContents.send('process:error', { id, error: err.message }));

    return { success: true, pid: proc.pid };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('process:kill', async (_e, id) => {
  const proc = processes.get(id);
  if (!proc) return { success: false, error: 'not found' };
  processes.delete(id);
  try {
    // Send SIGTERM to the entire process group (negative PID).
    // This reaches the shell, the solver, and all MPI worker processes.
    process.kill(-proc.pid, 'SIGTERM');
    // Escalate to SIGKILL after 5 s if the group is still alive.
    setTimeout(() => {
      try { process.kill(-proc.pid, 'SIGKILL'); } catch (_) {}
    }, 5000);
    return { success: true };
  } catch (e) {
    // Group may already be gone; fall back to killing just the shell.
    try { proc.kill('SIGKILL'); } catch (_) {}
    return { success: false, error: e.message };
  }
});

// ─── File Watcher ─────────────────────────────────────────────────────────────

ipcMain.handle('watcher:start', async (_e, { id, filePath }) => {
  try {
    if (watchers.has(id)) watchers.get(id).close();
    const w = chokidar.watch(filePath, { persistent: true, usePolling: false });
    w.on('change', () => mainWindow.webContents.send('watcher:change', { id, filePath }));
    watchers.set(id, w);
    return { success: true };
  } catch (e) { return { success: false, error: e.message }; }
});

ipcMain.handle('watcher:stop', async (_e, id) => {
  const w = watchers.get(id);
  if (w) { await w.close(); watchers.delete(id); }
  return { success: true };
});

// ─── Path / OS Utilities ──────────────────────────────────────────────────────

ipcMain.handle('path:join',     async (_e, ...parts) => path.join(...parts));
ipcMain.handle('path:dirname',  async (_e, p) => path.dirname(p));
ipcMain.handle('path:basename', async (_e, p) => path.basename(p));
ipcMain.handle('path:sep',      async () => path.sep);
ipcMain.handle('os:homedir',    async () => os.homedir());
ipcMain.handle('os:platform',   async () => process.platform);

// ─── Environment variable resolution ─────────────────────────────────────────
// Runs `bash -c 'echo $VAR'` so OpenFOAM bashrc env vars are available.
ipcMain.handle('env:resolve', async (_e, expr) => {
  return new Promise((resolve) => {
    const proc = spawn('bash', ['-c', `-c 'source /etc/bashrc 2>/dev/null; source ~/.bashrc 2>/dev/null; echo "${expr}"'`], { shell: false });
    // Fallback: try simpler approach
    const simpleProc = spawn('bash', ['-c', `echo "${expr}"`], {
      env: { ...process.env },
      shell: false,
    });
    let out = '';
    simpleProc.stdout.on('data', d => { out += d.toString(); });
    simpleProc.on('close', () => resolve(out.trim()));
    simpleProc.on('error', () => resolve(expr)); // return as-is on failure
  });
});

// Resolve by sourcing OpenFOAM environment (tries common OF11 locations)
ipcMain.handle('env:resolveOF', async (_e, varName) => {
  // Check process.env first (works if Electron was launched from an OF-sourced shell)
  if (process.env[varName]) return { success: true, value: process.env[varName] };

  // Try to source OpenFOAM and query variable
  const sources = [
    '/opt/openfoam11/etc/bashrc',
    '/opt/openfoam10/etc/bashrc',
    '/opt/openfoam9/etc/bashrc',
    '/usr/lib/openfoam/openfoam2312/etc/bashrc',
    '/usr/lib/openfoam/openfoam2306/etc/bashrc',
  ];

  for (const src of sources) {
    if (!fs.existsSync(src)) continue;
    const value = await new Promise((res) => {
      const p = spawn('bash', ['-c', `source "${src}" && echo "\$${varName}"`], { shell: false });
      let out = '';
      p.stdout.on('data', d => { out += d; });
      p.on('close', () => res(out.trim()));
      p.on('error', () => res(''));
    });
    if (value) return { success: true, value, sourcedFrom: src };
  }
  return { success: false, error: `環境変数 $${varName} が見つかりません` };
});

// ─── File copy ────────────────────────────────────────────────────────────────
ipcMain.handle('fs:copy', async (_e, src, dst) => {
  try {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    return { success: true };
  } catch (e) { return { success: false, error: e.message }; }
});
