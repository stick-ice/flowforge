/**
 * app.js — FlowForge renderer entry point
 * Initialises all feature modules and wires up global state.
 */

import { STLViewer }       from './stl-viewer.js';
import { PatchEditor }     from './patch-editor.js';
import { CaseGenerator }   from './case-generator.js';
import { SolverEditor }    from './solver-editor.js';
import { Runner }          from './runner.js';
import { filePicker }      from './file-picker.js';

// ─── Global state ──────────────────────────────────────────────────────────
export const state = {
  caseDir:  null,          // active OpenFOAM case directory
  stlPath:  null,          // imported STL file path
  patches:  [],            // [{ id, solidName, patchName, patchType, color, triangles[] }]
  settings: {              // physics / mesh / control settings
    solver: 'simpleFoam',
    simType: 'RAS',
    turbulence: 'kOmegaSST',
    nu: 1e-6, rho: 1000, lambda: 0.6, Cp: 4182,
    gx: 0, gy: -9.81, gz: 0,
    pRef: 101325, TRef: 293.15,
    meshType: 'blockMesh',
    bmXmin: -1, bmYmin: -1, bmZmin: -1,
    bmXmax:  1, bmYmax:  1, bmZmax:  1,
    bmNx: 20, bmNy: 20, bmNz: 20,
    bmGx: 1, bmGy: 1, bmGz: 1,
    snappySurfMin: 2, snappySurfMax: 3,
    snappyLayers: 3, snappyFirstLayer: 0.001, snappyExpansion: 1.2,
    decompN: 4, decompMethod: 'scotch',
    ctrlStart: 0, ctrlEnd: 1000, ctrlDt: 1,
    ctrlWriteInterval: 100, ctrlMaxCo: 0.5,
    ctrlAdjustTs: 'no', ctrlWriteFormat: 'ascii',
    fvDdt: 'steadyState', fvGrad: 'Gauss linear',
    fvDivU: 'Gauss linearUpwind grad(U)',
    fvLap: 'Gauss linear corrected',
    fvPSolver: 'GAMG', fvUSolver: 'smoothSolver',
    fvResidual: 1e-4, fvNOrtho: 0, fvNCorr: 2,
  },
  bc: {},                  // { patchName: { field: { type, value, ... } } }
  reactions: [],           // chemical reactions list
  species: [],             // chemical species list
  thermoData: {},          // { speciesName: { molWeight, Tlow, Thigh, Tcommon, highCpCoeffs[7], lowCpCoeffs[7] } }
  transportData: {},       // { speciesName: { As, Ts } }
};

export function setStatus(msg) {
  document.getElementById('status-msg').textContent = msg;
}
export function setCaseLabel(dir) {
  state.caseDir = dir;
  const el = document.getElementById('case-dir-label');
  el.textContent = dir ? dir.split('/').pop() : 'ケースなし';
  el.title = dir || '';
  document.getElementById('status-case-name').textContent = dir ? `📁 ${dir}` : '';
  document.getElementById('run-case-dir').value = dir || '';
  document.getElementById('run-solver-name').value = state.settings.solver;
}

// ─── Tab switching ──────────────────────────────────────────────────────────
const tabs = document.querySelectorAll('.tab-btn');
const panels = document.querySelectorAll('.tab-panel');

tabs.forEach(btn => {
  btn.addEventListener('click', () => {
    const id = btn.dataset.tab;
    tabs.forEach(b => b.classList.toggle('active', b === btn));
    panels.forEach(p => {
      const active = p.id === `tab-${id}`;
      p.classList.toggle('active', active);
    });
    onTabActivate(id);
  });
});

function onTabActivate(id) {
  if (id === 'model')    stlViewer.resize();
  if (id === 'patches')  patchEditor.refreshViewport();
  if (id === 'bc')       caseGen.renderBCEditor();
  if (id === 'run')      runner.syncCaseDir();
}

// ─── Case management ────────────────────────────────────────────────────────
document.getElementById('btn-new-case').addEventListener('click', async () => {
  const result = await filePicker.openDir({ title: '新規ケースフォルダを選択', buttonLabel: '選択' });
  if (!result.canceled && result.filePaths.length) {
    setCaseLabel(result.filePaths[0]);
    setStatus(`新規ケース: ${result.filePaths[0]}`);
  }
});

