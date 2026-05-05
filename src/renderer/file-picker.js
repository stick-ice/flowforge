/**
 * file-picker.js — Electron内レンダリングのカスタムファイルブラウザ
 * WSL2環境でネイティブGTKダイアログの文字化けを回避するため
 * HTML/CSS/JSで実装したインアプリダイアログを使用する
 */

const FILE_ICONS = {
  dir:  '📁',
  stl:  '📐', foam: '🌀', txt: '📝', log: '📋',
  json: '{}',  csv: '📊',  inp: '⚗️',  dat: '📊',
  default: '📄',
};

function fileIcon(name, isDir) {
  if (isDir) return FILE_ICONS.dir;
  const ext = name.split('.').pop().toLowerCase();
  return FILE_ICONS[ext] || FILE_ICONS.default;
}

function formatSize(bytes) {
  if (bytes == null) return '';
  if (bytes < 1024)       return `${bytes} B`;
  if (bytes < 1024 ** 2)  return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

// ── Modal HTML ────────────────────────────────────────────────────────────────
const MODAL_HTML = `
<div class="fp-overlay" id="fp-overlay">
  <div class="fp-dialog" role="dialog" aria-modal="true" aria-label="ファイルを選択">
    <div class="fp-titlebar">
      <span class="fp-title" id="fp-title">ファイルを開く</span>
      <button class="fp-close-btn" id="fp-close" title="閉じる">✕</button>
    </div>
    <div class="fp-toolbar">
      <button class="fp-nav-btn" id="fp-back"  title="戻る">←</button>
      <button class="fp-nav-btn" id="fp-up"    title="上のフォルダ">↑</button>
      <button class="fp-nav-btn" id="fp-home"  title="ホーム">🏠</button>
      <div class="fp-breadcrumb" id="fp-breadcrumb"></div>
      <div class="fp-search-wrap">
        <input type="text" id="fp-search" placeholder="フィルター..." class="fp-search-input" autocomplete="off">
      </div>
    </div>
    <div class="fp-body">
      <div class="fp-sidebar" id="fp-sidebar">
        <div class="fp-sidebar-section">よく使うフォルダ</div>
        <div id="fp-bookmarks"></div>
      </div>
      <div class="fp-list-wrap">
        <div class="fp-list-header">
          <span class="fp-col-name">名前</span>
          <span class="fp-col-size">サイズ</span>
          <span class="fp-col-type">種類</span>
        </div>
        <div class="fp-list" id="fp-list" tabindex="0"></div>
      </div>
    </div>
    <div class="fp-footer">
      <div class="fp-selected-wrap">
        <label class="fp-selected-label">選択:</label>
        <input type="text" id="fp-manual-input" class="fp-manual-input" placeholder="パスを入力..." autocomplete="off">
      </div>
      <div class="fp-filter-wrap">
        <label class="fp-selected-label">種類:</label>
        <select id="fp-filter-select" class="fp-filter-select"></select>
      </div>
      <div class="fp-action-btns">
        <button id="fp-cancel-btn" class="btn btn-secondary">キャンセル</button>
        <button id="fp-ok-btn"     class="btn btn-primary" disabled>開く</button>
      </div>
    </div>
  </div>
</div>`;

// ── FilePicker class ──────────────────────────────────────────────────────────

class FilePickerModal {
  constructor() {
    this._el = null;
    this._currentPath = '/';
    this._history = [];
    this._entries = [];
    this._selected = null;
    this._resolve = null;
    this._mode = 'file';   // 'file' | 'dir'
    this._filters = [];
    this._activeFilterIdx = 0;
    this._bookmarks = [];
    this._focusIdx = -1;
    this._searchQuery = '';
    this._mounted = false;
  }

  _mount() {
    if (this._mounted) return;
    const wrap = document.createElement('div');
    wrap.innerHTML = MODAL_HTML;
    document.body.appendChild(wrap.firstElementChild);
    this._el = document.getElementById('fp-overlay');
    this._mounted = true;
    this._bindEvents();
  }

  _bindEvents() {
    document.getElementById('fp-close').addEventListener('click',      () => this._cancel());
    document.getElementById('fp-cancel-btn').addEventListener('click', () => this._cancel());
    document.getElementById('fp-ok-btn').addEventListener('click',     () => this._confirm());
    document.getElementById('fp-back').addEventListener('click',       () => this._goBack());
    document.getElementById('fp-up').addEventListener('click',         () => this._goUp());
    document.getElementById('fp-home').addEventListener('click',       () => this._goHome());

    document.getElementById('fp-manual-input').addEventListener('input', (e) => {
      this._selected = e.target.value || null;
      document.getElementById('fp-ok-btn').disabled = !this._selected;
    });
    document.getElementById('fp-manual-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this._confirm();
    });

    document.getElementById('fp-search').addEventListener('input', (e) => {
      this._searchQuery = e.target.value.toLowerCase();
      this._renderList();
    });

    document.getElementById('fp-filter-select').addEventListener('change', (e) => {
      this._activeFilterIdx = parseInt(e.target.value);
      this._renderList();
    });

    document.getElementById('fp-list').addEventListener('keydown', (e) => {
      const visible = this._visibleEntries();
      if (e.key === 'ArrowDown') { e.preventDefault(); this._moveFocus(1,  visible); }
      if (e.key === 'ArrowUp')   { e.preventDefault(); this._moveFocus(-1, visible); }
      if (e.key === 'Enter')     { e.preventDefault(); if (this._focusIdx >= 0) this._activateEntry(visible[this._focusIdx]); }
      if (e.key === 'Backspace') { e.preventDefault(); this._goUp(); }
    });

    // Dismiss on overlay click
    this._el.addEventListener('click', (e) => {
      if (e.target === this._el) this._cancel();
    });

    // Global Escape key
    this._keydownHandler = (e) => {
      if (e.key === 'Escape') this._cancel();
    };
  }

  _moveFocus(delta, visible) {
    this._focusIdx = Math.max(0, Math.min(visible.length - 1, this._focusIdx + delta));
    this._highlightFocused(visible);
  }

  _highlightFocused(visible) {
    const items = document.querySelectorAll('.fp-item');
    items.forEach((el, i) => el.classList.toggle('fp-focused', i === this._focusIdx));
    items[this._focusIdx]?.scrollIntoView({ block: 'nearest' });
  }

  // ── Public API (matches window.electron.openFile / openDir) ───────────────

  async openFile(options = {}) {
    return this._show('file', options);
  }

  async openDir(options = {}) {
    return this._show('dir', options);
  }

  // ── Show / hide ───────────────────────────────────────────────────────────

  async _show(mode, options) {
    this._mount();
    this._mode    = mode;
    this._filters = options.filters || [];
    this._selected = null;
    this._searchQuery = '';
    this._focusIdx = -1;

    const title = options.title ||
      (mode === 'dir' ? 'フォルダを選択' : 'ファイルを開く');
    document.getElementById('fp-title').textContent     = title;
    document.getElementById('fp-ok-btn').textContent    =
      options.buttonLabel || (mode === 'dir' ? '選択' : '開く');
    document.getElementById('fp-ok-btn').disabled       = true;
    document.getElementById('fp-manual-input').value    = '';
    document.getElementById('fp-search').value          = '';

    this._buildFilterSelect();
    await this._initBookmarks();

    // Start at home dir
    const homedir = await window.electron.homedir();
    this._history = [];
    await this._navigate(homedir);

    this._el.classList.remove('fp-hidden');
    document.addEventListener('keydown', this._keydownHandler);
    document.getElementById('fp-list').focus();

    return new Promise((resolve) => {
      this._resolve = resolve;
    });
  }

  _hide() {
    this._el?.classList.add('fp-hidden');
    document.removeEventListener('keydown', this._keydownHandler);
  }

  _cancel() {
    this._hide();
    this._resolve?.({ canceled: true, filePaths: [] });
    this._resolve = null;
  }

  _confirm() {
    const sel = document.getElementById('fp-manual-input').value.trim() || this._selected;
    if (!sel) return;
    this._hide();
    this._resolve?.({ canceled: false, filePaths: [sel] });
    this._resolve = null;
  }

  // ── Navigation ────────────────────────────────────────────────────────────

  async _navigate(dirPath) {
    const r = await window.electron.readdir(dirPath);
    if (!r.success) {
      this._appendError(`読み込みエラー: ${r.error}`);
      return;
    }
    if (this._currentPath !== dirPath) {
      this._history.push(this._currentPath);
    }
    this._currentPath = dirPath;
    this._entries = r.entries;
    this._focusIdx = -1;
    this._renderBreadcrumb();
    this._renderList();
    document.getElementById('fp-back').disabled = this._history.length === 0;
    document.getElementById('fp-up').disabled   = dirPath === '/';
  }

  _goBack() {
    if (this._history.length === 0) return;
    const prev = this._history.pop();
    this._currentPath = prev;
    this._navigate(prev);
  }

  async _goUp() {
    const parent = await window.electron.pathDirname(this._currentPath);
    if (parent !== this._currentPath) this._navigate(parent);
  }

  async _goHome() {
    const home = await window.electron.homedir();
    this._navigate(home);
  }

  _activateEntry(entry) {
    if (!entry) return;
    const fullPath = this._join(this._currentPath, entry.name);
    if (entry.isDir) {
      this._navigate(fullPath);
    } else {
      this._selectFile(fullPath);
    }
  }

  _selectFile(fullPath) {
    this._selected = fullPath;
    document.getElementById('fp-manual-input').value = fullPath;
    document.getElementById('fp-ok-btn').disabled = false;
  }

  _selectDir(dirPath) {
    this._selected = dirPath;
    document.getElementById('fp-manual-input').value = dirPath;
    document.getElementById('fp-ok-btn').disabled = false;
  }

  // ── Rendering ─────────────────────────────────────────────────────────────

  _visibleEntries() {
    const allowedExts = this._getAllowedExts();
    return this._entries.filter(e => {
      // Always show dirs
      if (e.isDir) return !this._searchQuery || e.name.toLowerCase().includes(this._searchQuery);
      // In dir-only mode, hide files
      if (this._mode === 'dir') return false;
      // Filter by extension
      if (allowedExts.length > 0) {
        const ext = e.name.split('.').pop().toLowerCase();
        if (!allowedExts.includes(ext)) return false;
      }
      return !this._searchQuery || e.name.toLowerCase().includes(this._searchQuery);
    }).sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name, 'ja');
    });
  }

  _getAllowedExts() {
    const f = this._filters[this._activeFilterIdx];
    if (!f || !f.extensions) return [];
    return f.extensions.filter(e => e !== '*');
  }

  _renderList() {
    const listEl = document.getElementById('fp-list');
    if (!listEl) return;
    const visible = this._visibleEntries();

    if (visible.length === 0) {
      listEl.innerHTML = '<div class="fp-empty">ファイルがありません</div>';
      return;
    }

    listEl.innerHTML = visible.map((e, i) => {
      const fullPath = this._join(this._currentPath, e.name);
      const icon  = fileIcon(e.name, e.isDir);
      const isSelected = fullPath === this._selected ||
                         (this._mode === 'dir' && e.isDir && fullPath === this._selected);
      return `<div class="fp-item${isSelected ? ' fp-selected' : ''}" data-idx="${i}" data-name="${e.name}" data-isdir="${e.isDir}" title="${e.name}">
        <span class="fp-icon">${icon}</span>
        <span class="fp-name">${e.name}</span>
        <span class="fp-size">${e.isDir ? '' : ''}</span>
        <span class="fp-type">${e.isDir ? 'フォルダ' : (e.name.split('.').pop().toUpperCase() || '-')}</span>
      </div>`;
    }).join('');

    // Bind click / double-click
    listEl.querySelectorAll('.fp-item').forEach((el, i) => {
      el.addEventListener('click', () => {
        this._focusIdx = i;
        this._highlightFocused(visible);
        const entry = visible[i];
        const fullPath = this._join(this._currentPath, entry.name);
        if (entry.isDir && this._mode === 'dir') {
          this._selectDir(fullPath);
        } else if (!entry.isDir && this._mode === 'file') {
          this._selectFile(fullPath);
        }
      });
      el.addEventListener('dblclick', () => {
        this._activateEntry(visible[i]);
      });
    });

    // In dir mode: current dir is always selectable
    if (this._mode === 'dir' && !this._selected) {
      this._selectDir(this._currentPath);
    }
  }

  _renderBreadcrumb() {
    const bc = document.getElementById('fp-breadcrumb');
    if (!bc) return;
    const parts = this._currentPath.split('/').filter(Boolean);
    const segments = [
      { label: '/', path: '/' },
      ...parts.map((p, i) => ({
        label: p,
        path: '/' + parts.slice(0, i + 1).join('/'),
      })),
    ];
    bc.innerHTML = segments.map((s, i) =>
      `<span class="fp-crumb${i === segments.length - 1 ? ' fp-crumb-active' : ''}" data-path="${s.path}">${s.label}</span>`
    ).join('<span class="fp-crumb-sep">/</span>');

    bc.querySelectorAll('.fp-crumb:not(.fp-crumb-active)').forEach(el => {
      el.addEventListener('click', () => this._navigate(el.dataset.path));
    });
  }

  _buildFilterSelect() {
    const sel = document.getElementById('fp-filter-select');
    if (!sel) return;
    this._activeFilterIdx = 0;

    const allFilter = { name: 'すべてのファイル', extensions: ['*'] };
    const filters   = this._filters.length > 0
      ? [...this._filters, allFilter]
      : [allFilter];

    sel.innerHTML = filters.map((f, i) =>
      `<option value="${i}">${f.name}${f.extensions && f.extensions[0] !== '*' ? ` (*.${f.extensions.join(', *.')})` : ''}</option>`
    ).join('');
  }

  async _initBookmarks() {
    const home = await window.electron.homedir();
    const bookmarks = [
      { label: 'ホーム',     path: home },
      { label: 'デスクトップ', path: home + '/Desktop' },
      { label: 'ドキュメント', path: home + '/Documents' },
      { label: 'ダウンロード', path: home + '/Downloads' },
      { label: '/tmp',       path: '/tmp' },
      { label: '/mnt',       path: '/mnt' },
    ];
    const container = document.getElementById('fp-bookmarks');
    if (!container) return;
    container.innerHTML = bookmarks.map(b =>
      `<div class="fp-bookmark" data-path="${b.path}" title="${b.path}">${b.label}</div>`
    ).join('');
    container.querySelectorAll('.fp-bookmark').forEach(el => {
      el.addEventListener('click', () => this._navigate(el.dataset.path));
    });
  }

  _appendError(msg) {
    const listEl = document.getElementById('fp-list');
    if (listEl) listEl.innerHTML = `<div class="fp-empty fp-error">${msg}</div>`;
  }

  _join(dir, name) {
    return dir.replace(/\/$/, '') + '/' + name;
  }
}

// ── Singleton instance ────────────────────────────────────────────────────────
export const filePicker = new FilePickerModal();
