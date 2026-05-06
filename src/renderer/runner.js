/**
 * runner.js — OpenFOAM simulation execution, residual monitoring, ParaView launch
 */

import { Chart, registerables } from 'chart.js';
Chart.register(...registerables);

import { setStatus, applySettingsToUI } from './app.js';
import { filePicker } from './file-picker.js';
import { regenBCFilesAfterSnappy, fixBlockMeshBoundary } from '../openfoam/generators.js';
import { readCaseSettings } from '../openfoam/case-reader.js';

// "Time = 1.5"  (line-start required so we don't match mid-line occurrences)
const TIME_LINE_RE  = /^Time = ([\d.e+\-]+)/mg;
// "Solving for Ux, Initial residual = 1.23e-04, ..."
const RESIDUAL_LINE_RE = /Solving for (\w+),\s*Initial residual\s*=\s*([\d.e+\-]+)/g;

const COLORS = [
  '#4fc3f7', '#81c784', '#ff8a65', '#ba68c8',
  '#ffd54f', '#4dd0e1', '#f06292', '#90caf9',
  '#a1c4fd', '#fd9853', '#b8f0a2', '#f5a3c7',
];

export class Runner {
  constructor(state) {
    this.state     = state;
    this.chart     = null;
    this.residuals = {};   // { fieldName: [{x, y}] }
    this.runningId = null;
    this.startTime = null;
    this._running        = false;  // true while solver (or pre-cmds) are active
    this._activeId       = null;   // ID of whichever process is running right now
    this._aborted        = false;  // set by _stopSimulation to break the pre-cmd loop
    this._timeStepCount  = 0;
    this._currentSimTime = '—';
    this._rafTimer       = null;   // requestAnimationFrame handle for elapsed timer
    this._lastElapsedSec = -1;     // last second value written to DOM (avoid redundant writes)
    this._logBuffer      = '';

    // Console batching — accumulate lines between rAF frames, flush once per frame
    this._consolePending          = [];  // { text, type }[]
    this._consoleFlushScheduled   = false;

    this._initChart();
    this._bindUI();
    this._listenProcessEvents();
  }

  syncCaseDir() {
    const caseDir = this.state.caseDir;
    if (caseDir) {
      document.getElementById('run-case-dir').value = caseDir;
      document.getElementById('run-solver-name').value = this.state.settings.solver;
      this._refreshTimesteps();
    }
  }

  // ── Chart initialisation ──────────────────────────────────────────────────

  _initChart() {
    const canvas = document.getElementById('residual-chart');
    if (!canvas) return;

    this.chart = new Chart(canvas, {
      type: 'line',
      data: { datasets: [] },
      options: {
        animation: false,
        responsive: true,
        maintainAspectRatio: false,
        parsing: false,          // we supply pre-parsed {x, y} objects
        plugins: {
          legend: {
            display: true,
            labels: { color: '#d0d0e8', font: { size: 11 }, boxWidth: 16 },
          },
          tooltip: {
            callbacks: {
              title: items => `Time = ${items[0]?.parsed?.x ?? items[0]?.label}`,
            },
          },
        },
        scales: {
          x: {
            type: 'linear',
            title: {
              display: true,
              text: 'Time step',
              color: '#8888aa',
              font: { size: 10 },
            },
            ticks: { color: '#8888aa', font: { size: 10 }, maxTicksLimit: 12 },
            grid:  { color: '#2a2a4a' },
          },
          y: {
            type: 'logarithmic',
            title: {
              display: true,
              text: 'Initial residual',
              color: '#8888aa',
              font: { size: 10 },
            },
            ticks: { color: '#8888aa', font: { size: 10 } },
            grid:  { color: '#2a2a4a' },
          },
        },
      },
    });
  }

