/**
 * stl-viewer.js — Three.js STL 3D viewer with face group detection
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { setStatus } from './app.js';
import { filePicker } from './file-picker.js';

const PATCH_COLORS = [
  0x4fc3f7, 0x81c784, 0xff8a65, 0xba68c8, 0xffd54f,
  0x4dd0e1, 0xf06292, 0xa5d6a7, 0xffb74d, 0x90caf9,
];

const LOG = (...args) => console.log('[STLViewer]', ...args);
const WARN = (...args) => console.warn('[STLViewer]', ...args);

/** Infer the OpenFOAM patch type from the solid/patch name. */
function _inferPatchType(name) {
  const n = (name || '').toLowerCase();
  if (/wall|body|blade|hull/.test(n))  return 'wall';
  if (/symmet/.test(n))                return 'symmetry';
  if (/empty/.test(n))                 return 'empty';
  if (/wedge/.test(n))                 return 'wedge';
  if (/cyclic/.test(n))                return 'cyclic';
  return 'patch';
}

// ─── Axis label sprite ────────────────────────────────────────────────────────

function makeAxisLabelSprite(text, cssColor) {
  const sz  = 128;
  const cv  = document.createElement('canvas');
  cv.width  = sz;
  cv.height = sz;
  const ctx = cv.getContext('2d');

  // Translucent dark circle so the letter is readable against any background
  ctx.beginPath();
  ctx.arc(sz / 2, sz / 2, sz / 2 - 2, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(0,0,0,0.35)';
  ctx.fill();

  // Letter
  ctx.font         = `bold ${Math.round(sz * 0.62)}px Arial, sans-serif`;
  ctx.fillStyle    = cssColor;
  ctx.textAlign    = 'center';
  ctx.textBaseline = 'middle';
  ctx.shadowColor  = 'rgba(0,0,0,0.9)';
  ctx.shadowBlur   = 6;
  ctx.fillText(text, sz / 2, sz / 2);

  const tex = new THREE.CanvasTexture(cv);
  const mat = new THREE.SpriteMaterial({
    map: tex,
    depthTest: false,       // always visible, never occluded by mesh
    transparent: true,
    sizeAttenuation: true,
  });
  const sprite    = new THREE.Sprite(mat);
  sprite.renderOrder = 999;
  return sprite;
}

export class STLViewer {
  constructor(containerId, state) {
    this.containerId = containerId;
    this.state = state;
    this.scene = null;
    this.camera = null;
    this.renderer = null;
    this.controls = null;
    this.modelGroup        = null;
    this.gridHelper        = null;
    this._axesGroup        = null;
    this._axisLabelSprites = [];
    this._ambient          = null;
    this._dirLight  = null;
    this._fillLight = null;
    this._raycaster        = new THREE.Raycaster();
    this._mouse            = new THREE.Vector2();
    this._pickMode         = false;
    this._lastClickedPt    = null;
    this._init();
    this._bindUI();
  }

  _init() {
    const container = document.getElementById(this.containerId);
    if (!container) {
      WARN('コンテナが見つかりません:', this.containerId);
      return;
    }

    const w = container.clientWidth  || 800;
    const h = container.clientHeight || 600;
    LOG(`_init() container=${this.containerId} size=${w}x${h}`);

    // Scene
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x0d0d1a);

    // Camera
    this.camera = new THREE.PerspectiveCamera(45, w / h, 0.01, 1000);
    this.camera.position.set(3, 2, 4);

    // Renderer — use setAnimationLoop (Three.js recommended, handles XR/context loss)
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.setSize(w, h);
    this.renderer.shadowMap.enabled = true;
    container.appendChild(this.renderer.domElement);

    // Lights
    this._ambient = new THREE.AmbientLight(0xffffff, 0.6);

    this._dirLight = new THREE.DirectionalLight(0xffffff, 1.5);
    this._dirLight.position.set(5, 8, 6);
    this._dirLight.castShadow = true;

    this._fillLight = new THREE.DirectionalLight(0x8899bb, 0.4);
    this._fillLight.position.set(-4, -2, -4);

    this.scene.add(this._ambient, this._dirLight, this._fillLight);
    LOG('ライト追加完了');

    // Grid & Axes
    this.gridHelper = new THREE.GridHelper(10, 20, 0x4444aa, 0x333377);
    this.scene.add(this.gridHelper);

    this._createAxesGroup(2, new THREE.Vector3());

    // OrbitControls
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.1;
    this.controls.screenSpacePanning = true;

    // Model group
    this.modelGroup = new THREE.Group();
    this.scene.add(this.modelGroup);

    // Resize observer
    const ro = new ResizeObserver(() => this.resize());
    ro.observe(container);

    // Animation loop — setAnimationLoop is more robust than manual RAF
    this.renderer.setAnimationLoop(() => {
      this.controls?.update();
      this._updateLabelScales();
      this.renderer.render(this.scene, this.camera);
    });

    LOG('初期化完了 — アニメーションループ開始');
  }

  resize() {
    const container = document.getElementById(this.containerId);
    if (!container || !this.renderer) return;
    const w = container.clientWidth;
    const h = container.clientHeight;
    if (w === 0 || h === 0) return;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
  }

  // ── STL Loading ────────────────────────────────────────────────────────────

  async loadSTL(filePath) {
    LOG('STL読み込み開始:', filePath);
    setStatus('STLファイルを読み込み中...');

    const result = await window.electron.readBase64(filePath);
    if (!result.success) {
      WARN('readBase64 失敗:', result.error);
      setStatus(`STL読み込みエラー: ${result.error}`);
      return;
    }
    LOG(`base64受信 長さ=${result.data.length} 文字`);

    let bytes;
    try {
      const binary = atob(result.data);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      LOG(`バイナリデコード完了 バイト数=${bytes.length}`);
    } catch (err) {
      WARN('base64デコードエラー:', err);
      setStatus(`デコードエラー: ${err.message}`);
      return;
    }

    let groups;
    try {
      groups = parseSTL(bytes);
    } catch (err) {
      WARN('STL解析エラー:', err);
      setStatus(`STL解析エラー: ${err.message}`);
      return;
    }

    LOG(`解析完了 グループ数=${groups.length}`,
      groups.map((g, i) => `[${i}] name="${g.name}" vertices=${g.vertices.length / 3}`));

    if (!groups.length) {
      WARN('ジオメトリが見つかりません (0グループ)');
      setStatus('STL解析エラー: ジオメトリが見つかりません');
      return;
    }

    this._buildScene(groups, filePath);

    const hint = document.getElementById('viewport-hint');
    if (hint) hint.style.display = 'none';

    setStatus(`STL読み込み完了 — ${groups.length} グループ`);
    return groups;
  }

  _buildScene(groups, filePath) {
    // Clear old model
    while (this.modelGroup.children.length) {
      const m = this.modelGroup.children[0];
      m.geometry.dispose();
      m.material.dispose();
      this.modelGroup.remove(m);
    }

    this.state.patches = [];
    let totalTris = 0;

    groups.forEach((grp, idx) => {
      const geom = new THREE.BufferGeometry();
      const positions = new Float32Array(grp.vertices);
      geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      geom.computeVertexNormals();

      const color = PATCH_COLORS[idx % PATCH_COLORS.length];
      const mat = new THREE.MeshPhongMaterial({
        color,
        shininess: 60,
        // DoubleSide: handles STLs with CW or CCW winding
        // (many exporters produce CW; computeVertexNormals would point inward
        //  making the mesh invisible with FrontSide)
        side: THREE.DoubleSide,
      });

      const mesh = new THREE.Mesh(geom, mat);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.userData.patchIdx = idx;
      this.modelGroup.add(mesh);

      totalTris += grp.vertices.length / 9;

      const patchName = grp.name || `patch_${idx}`;
      this.state.patches.push({
        id:        idx,
        solidName: grp.name || `solid_${idx}`,
        patchName,
        patchType: _inferPatchType(patchName),
        color:     `#${color.toString(16).padStart(6, '0')}`,
        mesh,
      });
    });

    // Bounding box
    const box = new THREE.Box3().setFromObject(this.modelGroup);
    const center = box.getCenter(new THREE.Vector3());
    const size   = box.getSize(new THREE.Vector3());
    let maxDim = Math.max(size.x, size.y, size.z);

    LOG('バウンディングボックス:',
      `min=(${box.min.x.toFixed(4)}, ${box.min.y.toFixed(4)}, ${box.min.z.toFixed(4)})`,
      `max=(${box.max.x.toFixed(4)}, ${box.max.y.toFixed(4)}, ${box.max.z.toFixed(4)})`,
      `size=(${size.x.toFixed(4)}, ${size.y.toFixed(4)}, ${size.z.toFixed(4)})`,
      `maxDim=${maxDim.toFixed(4)}`);

    // Guard against degenerate geometry (all vertices at same point)
    if (!isFinite(maxDim) || maxDim < 1e-10) {
      WARN('縮退ジオメトリを検出: maxDim=', maxDim, '— デフォルト値を使用');
      maxDim = 1;
    }

    // Save bounding box to state, auto-fill blockMesh UI
    this.state.stlBbox = {
      min:    { x: box.min.x, y: box.min.y, z: box.min.z },
      max:    { x: box.max.x, y: box.max.y, z: box.max.z },
      size:   { x: size.x, y: size.y, z: size.z },
      center: { x: center.x, y: center.y, z: center.z },
    };
    _fillBlockMeshUI(this.state.stlBbox);

    // Reposition lights around the model
    this._dirLight.position.copy(center).add(
      new THREE.Vector3(maxDim * 1.5, maxDim * 2.5, maxDim * 2));
    this._fillLight.position.copy(center).add(
      new THREE.Vector3(-maxDim, -maxDim * 0.5, -maxDim));

    // Fit camera — near/far must stay safe even for tiny/huge models
    const camDist = maxDim * 2.5;
    this.camera.near = Math.max(maxDim * 0.001, 1e-4);
    this.camera.far  = Math.max(maxDim * 200,   1);
    this.camera.updateProjectionMatrix();

    this.controls.target.copy(center);
    this.camera.position.copy(center).add(
      new THREE.Vector3(maxDim, maxDim * 0.7, maxDim * 1.5));
    this.controls.update();

    LOG('カメラ設定:',
      `position=(${this.camera.position.x.toFixed(4)}, ${this.camera.position.y.toFixed(4)}, ${this.camera.position.z.toFixed(4)})`,
      `target=(${center.x.toFixed(4)}, ${center.y.toFixed(4)}, ${center.z.toFixed(4)})`,
      `near=${this.camera.near.toExponential(3)}`,
      `far=${this.camera.far.toExponential(3)}`);
    LOG(`シーン内オブジェクト数: ${this.scene.children.length}`,
      `(modelGroup内メッシュ数: ${this.modelGroup.children.length})`);

    // Scale grid to model
    const gridSize = Math.ceil(maxDim * 2.5);
    this.scene.remove(this.gridHelper);
    this.gridHelper = new THREE.GridHelper(gridSize, 20, 0x4444aa, 0x333377);
    this.gridHelper.position.y = box.min.y;
    this.gridHelper.visible = document.getElementById('toggle-grid')?.checked ?? true;
    this.scene.add(this.gridHelper);

    // Axes group (AxesHelper + XYZ labels) scaled to model
    const axesVisible = document.getElementById('toggle-axes')?.checked ?? true;
    this._createAxesGroup(maxDim * 0.4, box.min, axesVisible);

    // Update sidebar info
    const basename = filePath.split(/[\\/]/).pop();
    document.getElementById('stl-info').classList.remove('hidden');
    document.getElementById('stl-name').textContent   = basename;
    document.getElementById('stl-tris').textContent   = totalTris.toLocaleString();
    document.getElementById('stl-groups').textContent = groups.length;
    document.getElementById('bbox-info').innerHTML =
      `X: ${size.x.toFixed(4)} m<br>Y: ${size.y.toFixed(4)} m<br>Z: ${size.z.toFixed(4)} m`;

    LOG('_buildScene() 完了');
  }

  setView(view) {
    if (!this.controls) return;
    let center, d;
    if (this.modelGroup && this.modelGroup.children.length > 0) {
      const box = new THREE.Box3().setFromObject(this.modelGroup);
      center = box.getCenter(new THREE.Vector3());
      const size = box.getSize(new THREE.Vector3());
      d = Math.max(size.x, size.y, size.z) * 1.8;
      if (!isFinite(d) || d < 1e-10) { center = new THREE.Vector3(); d = 5; }
    } else {
      center = new THREE.Vector3();
      d = 5;
    }

    const pos = {
      front:  [0, 0,  d], back:   [0, 0, -d],
      top:    [0, d,  0], bottom: [0,-d,  0],
      left:   [-d, 0, 0], right:  [ d, 0, 0],
      iso:    [d, d*0.7, d],
    }[view] || [d, d*0.7, d];

    this.camera.position.set(center.x + pos[0], center.y + pos[1], center.z + pos[2]);
    this.controls.target.copy(center);
    this.controls.update();
  }

  setWireframe(on) {
    this.modelGroup?.children.forEach(m => { m.material.wireframe = on; });
  }

  setGridVisible(on) {
    if (this.gridHelper) this.gridHelper.visible = on;
  }

  setAxesVisible(on) {
    if (this._axesGroup) this._axesGroup.visible = on;
  }

  // ── Axes group with XYZ labels ─────────────────────────────────────────────

  _createAxesGroup(size, position, visible = true) {
    // Remove previous group
    if (this._axesGroup) {
      // Dispose label materials/textures
      this._axisLabelSprites.forEach(s => {
        s.material.map?.dispose();
        s.material.dispose();
      });
      this.scene.remove(this._axesGroup);
    }

    this._axisLabelSprites = [];
    const group = new THREE.Group();

    // Three.js AxesHelper: X=red, Y=green, Z=blue
    group.add(new THREE.AxesHelper(size));

    // Labels sit just beyond each axis tip
    const offset = size * 1.18;
    const specs = [
      { text: 'X', color: '#ff4444', pos: new THREE.Vector3(offset, 0, 0) },
      { text: 'Y', color: '#44ff44', pos: new THREE.Vector3(0, offset, 0) },
      { text: 'Z', color: '#4488ff', pos: new THREE.Vector3(0, 0, offset) },
    ];

    specs.forEach(({ text, color, pos }) => {
      const sprite = makeAxisLabelSprite(text, color);
      sprite.position.copy(pos);
      // Initial scale — _updateLabelScales() will keep it constant every frame
      sprite.scale.setScalar(size * 0.25);
      group.add(sprite);
      this._axisLabelSprites.push(sprite);
    });

    group.position.copy(position);
    group.visible = visible;

    this._axesGroup = group;
    this.scene.add(group);
  }

  _updateLabelScales() {
    if (!this._axisLabelSprites.length || !this.camera) return;
    // Compute world-space height of the viewport at the axes group's distance
    // so the labels stay the same apparent size regardless of zoom/distance
    const origin = this._axesGroup
      ? this._axesGroup.position
      : new THREE.Vector3();
    const dist = this.camera.position.distanceTo(origin);
    const fovRad = (this.camera.fov * Math.PI) / 180;
    const viewH  = 2 * Math.tan(fovRad / 2) * dist;
    const scale  = viewH * 0.045; // fraction of screen height
    this._axisLabelSprites.forEach(s => s.scale.setScalar(scale));
  }

  highlightPatch(idx, highlight) {
    const mesh = this.modelGroup?.children.find(m => m.userData.patchIdx === idx);
    if (!mesh) return;
    mesh.material.emissive = new THREE.Color(highlight ? 0x224466 : 0x000000);
  }

  updatePatchColor(idx, hexColor) {
    const mesh = this.modelGroup?.children.find(m => m.userData.patchIdx === idx);
    if (!mesh) return;
    mesh.material.color.set(hexColor);
  }

  // ── Raycaster helpers ──────────────────────────────────────────────────────

  _getNDCFromEvent(e) {
    const canvas = this.renderer.domElement;
    const rect = canvas.getBoundingClientRect();
    return new THREE.Vector2(
       ((e.clientX - rect.left) / rect.width)  * 2 - 1,
      -((e.clientY - rect.top)  / rect.height) * 2 + 1,
    );
  }

  _raycastModels(e) {
    if (!this.modelGroup?.children.length || !this.camera || !this.renderer) return null;
    this._mouse.copy(this._getNDCFromEvent(e));
    this._raycaster.setFromCamera(this._mouse, this.camera);
    const hits = this._raycaster.intersectObjects(this.modelGroup.children, false);
    return hits.length ? hits[0] : null;
  }

  _bindUI() {
    document.getElementById('btn-import-stl')?.addEventListener('click', async () => {
      const result = await filePicker.openFile({
        title: 'STLファイルを開く',
        filters: [{ name: 'STL Files', extensions: ['stl'] }],
      });
      if (!result.canceled && result.filePaths.length) {
        this.state.stlPath = result.filePaths[0];
        const groups = await this.loadSTL(result.filePaths[0]);
        if (groups) {
          document.dispatchEvent(new CustomEvent('stl-loaded', { detail: { groups } }));
        }
      }
    });

    // ── Drag & Drop ────────────────────────────────────────────────────────
    const viewport = document.getElementById('viewport');
    if (viewport) {
      viewport.addEventListener('dragover', (e) => {
        const hasStl = [...(e.dataTransfer.items || [])].some(
          item => item.kind === 'file' && (item.type === '' || item.type.includes('stl') || item.getAsFile()?.name?.toLowerCase().endsWith('.stl'))
        );
        if (!hasStl && e.dataTransfer.items.length === 0) return; // allow unknown types
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        viewport.classList.add('drag-over');
      });

      viewport.addEventListener('dragleave', (e) => {
        if (!viewport.contains(e.relatedTarget)) {
          viewport.classList.remove('drag-over');
        }
      });

      viewport.addEventListener('drop', async (e) => {
        e.preventDefault();
        viewport.classList.remove('drag-over');
        const file = e.dataTransfer.files[0];
        if (!file) return;
        // Electron exposes the real filesystem path via file.path
        const filePath = file.path;
        if (!filePath || !filePath.toLowerCase().endsWith('.stl')) {
          setStatus('STLファイル (.stl) をドロップしてください');
          return;
        }
        this.state.stlPath = filePath;
        const groups = await this.loadSTL(filePath);
        if (groups) {
          document.dispatchEvent(new CustomEvent('stl-loaded', { detail: { groups } }));
        }
      });
    }

    document.querySelectorAll('.view-btn').forEach(btn => {
      btn.addEventListener('click', () => this.setView(btn.dataset.view));
    });

    document.getElementById('toggle-wireframe')?.addEventListener('change', e =>
      this.setWireframe(e.target.checked));
    document.getElementById('toggle-grid')?.addEventListener('change', e =>
      this.setGridVisible(e.target.checked));
    document.getElementById('toggle-axes')?.addEventListener('change', e =>
      this.setAxesVisible(e.target.checked));

    // ── Coordinate picking (set up after renderer is ready) ──────────────────
    // Use setTimeout so renderer.domElement is guaranteed to be in the DOM
    setTimeout(() => this._bindPickerEvents(), 0);
  }

  _bindPickerEvents() {
    if (!this.renderer) return;
    const canvas = this.renderer.domElement;

    // Hover: show XYZ in coord-overlay
    canvas.addEventListener('mousemove', (e) => {
      const overlay = document.getElementById('coord-overlay');
      if (!overlay) return;
      const hit = this._raycastModels(e);
      if (hit) {
        const p = hit.point;
        overlay.textContent =
          `X: ${p.x.toFixed(4)}  Y: ${p.y.toFixed(4)}  Z: ${p.z.toFixed(4)}`;
        overlay.classList.remove('hidden');
      } else {
        overlay.classList.add('hidden');
      }
    });

    canvas.addEventListener('mouseleave', () => {
      document.getElementById('coord-overlay')?.classList.add('hidden');
    });

    // Click: record coordinate; if pick mode fill locationInMesh
    canvas.addEventListener('click', (e) => {
      const hit = this._raycastModels(e);
      if (!hit) return;
      const p = hit.point;
      this._lastClickedPt = p;

      // Update sidebar display
      const display = document.getElementById('clicked-coord-display');
      if (display) {
        display.textContent =
          `X: ${p.x.toFixed(6)}\nY: ${p.y.toFixed(6)}\nZ: ${p.z.toFixed(6)}`;
        display.style.whiteSpace = 'pre';
      }
      const copyBtn = document.getElementById('btn-copy-coord');
      if (copyBtn) copyBtn.classList.remove('hidden');

      // Pick mode: fill locationInMesh and switch to mesh tab
      if (this._pickMode) {
        this._exitPickMode();
        const set = (id, v) => {
          const el = document.getElementById(id);
          if (el) el.value = parseFloat(v.toFixed(6));
        };
        set('snappy-loc-x', p.x);
        set('snappy-loc-y', p.y);
        set('snappy-loc-z', p.z);
        const info = document.getElementById('snappy-loc-info');
        if (info) {
          info.textContent =
            `→ (${p.x.toFixed(6)},  ${p.y.toFixed(6)},  ${p.z.toFixed(6)})`;
        }
        document.querySelector('.tab-btn[data-tab="mesh"]')?.click();
      }
    });

    // Copy button
    document.getElementById('btn-copy-coord')?.addEventListener('click', () => {
      if (!this._lastClickedPt) return;
      const p = this._lastClickedPt;
      navigator.clipboard.writeText(
        `${p.x.toFixed(6)} ${p.y.toFixed(6)} ${p.z.toFixed(6)}`
      );
    });

    // Pick mode activation button (mesh tab)
    document.getElementById('btn-snappy-pick-loc')?.addEventListener('click', () => {
      this._pickMode = true;
      canvas.style.cursor = 'crosshair';
      const btn = document.getElementById('btn-snappy-pick-loc');
      if (btn) btn.textContent = 'クリックで座標を取得中... (Escでキャンセル)';
      // Switch to model tab so user can interact with 3D view
      document.querySelector('.tab-btn[data-tab="model"]')?.click();
    });

    // ESC cancels pick mode
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this._pickMode) this._exitPickMode();
    });
  }

  _exitPickMode() {
    this._pickMode = false;
    if (this.renderer) this.renderer.domElement.style.cursor = '';
    const btn = document.getElementById('btn-snappy-pick-loc');
    if (btn) btn.textContent = '3Dビューワーから取得';
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function _fillBlockMeshUI(bbox) {
  const mx = bbox.size.x * 0.5;
  const my = bbox.size.y * 0.5;
  const mz = bbox.size.z * 0.5;
  const set = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = parseFloat(val.toFixed(6));
  };
  set('bm-xmin', bbox.min.x - mx);
  set('bm-ymin', bbox.min.y - my);
  set('bm-zmin', bbox.min.z - mz);
  set('bm-xmax', bbox.max.x + mx);
  set('bm-ymax', bbox.max.y + my);
  set('bm-zmax', bbox.max.z + mz);
}

