const { contextBridge, ipcRenderer } = require('electron');

const VALID_EVENTS = [
  'process:stdout', 'process:stderr', 'process:exit',
  'process:error', 'watcher:change',
];

contextBridge.exposeInMainWorld('electron', {
  // Dialog
  openFile:  (opts) => ipcRenderer.invoke('dialog:openFile', opts),
  openDir:   (opts) => ipcRenderer.invoke('dialog:openDir', opts),

  // File System
  readFile:   (p)         => ipcRenderer.invoke('fs:readFile', p),
  readBase64: (p)         => ipcRenderer.invoke('fs:readBase64', p),
  writeFile:  (p, c)      => ipcRenderer.invoke('fs:writeFile', p, c),
  mkdir:      (p)         => ipcRenderer.invoke('fs:mkdir', p),
  readdir:    (p)         => ipcRenderer.invoke('fs:readdir', p),
  exists:     (p)         => ipcRenderer.invoke('fs:exists', p),
  remove:     (p)         => ipcRenderer.invoke('fs:remove', p),

  // Process
  spawnProcess: (opts) => ipcRenderer.invoke('process:spawn', opts),
  killProcess:  (id)   => ipcRenderer.invoke('process:kill', id),

  // Watcher
  startWatcher: (opts) => ipcRenderer.invoke('watcher:start', opts),
  stopWatcher:  (id)   => ipcRenderer.invoke('watcher:stop', id),

  // Path / OS
  pathJoin:     (...a) => ipcRenderer.invoke('path:join', ...a),
  pathDirname:  (p)    => ipcRenderer.invoke('path:dirname', p),
  pathBasename: (p)    => ipcRenderer.invoke('path:basename', p),
  homedir:      ()     => ipcRenderer.invoke('os:homedir'),
  platform:     ()     => ipcRenderer.invoke('os:platform'),

  // Environment / OpenFOAM
  resolveEnv:   (expr)    => ipcRenderer.invoke('env:resolve', expr),
  resolveOFVar: (varName) => ipcRenderer.invoke('env:resolveOF', varName),

  // File operations
  copyFile: (src, dst) => ipcRenderer.invoke('fs:copy', src, dst),

  // IPC Events
  on:  (ch, cb) => { if (VALID_EVENTS.includes(ch)) ipcRenderer.on(ch, cb); },
  off: (ch, cb) => ipcRenderer.removeListener(ch, cb),
});