  _getOrCreateDataset(field) {
    if (!this.chart) return null;
    let ds = this.chart.data.datasets.find(d => d.label === field);
    if (!ds) {
      const colorIdx = this.chart.data.datasets.length % COLORS.length;
      ds = {
        label:           field,
        data:            [],   // [{x: timeVal, y: residual}, ...]
        borderColor:     COLORS[colorIdx],
        backgroundColor: COLORS[colorIdx] + '22',
        borderWidth:     1.5,
        pointRadius:     0,
        tension:         0.1,
      };
      this.chart.data.datasets.push(ds);
    }
    return ds;
  }

  /**
   * Add one residual point.
   * @param {string} field  - variable name (Ux, p, k, omega, …)
   * @param {number} value  - initial residual
   * @param {number} xTime  - numeric OpenFOAM time value (x-axis)
   */
  _addResidual(field, value, xTime) {
    if (!this.chart) return;
    const ds = this._getOrCreateDataset(field);
    if (!ds) return;
    if (!this.residuals[field]) this.residuals[field] = [];
    this.residuals[field].push({ x: xTime, y: value });
    ds.data.push({ x: xTime, y: value });
    // Do NOT call chart.update() here — caller batches and updates once per timestep
  }

  _clearResiduals() {
    this.residuals    = {};
    this._logBuffer   = '';
    this._timeStepCount = 0;
    if (this.chart) {
      this.chart.data.datasets = [];
      this.chart.update();
    }
  }

  // ── UI Binding ────────────────────────────────────────────────────────────

  _bindUI() {
    document.getElementById('btn-select-run-dir')?.addEventListener('click', async () => {
      const result = await filePicker.openDir({ title: 'ケースフォルダを選択', buttonLabel: '選択' });
      if (!result.canceled && result.filePaths.length) {
        const dir = result.filePaths[0];
        document.getElementById('run-case-dir').value = dir;
        this.state.caseDir = dir;
        setStatus(`ケース: ${dir}`);
        this._refreshTimesteps();
      }
    });

    document.getElementById('btn-run')?.addEventListener('click', () => this._runSimulation());
    document.getElementById('btn-stop')?.addEventListener('click', () => this._stopSimulation());
    document.getElementById('btn-clean')?.addEventListener('click', () => this._cleanCase());
    document.getElementById('btn-clear-res')?.addEventListener('click', () => this._clearResiduals());
    document.getElementById('btn-checkmesh')?.addEventListener('click', () => this._runCheckMesh());
    document.getElementById('btn-load-case-settings')?.addEventListener('click', () => this._loadCaseSettings());

    document.getElementById('btn-clear-console')?.addEventListener('click', () => {
      document.getElementById('console-output').innerHTML = '';
    });

    document.getElementById('res-log-scale')?.addEventListener('change', (e) => {
      if (!this.chart) return;
      this.chart.options.scales.y.type = e.target.checked ? 'logarithmic' : 'linear';
      this.chart.update();
    });

    // Results tab
    document.getElementById('btn-launch-pv')?.addEventListener('click', () => this._launchParaView(false));
    document.getElementById('btn-launch-pv-foam')?.addEventListener('click', () => this._launchParaView(true));
    document.getElementById('btn-find-pv')?.addEventListener('click', async () => {
      const r = await filePicker.openFile({
        title: 'ParaView 実行ファイルを選択',
        filters: [{ name: 'All Files', extensions: ['*'] }],
      });
      if (!r.canceled && r.filePaths.length) {
        document.getElementById('paraview-path').value = r.filePaths[0];
      }
    });

    document.getElementById('btn-reconstruct')?.addEventListener('click', () =>
      this._runPost('reconstructPar'));
    document.getElementById('btn-foam-to-vtk')?.addEventListener('click', () =>
      this._runPost('foamToVTK'));
    document.getElementById('btn-create-foam')?.addEventListener('click', () =>
      this._createFoamFile());
    document.getElementById('btn-post-process')?.addEventListener('click', () =>
      this._runPost('postProcess'));
    document.getElementById('btn-refresh-times')?.addEventListener('click', () =>
      this._refreshTimesteps());
  }

