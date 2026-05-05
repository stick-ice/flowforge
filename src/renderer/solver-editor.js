/**
 * solver-editor.js — Chemical reaction solver editor and C++ template generator
 */

import { CH4_AIR_SPECIES, CH4_AIR_REACTIONS } from '../openfoam/templates.js';
import { setStatus } from './app.js';
import { filePicker } from './file-picker.js';

const SOLVER_TEMPLATES = {
  reactingFoam: {
    sourceTerm: (solver) => `// Custom source term for ${solver}
// Place this file in: $FOAM_SOLVERS/${solver}/
// Run: wmake to compile

#include "fvCFD.H"
#include "turbulentFluidThermoModel.H"
#include "multivariateScheme.H"
#include "psiReactionThermo.H"
#include "CombustionModel.H"

// ─── Custom source term example ───────────────────────────────────────────────
//
// Add to createFields.H or directly in ${solver}.C:
//
//   volScalarField Sh
//   (
//       IOobject("Sh", runTime.timeName(), mesh, IOobject::NO_READ, IOobject::NO_WRITE),
//       mesh,
//       dimensionedScalar("Sh", dimEnergy/dimVolume/dimTime, 0.0)
//   );
//
// Then in the time loop (${solver}.C):
//
//   // Custom volumetric heat source [W/m³]
//   forAll(Sh, cellI)
//   {
//       scalar T_c = T[cellI];
//       scalar rho_c = rho[cellI];
//       // Example: activation-energy-based source
//       Sh[cellI] = rho_c * 1e6 * Foam::exp(-15000.0 / T_c);
//   }
//
//   // Add to energy equation:
//   fvScalarMatrix EEqn
//   (
//       fvm::ddt(rho, he) + mvConvection->fvmDiv(phi, he)
//     + fvc::ddt(rho, K) + fvc::div(phi, K)
//     - dpdt
//     - fvm::laplacian(turbulence->alphaEff(), he)
//     ==
//       Sh                  // <-- Add your source term here
//     + combustion->Sh()
//     + radiation->Sh(thermo.Cp(), he)
//     + fvModels.source(rho, he)
//   );
`,

    customBC: (solver) => `// Custom boundary condition for ${solver}
// File: customInletFvPatchVectorField.H / .C
// Based on fixedValueFvPatchVectorField

#ifndef customInletFvPatchVectorField_H
#define customInletFvPatchVectorField_H

#include "fixedValueFvPatchFields.H"
#include "Function1.H"

namespace Foam
{

class customInletFvPatchVectorField
:
    public fixedValueFvPatchVectorField
{
    // Private Data
    autoPtr<Function1<vector>> velocity_;  // Time-varying velocity profile

public:
    TypeName("customInlet");

    customInletFvPatchVectorField
    (
        const fvPatch&,
        const DimensionedField<vector, volMesh>&
    );

    customInletFvPatchVectorField
    (
        const fvPatch&,
        const DimensionedField<vector, volMesh>&,
        const dictionary&
    );

    virtual tmp<fvPatchVectorField> clone() const
    {
        return tmp<fvPatchVectorField>
        (
            new customInletFvPatchVectorField(*this)
        );
    }

    virtual void updateCoeffs();
    virtual void write(Ostream&) const;
};

} // namespace Foam
#endif

// ─── customInletFvPatchVectorField.C ──────────────────────────────────────────

void Foam::customInletFvPatchVectorField::updateCoeffs()
{
    if (updated()) return;

    const scalar t = db().time().value();

    // Time-varying velocity profile example:
    // Ramp from 0 to target velocity over 0.1 seconds
    const scalar rampFactor = min(1.0, t / 0.1);
    const vector Uref(1.0, 0.0, 0.0);  // Target velocity

    operator==(rampFactor * Uref);

    fixedValueFvPatchVectorField::updateCoeffs();
}

// Usage in 0/U:
// inlet
// {
//     type    customInlet;
//     value   uniform (0 0 0);
// }
`,

    customModel: (solver) => `// Custom combustion model for ${solver}
// Derive from laminar or EDC model
// File: myEDC/myEDC.H

#ifndef myEDC_H
#define myEDC_H

#include "EDC.H"

namespace Foam
{
namespace combustionModels
{

template<class ReactionThermo, class ThermoChemistry>
class myEDC
:
    public EDC<ReactionThermo, ThermoChemistry>
{
public:
    TypeName("myEDC");

    using EDC<ReactionThermo, ThermoChemistry>::EDC;

    virtual void correct();
    // Override correct() to add custom mixing timescale model
};

} // combustionModels
} // Foam
#endif

// Implementation in myEDC.C:
template<class ReactionThermo, class ThermoChemistry>
void Foam::combustionModels::myEDC<ReactionThermo, ThermoChemistry>::correct()
{
    // Call base class
    EDC<ReactionThermo, ThermoChemistry>::correct();

    // Add custom modification: e.g., clip reaction rate
    auto& omegaC = this->chemistryPtr_->RR(0);  // First species
    omegaC = min(omegaC, dimensionedScalar("maxOmega", omegaC.dimensions(), 1e6));
}
`,

    postHook: (solver) => `// Post-processing hook for ${solver}
// Add to system/controlDict functions{} section:
//
// functions
// {
//     customPostProcess
//     {
//         type            coded;
//         libs            (utilityFunctionObjects);
//         name            customPostProcess;
//
//         codeExecute
//         #{
//             const volScalarField& T =
//                 mesh().lookupObject<volScalarField>("T");
//             const volVectorField& U =
//                 mesh().lookupObject<volVectorField>("U");
//
//             // Compute custom quantity: turbulent flame thickness
//             volScalarField delta_t
//             (
//                 IOobject("delta_t", mesh().time().timeName(), mesh()),
//                 mesh(),
//                 dimensionedScalar("delta_t", dimLength, 0)
//             );
//
//             forAll(T, cellI)
//             {
//                 scalar TMax = 2000.0;  // Adiabatic flame temperature
//                 scalar TMin = 300.0;   // Fresh mixture temperature
//                 scalar C = (T[cellI] - TMin) / (TMax - TMin);
//                 // Wrinkling factor based on progress variable gradient
//                 delta_t[cellI] = C * (1.0 - C);
//             }
//
//             delta_t.write();
//         #};
//     }
// }

// ─── Alternatively, create a standalone function object ───────────────────────
#include "functionObject.H"
#include "volFields.H"

namespace Foam
{
class customFlameThickness
:
    public functionObject
{
public:
    TypeName("customFlameThickness");

    customFlameThickness(const word& name, const Time& time, const dictionary& dict)
    :   functionObject(name)
    {}

    bool execute() override
    {
        const fvMesh& mesh = time_.lookupObject<fvMesh>(polyMesh::defaultRegion);
        const volScalarField& T = mesh.lookupObject<volScalarField>("T");
        // ... compute and write custom fields
        return true;
    }

    bool write() override { return true; }
};
}
`,
  },
};