document.getElementById('btn-open-case').addEventListener('click', async () => {
  const result = await filePicker.openDir({ title: '既存ケースフォルダを開く', buttonLabel: '開く' });
  if (!result.canceled && result.filePaths.length) {
    setCaseLabel(result.filePaths[0]);
    setStatus(`ケースを開きました: ${result.filePaths[0]}`);
  }
});

document.getElementById('btn-generate-case').addEventListener('click', async () => {
  if (!state.caseDir) {
    alert('先にケースディレクトリを選択してください');
    return;
  }
  collectSettingsFromUI();
  await caseGen.generateAll();
});

// ─── Sync settings from UI ──────────────────────────────────────────────────
export function collectSettingsFromUI() {
  const g = (id) => document.getElementById(id);
  const v = (id) => g(id)?.value;
  const n = (id) => parseFloat(v(id)) || 0;
  const s = state.settings;

  s.solver       = v('solver-type') || s.solver;
  s.simType      = document.querySelector('input[name="sim-type"]:checked')?.value || s.simType;
  s.turbulence   = v('turbulence-model') || s.turbulence;
  s.nu           = n('nu');
  s.rho          = n('rho');
  s.lambda       = n('lambda');
  s.Cp           = n('Cp');
  s.gx           = n('gx'); s.gy = n('gy'); s.gz = n('gz');
  s.pRef         = n('p-ref');
  s.TRef         = n('T-ref');
  s.meshType     = v('mesh-type') || s.meshType;
  s.bmXmin = n('bm-xmin'); s.bmYmin = n('bm-ymin'); s.bmZmin = n('bm-zmin');
  s.bmXmax = n('bm-xmax'); s.bmYmax = n('bm-ymax'); s.bmZmax = n('bm-zmax');
  s.bmNx = n('bm-nx'); s.bmNy = n('bm-ny'); s.bmNz = n('bm-nz');
  s.bmGx = n('bm-gx'); s.bmGy = n('bm-gy'); s.bmGz = n('bm-gz');
  s.snappySurfMin    = n('snappy-surf-min');
  s.snappySurfMax    = n('snappy-surf-max');
  s.snappyLayers     = n('snappy-layers');
  s.snappyFirstLayer = n('snappy-first-layer');
  s.snappyExpansion  = n('snappy-expansion');
  s.snappyMergeTol   = parseFloat(v('snappy-merge-tolerance')) || 1e-6;
  // locationInMesh — null means auto-compute from blockMesh bbox
  const locX = v('snappy-loc-x'); s.snappyLocX = locX !== '' ? parseFloat(locX) : null;
  const locY = v('snappy-loc-y'); s.snappyLocY = locY !== '' ? parseFloat(locY) : null;
  const locZ = v('snappy-loc-z'); s.snappyLocZ = locZ !== '' ? parseFloat(locZ) : null;
  s.decompN = parseInt(v('decomp-n')) || 4;
  s.decompMethod = v('decomp-method') || 'scotch';
  s.ctrlStart = n('ctrl-start'); s.ctrlEnd = n('ctrl-end'); s.ctrlDt = n('ctrl-dt');
  s.ctrlWriteInterval = n('ctrl-write-interval'); s.ctrlMaxCo = n('ctrl-max-co');
  s.ctrlAdjustTs = v('ctrl-adjust-ts') || 'no';
  s.ctrlWriteFormat = v('ctrl-write-format') || 'ascii';
  s.fvDdt    = v('fv-ddt') || s.fvDdt;
  s.fvGrad   = v('fv-grad') || s.fvGrad;
  s.fvDivU   = v('fv-div-u') || s.fvDivU;
  s.fvLap    = v('fv-lap') || s.fvLap;
  s.fvPSolver = v('fv-p-solver') || s.fvPSolver;
  s.fvUSolver = v('fv-u-solver') || s.fvUSolver;
  s.fvResidual = parseFloat(v('fv-residual')) || 1e-4;
  s.fvNOrtho = parseInt(v('fv-n-ortho')) || 0;
  s.fvNCorr  = parseInt(v('fv-n-corr'))  || 2;

  // sync controlDict application field
  const appEl = document.getElementById('ctrl-application');
  if (appEl) appEl.value = s.solver;
}

// ─── Apply loaded case settings back to UI ──────────────────────────────────

const PATCH_COLORS = [
  '#4fc3f7', '#81c784', '#ff8a65', '#ba68c8',
  '#ffd54f', '#4dd0e1', '#f06292', '#90caf9',
];