  // ── Simulation execution ──────────────────────────────────────────────────

  async _runSimulation() {
    const caseDir = document.getElementById('run-case-dir')?.value;
    const solver  = document.getElementById('run-solver-name')?.value || 'simpleFoam';
    const np      = parseInt(document.getElementById('run-np')?.value) || 1;

    if (!caseDir) { alert('ケースディレクトリを選択してください'); return; }

    this._setRunning(true);
    this._aborted       = false;
    this.startTime      = Date.now();
    this._timeStepCount = 0;
    this._logBuffer     = '';

    // Clear residual chart data for a fresh run
    this._clearResiduals();

    // Clear console if "開始時クリア" is checked
    if (document.getElementById('console-auto-clear')?.checked) {
      document.getElementById('console-output').innerHTML = '';
      this._consolePending = [];
    }

    // Reset display immediately so user sees 0s from the start
    const elEl = document.getElementById('run-elapsed');
    if (elEl) elEl.textContent = '0s';
    const itEl = document.getElementById('run-iter');
    if (itEl) itEl.textContent = '0';
    const stEl2 = document.getElementById('run-sim-time');
    if (stEl2) stEl2.textContent = '—';

    this._startElapsedTimer();

    // Pre-commands: { label, cmd, args }
    const preCmds = [];
    if (document.getElementById('pre-blockmesh')?.checked)
      preCmds.push({ label: 'blockMesh',              cmd: 'blockMesh',    args: [] });
    if (document.getElementById('pre-snappy')?.checked)
      preCmds.push({ label: 'snappyHexMesh -overwrite', cmd: 'snappyHexMesh', args: ['-overwrite'] });
    if (document.getElementById('pre-checkmesh')?.checked)
      preCmds.push({ label: 'checkMesh',               cmd: 'checkMesh',   args: [] });
    if (document.getElementById('pre-decompose')?.checked && np > 1)
      preCmds.push({ label: 'decomposePar',            cmd: 'decomposePar', args: [] });

    try {
      for (const { label, cmd, args } of preCmds) {
        this._appendConsole(`\n▶ ${label}...\n`, 'info');
        const r = await this._execCmd(cmd, args, caseDir, `pre-${cmd}`);
        if (this._aborted) { this._setRunning(false); return; }
        if (!r.success) {
          this._appendConsole(`✗ ${label} が失敗しました\n`, 'err');
          this._setRunning(false);
          return;
        }

        // After blockMesh: fix any "type empty" patches to "type patch"
        // so snappyHexMesh gets a fully 3D background mesh.
        if (cmd === 'blockMesh') {
          try {
            await fixBlockMeshBoundary(caseDir);
          } catch (e) {
            this._appendConsole(`⚠ boundary修正エラー: ${e.message}\n`, 'warn');
          }
        }

        // After snappyHexMesh: inject missing patch BCs into all 0/ field files.
        if (cmd === 'snappyHexMesh') {
          this._appendConsole('\n▶ 境界条件ファイルを更新中...\n', 'info');
          try {
            await regenBCFilesAfterSnappy(caseDir, this.state.settings, this.state.bc, this.state.patches);
            this._appendConsole('✓ 境界条件ファイル更新完了\n', 'info');
          } catch (e) {
            this._appendConsole(`⚠ 境界条件更新エラー: ${e.message}\n`, 'warn');
          }
        }
      }

      if (this._aborted) { this._setRunning(false); return; }

      this._appendConsole(`\n▶ ${solver} 開始 (${np > 1 ? `MPI x${np}` : 'シリアル'})\n`, 'info');

      const solverCmd = np > 1 ? `mpirun -np ${np} ${solver} -parallel` : solver;
      this.runningId = `solver-${Date.now()}`;
      const r = await window.electron.spawnProcess({
        id: this.runningId,
        cmd: solverCmd,
        args: [],
        cwd: caseDir,
      });
      if (!r.success) {
        this._appendConsole(`✗ 起動エラー: ${r.error}\n`, 'err');
        this._setRunning(false);
      }
      // Residuals are parsed from process:stdout events in _listenProcessEvents.
      // No separate log-file watcher needed — avoids double-parsing the same output.

    } catch (err) {
      this._appendConsole(`エラー: ${err.message}\n`, 'err');
      this._setRunning(false);
    }
  }