// ─── JANAF defaults for common combustion species ─────────────────────────────
const JANAF_DEFAULTS = {
  CH4: { molWeight: 16.043, Tlow: 200, Thigh: 6000, Tcommon: 1000,
    highCpCoeffs: [ 1.68347883,   0.0102372609, -3.87512812e-6,  6.78558508e-10, -4.50342312e-14, -10246.6476,  9.23040196],
    lowCpCoeffs:  [ 5.14911468,  -0.013671246,   4.91453921e-5, -4.84308067e-8,   1.66693956e-11, -10246.6476, -4.63848842] },
  O2:  { molWeight: 31.999, Tlow: 200, Thigh: 6000, Tcommon: 1000,
    highCpCoeffs: [ 3.69757819,   6.13519689e-4, -1.25884199e-7,  1.77528148e-11, -1.13644531e-15,  -1233.93018,  3.18916559],
    lowCpCoeffs:  [ 3.21293640,   1.12748635e-3, -5.75615047e-7,  1.31387723e-9,  -8.76855392e-13,  -1005.24914,  6.03473759] },
  CO2: { molWeight: 44.010, Tlow: 200, Thigh: 6000, Tcommon: 1000,
    highCpCoeffs: [ 4.69661,      2.60698e-3,    -9.95898e-7,     1.60391e-10,    -9.00548e-15,    -49006.0,    -0.986229],
    lowCpCoeffs:  [ 2.35681,      8.98413e-3,    -7.12206e-6,      2.45731e-9,    -1.43690e-13,    -48372.0,      9.90090] },
  H2O: { molWeight: 18.015, Tlow: 200, Thigh: 6000, Tcommon: 1000,
    highCpCoeffs: [ 2.67703,      2.97318e-3,    -7.73769e-7,      9.44335e-11,  -4.26900e-15,    -29899.2,      6.88255],
    lowCpCoeffs:  [ 4.19864,     -2.03643e-3,     6.52040e-6,      -5.48797e-9,   1.77197e-12,    -30293.7,     -0.849032] },
  N2:  { molWeight: 28.014, Tlow: 200, Thigh: 6000, Tcommon: 1000,
    highCpCoeffs: [ 2.95258,      1.39690e-3,    -4.92632e-7,       7.86010e-11,  -4.60755e-15,    -923.949,     5.87189],
    lowCpCoeffs:  [ 3.53101,     -1.23661e-4,    -5.02999e-7,       2.43531e-9,   -1.40881e-12,    -1046.98,      2.96747] },
  H2:  { molWeight:  2.016, Tlow: 200, Thigh: 6000, Tcommon: 1000,
    highCpCoeffs: [ 2.93283,      8.26608e-4,    -1.46402e-7,       1.54100e-11,  -6.88805e-16,    -813.066,     -1.02433],
    lowCpCoeffs:  [ 2.34433,      7.98052e-3,    -1.94782e-5,       2.01572e-8,   -7.37612e-12,    -917.935,      0.683010] },
  CO:  { molWeight: 28.010, Tlow: 200, Thigh: 6000, Tcommon: 1000,
    highCpCoeffs: [ 3.04848,      1.35173e-3,    -4.85794e-7,       7.88536e-11,  -4.69807e-15,   -14266.1,      6.01710],
    lowCpCoeffs:  [ 3.57953,     -6.10354e-4,     1.01681e-6,        9.07006e-10, -9.04424e-13,   -14344.1,      3.50841] },
  OH:  { molWeight: 17.008, Tlow: 200, Thigh: 6000, Tcommon: 1000,
    highCpCoeffs: [ 2.83853,      1.10741e-3,    -2.94000e-7,       4.20699e-11,  -2.42263e-15,    3697.81,      5.84495],
    lowCpCoeffs:  [ 3.99198,     -2.40107e-3,     4.61664e-6,       -3.87916e-9,   1.36319e-12,    3368.90,     -0.103998] },
  AR:  { molWeight: 39.948, Tlow: 200, Thigh: 6000, Tcommon: 1000,
    highCpCoeffs: [ 2.5,          0,               0,                0,             0,              -745.375,      4.37967],
    lowCpCoeffs:  [ 2.5,          0,               0,                0,             0,              -745.375,      4.37967] },
};

// ─── Transport (Sutherland) defaults ──────────────────────────────────────────
const TRANSPORT_DEFAULTS = {
  CH4: { As: 1.34e-6,  Ts: 197.0 },
  O2:  { As: 1.67e-6,  Ts: 127.0 },
  CO2: { As: 1.57e-6,  Ts: 240.0 },
  H2O: { As: 1.77e-6,  Ts: 654.0 },
  N2:  { As: 1.46e-6,  Ts: 111.0 },
  H2:  { As: 6.36e-7,  Ts:  72.0 },
  CO:  { As: 1.46e-6,  Ts: 110.4 },
  OH:  { As: 1.67e-6,  Ts: 127.0 },
  AR:  { As: 1.93e-6,  Ts: 142.0 },
};

export class SolverEditor {
  constructor(state) {
    this.state = state;
    this._selectedThermoSp    = null;
    this._selectedTransportSp = null;
    this._bindUI();
  }

  // ── Inner tab switching ───────────────────────────────────────────────────