export function applySettingsToUI(newSettings, newBc, meshPatches = []) {
  const s = newSettings;

  const set = (id, val) => {
    if (val == null) return;
    const el = document.getElementById(id);
    if (el) el.value = val;
  };

  const setSelect = (id, val) => {
    if (val == null) return;
    const el = document.getElementById(id);
    if (!el) return;
    if (!Array.from(el.options).some(o => o.value === val)) el.add(new Option(val, val));
    el.value = val;
  };

  // Physics
  if (s.solver  != null) setSelect('solver-type', s.solver);
  if (s.simType != null) {
    const r = document.querySelector(`input[name="sim-type"][value="${s.simType}"]`);
    if (r) r.checked = true;
  }
  if (s.turbulence != null) setSelect('turbulence-model', s.turbulence);
  if (s.nu     != null) set('nu',     s.nu);
  if (s.rho    != null) set('rho',    s.rho);
  if (s.lambda != null) set('lambda', s.lambda);
  if (s.Cp     != null) set('Cp',     s.Cp);
  if (s.gx != null) set('gx', s.gx);
  if (s.gy != null) set('gy', s.gy);
  if (s.gz != null) set('gz', s.gz);
  if (s.pRef != null) set('p-ref', s.pRef);
  if (s.TRef != null) set('T-ref', s.TRef);

  // Mesh
  if (s.meshType != null) {
    setSelect('mesh-type', s.meshType);
    const isSnappy = s.meshType === 'snappyHexMesh';
    document.getElementById('card-blockmesh')?.classList.toggle('hidden', isSnappy);
    document.getElementById('card-snappy')?.classList.toggle('hidden', !isSnappy);
  }
  if (s.bmXmin != null) set('bm-xmin', s.bmXmin);
  if (s.bmYmin != null) set('bm-ymin', s.bmYmin);
  if (s.bmZmin != null) set('bm-zmin', s.bmZmin);
  if (s.bmXmax != null) set('bm-xmax', s.bmXmax);
  if (s.bmYmax != null) set('bm-ymax', s.bmYmax);
  if (s.bmZmax != null) set('bm-zmax', s.bmZmax);
  if (s.bmNx != null) set('bm-nx', s.bmNx);
  if (s.bmNy != null) set('bm-ny', s.bmNy);
  if (s.bmNz != null) set('bm-nz', s.bmNz);
  if (s.bmGx != null) set('bm-gx', s.bmGx);
  if (s.bmGy != null) set('bm-gy', s.bmGy);
  if (s.bmGz != null) set('bm-gz', s.bmGz);
  if (s.snappySurfMin  != null) set('snappy-surf-min', s.snappySurfMin);
  if (s.snappySurfMax  != null) set('snappy-surf-max', s.snappySurfMax);
  if (s.snappyLayers   != null) set('snappy-layers',   s.snappyLayers);
  if (s.snappyExpansion!= null) set('snappy-expansion',s.snappyExpansion);
  if (s.snappyLocX     != null) set('snappy-loc-x',    s.snappyLocX);
  if (s.snappyLocY     != null) set('snappy-loc-y',    s.snappyLocY);
  if (s.snappyLocZ     != null) set('snappy-loc-z',    s.snappyLocZ);
  if (s.snappyMergeTol != null) set('snappy-merge-tolerance', s.snappyMergeTol);

  // Control
  if (s.ctrlStart         != null) set('ctrl-start',         s.ctrlStart);
  if (s.ctrlEnd           != null) set('ctrl-end',           s.ctrlEnd);
  if (s.ctrlDt            != null) set('ctrl-dt',            s.ctrlDt);
  if (s.ctrlWriteInterval != null) set('ctrl-write-interval',s.ctrlWriteInterval);
  if (s.ctrlMaxCo         != null) set('ctrl-max-co',        s.ctrlMaxCo);
  if (s.ctrlAdjustTs      != null) setSelect('ctrl-adjust-ts',   s.ctrlAdjustTs);
  if (s.ctrlWriteFormat   != null) setSelect('ctrl-write-format', s.ctrlWriteFormat);

  // Schemes & solvers
  if (s.fvDdt     != null) setSelect('fv-ddt',      s.fvDdt);
  if (s.fvGrad    != null) setSelect('fv-grad',      s.fvGrad);
  if (s.fvDivU    != null) setSelect('fv-div-u',     s.fvDivU);
  if (s.fvLap     != null) setSelect('fv-lap',       s.fvLap);
  if (s.fvPSolver != null) setSelect('fv-p-solver',  s.fvPSolver);
  if (s.fvUSolver != null) setSelect('fv-u-solver',  s.fvUSolver);
  if (s.fvResidual!= null) set('fv-residual', s.fvResidual);
  if (s.fvNOrtho  != null) set('fv-n-ortho',  s.fvNOrtho);
  if (s.fvNCorr   != null) set('fv-n-corr',   s.fvNCorr);

  // Keep solver-linked fields in sync
  if (s.solver) {
    const appEl = document.getElementById('ctrl-application');
    if (appEl) appEl.value = s.solver;
    const runSolverEl = document.getElementById('run-solver-name');
    if (runSolverEl) runSolverEl.value = s.solver;
  }

  // Sync state.settings from the updated DOM
  collectSettingsFromUI();

  // Merge BC data into state.bc
  for (const [patch, fields] of Object.entries(newBc)) {
    if (!state.bc[patch]) state.bc[patch] = {};
    Object.assign(state.bc[patch], fields);
  }

  // Add patches from polyMesh/boundary that aren't already in state.patches
  meshPatches.forEach((mp) => {
    const exists = state.patches.some(p => p.patchName === mp.name);
    if (!exists) {
      state.patches.push({
        id:        `loaded_${mp.name}_${Date.now()}`,
        solidName: mp.name,
        patchName: mp.name,
        patchType: mp.type,
        color:     PATCH_COLORS[state.patches.length % PATCH_COLORS.length],
        vertices:  new Float32Array(0),
        triangles: [],
      });
    }
  });

  document.dispatchEvent(new CustomEvent('case-settings-loaded'));
}