  _execCmd(cmd, args, cwd, id) {
    return new Promise((resolve) => {
      const procId = id || `${cmd}-${Date.now()}`;
      this._activeId = procId;
      window.electron.spawnProcess({ id: procId, cmd, args, cwd });
      const onExit = (_event, data) => {
        if (data.id === procId) {
          window.electron.off('process:exit', onExit);
          if (this._activeId === procId) this._activeId = null;
          resolve({ success: data.code === 0, code: data.code });
        }
      };
      window.electron.on('process:exit', onExit);
    });
  }

/**
   * Append raw log text to the internal buffer and extract completed
   * OpenFOAM timestep blocks.
   *
   * A "timestep block" is the log between one "Time = X" line and the next.
   * We process only *completed* blocks (i.e. those followed by a newer
   * "Time = " marker), so we never partially parse an in-progress timestep.
   *
   * Each completed block extracts:
   *   - The OpenFOAM simulation time (numeric, used as chart x-value)
   *   - All "Solving for FIELD, Initial residual = VAL" entries
   */
  _parseAndPlotResiduals(newText) {
    this._logBuffer += newText;

    // Collect positions of all "Time = X" lines in the buffer
    TIME_LINE_RE.lastIndex = 0;
    const timeBoundaries = [];
    let m;
    while ((m = TIME_LINE_RE.exec(this._logBuffer)) !== null) {
      timeBoundaries.push({ idx: m.index, time: parseFloat(m[1]) });
    }

    if (timeBoundaries.length === 0) return;

    // Update UI with the latest seen time (even if block is not yet complete)
    const latest = timeBoundaries[timeBoundaries.length - 1];
    this._currentSimTime = latest.time;
    const simTimeEl = document.getElementById('run-sim-time');
    if (simTimeEl) simTimeEl.textContent = String(latest.time);

    // Process only COMPLETED blocks: [0..n-2] are safe (each has a successor)
    let lastProcessedEnd = 0;
    for (let i = 0; i + 1 < timeBoundaries.length; i++) {
      const { idx: start, time: timeVal } = timeBoundaries[i];
      const end = timeBoundaries[i + 1].idx;
      const segment = this._logBuffer.slice(start, end);

      // Extract every "Solving for …" entry in this segment
      RESIDUAL_LINE_RE.lastIndex = 0;
      let anyFound = false;
      while ((m = RESIDUAL_LINE_RE.exec(segment)) !== null) {
        const field = m[1];
        const value = parseFloat(m[2]);
        if (!isNaN(value) && value > 0) {
          this._addResidual(field, value, timeVal);
          anyFound = true;
        }
      }

      if (anyFound) {
        this._timeStepCount++;
        const iterEl = document.getElementById('run-iter');
        if (iterEl) iterEl.textContent = String(this._timeStepCount);
        const stEl = document.getElementById('run-sim-time');
        if (stEl) stEl.textContent = String(timeVal);
        this.chart?.update('none');
      }

      lastProcessedEnd = end;
    }

    // Trim already-processed content to keep the buffer small
    if (lastProcessedEnd > 0) {
      this._logBuffer = this._logBuffer.slice(lastProcessedEnd);
    }

    // Safety cap: if no Time = found for a long time, limit buffer growth
    if (this._logBuffer.length > 200_000) {
      this._logBuffer = this._logBuffer.slice(-100_000);
    }
  }

