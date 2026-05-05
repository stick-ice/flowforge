/**
 * patch-editor.js — Face-level STL patch selection and OpenFOAM patch naming
 *
 * Selection model
 * ───────────────
 * this._sel  Map<meshUUID, Set<faceIndex>>
 *
 * Selection modes
 * ───────────────
 * 'face'  — click selects one triangle; Shift adds/removes it
 * 'smart' — BFS flood-fill: expands to adjacent triangles whose face-normal
 *            angle difference ≤ threshold; Shift adds to existing selection
 * 'group' — click selects all triangles in the mesh (STL solid)
 *
 * Adjacency precomputation  (_precomputeAdjacency)
 * ────────────────────────────────────────────────
 * Runs once after each geometry change (load / patch split).
 * Builds:
 *   mesh.userData.adjacency   – Array<Array<number>>  face→neighbor face indices
 *   mesh.userData.faceNormals – Float32Array(N×3)      per-face unit normals
 *
 * Edge detection uses quantized vertex position strings to find shared edges
 * between STL triangles that don't share vertex objects (STL has no shared verts).
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { setStatus } from './app.js';
import { parseSTL }  from './stl-viewer.js';

const PATCH_COLORS = [
  0x4fc3f7, 0x81c784, 0xff8a65, 0xba68c8, 0xffd54f,
  0x4dd0e1, 0xf06292, 0xa5d6a7, 0xffb74d, 0x90caf9,
];
let _colorIdx = 0;
const nextColor = () => PATCH_COLORS[_colorIdx++ % PATCH_COLORS.length];

// ─── Triangle fingerprint (for STL restore) ───────────────────────────────────

// Converts one triangle (9 values starting at `base`) to a canonical string.
// Always passes through Float32 so ASCII and binary STLs compare consistently.
function _triKey(arr, base) {
  const t = new Float32Array(9);
  for (let i = 0; i < 9; i++) t[i] = arr[base + i];
  return t.join(',');
}

// ─── Patch state persistence helpers ─────────────────────────────────────────

const STORAGE_PREFIX = 'ff_patches:';

function _storageKey(stlPath) {
  return STORAGE_PREFIX + (stlPath || '__default__');
}

/** Encode Float32Array as base64 for compact localStorage storage */
function _f32ToB64(arr) {
  const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
  let s = '';
  // Process in chunks to avoid stack overflow on large arrays
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}

function _b64ToF32(b64) {
  const s    = atob(b64);
  const bytes = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i);
  return new Float32Array(bytes.buffer);
}

// ─── Adjacency & normal precomputation ───────────────────────────────────────

/**
 * Precompute face adjacency and per-face normals for mesh.
 * Results stored in mesh.userData.{adjacency, faceNormals}.
 *
 * Algorithm:
 *  1. Quantize every vertex position to an integer triple (1e5 precision).
 *  2. Build edgeKey → [faceA, faceB, ...] map.
 *     edgeKey = sorted(vkeyA, vkeyB) so orientation doesn't matter.
 *  3. For each edge shared by ≥2 faces, those faces are neighbors.
 *  4. Compute face normals from cross product of edge vectors.
 */
function precomputeAdjacency(mesh) {
  const pos      = mesh.geometry.attributes.position.array;
  const N        = pos.length / 9;   // number of triangles
  const PREC     = 1e5;

  const vk = (x, y, z) =>
    `${Math.round(x * PREC)},${Math.round(y * PREC)},${Math.round(z * PREC)}`;

  // edge → face list
  const edgeMap = new Map();
  for (let fi = 0; fi < N; fi++) {
    const b  = fi * 9;
    const v0 = vk(pos[b],   pos[b+1], pos[b+2]);
    const v1 = vk(pos[b+3], pos[b+4], pos[b+5]);
    const v2 = vk(pos[b+6], pos[b+7], pos[b+8]);
    const vs = [v0, v1, v2];
    for (let e = 0; e < 3; e++) {
      const a = vs[e], bb = vs[(e + 1) % 3];
      const ek = a < bb ? `${a}|${bb}` : `${bb}|${a}`;
      let list = edgeMap.get(ek);
      if (!list) { list = []; edgeMap.set(ek, list); }
      list.push(fi);
    }
  }

  // build adjacency array
  const adjacency = new Array(N);
  for (let i = 0; i < N; i++) adjacency[i] = [];
  for (const faces of edgeMap.values()) {
    for (let a = 0; a < faces.length; a++) {
      for (let b = a + 1; b < faces.length; b++) {
        adjacency[faces[a]].push(faces[b]);
        adjacency[faces[b]].push(faces[a]);
      }
    }
  }

  // per-face normals from vertex cross product
  const faceNormals = new Float32Array(N * 3);
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const fn = new THREE.Vector3();
  for (let fi = 0; fi < N; fi++) {
    const b = fi * 9;
    e1.set(pos[b+3]-pos[b],   pos[b+4]-pos[b+1], pos[b+5]-pos[b+2]);
    e2.set(pos[b+6]-pos[b],   pos[b+7]-pos[b+1], pos[b+8]-pos[b+2]);
    fn.crossVectors(e1, e2).normalize();
    faceNormals[fi*3]   = fn.x;
    faceNormals[fi*3+1] = fn.y;
    faceNormals[fi*3+2] = fn.z;
  }

  mesh.userData.adjacency   = adjacency;
  mesh.userData.faceNormals = faceNormals;
}