// Mesh type toggle
document.getElementById('mesh-type')?.addEventListener('change', (e) => {
  const isSnappy = e.target.value === 'snappyHexMesh';
  document.getElementById('card-blockmesh').classList.toggle('hidden', isSnappy);
  document.getElementById('card-snappy').classList.toggle('hidden', !isSnappy);

  // Auto-check/uncheck pre-processing steps to match mesh type
  const preSnappy  = document.getElementById('pre-snappy');
  const preBlock   = document.getElementById('pre-blockmesh');
  if (preSnappy) preSnappy.checked = isSnappy;
  if (preBlock)  preBlock.checked  = true;  // blockMesh is always needed as background mesh
});

// snappyHexMesh — auto-compute locationInMesh from blockMesh bbox
document.getElementById('btn-snappy-auto-loc')?.addEventListener('click', () => {
  const n = (id) => parseFloat(document.getElementById(id)?.value) || 0;
  const xmin = n('bm-xmin'), xmax = n('bm-xmax');
  const ymin = n('bm-ymin'), ymax = n('bm-ymax');
  const zmin = n('bm-zmin'), zmax = n('bm-zmax');

  // Place the point near the edge of the block (5% from xMin side, midpoint in Y and Z)
  // This is typically outside the STL geometry which sits centrally
  const locX = (xmin + (xmax - xmin) * 0.05).toFixed(6);
  const locY = ((ymin + ymax) / 2).toFixed(6);
  const locZ = ((zmin + zmax) / 2).toFixed(6);

  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  setVal('snappy-loc-x', locX);
  setVal('snappy-loc-y', locY);
  setVal('snappy-loc-z', locZ);

  const info = document.getElementById('snappy-loc-info');
  if (info) info.textContent = `→ (${locX},  ${locY},  ${locZ})`;
});

// ─── Instantiate modules ────────────────────────────────────────────────────
const stlViewer  = new STLViewer('viewport',  state);
const patchEditor = new PatchEditor('patch-viewport', state, stlViewer);
const caseGen    = new CaseGenerator(state);
const solverEd   = new SolverEditor(state);
const runner     = new Runner(state);

// Keep ctrl-application in sync with solver selection
document.getElementById('solver-type')?.addEventListener('change', (e) => {
  const appEl = document.getElementById('ctrl-application');
  if (appEl) appEl.value = e.target.value;
  state.settings.solver = e.target.value;
  const runSolver = document.getElementById('run-solver-name');
  if (runSolver) runSolver.value = e.target.value;
});

setStatus('FlowForge 起動完了 — ケースディレクトリを選択して開始してください');