  async _stopSimulation() {
    this._aborted = true;
    const idToKill = this.runningId || this._activeId;
    if (idToKill) {
      await window.electron.killProcess(idToKill);
      await window.electron.stopWatcher('solver-log');
    }
    this.runningId = null;
    this._activeId = null;
    this._setRunning(false);
    this._appendConsole('\n■ 停止\n', 'warn');
  }

  async _cleanCase() {
    const caseDir = document.getElementById('run-case-dir')?.value;
    if (!caseDir) return;
    if (!confirm('解析結果ディレクトリ (processor*, [0-9]+ 等) を削除しますか?')) return;

    const r = await window.electron.readdir(caseDir);
    if (!r.success) return;

    for (const entry of r.entries) {
      if (/^\d+(\.\d+)?$/.test(entry.name) && entry.name !== '0' && entry.isDir) {
        await window.electron.remove(await window.electron.pathJoin(caseDir, entry.name));
      }
      if (/^processor\d+$/.test(entry.name)) {
        await window.electron.remove(await window.electron.pathJoin(caseDir, entry.name));
      }
    }
    this._appendConsole('✓ ケースをクリーンしました\n', 'info');
    setStatus('クリーン完了');
  }

  // ── Post-processing ───────────────────────────────────────────────────────

  async _runPost(cmd) {
    const caseDir = this.state.caseDir || document.getElementById('run-case-dir')?.value;
    if (!caseDir) { alert('ケースディレクトリを選択してください'); return; }

    this._appendConsole(`\n▶ ${cmd}...\n`, 'info');
    setStatus(`${cmd} を実行中...`);

    const r = await this._execCmd(cmd, [], caseDir, `post-${cmd}-${Date.now()}`);

    if (r.success) {
      this._appendConsole(`✓ ${cmd} 完了\n`, 'info');
      setStatus(`✓ ${cmd} 完了`);
    } else {
      this._appendConsole(`✗ ${cmd} が失敗しました (code=${r.code})\n`, 'err');
      setStatus(`✗ ${cmd} 失敗`);
    }
  }

  async _createFoamFile() {
    const caseDir = this.state.caseDir || document.getElementById('run-case-dir')?.value;
    if (!caseDir) { alert('ケースディレクトリを選択してください'); return; }
    const caseName = caseDir.split('/').pop();
    const foamPath = await window.electron.pathJoin(caseDir, `${caseName}.foam`);
    const r = await window.electron.writeFile(foamPath, '');
    if (r.success) {
      setStatus(`.foam ファイルを作成しました: ${foamPath}`);
    }
  }

  async _launchParaView(useFoamFile) {
    const caseDir = this.state.caseDir || document.getElementById('run-case-dir')?.value;
    if (!caseDir) { alert('ケースディレクトリを選択してください'); return; }

    let pvPath = document.getElementById('paraview-path')?.value || 'paraview';

    let args = [];
    if (useFoamFile) {
      // Find or create .foam file
      const dirList = await window.electron.readdir(caseDir);
      let foamFile = null;
      if (dirList.success) {
        const f = dirList.entries.find(e => e.name.endsWith('.foam'));
        if (f) foamFile = await window.electron.pathJoin(caseDir, f.name);
      }
      if (!foamFile) {
        const caseName = caseDir.split('/').pop();
        foamFile = await window.electron.pathJoin(caseDir, `${caseName}.foam`);
        await window.electron.writeFile(foamFile, '');
      }
      args = [foamFile];
    }

    const r = await window.electron.spawnProcess({
      id: `paraview-${Date.now()}`,
      cmd: pvPath,
      args,
      cwd: caseDir,
    });

    if (r.success) {
      setStatus('ParaView を起動しました');
    } else {
      alert(`ParaView の起動に失敗しました:\n${r.error}\n\nParaViewのパスを確認してください`);
    }
  }

