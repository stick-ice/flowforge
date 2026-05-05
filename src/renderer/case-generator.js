/**
 * case-generator.js — UI layer for OpenFOAM case generation and BC editor
 */

import { generateCase } from '../openfoam/generators.js';
import { setStatus } from './app.js';

const FIELDS_BY_SOLVER = {
  simpleFoam:        ['U', 'p', 'k', 'omega', 'nut'],
  icoFoam:           ['U', 'p'],
  pisoFoam:          ['U', 'p', 'k', 'omega', 'nut'],
  pimpleFoam:        ['U', 'p', 'k', 'omega', 'nut'],
  rhoSimpleFoam:     ['U', 'p', 'T', 'k', 'omega', 'nut'],
  rhoPimpleFoam:     ['U', 'p', 'T', 'k', 'omega', 'nut'],
  buoyantSimpleFoam: ['U', 'p', 'p_rgh', 'T', 'k', 'omega', 'nut', 'alphat'],
  buoyantPimpleFoam: ['U', 'p', 'p_rgh', 'T', 'k', 'omega', 'nut', 'alphat'],
  reactingFoam:      ['U', 'p', 'T', 'k', 'epsilon', 'nut', 'Yi'],
  fireFoam:          ['U', 'p', 'T', 'k', 'epsilon', 'nut', 'Yi'],
  interFoam:         ['U', 'p_rgh', 'alpha.water'],
};

const BC_TYPES_BY_FIELD = {
  U: [
    { label: 'fixedValue (固定速度)', type: 'fixedValue', extra: { value: 'uniform (0 0 0)' } },
    { label: 'noSlip (壁面)', type: 'noSlip' },
    { label: 'zeroGradient', type: 'zeroGradient' },
    { label: 'slip (slip壁)', type: 'slip' },
    { label: 'symmetry', type: 'symmetry' },
    { label: 'empty (2D)', type: 'empty' },
    { label: 'inletOutlet', type: 'inletOutlet', extra: { inletValue: 'uniform (0 0 0)', value: 'uniform (0 0 0)' } },
    { label: 'pressureInletVelocity', type: 'pressureInletVelocity', extra: { value: 'uniform (0 0 0)' } },
  ],
  p: [
    { label: 'fixedValue (圧力固定)', type: 'fixedValue', extra: { value: 'uniform 0' } },
    { label: 'zeroGradient', type: 'zeroGradient' },
    { label: 'symmetry', type: 'symmetry' },
    { label: 'empty', type: 'empty' },
    { label: 'totalPressure', type: 'totalPressure', extra: { p0: 'uniform 0', value: 'uniform 0' } },
    { label: 'freestreamPressure', type: 'freestreamPressure' },
  ],
  T: [
    { label: 'fixedValue (温度固定)', type: 'fixedValue', extra: { value: 'uniform 293' } },
    { label: 'zeroGradient (断熱壁)', type: 'zeroGradient' },
    { label: 'fixedGradient (熱流束)', type: 'fixedGradient', extra: { gradient: 'uniform 0' } },
    { label: 'inletOutlet', type: 'inletOutlet', extra: { inletValue: 'uniform 293', value: 'uniform 293' } },
    { label: 'symmetry', type: 'symmetry' },
    { label: 'empty', type: 'empty' },
  ],
  k: [
    { label: 'fixedValue', type: 'fixedValue', extra: { value: 'uniform 0.1' } },
    { label: 'kqRWallFunction (壁)', type: 'kqRWallFunction', extra: { value: 'uniform 0' } },
    { label: 'zeroGradient', type: 'zeroGradient' },
    { label: 'symmetry', type: 'symmetry' },
    { label: 'empty', type: 'empty' },
  ],
  epsilon: [
    { label: 'fixedValue', type: 'fixedValue', extra: { value: 'uniform 0.1' } },
    { label: 'epsilonWallFunction (壁)', type: 'epsilonWallFunction', extra: { value: 'uniform 0' } },
    { label: 'zeroGradient', type: 'zeroGradient' },
    { label: 'symmetry', type: 'symmetry' },
    { label: 'empty', type: 'empty' },
  ],
  omega: [
    { label: 'fixedValue', type: 'fixedValue', extra: { value: 'uniform 100' } },
    { label: 'omegaWallFunction (壁)', type: 'omegaWallFunction', extra: { value: 'uniform 0' } },
    { label: 'zeroGradient', type: 'zeroGradient' },
    { label: 'symmetry', type: 'symmetry' },
    { label: 'empty', type: 'empty' },
  ],
  nut: [
    { label: 'nutkWallFunction (壁・高Re)', type: 'nutkWallFunction', extra: { value: 'uniform 0' } },
    { label: 'nutLowReWallFunction (壁・低Re)', type: 'nutLowReWallFunction', extra: { value: 'uniform 0' } },
    { label: 'calculated (流入/流出)', type: 'calculated', extra: { value: 'uniform 0' } },
    { label: 'fixedValue', type: 'fixedValue', extra: { value: 'uniform 0' } },
    { label: 'symmetry', type: 'symmetry' },
    { label: 'empty', type: 'empty' },
  ],
};