// ─── STL Parser ──────────────────────────────────────────────────────────────

export function parseSTL(bytes) {
  // Reliably detect binary vs ASCII using the binary size formula:
  //   80 (header) + 4 (uint32 triangle count) + count * 50 = total bytes
  // We check this FIRST because many binary STLs write "solid <name>" in
  // their 80-byte header, fooling a simple text-prefix check.
  if (bytes.length >= 84) {
    // Use byteOffset so this is safe even if bytes is a sub-view
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const count = view.getUint32(80, true);
    if (count > 0 && bytes.length === 84 + count * 50) {
      LOG(`バイナリSTL検出: 三角形数=${count}`);
      return parseBinarySTL(bytes);
    }
  }
  // ASCII fallback
  LOG('ASCIISTLとして解析');
  return parseASCIISTL(new TextDecoder().decode(bytes));
}

function parseASCIISTL(text) {
  const groups = [];
  const solidRe = /solid\s*(.*?)\r?\n([\s\S]*?)endsolid/g;
  let match;
  while ((match = solidRe.exec(text)) !== null) {
    const name = match[1].trim() || `solid_${groups.length}`;
    const body = match[2];
    const vertices = [];
    const vertRe = /vertex\s+([\d.e+\-]+)\s+([\d.e+\-]+)\s+([\d.e+\-]+)/gi;
    let vm;
    while ((vm = vertRe.exec(body)) !== null) {
      vertices.push(parseFloat(vm[1]), parseFloat(vm[2]), parseFloat(vm[3]));
    }
    if (vertices.length > 0) groups.push({ name, vertices });
  }
  // Fallback: entire file as one group (no solid/endsolid delimiters)
  if (groups.length === 0) {
    const vertices = [];
    const vertRe = /vertex\s+([\d.e+\-]+)\s+([\d.e+\-]+)\s+([\d.e+\-]+)/gi;
    let vm;
    while ((vm = vertRe.exec(text)) !== null) {
      vertices.push(parseFloat(vm[1]), parseFloat(vm[2]), parseFloat(vm[3]));
    }
    if (vertices.length > 0) groups.push({ name: 'default', vertices });
  }
  return groups;
}

function parseBinarySTL(bytes) {
  // Always construct DataView with explicit offset/length to handle sub-views
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const numTriangles = view.getUint32(80, true);
  const vertices = [];
  let offset = 84;
  for (let i = 0; i < numTriangles; i++) {
    offset += 12; // skip face normal (3 × float32)
    for (let v = 0; v < 3; v++) {
      vertices.push(
        view.getFloat32(offset,      true),
        view.getFloat32(offset + 4,  true),
        view.getFloat32(offset + 8,  true),
      );
      offset += 12;
    }
    offset += 2; // attribute byte count
  }
  return [{ name: 'default', vertices }];
}