  async _refreshTimesteps() {
    const caseDir = this.state.caseDir;
    if (!caseDir) return;

    const listEl = document.getElementById('time-step-list');
    if (!listEl) return;

    const r = await window.electron.readdir(caseDir);
    if (!r.success) { listEl.innerHTML = '<div class="empty-state">読み込みエラー</div>'; return; }

    const timeDirs = r.entries
      .filter(e => e.isDir && /^\d+(\.\d+)?$/.test(e.name))
      .sort((a, b) => parseFloat(a.name) - parseFloat(b.name));

    if (!timeDirs.length) {
      listEl.innerHTML = '<div class="empty-state">タイムステップなし</div>';
      return;
    }

    listEl.innerHTML = timeDirs.map(e =>
      `<div class="time-step-item">t = ${e.name}</div>`
    ).join('');

    // Update results info
    const infoEl = document.getElementById('results-info');
    if (infoEl) {
      infoEl.innerHTML = `<div style="padding:20px; color: var(--text1);">
        <h3 style="color:var(--accent);margin-bottom:12px;">ケース情報</h3>
        <div style="font-family:monospace;line-height:2;">
          <div>📁 ${caseDir}</div>
          <div>🕐 タイムステップ数: ${timeDirs.length}</div>
          <div>⏱️ 最終時刻: ${timeDirs[timeDirs.length-1].name}</div>
          <div>🔧 ソルバー: ${this.state.settings.solver}</div>
        </div>
      </div>`;
    }
  }

  // ── Process event listeners ───────────────────────────────────────────────

  _listenProcessEvents() {
    window.electron.on('process:stdout', (_event, data) => {
      this._appendConsole(data.data);
      this._parseAndPlotResiduals(data.data);
    });

    window.electron.on('process:stderr', (_event, data) => {
      this._appendConsole(data.data, 'err');
    });

    window.electron.on('process:exit', (_event, data) => {
      if (data.id === this.runningId) {
        // Flush any remaining buffer content (final partial timestep)
        if (this._logBuffer.trim()) {
          // Force-process the last block by appending a sentinel Time line
          this._parseAndPlotResiduals('\nTime = 999999999\n');
        }
        this._logBuffer = '';

        this._setRunning(false);
        const ok = data.code === 0;
        this._appendConsole(
          `\n${ok ? '✓' : '✗'} プロセス終了 (code=${data.code})\n`,
          ok ? 'info' : 'err'
        );
        this.runningId = null;
        this._refreshTimesteps();
      }
    });
  }

  // ── UI helpers ────────────────────────────────────────────────────────────

  _setRunning(running) {
    this._running = running;

    const dot     = document.getElementById('run-status-dot');
    const text    = document.getElementById('run-status-text');
    const btnRun  = document.getElementById('btn-run');
    const btnStop = document.getElementById('btn-stop');

    if (dot)    dot.className    = `status-dot ${running ? 'running' : 'idle'}`;
    if (text)   text.textContent = running ? '実行中' : '待機中';
    if (btnRun)  btnRun.disabled  = running;
    if (btnStop) btnStop.disabled = !running;

    if (!running) this._stopElapsedTimer();
  }

  _startElapsedTimer() {
    this._stopElapsedTimer();           // cancel any previous rAF loop
    this._lastElapsedSec = -1;

    const tick = () => {
      if (!this._running) return;       // loop stops naturally when not running

      if (this.startTime !== null) {
        const sec = Math.floor((Date.now() - this.startTime) / 1000);
        // Only touch the DOM when the displayed second actually changes
        if (sec !== this._lastElapsedSec) {
          this._lastElapsedSec = sec;
          const el = document.getElementById('run-elapsed');
          if (el) el.textContent = _formatElapsed(sec);
        }
      }

      this._rafTimer = requestAnimationFrame(tick);
    };

    this._rafTimer = requestAnimationFrame(tick);
  }

  _stopElapsedTimer() {
    if (this._rafTimer !== null) {
      cancelAnimationFrame(this._rafTimer);
      this._rafTimer = null;
    }
  }