export class CaseGenerator {
  constructor(state) {
    this.state = state;
    this._selectedPatch = null;
    this._selectedField = null;
    this._bcAbort = null;   // AbortController for the current form's event listeners
    this._bindUI();
    document.addEventListener('case-settings-loaded', () => this.renderBCEditor());
  }

  /**
   * Flush the currently-displayed BC form to state.bc before generating.
   * This catches any in-progress edits that the user hasn't explicitly applied.
   */
  flushCurrentBC() {
    if (!this._selectedPatch || !this._selectedField) return;
    const area      = document.getElementById('bc-editor-area');
    const typeSelect = area?.querySelector('#bc-type-select');
    if (!typeSelect) return;

    const patchName = this._selectedPatch;
    const field     = this._selectedField;
    const type      = typeSelect.value;
    if (!type) return;

    const extras = {};
    area.querySelectorAll('.bc-extra-input').forEach(el => {
      extras[el.dataset.key] = el.value;
    });
    if (!this.state.bc[patchName]) this.state.bc[patchName] = {};
    this.state.bc[patchName][field] = { type, ...extras };
  }

  async generateAll() {
    const { caseDir, settings, patches, bc, species, reactions, stlBbox, stlPath } = this.state;
    if (!caseDir) { alert('ケースディレクトリを選択してください'); return; }

    // Flush any unsaved BC form edits before reading state.bc
    this.flushCurrentBC();

    // snappyHexMesh requires an STL file
    if (settings.meshType === 'snappyHexMesh' && !stlPath) {
      alert('snappyHexMesh を使用するにはモデルタブでSTLファイルをインポートしてください。');
      return;
    }

    setStatus('ケースファイルを生成中...');
    try {
      await generateCase(caseDir, settings, patches, bc, species, reactions, stlBbox, stlPath);
      setStatus(`✓ ケース生成完了: ${caseDir}`);
      alert('ケースファイルの生成が完了しました！');
    } catch (err) {
      setStatus(`エラー: ${err.message}`);
      alert(`生成エラー: ${err.message}`);
    }
  }

  // ── BC Editor ─────────────────────────────────────────────────────────────

  renderBCEditor() {
    this._renderPatchList();
    this._renderFieldList();
  }

  _renderPatchList() {
    const listEl = document.getElementById('bc-patch-list');
    if (!listEl) return;
    listEl.innerHTML = '';

    if (!this.state.patches.length) {
      listEl.innerHTML = '<div class="empty-state">パッチがありません</div>';
      return;
    }

    this.state.patches.forEach(p => {
      const btn = document.createElement('button');
      btn.className = `field-btn${this._selectedPatch === p.patchName ? ' active' : ''}`;
      btn.innerHTML = `<span class="patch-color-dot" style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${p.color};margin-right:6px;"></span>${p.patchName}`;
      btn.addEventListener('click', () => {
        this._selectedPatch = p.patchName;
        this._renderPatchList();
        this._renderBCForm();
      });
      listEl.appendChild(btn);
    });
  }

  _renderFieldList() {
    const listEl = document.getElementById('bc-field-list');
    if (!listEl) return;
    listEl.innerHTML = '';
    const solver = this.state.settings.solver;
    const fields = FIELDS_BY_SOLVER[solver] || ['U', 'p'];
    fields.forEach(f => {
      const btn = document.createElement('button');
      btn.className = `field-btn${this._selectedField === f ? ' active' : ''}`;
      btn.textContent = f;
      btn.addEventListener('click', () => {
        this._selectedField = f;
        this._renderFieldList();
        this._renderBCForm();
      });
      listEl.appendChild(btn);
    });
  }