// ─── BFS smart selection ──────────────────────────────────────────────────────

/**
 * Flood-fill selection using BFS.
 * Expands from startFaceIdx to all reachable neighbors where
 * dot(currentNormal, neighborNormal) >= cos(thresholdDeg).
 *
 * Comparing the CURRENT face's normal (not the seed's) allows gradual
 * curves to be selected in full, while sharp feature edges stop expansion.
 *
 * Uses an index pointer instead of Array.shift() for O(n) BFS.
 */
function smartSelectBFS(mesh, startFaceIdx, thresholdDeg) {
  const { adjacency, faceNormals } = mesh.userData;
  if (!adjacency || !faceNormals) return new Set([startFaceIdx]);

  const cosThresh = Math.cos((thresholdDeg * Math.PI) / 180);
  const result    = new Set([startFaceIdx]);
  const queue     = [startFaceIdx];
  let   head      = 0;

  while (head < queue.length) {
    const fi = queue[head++];
    const nx = faceNormals[fi * 3];
    const ny = faceNormals[fi * 3 + 1];
    const nz = faceNormals[fi * 3 + 2];

    for (const ni of adjacency[fi]) {
      if (result.has(ni)) continue;
      const dot = nx * faceNormals[ni * 3]
                + ny * faceNormals[ni * 3 + 1]
                + nz * faceNormals[ni * 3 + 2];
      if (dot >= cosThresh) {
        result.add(ni);
        queue.push(ni);
      }
    }
  }
  return result;
}

// ─── PatchEditor class ────────────────────────────────────────────────────────

export class PatchEditor {
  constructor(containerId, state, stlViewer) {
    this.containerId = containerId;
    this.state       = state;
    this.stlViewer   = stlViewer;

    this._sel              = new Map();   // Map<meshUUID, Set<faceIndex>>
    this._selMode          = 'face';      // 'face' | 'smart' | 'group'
    this._selectedPatchIdx = null;

    this.scene       = null;
    this.camera      = null;
    this.renderer    = null;
    this.controls    = null;
    this.modelGroup  = null;
    this.gridHelper  = null;
    this._selOverlay = null;
    this._mouseDownPos = null;
    this._ready      = false;

    this._initViewport();
    this._bindUI();

    document.addEventListener('stl-loaded', () => {
      const stlPath  = this.state.stlPath;
      const restored = stlPath ? this._loadSavedState(stlPath) : false;
      if (!restored) this._syncFromSTLViewer();
      this._renderPatchList();
    });
  }

  // ── Viewport ───────────────────────────────────────────────────────────────

  _initViewport() {
    const container = document.getElementById(this.containerId);
    if (!container) return;

    const w = container.clientWidth  || 800;
    const h = container.clientHeight || 600;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0d0d1a);

    this.camera = new THREE.PerspectiveCamera(45, w / h, 0.01, 1000);
    this.camera.position.set(3, 2, 4);

    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(w, h);
    container.appendChild(this.renderer.domElement);

    const ambient  = new THREE.AmbientLight(0xffffff, 0.6);
    const dirLight = new THREE.DirectionalLight(0xffffff, 1.5);
    dirLight.position.set(5, 8, 6);
    const fill = new THREE.DirectionalLight(0x8899bb, 0.4);
    fill.position.set(-4, -2, -4);
    this.scene.add(ambient, dirLight, fill);

