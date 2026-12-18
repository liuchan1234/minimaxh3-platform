const $ = (id) => document.getElementById(id);

const KIND_LABEL = { image: '图片', audio: '音频', video: '视频' };
const KIND_ICON = { image: '🖼️', audio: '🎵', video: '🎬' };

const EXT_KIND = new Map();
for (const ext of ['.png', '.jpg', '.jpeg', '.webp', '.gif']) EXT_KIND.set(ext, 'image');
for (const ext of ['.mp3', '.wav', '.flac', '.m4a', '.ogg', '.aac']) EXT_KIND.set(ext, 'audio');
for (const ext of ['.mp4', '.mov', '.webm', '.mkv', '.avi']) EXT_KIND.set(ext, 'video');

const state = {
  config: { r2: false, maxUploadMb: 100 },
  direct: true,
  kind: '',
  folder: null,
  q: '',
  items: [],
  total: 0,
  folders: [],
  root: { image: 0, audio: 0, video: 0 },
  totals: { image: 0, audio: 0, video: 0 },
  selected: new Set(),
  previewId: null,
  moveIds: [],
  searchTimer: null
};

// Filter changes can overlap; only the newest request may paint the grid.
let loadToken = 0;

// ------------------------------------------------------------------ utils

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

async function api(path, options = {}) {
  const { allow401 = false, ...rest } = options;
  const init = { ...rest, headers: { ...(rest.headers || {}) } };
  if (init.body !== undefined && !(init.body instanceof FormData)) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(init.body);
  }
  const res = await fetch(path, init);
  if (res.status === 401 && !allow401) {
    showLogin();
    throw new Error('登录已过期，请重新输入密码');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

const setStatus = (text) => { $('status').textContent = text ?? ''; };

function kindOf(name) {
  const value = String(name ?? '');
  const dot = value.lastIndexOf('.');
  return dot === -1 ? null : EXT_KIND.get(value.slice(dot).toLowerCase()) ?? null;
}

function fmtSize(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB`;
  return `${n} B`;
}

const sumCounts = (counts) => (counts?.image ?? 0) + (counts?.audio ?? 0) + (counts?.video ?? 0);
const countFor = (counts) => (state.kind ? counts?.[state.kind] ?? 0 : sumCounts(counts));

// ------------------------------------------------------------------ auth

function showLogin() {
  $('manager').classList.add('hidden');
  $('login').classList.remove('hidden');
  $('password').focus();
}

async function start() {
  $('login').classList.add('hidden');
  $('manager').classList.remove('hidden');
  try {
    state.config = await api('/api/config');
  } catch (err) {
    setStatus(err.message);
    return;
  }
  $('storage-hint').textContent = state.config.r2
    ? `R2 素材库 · 单文件 ≤ ${state.config.maxUploadMb} MB`
    : '未配置 R2';
  if (!state.config.r2) {
    setStatus('没有配置 R2，资产管理不可用');
    return;
  }
  await load(true);
}

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('login-error').textContent = '';
  const button = event.target.querySelector('button');
  button.disabled = true;
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: $('password').value })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '登录失败');
    $('password').value = '';
    await start();
  } catch (err) {
    $('login-error').textContent = err.message;
  } finally {
    button.disabled = false;
  }
});

$('logout').addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST' }).catch(() => {});
  state.items = [];
  state.selected.clear();
  showLogin();
});

// ------------------------------------------------------------------ load

async function load(reset = true) {
  if (!state.config.r2) return;
  const token = ++loadToken;
  if (reset) {
    state.items = [];
    state.selected.clear();
  }
  try {
    const params = new URLSearchParams();
    params.set('limit', '60');
    params.set('offset', String(reset ? 0 : state.items.length));
    if (state.kind) params.set('kind', state.kind);
    if (state.folder !== null) params.set('folder', state.folder);
    if (state.q) params.set('q', state.q);

    const data = await api(`/api/assets?${params}`);
    if (token !== loadToken) return;
    state.items = reset ? (data.assets ?? []) : state.items.concat(data.assets ?? []);
    state.total = data.total ?? state.items.length;
    state.folders = data.folders ?? state.folders;
    state.root = data.root ?? state.root;
    state.totals = data.totals ?? state.totals;

    renderFolders();
    renderGrid();
    setStatus(`${state.total} 个素材${state.q ? ` · 搜索「${state.q}」` : ''}`);
  } catch (err) {
    if (token === loadToken) setStatus(err.message);
  } finally {
    if (token === loadToken) updatePager();
  }
}

// ------------------------------------------------------------------ folders

function folderTree() {
  const map = new Map();
  for (const entry of state.folders) map.set(entry.path, { ...entry, children: [] });
  const roots = [];
  for (const node of map.values()) {
    const parent = node.path.includes('/') ? node.path.slice(0, node.path.lastIndexOf('/')) : '';
    if (parent && map.has(parent)) map.get(parent).children.push(node);
    else roots.push(node);
  }
  const sort = (nodes) => {
    nodes.sort((a, b) => a.path.localeCompare(b.path, 'zh-CN'));
    for (const node of nodes) sort(node.children);
  };
  sort(roots);
  return roots;
}

function renderFolderNode(node, depth) {
  const children = node.children.map((child) => renderFolderNode(child, depth + 1)).join('');
  return `
    <button class="folder-node${state.folder === node.path ? ' active' : ''}" type="button"
      data-folder="${escapeHtml(node.path)}" style="padding-left:${8 + depth * 14}px" title="${escapeHtml(node.path)}">
      <span class="label">📁 ${escapeHtml(node.path.split('/').pop())}</span>
      <span class="count">${countFor(node.counts)}</span>
    </button>${children}`;
}

function renderFolders() {
  const all = countFor(state.totals);
  const root = countFor(state.root);
  $('folder-total').textContent = `${sumCounts(state.totals)} 个文件`;
  $('folder-tree').innerHTML = `
    <button class="folder-node${state.folder === null ? ' active' : ''}" type="button" data-folder-all="1">
      <span class="label">全部素材</span><span class="count">${all}</span>
    </button>
    <button class="folder-node${state.folder === '' ? ' active' : ''}" type="button" data-folder="" title="根目录">
      <span class="label">📂 未分类</span><span class="count">${root}</span>
    </button>
    ${folderTree().map((node) => renderFolderNode(node, 0)).join('')}
  `;
  const actionable = typeof state.folder === 'string' && state.folder.length > 0;
  $('folder-rename').classList.toggle('hidden', !actionable);
  $('folder-delete').classList.toggle('hidden', !actionable);
  $('upload-target').textContent = `上传到：${state.folder ? state.folder : '根目录'}`;
}

$('folder-tree').addEventListener('click', (event) => {
  if (event.target.closest('[data-folder-all]')) {
    state.folder = null;
    load(true);
    return;
  }
  const node = event.target.closest('[data-folder]');
  if (!node) return;
  state.folder = node.dataset.folder;
  load(true);
});

$('folder-new').addEventListener('click', async () => {
  const base = typeof state.folder === 'string' && state.folder ? `${state.folder}/` : '';
  const name = prompt('新建文件夹（可用 / 分隔多级）', base);
  if (name === null) return;
  try {
    const created = await api('/api/assets/folders', { method: 'POST', body: { path: name } });
    state.folder = created.path;
    await load(true);
  } catch (err) {
    alert(err.message);
  }
});

$('folder-rename').addEventListener('click', async () => {
  const from = state.folder;
  if (!from) return;
  const to = prompt(`把「${from}」重命名为：`, from);
  if (to === null || !to.trim() || to.trim() === from) return;
  try {
    const result = await api('/api/assets/folders', { method: 'PATCH', body: { from, to } });
    state.folder = result.path ?? to.trim();
    await load(true);
  } catch (err) {
    alert(err.message);
  }
});

$('folder-delete').addEventListener('click', async () => {
  const path = state.folder;
  if (!path) return;
  if (!confirm(`删除文件夹「${path}」？（只能删空文件夹）`)) return;
  try {
    await api(`/api/assets/folders?path=${encodeURIComponent(path)}`, { method: 'DELETE' });
    state.folder = null;
    await load(true);
  } catch (err) {
    alert(err.message);
  }
});

// ------------------------------------------------------------------ grid

function assetCard(item) {
  const checked = state.selected.has(item.id);
  // Grid covers use the cached JPEG thumbnail endpoint instead of the full R2
  // original: a page of 60 cards used to pull dozens of multi-MB PNGs plus
  // video metadata headers straight from R2.
  const thumb = `/api/assets/${encodeURIComponent(item.id)}/thumb`;
  const thumbImg = `<img src="${thumb}" alt="" loading="lazy" decoding="async">`;
  const cover = item.kind === 'image'
    ? `<span class="glyph">${KIND_ICON.image}</span>${thumbImg}`
    : item.kind === 'video'
      ? `<span class="glyph">${KIND_ICON.video}</span>${thumbImg}<span class="play-badge">▶</span>`
      : `<span class="glyph">${KIND_ICON[item.kind]}</span>`;
  return `
    <div class="manager-card${checked ? ' selected' : ''}" data-id="${item.id}">
      <input class="check" type="checkbox" data-check="${item.id}" ${checked ? 'checked' : ''}
        aria-label="选择 ${escapeHtml(item.name)}">
      <div class="cover" data-preview="${item.id}" title="预览">${cover}</div>
      <div class="info">
        <span class="name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span>
        <span class="meta">${KIND_LABEL[item.kind] ?? item.kind} · ${fmtSize(item.size)} · ${escapeHtml(item.folder || '根目录')}</span>
      </div>
      <div class="actions">
        <button class="ghost small" type="button" data-action="preview" data-id="${item.id}">预览</button>
        <button class="ghost small" type="button" data-action="rename" data-id="${item.id}">改名</button>
        <button class="ghost small" type="button" data-action="move" data-id="${item.id}">移动</button>
        <button class="ghost small danger" type="button" data-action="delete" data-id="${item.id}">删除</button>
      </div>
    </div>`;
}

// CSP (`script-src 'self'`) blocks inline onload/onerror attributes, so cover
// fade-in and failure fallback are wired from JS after the grid is painted.
function wireCoverImages() {
  $('grid').querySelectorAll('.manager-card .cover img').forEach((img) => {
    const show = () => img.classList.add('loaded');
    const drop = () => img.remove();
    // A deferred lazy image can report complete=true with naturalWidth 0, so
    // only shortcut when it has actually decoded; otherwise wait for events.
    if (img.complete && img.naturalWidth > 0) {
      show();
      return;
    }
    img.addEventListener('load', show, { once: true });
    img.addEventListener('error', drop, { once: true });
  });
}

function renderGrid() {
  if (!state.items.length) {
    $('grid').innerHTML = '<p class="empty-hint">这里还没有素材</p>';
    updateSelectionBar();
    return;
  }
  $('grid').innerHTML = state.items.map(assetCard).join('');
  wireCoverImages();
  updateSelectionBar();
}

function updatePager() {
  const more = state.items.length < state.total;
  $('load-more').classList.toggle('hidden', !more);
  $('load-more').textContent = more ? `加载更多（已显示 ${state.items.length} / ${state.total}）` : '';
}

function updateSelectionBar() {
  const count = state.selected.size;
  $('selection-bar').classList.toggle('hidden', count === 0);
  $('selection-count').textContent = count ? `已选 ${count} 个` : '';
}

$('grid').addEventListener('click', (event) => {
  const check = event.target.closest('[data-check]');
  if (check) {
    const id = check.dataset.check;
    if (check.checked) state.selected.add(id);
    else state.selected.delete(id);
    const card = check.closest('.manager-card');
    card?.classList.toggle('selected', check.checked);
    updateSelectionBar();
    return;
  }

  const action = event.target.closest('[data-action]');
  if (action) {
    const id = action.dataset.id;
    if (action.dataset.action === 'preview') openPreview(id);
    else if (action.dataset.action === 'rename') renameAsset(id);
    else if (action.dataset.action === 'move') openMoveDialog([id]);
    else if (action.dataset.action === 'delete') deleteAssets([id]);
    return;
  }

  const cover = event.target.closest('[data-preview]');
  if (cover) openPreview(cover.dataset.preview);
});

$('load-more').addEventListener('click', () => load(false));

$('selection-clear').addEventListener('click', () => {
  state.selected.clear();
  renderGrid();
});

$('select-page').addEventListener('click', () => {
  for (const item of state.items) state.selected.add(item.id);
  renderGrid();
});

$('selection-move').addEventListener('click', () => openMoveDialog([...state.selected]));
$('selection-delete').addEventListener('click', () => deleteAssets([...state.selected]));

// ------------------------------------------------------------------ kind / search

document.querySelectorAll('[data-kind]').forEach((button) => {
  button.addEventListener('click', () => {
    state.kind = button.dataset.kind;
    document.querySelectorAll('[data-kind]').forEach((other) => {
      other.classList.toggle('active', other.dataset.kind === state.kind);
    });
    load(true);
  });
});

$('search').addEventListener('input', () => {
  clearTimeout(state.searchTimer);
  state.searchTimer = setTimeout(() => {
    state.q = $('search').value.trim();
    load(true);
  }, 250);
});

// ------------------------------------------------------------------ operations

async function renameAsset(id) {
  const item = state.items.find((entry) => entry.id === id);
  if (!item) return;
  const name = prompt('素材名称', item.name);
  if (name === null || !name.trim() || name.trim() === item.name) return;
  try {
    await api(`/api/assets/${id}`, { method: 'PATCH', body: { name } });
    await load(true);
  } catch (err) {
    alert(err.message);
  }
}

async function deleteAssets(ids) {
  const list = [...new Set(ids)].filter(Boolean);
  if (!list.length) return;
  if (!confirm(`删除 ${list.length} 个素材？文件会从 R2 桶里一起删掉。`)) return;
  let done = 0;
  for (const id of list) {
    try {
      await api(`/api/assets/${id}`, { method: 'DELETE' });
      done += 1;
      setStatus(`删除中… ${done}/${list.length}`);
    } catch (err) {
      setStatus(`删除失败：${err.message}`);
      break;
    }
  }
  state.selected.clear();
  await load(true);
  setStatus(`已删除 ${done} 个素材`);
}

// ------------------------------------------------------------------ move dialog

function closeMoveDialog() {
  state.moveIds = [];
  $('move-dialog').classList.add('hidden');
}

function openMoveDialog(ids) {
  const list = [...new Set(ids)].filter(Boolean);
  if (!list.length) return;
  state.moveIds = list;
  const current = list.length === 1 ? state.items.find((item) => item.id === list[0])?.folder ?? '' : '';
  const options = ['<option value="">根目录</option>'].concat(
    state.folders.map((entry) => `<option value="${escapeHtml(entry.path)}">${escapeHtml(entry.path)}</option>`)
  );
  $('move-folder').innerHTML = options.join('');
  $('move-folder').value = current;
  $('move-folder-new').value = '';
  $('move-dialog').classList.remove('hidden');
  $('move-folder-new').focus();
}

$('move-cancel').addEventListener('click', closeMoveDialog);
$('move-dialog').addEventListener('click', (event) => {
  if (event.target.id === 'move-dialog') closeMoveDialog();
});

$('move-confirm').addEventListener('click', async () => {
  const ids = state.moveIds;
  if (!ids.length) return;
  const folder = $('move-folder-new').value.trim() || $('move-folder').value;
  const button = $('move-confirm');
  button.disabled = true;
  let done = 0;
  try {
    for (const id of ids) {
      await api(`/api/assets/${id}`, { method: 'PATCH', body: { folder } });
      done += 1;
      setStatus(`移动中… ${done}/${ids.length}`);
    }
    closeMoveDialog();
    state.selected.clear();
    await load(true);
    setStatus(`已移动 ${done} 个素材到「${folder || '根目录'}」`);
  } catch (err) {
    alert(err.message);
  } finally {
    button.disabled = false;
  }
});

// ------------------------------------------------------------------ preview

function openPreview(id) {
  const item = state.items.find((entry) => entry.id === id);
  if (!item) return;
  state.previewId = id;
  $('preview-name').textContent = item.name;
  const media = item.kind === 'image'
    ? `<img src="${escapeHtml(item.url)}" alt="${escapeHtml(item.name)}">`
    : item.kind === 'video'
      ? `<video src="${escapeHtml(item.url)}" controls playsinline></video>`
      : `<audio src="${escapeHtml(item.url)}" controls></audio>`;
  $('preview-body').innerHTML = media;
  $('preview-download').href = `/api/assets/${id}/download`;
  $('preview-dialog').classList.remove('hidden');
}

function closePreview() {
  state.previewId = null;
  $('preview-body').innerHTML = '';
  $('preview-dialog').classList.add('hidden');
}

$('preview-close').addEventListener('click', closePreview);
$('preview-dialog').addEventListener('click', (event) => {
  if (event.target.id === 'preview-dialog') closePreview();
});

$('preview-rename').addEventListener('click', () => {
  const id = state.previewId;
  closePreview();
  if (id) renameAsset(id);
});

$('preview-move').addEventListener('click', () => {
  const id = state.previewId;
  closePreview();
  if (id) openMoveDialog([id]);
});

$('preview-delete').addEventListener('click', () => {
  const id = state.previewId;
  closePreview();
  if (id) deleteAssets([id]);
});

// ------------------------------------------------------------------ upload

async function uploadDirect(file, kind, folder) {
  const presign = await api('/api/assets/presign', {
    method: 'POST',
    body: { name: file.name, kind, size: file.size, folder }
  });
  const put = await fetch(presign.uploadUrl, {
    method: presign.method || 'PUT',
    headers: presign.headers || {},
    body: file
  });
  if (!put.ok) throw new Error(`直传 R2 失败 (${put.status})`);
  const ext = presign.key.slice(presign.key.lastIndexOf('.'));
  return api('/api/assets/commit', {
    method: 'POST',
    body: { assetId: presign.assetId, kind, ext, name: file.name, folder: presign.folder ?? folder }
  });
}

async function uploadOne(file, kind, folder) {
  if (state.direct) {
    try {
      return await uploadDirect(file, kind, folder);
    } catch (err) {
      console.warn('[upload] R2 直传失败，改用服务器中转', err);
      state.direct = false;
    }
  }
  const form = new FormData();
  form.append('kind', kind);
  form.append('folder', folder);
  form.append('file', file);
  return api('/api/assets/upload', { method: 'POST', body: form });
}

$('upload-input').addEventListener('change', async (event) => {
  const files = [...event.target.files];
  event.target.value = '';
  if (!files.length || !state.config.r2) return;

  const folder = state.folder ?? '';
  const maxBytes = (state.config.maxUploadMb ?? 100) * 1024 * 1024;
  const errors = [];
  let done = 0;

  for (const [index, file] of files.entries()) {
    const kind = kindOf(file.name);
    if (!kind) {
      errors.push(`${file.name}：不支持的类型`);
      continue;
    }
    if (file.size > maxBytes) {
      errors.push(`${file.name}：超过 ${state.config.maxUploadMb} MB`);
      continue;
    }
    setStatus(`上传中… ${index + 1}/${files.length}`);
    try {
      await uploadOne(file, kind, folder);
      done += 1;
    } catch (err) {
      errors.push(`${file.name}：${err.message}`);
    }
  }

  await load(true);
  setStatus(`上传完成 ${done} 个${errors.length ? ` · ${errors.length} 个失败：${errors.join('；')}` : ''}`);
});

// ------------------------------------------------------------------ boot

(async () => {
  try {
    const me = await api('/api/me', { allow401: true });
    if (me.authenticated) await start();
    else showLogin();
  } catch {
    showLogin();
  }
})();