  _bindUI() {
    document.querySelectorAll('.itab-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const itab = btn.dataset.itab;
        document.querySelectorAll('.itab-btn').forEach(b => b.classList.toggle('active', b === btn));
        document.querySelectorAll('.itab-panel').forEach(p => {
          p.classList.toggle('active', p.id === `itab-${itab}`);
        });
        // Refresh lists when switching to thermo/transport
        if (itab === 'thermo')    this._renderThermoSpList();
        if (itab === 'transport') this._renderTransportSpList();
      });
    });

    // Species management
    document.getElementById('btn-add-species')?.addEventListener('click', () => {
      const input = document.getElementById('new-species-input');
      const name  = input.value.trim().toUpperCase();
      if (!name) return;
      if (this.state.species.includes(name)) { alert(`${name} は既に追加されています`); return; }
      this.state.species.push(name);
      input.value = '';
      this._renderSpecies();
    });
    document.getElementById('new-species-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') document.getElementById('btn-add-species')?.click();
    });

    // Reactions
    document.getElementById('btn-add-reaction')?.addEventListener('click', () => this._addReaction());
    document.getElementById('btn-preset-ch4')?.addEventListener('click', () => this._loadCH4Preset());
    document.getElementById('btn-import-mech')?.addEventListener('click', () => this._importMechanism());
    document.getElementById('btn-export-mech')?.addEventListener('click', () => this._exportMechanism());

    // Thermo / transport save + preset-all
    document.getElementById('btn-save-thermo')?.addEventListener('click',          () => this._saveThermo());
    document.getElementById('btn-save-transport')?.addEventListener('click',       () => this._saveTransport());
    document.getElementById('btn-thermo-preset-all')?.addEventListener('click',    () => this._applyAllThermoPresets());
    document.getElementById('btn-transport-preset-all')?.addEventListener('click', () => this._applyAllTransportPresets());

    // Solver code generator
    document.getElementById('btn-gen-template')?.addEventListener('click', () => this._generateSolverTemplate());
    document.getElementById('btn-copy-code')?.addEventListener('click', () => {
      const editor = document.getElementById('solver-mod-editor');
      if (editor) {
        navigator.clipboard.writeText(editor.value);
        setStatus('コードをクリップボードにコピーしました');
      }
    });

    // Deploy / compile
    document.getElementById('btn-resolve-path')?.addEventListener('click',  () => this._resolveDeployPath());
    document.getElementById('btn-browse-deploy')?.addEventListener('click', () => this._browseDeployDir());
    document.getElementById('btn-deploy-code')?.addEventListener('click',   () => this._deployCode());
    document.getElementById('btn-wmake')?.addEventListener('click',         () => this._runWmake());
    document.getElementById('btn-wmake-clean')?.addEventListener('click',   () => this._runWclean());
    document.getElementById('btn-clear-build-log')?.addEventListener('click', () => {
      const log = document.getElementById('mod-build-log');
      if (log) log.innerHTML = '';
    });

    // Update deploy-dir hint when solver selection changes
    document.getElementById('mod-solver-select')?.addEventListener('change', () => {
      this._updateDeployDirHint();
    });

    // Listen for process events (build output)
    this._listenBuildEvents();

    // Resolve path on startup
    this._resolveDeployPath();
  }

  _renderSpecies() {
    const container = document.getElementById('species-list');
    if (!container) return;
    container.innerHTML = this.state.species.map(sp => `
      <div class="species-tag">
        <span>${sp}</span>
        <span class="rm-btn" data-sp="${sp}">×</span>
      </div>`).join('');
    container.querySelectorAll('.rm-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const sp = btn.dataset.sp;
        this.state.species = this.state.species.filter(s => s !== sp);
        if (this._selectedThermoSp    === sp) this._selectedThermoSp    = null;
        if (this._selectedTransportSp === sp) this._selectedTransportSp = null;
        this._renderSpecies();
      });
    });
    // Keep thermo/transport lists in sync
    this._renderThermoSpList();
    this._renderTransportSpList();
  }

  _addReaction(preset = null) {
    const r = preset || {
      id: Date.now(),
      equation: '',
      A: 5.12e16, beta: 0, Ta: 24358,
      description: '',
    };
    this.state.reactions.push(r);
    this._renderReactions();
  }

  _renderReactions() {
    const listEl = document.getElementById('reaction-list');
    if (!listEl) return;

    if (!this.state.reactions.length) {
      listEl.innerHTML = '<div class="empty-state">反応式を追加してください</div>';
      return;
    }

    listEl.innerHTML = this.state.reactions.map((r, i) => `
      <div class="reaction-item" data-ridx="${i}">
        <div class="reaction-header">
          <span class="reaction-idx">R${i + 1}</span>
          <span class="reaction-eq">${r.equation || '反応式を入力してください'}</span>
          <button class="btn btn-sm btn-danger btn-del-reaction" data-ridx="${i}">削除</button>
        </div>
        <div class="reaction-body">
          <div class="form-group">
            <label>反応式 (A = B + C)</label>
            <input type="text" class="form-input r-equation" data-ridx="${i}" value="${r.equation}" placeholder="CH4 + 2O2 = CO2 + 2H2O">
          </div>
          <div class="form-group">
            <label>前指数因子 A</label>
            <input type="number" class="form-input r-A" data-ridx="${i}" value="${r.A}" step="any">
          </div>
          <div class="form-group">
            <label>温度指数 β</label>
            <input type="number" class="form-input r-beta" data-ridx="${i}" value="${r.beta}" step="any">
          </div>
          <div class="form-group">
            <label>活性化温度 Ta [K]</label>
            <input type="number" class="form-input r-Ta" data-ridx="${i}" value="${r.Ta}" step="any">
          </div>
          <div class="form-group">
            <label>説明</label>
            <input type="text" class="form-input r-desc" data-ridx="${i}" value="${r.description || ''}">
          </div>
        </div>
      </div>`).join('');

    // Bind inputs
    listEl.querySelectorAll('.r-equation').forEach(el => {
      el.addEventListener('change', (e) => {
        const idx = parseInt(e.target.dataset.ridx);
        this.state.reactions[idx].equation = e.target.value;
        const header = listEl.querySelector(`.reaction-item[data-ridx="${idx}"] .reaction-eq`);
        if (header) header.textContent = e.target.value || '反応式を入力してください';
      });
    });
    ['A', 'beta', 'Ta'].forEach(key => {
      listEl.querySelectorAll(`.r-${key}`).forEach(el => {
        el.addEventListener('change', (e) => {
          const idx = parseInt(e.target.dataset.ridx);
          this.state.reactions[idx][key] = parseFloat(e.target.value);
        });
      });
    });
    listEl.querySelectorAll('.btn-del-reaction').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const idx = parseInt(e.target.dataset.ridx);
        this.state.reactions.splice(idx, 1);
        this._renderReactions();
      });
    });
  }

  _loadCH4Preset() {
    CH4_AIR_SPECIES.forEach(sp => {
      if (!this.state.species.includes(sp)) this.state.species.push(sp);
    });
    this._renderSpecies();
    this.state.reactions = [];
    CH4_AIR_REACTIONS.forEach(r => this._addReaction({ ...r, id: Date.now() }));
    setStatus('CH4/Air 一段燃焼プリセットを読み込みました');
  }

  async _importMechanism() {
    const result = await filePicker.openFile({
      title: '反応メカニズムファイルを開く',
      filters: [
        { name: 'Mechanism Files', extensions: ['inp', 'dat', 'mech', 'txt'] },
        { name: 'All Files', extensions: ['*'] },
      ],
    });
    if (result.canceled || !result.filePaths.length) return;
    const r = await window.electron.readFile(result.filePaths[0]);
    if (!r.success) { alert(`読み込みエラー: ${r.error}`); return; }
    // Simple CHEMKIN parser
    this._parseCHEMKIN(r.content);
    setStatus(`メカニズムを読み込みました: ${result.filePaths[0]}`);
  }

  _parseCHEMKIN(text) {
    const lines = text.split('\n');
    let inSpecies = false, inReactions = false;
    const species = [];
    const reactions = [];

    for (const line of lines) {
      const trimmed = line.trim();
      if (/^SPECIES/i.test(trimmed)) { inSpecies = true; continue; }
      if (/^REACTIONS/i.test(trimmed)) { inSpecies = false; inReactions = true; continue; }
      if (/^END/i.test(trimmed)) { inSpecies = false; inReactions = false; continue; }

      if (inSpecies && trimmed && !trimmed.startsWith('!')) {
        trimmed.split(/\s+/).forEach(sp => {
          if (sp && !species.includes(sp)) species.push(sp);
        });
      }

      if (inReactions && trimmed && !trimmed.startsWith('!')) {
        const reacMatch = trimmed.match(/^(.+?)\s+([\d.eE+\-]+)\s+([\d.eE+\-]+)\s+([\d.eE+\-]+)/);
        if (reacMatch) {
          reactions.push({
            id: Date.now() + reactions.length,
            equation: reacMatch[1].trim(),
            A: parseFloat(reacMatch[2]),
            beta: parseFloat(reacMatch[3]),
            Ta: parseFloat(reacMatch[4]),
          });
        }
      }
    }

    species.forEach(sp => {
      if (!this.state.species.includes(sp)) this.state.species.push(sp);
    });
    this._renderSpecies();

    reactions.forEach(r => { this.state.reactions.push(r); });
    this._renderReactions();
  }

  async _exportMechanism() {
    if (!this.state.caseDir) { alert('ケースディレクトリを選択してください'); return; }
    const pj = (...a) => window.electron.pathJoin(...a);
    const content = this._buildCHEMKINOutput();
    const path = await pj(this.state.caseDir, 'constant', 'reactions.inp');
    const r = await window.electron.writeFile(path, content);
    if (r.success) setStatus(`メカニズムを書き出しました: ${path}`);
    else alert(`書き出しエラー: ${r.error}`);
  }

  _buildCHEMKINOutput() {
    const lines = ['ELEMENTS\nC H O N\nEND\n'];
    lines.push('SPECIES');
    lines.push(this.state.species.join(' '));
    lines.push('END\n');
    lines.push('REACTIONS  CAL/MOLE');
    this.state.reactions.forEach(r => {
      lines.push(`${r.equation.padEnd(60)} ${r.A.toExponential(3).padEnd(12)} ${r.beta} ${r.Ta}`);
    });
    lines.push('END');
    return lines.join('\n');
  }

  // ── Thermo: species nav ───────────────────────────────────────────────────

  _renderThermoSpList() {
    const listEl = document.getElementById('thermo-sp-list');
    if (!listEl) return;
    if (!this.state.species.length) {
      listEl.innerHTML = '<div class="sp-nav-empty">化学種を追加してください</div>';
      return;
    }
    listEl.innerHTML = this.state.species.map(sp => `
      <div class="sp-nav-item${sp === this._selectedThermoSp ? ' active' : ''}" data-sp="${sp}">
        <span class="sp-nav-name">${sp}</span>
        ${JANAF_DEFAULTS[sp] ? '<span class="sp-nav-badge" title="プリセットあり">✓</span>' : ''}
      </div>`).join('');
    listEl.querySelectorAll('.sp-nav-item').forEach(el => {
      el.addEventListener('click', () => {
        this._selectedThermoSp = el.dataset.sp;
        this._renderThermoSpList();
        this._renderThermoForm(el.dataset.sp);
      });
    });
    // Keep selected species visible; if none selected pick first
    if (!this._selectedThermoSp && this.state.species.length) {
      // Don't auto-select — wait for explicit click
    }
    if (this._selectedThermoSp && !this.state.species.includes(this._selectedThermoSp)) {
      this._selectedThermoSp = null;
      document.getElementById('thermo-form-area').innerHTML = this._emptyFormHtml('🌡️', '化学種を選択してください');
    }
  }

  _getOrCreateThermoData(sp) {
    if (!this.state.thermoData[sp]) {
      const def = JANAF_DEFAULTS[sp];
      this.state.thermoData[sp] = def
        ? JSON.parse(JSON.stringify(def))
        : { molWeight: 28.014, Tlow: 200, Thigh: 6000, Tcommon: 1000,
            highCpCoeffs: [2.5,0,0,0,0,0,5], lowCpCoeffs: [2.5,0,0,0,0,0,5] };
    }
    return this.state.thermoData[sp];
  }

  _renderThermoForm(sp) {
    const area = document.getElementById('thermo-form-area');
    if (!area) return;
    const d = this._getOrCreateThermoData(sp);

    const coeffInputs = (prefix, coeffs) =>
      [0,1,2,3,4,5,6].map(i => `
        <div class="coeff-cell">
          <label class="coeff-label">a${i+1}</label>
          <input type="number" class="form-input coeff-input"
            data-sp="${sp}" data-key="${prefix}" data-idx="${i}"
            value="${fmtNum(coeffs[i])}" step="any">
        </div>`).join('');

    area.innerHTML = `
      <div class="sp-form-card">
        <div class="sp-form-header">
          <span class="sp-form-title">${sp}</span>
          ${JANAF_DEFAULTS[sp]
            ? `<button class="btn btn-secondary btn-sm btn-thermo-preset" data-sp="${sp}">プリセット適用</button>`
            : ''}
          <button class="btn btn-secondary btn-sm btn-thermo-copy" data-sp="${sp}">OpenFOAMコピー</button>
        </div>

        <section class="sp-section">
          <div class="sp-section-title">基本情報</div>
          <div class="form-group">
            <label>分子量 molWeight [g/mol]</label>
            <input type="number" class="form-input sp-field" step="any"
              data-sp="${sp}" data-key="molWeight" value="${d.molWeight}">
          </div>
        </section>

        <section class="sp-section">
          <div class="sp-section-title">温度範囲 [K]</div>
          <div class="sp-row3">
            <div class="form-group">
              <label>Tlow（最低温度）</label>
              <input type="number" class="form-input sp-field" step="1"
                data-sp="${sp}" data-key="Tlow" value="${d.Tlow}">
            </div>
            <div class="form-group">
              <label>Tcommon（共通温度）</label>
              <input type="number" class="form-input sp-field" step="1"
                data-sp="${sp}" data-key="Tcommon" value="${d.Tcommon}">
            </div>
            <div class="form-group">
              <label>Thigh（最高温度）</label>
              <input type="number" class="form-input sp-field" step="1"
                data-sp="${sp}" data-key="Thigh" value="${d.Thigh}">
            </div>
          </div>
        </section>

        <section class="sp-section">
          <div class="sp-section-title">
            高温側 highCpCoeffs
            <span class="sp-section-note">T &gt; Tcommon (${d.Tcommon} K)</span>
          </div>
          <div class="coeff-grid">${coeffInputs('highCpCoeffs', d.highCpCoeffs)}</div>
          <div class="coeff-preview" id="thermo-hi-preview-${sp}"></div>
        </section>

        <section class="sp-section">
          <div class="sp-section-title">
            低温側 lowCpCoeffs
            <span class="sp-section-note">T &lt; Tcommon (${d.Tcommon} K)</span>
          </div>
          <div class="coeff-grid">${coeffInputs('lowCpCoeffs', d.lowCpCoeffs)}</div>
          <div class="coeff-preview" id="thermo-lo-preview-${sp}"></div>
        </section>
      </div>`;

    this._updateThermoPreview(sp);
    this._bindThermoFormEvents(sp);
  }

  _bindThermoFormEvents(sp) {
    const area = document.getElementById('thermo-form-area');
    if (!area) return;

    // Simple scalar fields
    area.querySelectorAll('.sp-field[data-sp="' + sp + '"]').forEach(el => {
      el.addEventListener('input', () => {
        const key = el.dataset.key;
        this.state.thermoData[sp][key] = parseFloat(el.value) || 0;
        if (key === 'Tcommon') this._updateThermoPreview(sp);
      });
    });

    // Coefficient inputs
    area.querySelectorAll('.coeff-input[data-sp="' + sp + '"]').forEach(el => {
      el.addEventListener('input', () => {
        const key = el.dataset.key;
        const idx = parseInt(el.dataset.idx);
        this.state.thermoData[sp][key][idx] = parseFloat(el.value) || 0;
        this._updateThermoPreview(sp);
      });
    });

    // Preset button
    area.querySelector('.btn-thermo-preset')?.addEventListener('click', () => {
      if (!JANAF_DEFAULTS[sp]) return;
      this.state.thermoData[sp] = JSON.parse(JSON.stringify(JANAF_DEFAULTS[sp]));
      this._renderThermoForm(sp);
      setStatus(`${sp}: JANAFプリセットを適用しました`);
    });

    // Copy OpenFOAM block
    area.querySelector('.btn-thermo-copy')?.addEventListener('click', () => {
      navigator.clipboard.writeText(this._buildThermoBlock(sp, this.state.thermoData[sp]));
      setStatus(`${sp} の熱力学ブロックをコピーしました`);
    });
  }

  _updateThermoPreview(sp) {
    const d = this.state.thermoData[sp];
    if (!d) return;
    const cpR = (coeffs, T) =>
      coeffs[0] + coeffs[1]*T + coeffs[2]*T**2 + coeffs[3]*T**3 + coeffs[4]*T**4;
    const R = 8.314; // J/(mol·K)
    const MWkg = d.molWeight / 1000;

    const hiEl = document.getElementById(`thermo-hi-preview-${sp}`);
    const loEl = document.getElementById(`thermo-lo-preview-${sp}`);
    const T_hi = 2000, T_lo = 500;

    if (hiEl) {
      const cp = cpR(d.highCpCoeffs, T_hi) * R / MWkg;
      hiEl.textContent = `T=${T_hi}K: Cp/R = ${cpR(d.highCpCoeffs, T_hi).toFixed(4)} → Cp = ${cp.toFixed(1)} J/(kg·K)`;
    }
    if (loEl) {
      const cp = cpR(d.lowCpCoeffs, T_lo) * R / MWkg;
      loEl.textContent = `T=${T_lo}K: Cp/R = ${cpR(d.lowCpCoeffs, T_lo).toFixed(4)} → Cp = ${cp.toFixed(1)} J/(kg·K)`;
    }
  }

  // ── Transport: species nav ─────────────────────────────────────────────────

  _renderTransportSpList() {
    const listEl = document.getElementById('transport-sp-list');
    if (!listEl) return;
    if (!this.state.species.length) {
      listEl.innerHTML = '<div class="sp-nav-empty">化学種を追加してください</div>';
      return;
    }
    listEl.innerHTML = this.state.species.map(sp => `
      <div class="sp-nav-item${sp === this._selectedTransportSp ? ' active' : ''}" data-sp="${sp}">
        <span class="sp-nav-name">${sp}</span>
        ${TRANSPORT_DEFAULTS[sp] ? '<span class="sp-nav-badge" title="プリセットあり">✓</span>' : ''}
      </div>`).join('');
    listEl.querySelectorAll('.sp-nav-item').forEach(el => {
      el.addEventListener('click', () => {
        this._selectedTransportSp = el.dataset.sp;
        this._renderTransportSpList();
        this._renderTransportForm(el.dataset.sp);
      });
    });
    if (this._selectedTransportSp && !this.state.species.includes(this._selectedTransportSp)) {
      this._selectedTransportSp = null;
      document.getElementById('transport-form-area').innerHTML = this._emptyFormHtml('💨', '化学種を選択してください');
    }
  }

  _getOrCreateTransportData(sp) {
    if (!this.state.transportData[sp]) {
      const def = TRANSPORT_DEFAULTS[sp];
      this.state.transportData[sp] = def ? { ...def } : { As: 1.67e-6, Ts: 170.6 };
    }
    return this.state.transportData[sp];
  }

  _renderTransportForm(sp) {
    const area = document.getElementById('transport-form-area');
    if (!area) return;
    const d = this._getOrCreateTransportData(sp);
    const mu300 = sutherlandMu(d.As, d.Ts, 300);
    const mu800 = sutherlandMu(d.As, d.Ts, 800);
    const mu1500 = sutherlandMu(d.As, d.Ts, 1500);

    area.innerHTML = `
      <div class="sp-form-card">
        <div class="sp-form-header">
          <span class="sp-form-title">${sp}</span>
          ${TRANSPORT_DEFAULTS[sp]
            ? `<button class="btn btn-secondary btn-sm btn-tr-preset" data-sp="${sp}">プリセット適用</button>`
            : ''}
          <button class="btn btn-secondary btn-sm btn-tr-copy" data-sp="${sp}">OpenFOAMコピー</button>
        </div>

        <section class="sp-section">
          <div class="sp-section-title">
            Sutherland 粘性モデル
            <span class="sp-section-note">μ = As√T / (1 + Ts/T)</span>
          </div>
          <div class="form-group">
            <label>As &nbsp;<span class="sp-unit">[kg / (m·s·K<sup>½</sup>)]</span></label>
            <input type="number" class="form-input tr-field" step="any"
              id="tr-As-${sp}" data-sp="${sp}" data-key="As" value="${fmtNum(d.As)}">
          </div>
          <div class="form-group">
            <label>Ts &nbsp;<span class="sp-unit">Sutherland 温度 [K]</span></label>
            <input type="number" class="form-input tr-field" step="any"
              id="tr-Ts-${sp}" data-sp="${sp}" data-key="Ts" value="${d.Ts}">
          </div>
        </section>

        <section class="sp-section">
          <div class="sp-section-title">粘性プレビュー μ [Pa·s]</div>
          <div class="tr-preview-table" id="tr-preview-${sp}">
            ${trPreviewRows(d.As, d.Ts)}
          </div>
        </section>
      </div>`;

    this._bindTransportFormEvents(sp);
  }

  _bindTransportFormEvents(sp) {
    const area = document.getElementById('transport-form-area');
    if (!area) return;

    area.querySelectorAll(`.tr-field[data-sp="${sp}"]`).forEach(el => {
      el.addEventListener('input', () => {
        this.state.transportData[sp][el.dataset.key] = parseFloat(el.value) || 0;
        const prev = document.getElementById(`tr-preview-${sp}`);
        if (prev) prev.innerHTML = trPreviewRows(
          this.state.transportData[sp].As,
          this.state.transportData[sp].Ts,
        );
      });
    });

    area.querySelector('.btn-tr-preset')?.addEventListener('click', () => {
      if (!TRANSPORT_DEFAULTS[sp]) return;
      this.state.transportData[sp] = { ...TRANSPORT_DEFAULTS[sp] };
      this._renderTransportForm(sp);
      setStatus(`${sp}: 輸送プリセットを適用しました`);
    });

    area.querySelector('.btn-tr-copy')?.addEventListener('click', () => {
      const d = this.state.transportData[sp];
      navigator.clipboard.writeText(
        `    ${sp}\n    {\n        transport\n        {\n            As   ${fmtNum(d.As)};\n            Ts   ${d.Ts};\n        }\n    }`
      );
      setStatus(`${sp} の輸送係数ブロックをコピーしました`);
    });
  }

  // ── Preset-all ─────────────────────────────────────────────────────────────

  _applyAllThermoPresets() {
    let applied = 0;
    this.state.species.forEach(sp => {
      if (JANAF_DEFAULTS[sp]) {
        this.state.thermoData[sp] = JSON.parse(JSON.stringify(JANAF_DEFAULTS[sp]));
        applied++;
      }
    });
    this._renderThermoSpList();
    if (this._selectedThermoSp) this._renderThermoForm(this._selectedThermoSp);
    setStatus(`JANAFプリセットを ${applied} 種に適用しました`);
  }

  _applyAllTransportPresets() {
    let applied = 0;
    this.state.species.forEach(sp => {
      if (TRANSPORT_DEFAULTS[sp]) {
        this.state.transportData[sp] = { ...TRANSPORT_DEFAULTS[sp] };
        applied++;
      }
    });
    this._renderTransportSpList();
    if (this._selectedTransportSp) this._renderTransportForm(this._selectedTransportSp);
    setStatus(`輸送プリセットを ${applied} 種に適用しました`);
  }

  // ── Save to file ───────────────────────────────────────────────────────────

  async _saveThermo() {
    if (!this.state.caseDir) { alert('ケースディレクトリを選択してください'); return; }
    if (!this.state.species.length) { alert('化学種を追加してください'); return; }
    const content = this._buildThermoFile();
    const pj = (...a) => window.electron.pathJoin(...a);
    const path = await pj(this.state.caseDir, 'constant', 'thermophysicalProperties');
    const r = await window.electron.writeFile(path, content);
    if (r.success) setStatus(`thermophysicalProperties を保存しました (${this.state.species.length} 種)`);
    else alert(`保存エラー: ${r.error}`);
  }

  async _saveTransport() {
    if (!this.state.caseDir) { alert('ケースディレクトリを選択してください'); return; }
    if (!this.state.species.length) { alert('化学種を追加してください'); return; }
    const content = this._buildTransportFile();
    const pj = (...a) => window.electron.pathJoin(...a);
    const path = await pj(this.state.caseDir, 'constant', 'transportProperties');
    const r = await window.electron.writeFile(path, content);
    if (r.success) setStatus(`transportProperties を保存しました (${this.state.species.length} 種)`);
    else alert(`保存エラー: ${r.error}`);
  }

  // ── OpenFOAM file builders ─────────────────────────────────────────────────

  _buildThermoFile() {
    const header = FOAM_FILE_HEADER('dictionary', 'constant', 'thermophysicalProperties');
    const speciesList = this.state.species.join('\n    ');
    const blocks = this.state.species.map(sp => {
      const d = this._getOrCreateThermoData(sp);
      return this._buildThermoBlock(sp, d);
    }).join('\n\n');

    return `${header}thermoType
{
    type            hePsiThermo;
    mixture         reactingMixture;
    transport       sutherland;
    thermo          janaf;
    energy          sensibleEnthalpy;
    equationOfState perfectGas;
    specie          specie;
}

inertSpecie     N2;

chemistryReader foamChemistryReader;
foamChemistryFile "$FOAM_CASE/constant/reactions";

species
(
    ${speciesList}
);

${blocks}
`;
  }

  _buildThermoBlock(sp, d) {
    const fmt7 = arr => arr.map(v => fmtNum(v)).join(' ');
    return `    ${sp}
    {
        specie
        {
            molWeight   ${d.molWeight};
        }
        thermodynamics
        {
            Tlow        ${d.Tlow};
            Thigh       ${d.Thigh};
            Tcommon     ${d.Tcommon};
            highCpCoeffs ( ${fmt7(d.highCpCoeffs)} );
            lowCpCoeffs  ( ${fmt7(d.lowCpCoeffs)} );
        }
        transport
        {
            As   ${fmtNum(this._getOrCreateTransportData(sp).As)};
            Ts   ${this._getOrCreateTransportData(sp).Ts};
        }
    }`;
  }

  _buildTransportFile() {
    const header = FOAM_FILE_HEADER('dictionary', 'constant', 'transportProperties');
    const rows = this.state.species.map(sp => {
      const d = this._getOrCreateTransportData(sp);
      return `    ${sp.padEnd(6)} { As ${fmtNum(d.As)}; Ts ${d.Ts}; }`;
    }).join('\n');
    const speciesList = this.state.species.join('\n    ');
    return `${header}// Sutherland transport: mu = As*sqrt(T) / (1 + Ts/T)
// As [kg/(m s K^0.5)], Ts [K]

species
(
    ${speciesList}
);

${rows}
`;
  }

  // ── Helper ─────────────────────────────────────────────────────────────────

  _emptyFormHtml(icon, msg) {
    return `<div class="sp-empty"><div class="hint-icon" style="font-size:36px;opacity:.3;">${icon}</div><p>${msg}</p></div>`;
  }

  _generateSolverTemplate() {
    const solver  = document.getElementById('mod-solver-select')?.value || 'reactingFoam';
    const modType = document.getElementById('mod-type-select')?.value   || 'sourceTerm';
    const editor  = document.getElementById('solver-mod-editor');
    const fileEl  = document.getElementById('mod-code-filename');

    const templates = SOLVER_TEMPLATES[solver] || SOLVER_TEMPLATES.reactingFoam;
    const fn        = templates[modType];
    if (!fn) { editor.value = '// このソルバー/タイプの組み合わせはサポートされていません'; return; }

    const fileNames = {
      sourceTerm: `${solver}_sourceTerm.C`,
      customBC:   `customInletFvPatchVectorField.H`,
      customModel:`myEDC.H`,
      postHook:   `customPostProcess.H`,
    };

    editor.value    = fn(solver);
    fileEl.textContent = fileNames[modType] || 'template.C';
    setStatus(`${solver} / ${modType} のコードテンプレートを生成しました`);

    // Enable deploy/wmake once code is generated
    this._enableDeployButtons(true);
    this._updateDeployDirHint();
  }

  // ── Deploy path resolution ─────────────────────────────────────────────────

  async _resolveDeployPath() {
    const solver  = document.getElementById('mod-solver-select')?.value || 'reactingFoam';
    const dirInput = document.getElementById('mod-deploy-dir');
    if (!dirInput) return;

    // Try $FOAM_SOLVERS
    const result = await window.electron.resolveOFVar('FOAM_SOLVERS');
    if (result.success) {
      dirInput.value = `${result.value}/${solver}`;
      this._setBuildStatus('idle', `$FOAM_SOLVERS = ${result.value}`);
      if (result.sourcedFrom) {
        this._appendBuildLog(`[情報] OpenFOAM環境を検出: ${result.sourcedFrom}\n`, 'info');
      }
    } else {
      // Try $WM_PROJECT_DIR/applications/solvers
      const wm = await window.electron.resolveOFVar('WM_PROJECT_DIR');
      if (wm.success) {
        dirInput.value = `${wm.value}/applications/solvers/${solver}`;
      } else {
        dirInput.value = `/opt/openfoam11/applications/solvers/${solver}`;
        this._appendBuildLog(
          `[警告] $FOAM_SOLVERS が未設定です。\n` +
          `OpenFOAMがインストールされているか確認してください。\n` +
          `手動でパスを入力することもできます。\n`, 'warn');
      }
      this._setBuildStatus('warn', '$FOAM_SOLVERS 未検出 — パスを確認してください');
    }
    this._updateDeployDirHint();
  }

  _updateDeployDirHint() {
    const solver  = document.getElementById('mod-solver-select')?.value || '';
    const dirInput = document.getElementById('mod-deploy-dir');
    const dest     = document.getElementById('mod-dest-path');
    const filename = document.getElementById('mod-code-filename')?.textContent || 'template.C';
    if (dest && dirInput) {
      dest.textContent = dirInput.value ? `→ ${dirInput.value}/${filename}` : '';
    }
  }

  async _browseDeployDir() {
    const { filePicker } = await import('./file-picker.js');
    const result = await filePicker.openDir({ title: '配置先ディレクトリを選択' });
    if (!result.canceled && result.filePaths.length) {
      const input = document.getElementById('mod-deploy-dir');
      if (input) { input.value = result.filePaths[0]; this._updateDeployDirHint(); }
      this._enableDeployButtons(true);
    }
  }

  _enableDeployButtons(on) {
    document.getElementById('btn-deploy-code').disabled = !on;
    document.getElementById('btn-wmake').disabled       = !on;
  }

  // ── Deploy code ────────────────────────────────────────────────────────────

  async _deployCode() {
    const editor   = document.getElementById('solver-mod-editor');
    const dirInput = document.getElementById('mod-deploy-dir');
    const filename = document.getElementById('mod-code-filename')?.textContent || 'template.C';

    if (!editor?.value.trim()) { alert('先にテンプレートを生成してください'); return; }
    const deployDir = dirInput?.value.trim();
    if (!deployDir)            { alert('配置先ディレクトリを入力または解決してください'); return; }

    const destPath = `${deployDir}/${filename}`;

    // ── 確認ダイアログ ──────────────────────────────────────────────────────
    const confirmed = await this._showDeployConfirm(deployDir, filename, destPath);
    if (!confirmed) { setStatus('配置をキャンセルしました'); return; }

    // Write code to a temp location first, then copy
    const tempPath = `/tmp/flowforge_${filename}`;
    const writeResult = await window.electron.writeFile(tempPath, editor.value);
    if (!writeResult.success) {
      this._appendBuildLog(`[エラー] 一時ファイル書き込み失敗: ${writeResult.error}\n`, 'err');
      return;
    }

    // Ensure destination directory exists
    const mkdirResult = await window.electron.mkdir(deployDir);
    if (!mkdirResult.success) {
      this._appendBuildLog(`[エラー] ディレクトリ作成失敗: ${mkdirResult.error}\n`, 'err');
      this._appendBuildLog(`[ヒント] sudo mkdir -p "${deployDir}" を手動で実行してください\n`, 'warn');
      return;
    }

    const copyResult = await window.electron.copyFile(tempPath, destPath);
    if (copyResult.success) {
      this._appendBuildLog(`[成功] ファイルを配置しました:\n  ${destPath}\n`, 'ok');
      this._setBuildStatus('ok', `配置完了: ${destPath}`);
      setStatus(`ソルバーに配置しました: ${destPath}`);
    } else {
      this._appendBuildLog(`[エラー] コピー失敗: ${copyResult.error}\n`, 'err');
      this._appendBuildLog(
        `[ヒント] 書き込み権限がない場合は以下を試してください:\n` +
        `  sudo cp "${tempPath}" "${destPath}"\n`, 'warn');
      this._setBuildStatus('err', `配置失敗: ${copyResult.error}`);
    }
  }

  async _showDeployConfirm(deployDir, filename, destPath) {
    return new Promise((resolve) => {
      // Remove any existing confirm modal
      document.getElementById('deploy-confirm-modal')?.remove();

      const modal = document.createElement('div');
      modal.id = 'deploy-confirm-modal';
      modal.className = 'deploy-confirm-overlay';
      modal.innerHTML = `
        <div class="deploy-confirm-dialog">
          <div class="deploy-confirm-title">📁 ソルバーへの配置確認</div>
          <div class="deploy-confirm-body">
            <div class="deploy-confirm-row">
              <span class="deploy-confirm-label">ファイル名</span>
              <code class="deploy-confirm-value">${filename}</code>
            </div>
            <div class="deploy-confirm-row">
              <span class="deploy-confirm-label">配置先</span>
              <code class="deploy-confirm-value deploy-confirm-path">${destPath}</code>
            </div>
            <div class="deploy-confirm-warn">
              既存のファイルは上書きされます。続行しますか？
            </div>
          </div>
          <div class="deploy-confirm-actions">
            <button id="deploy-confirm-cancel" class="btn btn-secondary">キャンセル</button>
            <button id="deploy-confirm-ok"     class="btn btn-primary">配置する</button>
          </div>
        </div>`;

      document.body.appendChild(modal);

      const cleanup = () => { modal.remove(); };
      document.getElementById('deploy-confirm-ok').addEventListener('click', () => {
        cleanup(); resolve(true);
      });
      document.getElementById('deploy-confirm-cancel').addEventListener('click', () => {
        cleanup(); resolve(false);
      });
      modal.addEventListener('click', (e) => {
        if (e.target === modal) { cleanup(); resolve(false); }
      });
    });
  }

  // ── wmake / wclean ─────────────────────────────────────────────────────────

  async _runWmake() {
    const dirInput = document.getElementById('mod-deploy-dir');
    const deployDir = dirInput?.value.trim();
    if (!deployDir) { alert('配置先ディレクトリを指定してください'); return; }

    const exists = await window.electron.exists(deployDir);
    if (!exists) {
      this._appendBuildLog(`[エラー] ディレクトリが存在しません: ${deployDir}\n先に「ソルバーに配置」を実行してください\n`, 'err');
      return;
    }

    this._setBuildStatus('running', 'wmake 実行中...');
    this._appendBuildLog(`\n${'─'.repeat(60)}\n▶ wmake  (${deployDir})\n${'─'.repeat(60)}\n`, 'info');

    document.getElementById('btn-wmake').disabled = true;

    this._wmakeProcId = `wmake-${Date.now()}`;
    const result = await window.electron.spawnProcess({
      id:  this._wmakeProcId,
      cmd: 'wmake',
      args: [],
      cwd: deployDir,
    });

    if (!result.success) {
      this._appendBuildLog(`[エラー] wmake の起動失敗: ${result.error}\n`, 'err');
      this._appendBuildLog(
        `[ヒント] OpenFOAM環境が設定されているか確認してください:\n` +
        `  source /opt/openfoam11/etc/bashrc\n`, 'warn');
      this._setBuildStatus('err', `wmake 起動失敗: ${result.error}`);
      document.getElementById('btn-wmake').disabled = false;
    }
  }

  async _runWclean() {
    const dirInput  = document.getElementById('mod-deploy-dir');
    const deployDir = dirInput?.value.trim();
    if (!deployDir) { alert('配置先ディレクトリを指定してください'); return; }

    this._appendBuildLog(`\n▶ wclean  (${deployDir})\n`, 'info');
    const id = `wclean-${Date.now()}`;
    await window.electron.spawnProcess({ id, cmd: 'wclean', args: [], cwd: deployDir });
    setStatus('wclean を実行しました');
  }

  // ── Build log & process event listeners ───────────────────────────────────

  _listenBuildEvents() {
    window.electron.on('process:stdout', (_event, data) => {
      if (!this._isBuildProcess(data.id)) return;
      this._appendBuildLog(data.data, this._classifyLine(data.data));
    });

    window.electron.on('process:stderr', (_event, data) => {
      if (!this._isBuildProcess(data.id)) return;
      this._appendBuildLog(data.data, 'err');
    });

    window.electron.on('process:exit', (_event, data) => {
      if (!this._isBuildProcess(data.id)) return;
      const ok = data.code === 0;
      if (data.id.startsWith('wmake')) {
        const label  = ok ? '✅ コンパイル成功' : '❌ コンパイル失敗';
        const detail = ok
          ? '新しいソルバーが使用できます。OpenFOAMを再起動してください。'
          : `終了コード: ${data.code} — エラーを確認してください`;
        this._appendBuildLog(`\n${label}\n${detail}\n`, ok ? 'ok' : 'err');
        this._setBuildStatus(ok ? 'ok' : 'err', label);
        document.getElementById('btn-wmake').disabled = false;
        setStatus(label);
      }
    });
  }

  _isBuildProcess(id) {
    return id === this._wmakeProcId ||
           (typeof id === 'string' && (id.startsWith('wmake') || id.startsWith('wclean')));
  }

  _classifyLine(text) {
    if (/error:/i.test(text))   return 'err';
    if (/warning:/i.test(text)) return 'warn';
    if (/Making|Linking|Compiling/i.test(text)) return 'info';
    return '';
  }

  _appendBuildLog(text, type = '') {
    const log = document.getElementById('mod-build-log');
    if (!log) return;
    const line = document.createElement('div');
    line.className = `build-line${type ? ' build-' + type : ''}`;
    line.textContent = text;
    log.appendChild(line);
    log.scrollTop = log.scrollHeight;
  }

  _setBuildStatus(state, text) {
    const el = document.getElementById('mod-build-status');
    if (!el) return;
    el.className = `mod-build-status ${state}`;
    el.textContent = text;
  }
}