  /**
   * Buffer console lines and flush them in a single DOM batch per animation frame.
   * This prevents the IPC stdout flood from causing per-line layout reflows,
   * which would otherwise delay the elapsed-time rAF loop.
   */
  _appendConsole(text, type = '') {
    this._consolePending.push({ text, type });
    if (!this._consoleFlushScheduled) {
      this._consoleFlushScheduled = true;
      requestAnimationFrame(() => this._flushConsole());
    }
  }

  _flushConsole() {
    this._consoleFlushScheduled = false;
    const out = document.getElementById('console-output');
    if (!out || this._consolePending.length === 0) return;

    // Build all new nodes in a DocumentFragment (off-screen, zero reflows)
    const frag = document.createDocumentFragment();
    for (const { text, type } of this._consolePending) {
      const div = document.createElement('div');
      div.className = `console-line${type ? ' ' + type : ''}`;
      div.textContent = text;
      frag.appendChild(div);
    }
    this._consolePending = [];

    out.appendChild(frag);   // single DOM mutation + single reflow

    const autoScroll = document.getElementById('console-scroll');
    if (autoScroll?.checked) out.scrollTop = out.scrollHeight;
  }

  // ── Load case settings ───────────────────────────────────────────────────

  async _loadCaseSettings() {
    const caseDir = document.getElementById('run-case-dir')?.value?.trim() || this.state.caseDir;
    if (!caseDir) {
      setStatus('先にケースディレクトリを選択してください');
      return;
    }
    const btn = document.getElementById('btn-load-case-settings');
    if (btn) { btn.disabled = true; btn.textContent = '読み込み中...'; }
    try {
      const { settings, bc, warnings, meshPatches } = await readCaseSettings(caseDir);
      applySettingsToUI(settings, bc, meshPatches);
      const warnTxt = warnings.length ? ` (警告 ${warnings.length} 件)` : '';
      setStatus(`✓ ケース設定を読み込みました${warnTxt}`);
      if (warnings.length) console.warn('[load-case]', warnings);
    } catch (e) {
      setStatus(`設定の読み込みに失敗しました: ${e.message}`);
      console.error('[load-case]', e);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '設定を読み込む'; }
    }
  }

  // ── checkMesh ─────────────────────────────────────────────────────────────

  async _runCheckMesh() {
    const caseDir = document.getElementById('run-case-dir')?.value?.trim();
    if (!caseDir) { alert('ケースディレクトリを選択してください'); return; }

    const btn = document.getElementById('btn-checkmesh');
    const resultDiv = document.getElementById('checkmesh-result');
    btn.disabled = true;
    btn.textContent = '実行中...';
    resultDiv.className = 'checkmesh-result hidden';

    let stdout = '';
    const procId = `checkmesh-${Date.now()}`;

    await new Promise((resolve) => {
      const onOut = (_e, d) => { if (d.id === procId) stdout += d.data; };
      const onExit = (_e, d) => {
        if (d.id !== procId) return;
        window.electron.off('process:stdout', onOut);
        window.electron.off('process:exit', onExit);
        resolve(d.code);
      };
      window.electron.on('process:stdout', onOut);
      window.electron.on('process:exit', onExit);
      window.electron.spawnProcess({ id: procId, cmd: 'checkMesh', args: [], cwd: caseDir });
    });

    btn.disabled = false;
    btn.textContent = 'checkMesh 実行';

    const parsed = this._parseCheckMeshOutput(stdout);
    this._displayCheckMeshResults(parsed, resultDiv);
  }

  _parseCheckMeshOutput(text) {
    const result = { stats: {}, patches: [], ok: null, failedChecks: 0, errors: [] };

    // Mesh stats block
    const statsBlock = text.match(/Mesh stats\s+([\s\S]+?)(?:\n\s*\n|\nChecking)/);
    if (statsBlock) {
      for (const [key, rx] of [
        ['points',          /points:\s+([\d]+)/],
        ['faces',           /^\s*faces:\s+([\d]+)/m],
        ['internalFaces',   /internal faces:\s+([\d]+)/],
        ['cells',           /cells:\s+([\d]+)/],
        ['boundaryPatches', /boundary patches:\s+([\d]+)/],
      ]) {
        const m = statsBlock[1].match(rx);
        if (m) result.stats[key] = parseInt(m[1]);
      }
    }

    // Boundary patch list
    const patchRx = /patch\s+\d+\s+\(start:\s*\d+\s+size:\s*(\d+)\)\s+name:\s+(\S+)(?:\s+type:\s+(\S+))?/g;
    let m;
    while ((m = patchRx.exec(text)) !== null) {
      result.patches.push({ size: parseInt(m[1]), name: m[2], type: m[3] || '' });
    }

    // Pass / fail
    if (/Mesh OK\./.test(text)) {
      result.ok = true;
    } else {
      const fm = text.match(/Failed (\d+) mesh checks/);
      if (fm) { result.ok = false; result.failedChecks = parseInt(fm[1]); }
      else if (text.trim().length > 0) result.ok = false;
    }

    // Error lines (lines with ***)
    result.errors = text.split('\n')
      .filter(l => /\*\*\*/.test(l) || /FOAM FATAL/.test(l))
      .map(l => l.trim())
      .filter(Boolean);

    return result;
  }

  _displayCheckMeshResults(r, container) {
    const { stats, patches, ok, failedChecks, errors } = r;

    const badge = ok === true
      ? `<span class="cm-badge cm-ok">Mesh OK</span>`
      : ok === false
        ? `<span class="cm-badge cm-fail">Failed ${failedChecks} check${failedChecks !== 1 ? 's' : ''}</span>`
        : `<span class="cm-badge cm-warn">結果不明</span>`;

    const statsRows = [
      ['セル数',     stats.cells],
      ['面数',       stats.faces],
      ['内部面数',   stats.internalFaces],
      ['頂点数',     stats.points],
      ['境界パッチ数', stats.boundaryPatches],
    ].map(([label, val]) =>
      `<div class="metric-row"><span>${label}</span><span>${val != null ? val.toLocaleString() : '—'}</span></div>`
    ).join('');

    const patchRows = patches.map(p => {
      const typeLabel = p.type === 'wall' ? 'wall' : p.type === 'patch' ? 'patch' : p.type;
      const typeClass = p.type === 'wall' ? 'cm-type-wall' : 'cm-type-patch';
      return `<tr><td>${p.name}</td><td class="${typeClass}">${typeLabel}</td><td>${p.size.toLocaleString()}</td></tr>`;
    }).join('');

    const errSection = errors.length
      ? `<div class="cm-errors">${errors.map(e => `<div class="cm-error-line">${e}</div>`).join('')}</div>`
      : '';

    container.innerHTML = `
      <div class="cm-header">${badge}</div>
      <div class="cm-section-title">メッシュ統計</div>
      <div class="cm-stats">${statsRows}</div>
      ${patches.length ? `
      <div class="cm-section-title">境界パッチ</div>
      <table class="cm-patch-table">
        <thead><tr><th>名前</th><th>タイプ</th><th>面数</th></tr></thead>
        <tbody>${patchRows}</tbody>
      </table>` : ''}
      ${errSection}
    `;
    container.className = 'checkmesh-result';
  }
}

// ── Module-level helpers ──────────────────────────────────────────────────────

/** Format elapsed seconds as "5s", "1m 05s", "1h 02m 05s" */
function _formatElapsed(sec) {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return (h ? `${h}h ` : '') +
         (h || m ? `${String(m).padStart(h ? 2 : 1, '0')}m ` : '') +
         `${String(s).padStart(m || h ? 2 : 1, '0')}s`;
}