  _renderBCForm() {
    const area = document.getElementById('bc-editor-area');
    if (!area) return;
    if (!this._selectedPatch || !this._selectedField) {
      area.innerHTML = '<div class="empty-state-large"><p>パッチと変数を選択してください</p></div>';
      return;
    }

    // ── Cancel any listeners from the previous form ───────────────────────────
    // Without this, each call adds a new 'input' listener to the persistent
    // `area` element. Old listeners retain the old patchName closure and fire
    // alongside the new one, silently overwriting other patches' BC state.
    if (this._bcAbort) this._bcAbort.abort();
    this._bcAbort = new AbortController();
    const { signal } = this._bcAbort;

    const patchName = this._selectedPatch;
    const field     = this._selectedField;
    const bcTypes   = BC_TYPES_BY_FIELD[field] || [];

    // null means "not yet configured by the user" — distinct from an empty object.
    const stored = this.state.bc[patchName]?.[field] ?? null;

    const opts = bcTypes.map(t =>
      `<option value="${t.type}"${stored?.type === t.type ? ' selected' : ''}>${t.label}</option>`
    ).join('');

    area.innerHTML = `
      <div class="bc-card">
        <h4>${patchName} / ${field}</h4>
        <div class="form-group">
          <label>境界条件タイプ</label>
          <select id="bc-type-select" class="form-input">${opts}</select>
        </div>
        <div id="bc-extra-fields" class="form-group"></div>
        <button id="btn-apply-bc" class="btn btn-primary">適用</button>
        <div id="bc-preview" class="mt8" style="font-family:monospace;font-size:11px;color:#8888aa;white-space:pre;"></div>
      </div>`;

    const typeSelect = document.getElementById('bc-type-select');

    /** Write the current form values into state.bc for this patch/field only. */
    const saveCurrentBC = () => {
      const type   = typeSelect.value;
      const extras = {};
      // Scope to `area` — never reads inputs from other patch forms.
      area.querySelectorAll('.bc-extra-input').forEach(el => {
        extras[el.dataset.key] = el.value;
      });
      if (!this.state.bc[patchName]) this.state.bc[patchName] = {};
      this.state.bc[patchName][field] = { type, ...extras };
    };

    const updatePreview = () => {
      const prev = document.getElementById('bc-preview');
      if (!prev) return;
      const type   = typeSelect.value;
      const extras = [...area.querySelectorAll('.bc-extra-input')]
        .map(el => `        ${el.dataset.key.padEnd(20)} ${el.value};`).join('\n');
      prev.textContent =
        `    ${patchName}\n    {\n        type            ${type};\n${extras}\n    }`;
    };

    /**
     * Re-render the extra fields panel.
     * @param {boolean} typeChanged - true when the user switched the type dropdown.
     *   When true, we use the new type's defaults (not stored values) because the
     *   stored extra keys belong to the old type and would be meaningless.
     */
    const renderExtra = (typeChanged = false) => {
      const selected = bcTypes.find(t => t.type === typeSelect.value);
      const extraEl  = document.getElementById('bc-extra-fields');

      // Only carry over stored extra values when the type hasn't changed AND the
      // stored type matches what's currently displayed. Otherwise use BC defaults.
      const useStored = !typeChanged && stored?.type === typeSelect.value;
      const extra = { ...(selected?.extra || {}), ...(useStored ? stored : {}) };
      delete extra.type;

      extraEl.innerHTML = Object.entries(extra).map(([k, v]) => `
        <div class="form-group"><label>${k}</label>
          <input type="text" class="form-input bc-extra-input" data-key="${k}" value="${v}">
        </div>`).join('');
      updatePreview();
      // Do NOT call saveCurrentBC() here. Merely displaying a patch's form must
      // not write anything to state — only explicit user interaction should save.
    };

    typeSelect.addEventListener('change', () => {
      renderExtra(true);
      saveCurrentBC();   // user explicitly chose a new type → save immediately
    });

    // AbortController ensures this listener is removed when the form is replaced,
    // so it never fires for a stale patchName closure.
    area.addEventListener('input', e => {
      if (e.target.classList.contains('bc-extra-input')) {
        updatePreview();
        saveCurrentBC();
      }
    }, { signal });

    // Also save on blur (covers paste/autofill scenarios where input may not fire)
    area.addEventListener('change', e => {
      if (e.target.classList.contains('bc-extra-input')) {
        saveCurrentBC();
      }
    }, { signal });

    document.getElementById('btn-apply-bc').addEventListener('click', () => {
      saveCurrentBC();
      setStatus(`BC設定: ${patchName}/${field} = ${typeSelect.value}`);
    });

    renderExtra(false);
  }

  _bindUI() {
    // btn-generate-case is handled by app.js (which calls collectSettingsFromUI first)
  }
}