    this.gridHelper = new THREE.GridHelper(10, 20, 0x4444aa, 0x333377);
    this.scene.add(this.gridHelper);

    this.modelGroup = new THREE.Group();
    this.scene.add(this.modelGroup);

    // Selection overlay — rendered on top, no depth test
    this._selOverlay = new THREE.Mesh(
      new THREE.BufferGeometry(),
      new THREE.MeshBasicMaterial({
        color: 0xffcc00,
        side: THREE.DoubleSide,
        depthTest: false,
        transparent: true,
        opacity: 0.55,
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
      }),
    );
    this._selOverlay.renderOrder = 1;
    this.scene.add(this._selOverlay);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.1;

    const ro = new ResizeObserver(() => {
      const cw = container.clientWidth, ch = container.clientHeight;
      if (!cw || !ch) return;
      this.camera.aspect = cw / ch;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(cw, ch);
    });
    ro.observe(container);

    this.renderer.setAnimationLoop(() => {
      this.controls?.update();
      this.renderer.render(this.scene, this.camera);
    });

    this.renderer.domElement.addEventListener('mousedown', e => {
      this._mouseDownPos = { x: e.clientX, y: e.clientY };
    });
    this.renderer.domElement.addEventListener('click', e => this._onClick(e));

    this._ready = true;
  }

  // ── Sync from STL viewer ───────────────────────────────────────────────────

  refreshViewport() {
    // If patches already have stored vertices, rebuild from state (preserves splits & colors).
    // Otherwise fall back to a fresh clone from the STL viewer.
    const hasVertices = this.state.patches.some(p => p.vertices?.length > 0);
    if (hasVertices) {
      this._rebuildFromState();
    } else if (this.state.patches.length > 0) {
      this._syncFromSTLViewer();
    }
  }

  // ── Rebuild scene from state.patches (tab-switch / localStorage restore) ───

  _rebuildFromState() {
    if (!this._ready) return;
    this._clearModelGroup();
    this._clearSelection();

    const hint = document.getElementById('patch-viewport-hint');
    let hasGeometry = false;

    this.state.patches.forEach(patch => {
      if (!patch.vertices || patch.vertices.length === 0) return;

      const geom = new THREE.BufferGeometry();
      // Use a copy so mutations don't corrupt state
      geom.setAttribute('position',
        new THREE.BufferAttribute(patch.vertices.slice(), 3));
      geom.computeVertexNormals();

      const mat = new THREE.MeshPhongMaterial({
        color: parseInt(patch.color.replace('#', ''), 16),
        shininess: 60, side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(geom, mat);
      mesh.castShadow = mesh.receiveShadow = true;
      mesh.userData.patchIdx = patch.id;
      this.modelGroup.add(mesh);
      patch.mesh = mesh;   // update stale reference
      precomputeAdjacency(mesh);
      hasGeometry = true;
    });

    if (hasGeometry) {
      this._fitCameraToModel();
      if (hint) hint.style.display = 'none';
    }
    this._renderPatchList();
    this._updateSelectionUI();
  }

  // ── Fresh clone from STL viewer (initial load only) ───────────────────────

  _syncFromSTLViewer() {
    if (!this._ready) return;
    this._clearModelGroup();
    this._clearSelection();

    const src = this.stlViewer.modelGroup;
    if (!src || src.children.length === 0) return;

    src.children.forEach(srcMesh => {
      const geom = srcMesh.geometry.clone();
      const mat  = new THREE.MeshPhongMaterial({
        color: srcMesh.material.color.clone(), shininess: 60, side: THREE.DoubleSide,
      });
      const mesh = new THREE.Mesh(geom, mat);
      mesh.castShadow = mesh.receiveShadow = true;
      mesh.userData.patchIdx = srcMesh.userData.patchIdx;
      this.modelGroup.add(mesh);
      precomputeAdjacency(mesh);

      // Store geometry in state so tab-switching can rebuild without re-cloning
      const pi = srcMesh.userData.patchIdx;
      if (pi < this.state.patches.length) {
        this.state.patches[pi].mesh     = mesh;
        this.state.patches[pi].vertices = new Float32Array(
          geom.attributes.position.array);
      }
    });

    this._fitCameraToModel();

    const hint = document.getElementById('patch-viewport-hint');
    if (hint) hint.style.display = 'none';

    this._saveState();
    this._renderPatchList();
    this._updateSelectionUI();
  }

  _fitCameraToModel() {
    const box    = new THREE.Box3().setFromObject(this.modelGroup);
    const center = box.getCenter(new THREE.Vector3());
    const size   = box.getSize(new THREE.Vector3());
    let maxDim   = Math.max(size.x, size.y, size.z);
    if (!isFinite(maxDim) || maxDim < 1e-10) maxDim = 1;

    this.camera.near = Math.max(maxDim * 0.001, 1e-4);
    this.camera.far  = Math.max(maxDim * 200, 1);
    this.camera.updateProjectionMatrix();
    this.controls.target.copy(center);
    this.camera.position.copy(center).add(
      new THREE.Vector3(maxDim, maxDim * 0.7, maxDim * 1.5));
    this.controls.update();

    const gridSize = Math.ceil(maxDim * 2.5);
    this.scene.remove(this.gridHelper);
    this.gridHelper = new THREE.GridHelper(gridSize, 20, 0x4444aa, 0x333377);
    this.gridHelper.position.y = box.min.y;
    this.scene.add(this.gridHelper);
  }

  // ── Click / Raycasting ────────────────────────────────────────────────────

  _onClick(event) {
    if (!this.modelGroup || this.modelGroup.children.length === 0) return;

    // Skip if user was dragging (mouse moved > 5px)
    if (this._mouseDownPos) {
      const dx = event.clientX - this._mouseDownPos.x;
      const dy = event.clientY - this._mouseDownPos.y;
      if (Math.hypot(dx, dy) > 5) return;
    }

    const rect  = this.renderer.domElement.getBoundingClientRect();
    const mouse = new THREE.Vector2(
      ((event.clientX - rect.left) / rect.width)  *  2 - 1,
      ((event.clientY - rect.top)  / rect.height) * -2 + 1,
    );

    const rc   = new THREE.Raycaster();
    rc.setFromCamera(mouse, this.camera);
    const hits = rc.intersectObjects(this.modelGroup.children, false);

    if (!hits.length) {
      if (!event.shiftKey) {
        this._clearSelection();
        this._rebuildSelectionOverlay();
        this._updateSelectionUI();
      }
      return;
    }

    const { object: mesh, faceIndex } = hits[0];

    if      (this._selMode === 'smart') this._selectSmart(mesh, faceIndex, event.shiftKey);
    else if (this._selMode === 'group') this._selectGroup(mesh, event.shiftKey);
    else                                this._selectFace(mesh, faceIndex, event.shiftKey);

    this._rebuildSelectionOverlay();
    this._updateSelectionUI();
  }

  // ── Selection methods ──────────────────────────────────────────────────────

  _selectFace(mesh, faceIndex, additive) {
    if (!additive) this._clearSelection();
    let set = this._sel.get(mesh.uuid);
    if (!set) { set = new Set(); this._sel.set(mesh.uuid, set); }
    if (additive && set.has(faceIndex)) {
      set.delete(faceIndex);
      if (set.size === 0) this._sel.delete(mesh.uuid);
    } else {
      set.add(faceIndex);
    }
  }

  _selectSmart(mesh, faceIndex, additive) {
    const threshold = parseFloat(
      document.getElementById('smart-threshold')?.value ?? '30');
    const found = smartSelectBFS(mesh, faceIndex, threshold);

    if (!additive) this._clearSelection();
    let set = this._sel.get(mesh.uuid);
    if (!set) { set = new Set(); this._sel.set(mesh.uuid, set); }
    for (const fi of found) set.add(fi);
  }

  _selectGroup(mesh, additive) {
    const totalFaces = mesh.geometry.attributes.position.count / 3;
    if (!additive) this._clearSelection();
    const existing = this._sel.get(mesh.uuid);
    if (additive && existing && existing.size === totalFaces) {
      this._sel.delete(mesh.uuid);
    } else {
      const all = new Set();
      for (let i = 0; i < totalFaces; i++) all.add(i);
      this._sel.set(mesh.uuid, all);
    }
  }

  _clearSelection() { this._sel.clear(); }

  // ── Selection overlay ──────────────────────────────────────────────────────

  _rebuildSelectionOverlay() {
    const verts = [];
    for (const [uuid, faceSet] of this._sel) {
      const mesh = this.modelGroup.children.find(m => m.uuid === uuid);
      if (!mesh) continue;
      const pos = mesh.geometry.attributes.position.array;
      for (const fi of faceSet) {
        const b = fi * 9;
        verts.push(pos[b],   pos[b+1], pos[b+2],
                   pos[b+3], pos[b+4], pos[b+5],
                   pos[b+6], pos[b+7], pos[b+8]);
      }
    }
    this._selOverlay.geometry.dispose();
    const g = new THREE.BufferGeometry();
    if (verts.length > 0) {
      g.setAttribute('position',
        new THREE.BufferAttribute(new Float32Array(verts), 3));
      g.computeVertexNormals();
    }
    this._selOverlay.geometry = g;
  }

  _totalSelectedFaces() {
    let n = 0;
    for (const s of this._sel.values()) n += s.size;
    return n;
  }

  _updateSelectionUI() {
    const n = this._totalSelectedFaces();
    const countEl = document.getElementById('selection-count');
    if (countEl) countEl.textContent = `${n} 面選択中`;

    // Threshold slider visibility
    const threshRow = document.getElementById('threshold-row');
    if (threshRow) threshRow.classList.toggle('hidden', this._selMode !== 'smart');

    // Hint text
    const hintEl = document.getElementById('sel-hint');
    if (!hintEl) return;
    const hasModel = this.modelGroup?.children.length > 0;
    if (!hasModel) { hintEl.textContent = 'STLをインポートしてクリック'; return; }
    const hints = {
      face:  'クリック: 三角形1枚を選択 ／ Shift: 追加選択',
      smart: 'クリック: 連続面を自動選択 ／ Shift: 追加選択',
      group: 'クリック: グループ全体を選択 ／ Shift: 追加',
    };
    hintEl.textContent = hints[this._selMode] ?? '';
  }

  // ── Patch registration (geometry split) ───────────────────────────────────

  _registerSelectionAsPatch() {
    const n = this._totalSelectedFaces();
    if (n === 0) {
      alert('面が選択されていません。\n3Dビューワー上で面をクリックして選択してください。');
      return;
    }
    const name  = document.getElementById('new-patch-name').value.trim();
    const type  = document.getElementById('new-patch-type').value;
    const color = document.getElementById('new-patch-color').value;
    if (!name) {
      alert('パッチ名を入力してください。');
      document.getElementById('new-patch-name').focus();
      return;
    }

    const newVerts = [];
    const toRemove = new Map(); // srcMesh → Set<faceIdx>

    for (const [uuid, faceSet] of this._sel) {
      const mesh = this.modelGroup.children.find(m => m.uuid === uuid);
      if (!mesh || !faceSet.size) continue;
      const pos = mesh.geometry.attributes.position.array;
      for (const fi of faceSet) {
        const b = fi * 9;
        newVerts.push(pos[b],   pos[b+1], pos[b+2],
                      pos[b+3], pos[b+4], pos[b+5],
                      pos[b+6], pos[b+7], pos[b+8]);
      }
      toRemove.set(mesh, new Set(faceSet));
    }

    // Build new patch mesh
    const newGeom = new THREE.BufferGeometry();
    newGeom.setAttribute('position',
      new THREE.BufferAttribute(new Float32Array(newVerts), 3));
    newGeom.computeVertexNormals();

    const newMat  = new THREE.MeshPhongMaterial({
      color: parseInt(color.slice(1), 16), shininess: 60, side: THREE.DoubleSide,
    });
    const newMesh = new THREE.Mesh(newGeom, newMat);
    newMesh.castShadow = newMesh.receiveShadow = true;
    const newIdx  = this.state.patches.length;
    newMesh.userData.patchIdx = newIdx;
    this.modelGroup.add(newMesh);
    precomputeAdjacency(newMesh);  // enable smart-select on the new patch

    this.state.patches.push({
      id: newIdx, solidName: name, patchName: name,
      patchType: type, color, mesh: newMesh,
      vertices: new Float32Array(newVerts),   // store for tab-switch / persistence
    });

    for (const [srcMesh, removedSet] of toRemove) {
      this._removeFacesFromMesh(srcMesh, removedSet);
    }

    this._clearSelection();
    this._rebuildSelectionOverlay();
    this._syncColorsToSTLViewer();
    this._saveState();
    this._renderPatchList();
    this._updateSelectionUI();
    setStatus(`パッチ "${name}" を登録しました (${n} 面)`);

    // Suggest next color
    document.getElementById('new-patch-color').value =
      '#' + nextColor().toString(16).padStart(6, '0');
    document.getElementById('new-patch-name').value = '';
  }

  _removeFacesFromMesh(srcMesh, removedSet) {
    const pos        = srcMesh.geometry.attributes.position.array;
    const totalFaces = pos.length / 9;
    const remaining  = [];
    for (let i = 0; i < totalFaces; i++) {
      if (!removedSet.has(i)) {
        const b = i * 9;
        remaining.push(pos[b],   pos[b+1], pos[b+2],
                       pos[b+3], pos[b+4], pos[b+5],
                       pos[b+6], pos[b+7], pos[b+8]);
      }
    }

    if (remaining.length === 0) {
      srcMesh.geometry.dispose();
      srcMesh.material.dispose();
      this.modelGroup.remove(srcMesh);
      const pi = this.state.patches.findIndex(p => p.mesh === srcMesh);
      if (pi >= 0) this.state.patches.splice(pi, 1);
      this._reassignPatchIndices();
      return;
    }

    const remainingF32 = new Float32Array(remaining);
    const newGeom = new THREE.BufferGeometry();
    newGeom.setAttribute('position',
      new THREE.BufferAttribute(remainingF32, 3));
    newGeom.computeVertexNormals();
    srcMesh.geometry.dispose();
    srcMesh.geometry = newGeom;
    precomputeAdjacency(srcMesh);  // rebuild adjacency for changed geometry

    // Keep state.patches in sync so tab-switch rebuilds correctly
    const pi = this.state.patches.findIndex(p => p.mesh === srcMesh);
    if (pi >= 0) this.state.patches[pi].vertices = remainingF32.slice();
  }

  // ── STL from restore ──────────────────────────────────────────────────────

  async _restoreFromSTL() {
    const stlPath = this.state.stlPath;
    if (!stlPath) { alert('STLファイルが読み込まれていません'); return; }

    try {
      const result = await window.electron.readBase64(stlPath);
      if (!result.success) { alert('STL読み込み失敗: ' + result.error); return; }

      // fix1: IPC returns `data`, not `content`
      const bytes  = Uint8Array.from(atob(result.data), c => c.charCodeAt(0));
      const groups = parseSTL(bytes);
      if (!groups.length) { alert('STLの解析に失敗しました'); return; }

      const allVerts = groups[0].vertices;

      // Collect fingerprints of faces already assigned to user patches (index 1+)
      const patchedKeys = new Set();
      for (let pi = 1; pi < this.state.patches.length; pi++) {
        const verts = this.state.patches[pi].vertices;
        if (!verts) continue;
        for (let i = 0; i < verts.length; i += 9) {
          patchedKeys.add(_triKey(verts, i));
        }
      }

      // fix2: "unpatched" = every STL triangle not in a user patch.
      // This is the COMPLETE correct base model — replace, don't merge.
      const unpatched = [];
      for (let i = 0; i < allVerts.length; i += 9) {
        if (!patchedKeys.has(_triKey(allVerts, i))) {
          for (let j = 0; j < 9; j++) unpatched.push(allVerts[i + j]);
        }
      }

      const basePatch = this.state.patches[0];
      const before    = basePatch.vertices?.length / 9 | 0;
      const after     = unpatched.length / 9 | 0;

      if (after <= before) {
        setStatus('復元する面がありません（消失した面は検出されませんでした）');
        return;
      }

      // Replace base model with the correct geometry
      const f32     = new Float32Array(unpatched);
      const newGeom = new THREE.BufferGeometry();
      newGeom.setAttribute('position', new THREE.BufferAttribute(f32.slice(), 3));
      newGeom.computeVertexNormals();
      if (basePatch.mesh) {
        basePatch.mesh.geometry.dispose();
        basePatch.mesh.geometry = newGeom;
        precomputeAdjacency(basePatch.mesh);
      }
      basePatch.vertices = f32;

      this._saveState();
      setStatus(`${after - before} 面を復元しました（${before} → ${after} 面）`);
    } catch (e) {
      alert(`復元エラー: ${e.message}`);
      console.error('[PatchEditor] _restoreFromSTL:', e);
    }
  }

  _reassignPatchIndices() {
    this.state.patches.forEach((p, i) => {
      p.id = i;
      if (p.mesh) p.mesh.userData.patchIdx = i;
    });
  }

  // ── Patch list ─────────────────────────────────────────────────────────────

  _renderPatchList() {
    const listEl = document.getElementById('patch-list');
    if (!listEl) return;
    listEl.innerHTML = '';
    if (!this.state.patches.length) {
      listEl.innerHTML = '<div class="empty-state">STLをインポートしてください</div>';
      return;
    }
    this.state.patches.forEach((patch, idx) => {
      const triCount = patch.mesh
        ? Math.round(patch.mesh.geometry.attributes.position.count / 3)
        : 0;
      const item = document.createElement('div');
      item.className = `patch-item${this._selectedPatchIdx === idx ? ' active' : ''}`;
      item.dataset.idx = idx;
      item.innerHTML = `
        <div class="patch-color-dot" style="background:${patch.color}"></div>
        <div style="flex:1;min-width:0">
          <div class="patch-name">${patch.patchName}</div>
          <div class="patch-type">${patch.patchType} — ${triCount.toLocaleString()} 面</div>
        </div>`;
      item.addEventListener('click', () => this._selectPatchFromList(idx));
      listEl.appendChild(item);
    });
  }

  // ── Patch list → 3D highlight ─────────────────────────────────────────────

  _selectPatchFromList(idx) {
    this._clearSelection();
    this._rebuildSelectionOverlay();
    this._updateSelectionUI();

    if (this._selectedPatchIdx !== null) {
      this._setPatchHighlight(this._selectedPatchIdx, false);
      this.stlViewer.highlightPatch(this._selectedPatchIdx, false);
    }
    this._selectedPatchIdx = idx;
    this._setPatchHighlight(idx, true);
    this.stlViewer.highlightPatch(idx, true);

    document.querySelectorAll('.patch-item').forEach(el =>
      el.classList.toggle('active', parseInt(el.dataset.idx) === idx));

    const patch = this.state.patches[idx];
    if (!patch) return;
    document.getElementById('patch-editor-form').classList.remove('hidden');
    document.getElementById('patch-name-input').value  = patch.patchName;
    document.getElementById('patch-type-select').value = patch.patchType;
    document.getElementById('patch-color-input').value = patch.color;
  }

  _setPatchHighlight(idx, on) {
    const patch = this.state.patches[idx];
    if (!patch?.mesh) return;
    const mesh = this.modelGroup.children.find(
      m => m === patch.mesh || m.userData.patchIdx === patch.id);
    if (mesh) mesh.material.emissive = new THREE.Color(on ? 0x224466 : 0x000000);
  }

  _syncColorsToSTLViewer() {
    this.state.patches.forEach((p, i) => this.stlViewer.updatePatchColor(i, p.color));
  }

  // ── State persistence (localStorage) ─────────────────────────────────────

  _saveState() {
    const key = _storageKey(this.state.stlPath);
    try {
      const data = this.state.patches.map(p => ({
        id:        p.id,
        solidName: p.solidName,
        patchName: p.patchName,
        patchType: p.patchType,
        color:     p.color,
        vertices:  p.vertices ? _f32ToB64(p.vertices) : null,
      }));
      localStorage.setItem(key, JSON.stringify(data));
    } catch (e) {
      // Quota exceeded for large models — non-fatal
      console.warn('[PatchEditor] localStorage保存失敗:', e.message);
    }
  }

  /**
   * Restore state.patches from localStorage and rebuild the 3D scene.
   * Returns true if data was found and applied, false otherwise.
   */
  _loadSavedState(stlPath) {
    const raw = localStorage.getItem(_storageKey(stlPath));
    if (!raw) return false;
    try {
      const data = JSON.parse(raw);
      if (!Array.isArray(data) || data.length === 0) return false;

      this.state.patches = data.map(p => ({
        id:        p.id,
        solidName: p.solidName,
        patchName: p.patchName,
        patchType: p.patchType,
        color:     p.color,
        vertices:  p.vertices ? _b64ToF32(p.vertices) : null,
        mesh:      null,  // will be set by _rebuildFromState
      }));

      this._rebuildFromState();
      return true;
    } catch (e) {
      console.warn('[PatchEditor] localStorage復元失敗:', e.message);
      return false;
    }
  }

  _clearModelGroup() {
    while (this.modelGroup.children.length) {
      const m = this.modelGroup.children[0];
      m.geometry.dispose();
      m.material.dispose();
      this.modelGroup.remove(m);
    }
  }

  // ── UI bindings ───────────────────────────────────────────────────────────

  _bindUI() {
    // Mode buttons — handle all 3 modes uniformly
    ['face', 'smart', 'group'].forEach(mode => {
      document.getElementById(`sel-mode-${mode}`)?.addEventListener('click', () => {
        this._selMode = mode;
        ['face', 'smart', 'group'].forEach(m =>
          document.getElementById(`sel-mode-${m}`)?.classList.toggle('active', m === mode));
        this._updateSelectionUI();
      });
    });

    // Threshold slider live display
    document.getElementById('smart-threshold')?.addEventListener('input', e => {
      const v = document.getElementById('threshold-val');
      if (v) v.textContent = e.target.value;
    });

    // Clear selection
    document.getElementById('btn-restore-stl')?.addEventListener('click', () => this._restoreFromSTL());

    document.getElementById('btn-clear-selection')?.addEventListener('click', () => {
      this._clearSelection();
      this._rebuildSelectionOverlay();
      this._updateSelectionUI();
    });

    // Register selection as patch
    document.getElementById('btn-register-patch')?.addEventListener('click', () => {
      this._registerSelectionAsPatch();
    });

    // Apply edits to existing patch
    document.getElementById('btn-apply-patch')?.addEventListener('click', () => {
      if (this._selectedPatchIdx === null) return;
      const patch    = this.state.patches[this._selectedPatchIdx];
      const newName  = document.getElementById('patch-name-input').value.trim();
      const newType  = document.getElementById('patch-type-select').value;
      const newColor = document.getElementById('patch-color-input').value;
      if (!newName) { alert('パッチ名を入力してください'); return; }

      patch.patchName = newName;
      patch.patchType = newType;
      patch.color     = newColor;
      if (patch.mesh) patch.mesh.material.color.set(newColor);
      this.stlViewer.updatePatchColor(this._selectedPatchIdx, newColor);

      this._saveState();
      this._renderPatchList();
      setStatus(`パッチ "${newName}" を更新しました`);
    });

    // Delete selected patch
    document.getElementById('btn-delete-patch')?.addEventListener('click', () => {
      if (this._selectedPatchIdx === null) return;
      const patch = this.state.patches[this._selectedPatchIdx];
      if (!confirm(`パッチ "${patch.patchName}" を削除しますか？`)) return;

      if (patch.mesh) {
        // Return this patch's faces to the base model mesh (index 0),
        // so the 3D view stays complete after deletion.
        const deletingIdx = this._selectedPatchIdx;
        const basePatch = this.state.patches.find((p, i) => i !== deletingIdx && p.mesh);
        if (basePatch?.mesh && patch.vertices?.length > 0) {
          const existing = basePatch.mesh.geometry.attributes.position.array;
          const merged   = new Float32Array(existing.length + patch.vertices.length);
          merged.set(existing);
          merged.set(patch.vertices, existing.length);
          const newGeom = new THREE.BufferGeometry();
          newGeom.setAttribute('position', new THREE.BufferAttribute(merged, 3));
          newGeom.computeVertexNormals();
          basePatch.mesh.geometry.dispose();
          basePatch.mesh.geometry = newGeom;
          basePatch.vertices = merged.slice();
          precomputeAdjacency(basePatch.mesh);
        }
        patch.mesh.geometry.dispose();
        patch.mesh.material.dispose();
        this.modelGroup.remove(patch.mesh);
      }
      this.stlViewer.highlightPatch(this._selectedPatchIdx, false);
      this.state.patches.splice(this._selectedPatchIdx, 1);
      this._reassignPatchIndices();

      this._selectedPatchIdx = null;
      document.getElementById('patch-editor-form').classList.add('hidden');
      this._saveState();
      this._renderPatchList();
      setStatus('パッチを削除しました');
    });
  }
}