// ─── Module-level utilities ───────────────────────────────────────────────────

/** Format a number for OpenFOAM: use scientific notation for small/large values */
function fmtNum(v) {
  if (v === 0) return '0';
  const abs = Math.abs(v);
  if (abs !== 0 && (abs < 0.001 || abs >= 1e6)) {
    return v.toExponential(8).replace(/\.?0+e/, 'e').replace('e+', 'e+').replace('e-0', 'e-').replace('e+0', 'e+');
  }
  return String(parseFloat(v.toPrecision(10)));
}

/** Sutherland viscosity: mu = As * sqrt(T) / (1 + Ts/T) */
function sutherlandMu(As, Ts, T) {
  return As * Math.sqrt(T) / (1 + Ts / T);
}

/** Build transport preview table rows for a range of temperatures */
function trPreviewRows(As, Ts) {
  const temps = [300, 500, 800, 1000, 1500, 2000];
  const rows  = temps.map(T => {
    const mu = sutherlandMu(As, Ts, T);
    return `<div class="tr-prev-row">
      <span class="tr-prev-T">${T} K</span>
      <span class="tr-prev-mu">${mu.toExponential(4)} Pa·s</span>
    </div>`;
  }).join('');
  return rows;
}

/** Minimal FoamFile header */
function FOAM_FILE_HEADER(cls, location, obj) {
  return `/*--------------------------------*- C++ -*----------------------------------*\\
  =========                 |
  \\\\      /  F ield         | OpenFOAM: The Open Source CFD Toolbox
   \\\\    /   O peration     |
    \\\\  /    A nd           |
     \\\\/     M anipulation  |
\\*---------------------------------------------------------------------------*/
FoamFile
{
    format      ascii;
    class       ${cls};
    location    "${location}";
    object      ${obj};
}
// * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * //

`;
}
