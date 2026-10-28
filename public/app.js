import { initDrama, refreshDrama, setDramaVisible } from './drama.js';
import { api, escapeHtml, fmtTime } from './lib.js';

const $ = (id) => document.getElementById(id);

const SKELETON = `subject_definitions:
- S1 = 主角，写清外形、服装、年龄段、声音特征
- S2 = 对手角色，写清外形与声音特征

summary:
用两三句话说明这条片子讲什么、发生在哪里、情绪怎么走。

retention_analysis:
- 必须保留：角色身份、服装、场景地标、关键道具
- 可以变化：镜头角度、光线强度、背景人群
- 绝对不能出现：画面中的文字、多余肢体、换脸

detailed_description:
[Shot 1]
At 00:00.000 交代场景与人物出场。
(S1) <d>[Chinese]（第一句台词）</d>
[Shot 2]
At 00:03.500 推进冲突，交代动作与反应。

overall_soundscape:
按镜头顺序写环境声、脚步声、道具声。

non_diegetic_music:
写配乐风格、乐器、节奏，以及从哪里进入、哪里收住。
`;

const STATUS_LABEL = {
  queued: '排队中',
  waking: '唤醒 GPU',
  uploading: '上传素材',
  submitting: '提交任务',
  generating: '生成中',
  downloading: '取回成片',
  done: '完成',
  failed: '失败',
  canceled: '已取消',
  interrupted: '已中断'
};

const state = {
  images: [],
  audios: [],
  video: null,
  uploading: 0,
  busy: false,
  jobSig: '',
  podSig: '',
  timer: null,
  config: { r2: false, resultFolder: '', maxUploadMb: 100 },
  direct: true,
  library: [],
  folders: [],
  pickOpen: false,
  pickKind: 'image',
  pickFolder: '',
  pickById: { image: new Set(), audio: new Set(), video: new Set() },
  settingsFolders: [],
  settingsOpen: new Set(),
  view: 'single',
  pod: null,
  gpu: null,
  gpuSamples: [],
  gpuBusy: false
};

// ------------------------------------------------------------------ utils

function setBusy(busy, hint = '') {
  state.busy = busy;
  $('generate').disabled = busy;
  $('generate').textContent = busy ? '提交中…' : '开始生成';
  $('generate-hint').textContent = hint;
}

function showError(target, message) {
  $(target).textContent = message ?? '';
}

// ------------------------------------------------------------------ auth

function showLogin() {
  clearInterval(state.timer);
  state.timer = null;
  setDramaVisible(false);
  $('app').classList.add('hidden');
  $('login').classList.remove('hidden');
  $('password').focus();
}

window.addEventListener('app:unauthorized', () => showLogin());

function showView(view) {
  const drama = view === 'drama';
  state.view = drama ? 'drama' : 'single';
  $('view-single').classList.toggle('hidden', drama);
  $('view-drama').classList.toggle('hidden', !drama);
  $('tab-single').classList.toggle('active', !drama);
  $('tab-drama').classList.toggle('active', drama);
  setDramaVisible(drama);
  try { localStorage.setItem('h3-view', state.view); } catch { /* private mode */ }
}

$('tab-single').addEventListener('click', () => showView('single'));
$('tab-drama').addEventListener('click', () => showView('drama'));

async function showApp() {
  $('login').classList.add('hidden');
  $('app').classList.remove('hidden');
  await Promise.all([loadConfig(), loadOptions()]);
  await refresh();
  if (state.config.r2) await loadLibrary();
  await initDrama();
  let saved = 'single';
  try { saved = localStorage.getItem('h3-view') === 'drama' ? 'drama' : 'single'; } catch { /* private mode */ }
  showView(saved);
  clearInterval(state.timer);
  state.timer = setInterval(refresh, 5000);
}

$('login-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  showError('login-error', '');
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
    await showApp();
  } catch (err) {
    showError('login-error', err.message);
  } finally {
    button.disabled = false;
  }
});

$('logout').addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST' }).catch(() => {});
  showLogin();
});

// ------------------------------------------------------------------ pod

function renderPod(pod) {
  state.pod = pod;
  renderGpu();
  const sig = JSON.stringify(pod);
  const dot = $('pod-dot');
  const label = $('pod-status');
  const start = $('pod-start');
  const stop = $('pod-stop');

  start.classList.toggle('hidden', pod.mode !== 'managed');
  stop.classList.toggle('hidden', pod.mode !== 'managed');

  if (pod.mode === 'external') {
    dot.className = `dot ${pod.status === 'running' ? 'running' : 'error'}`;
    label.textContent = pod.status === 'running' ? '外部 ComfyUI 已连接' : '外部 ComfyUI 不可达';
    $('pod-cost').textContent = '';
    return;
  }
  if (pod.mode === 'none') {
    dot.className = 'dot error';
    label.textContent = '未配置 GPU 控制';
    $('pod-cost').textContent = '';
    return;
  }

  const map = {
    running: ['running', 'GPU 运行中'],
    starting: ['starting', 'GPU 启动中'],
    stopped: ['stopped', 'GPU 已停止'],
    deleted: ['stopped', 'GPU 已释放'],
    absent: ['stopped', 'GPU 未启动'],
    unconfigured: ['error', '未配置']
  };
  const [cls, text] = map[pod.status] ?? ['error', `状态：${pod.status}`];
  dot.className = `dot ${cls}`;
  label.textContent = text;

  if (pod.status === 'running') {
    $('pod-cost').textContent = `已运行 ${pod.runningHours.toFixed(2)} 小时 · 约 $${pod.estimatedUsd.toFixed(2)}（$${pod.hourlyUsd}/h）`;
  } else if (pod.status === 'starting') {
    $('pod-cost').textContent = '首次冷启动约 4–5 分钟';
  } else {
    $('pod-cost').textContent = '不计费';
  }

  if (sig !== state.podSig) {
    state.podSig = sig;
    start.disabled = pod.status === 'running' || pod.status === 'starting';
    stop.disabled = pod.status !== 'running' && pod.status !== 'starting';
  }
}

$('pod-start').addEventListener('click', async () => {
  if (!confirm('启动会现租一台 4090（约 $0.89/小时，冷启动 4–5 分钟），确认启动？')) return;
  $('pod-start').disabled = true;
  try {
    await api('/api/pod/start', { method: 'POST' });
    $('pod-status').textContent = 'GPU 启动中';
  } catch (err) {
    alert(err.message);
  }
  await refresh();
});

$('pod-stop').addEventListener('click', async () => {
  if (!confirm('停止会删除这台 pod（模型和 ComfyUI 环境都在网络卷里，不会丢），正在跑的任务会中断。确认停止？')) return;
  $('pod-stop').disabled = true;
  try {
    await api('/api/pod/stop', { method: 'POST' });
    $('pod-status').textContent = 'GPU 已停止';
  } catch (err) {
    alert(err.message);
  }
  await refresh();
});

// ------------------------------------------------------------------ gpu

function fmtBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  const gb = bytes / 1024 ** 3;
  return `${gb.toFixed(gb >= 10 ? 1 : 2)} GB`;
}

function gpuVisible() {
  const pod = state.pod;
  if (!pod) return false;
  if (pod.mode === 'external') return pod.status === 'running';
  return pod.status === 'running' || pod.status === 'starting';
}

function renderGpu() {
  const card = $('gpu-card');
  if (!gpuVisible()) {
    card.classList.add('hidden');
    state.gpu = null;
    state.gpuSamples = [];
    return;
  }
  card.classList.remove('hidden');

  const pod = state.pod;
  const gpu = state.gpu;
  const device = gpu?.ready ? gpu.device : null;
  const total = device?.vramTotal ?? 0;

  $('gpu-name').textContent = device?.name ?? (pod.status === 'starting' ? '等待 ComfyUI 启动…' : '等待数据…');
  $('gpu-hint').textContent = device && gpu.system?.comfyui
    ? `ComfyUI ${gpu.system.comfyui} · 每 5 秒刷新`
    : '每 5 秒刷新';

  if (device && total > 0) {
    const used = Math.max(0, Math.min(device.vramUsed, total));
    const pct = used / total;
    $('gpu-vram').textContent = `${fmtBytes(used)} / ${fmtBytes(total)} · ${Math.round(pct * 100)}%`;
    $('gpu-free').textContent = fmtBytes(device.vramFree);
    $('gpu-bar-fill').style.width = `${(pct * 100).toFixed(1)}%`;
    $('gpu-bar-fill').classList.toggle('hot', pct >= 0.9);
  } else {
    $('gpu-vram').textContent = pod.status === 'starting' ? '启动中…' : '—';
    $('gpu-free').textContent = '—';
    $('gpu-bar-fill').style.width = '0%';
    $('gpu-bar-fill').classList.remove('hot');
  }

  if (pod.status === 'running' && Number.isFinite(pod.runningHours)) {
    $('gpu-uptime').textContent = `${pod.runningHours.toFixed(2)} 小时`;
  } else if (pod.status === 'starting') {
    $('gpu-uptime').textContent = '启动中';
  } else {
    $('gpu-uptime').textContent = '—';
  }
  if (pod.status === 'running' && Number.isFinite(pod.estimatedUsd)) {
    $('gpu-cost').textContent = `$${pod.estimatedUsd.toFixed(2)}`;
  } else if (pod.status === 'starting') {
    $('gpu-cost').textContent = '已开始计费';
  } else {
    $('gpu-cost').textContent = '—';
  }

  renderSpark();
}

function renderSpark() {
  const svg = $('gpu-spark');
  const samples = state.gpuSamples;
  if (samples.length < 2) {
    svg.innerHTML = '';
    return;
  }
  const w = 300;
  const h = 46;
  const pad = 4;
  const points = samples.map((sample, index) => {
    const x = (index / (samples.length - 1)) * w;
    const y = h - pad - Math.min(1, Math.max(0, sample.pct)) * (h - pad * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const area = `0,${h} ${points.join(' ')} ${w},${h}`;
  svg.innerHTML = `
    <polygon points="${area}" class="spark-area"></polygon>
    <polyline points="${points.join(' ')}" class="spark-line" vector-effect="non-scaling-stroke"></polyline>
  `;
}

async function loadGpuStats() {
  if (state.gpuBusy || !gpuVisible()) return;
  state.gpuBusy = true;
  try {
    const data = await api('/api/pod/stats');
    state.gpu = data;
    if (data.ready && data.device?.vramTotal > 0) {
      state.gpuSamples.push({ pct: data.device.vramUsed / data.device.vramTotal });
      if (state.gpuSamples.length > 60) state.gpuSamples.shift();
    }
  } catch {
    // A transient proxy hiccup is not worth a toast; the next tick retries.
  } finally {
    state.gpuBusy = false;
  }
  renderGpu();
}

// ------------------------------------------------------------------ options

async function loadOptions() {
  let data;
  try {
    data = await api('/api/options');
  } catch {
    return;
  }
  fillSelect('aspect', data.aspect_ratio, '16:9 (Widescreen)');
  fillSelect('sampler', data.sampler_name, 'euler');
  fillSelect('scheduler', data.scheduler, 'simple');
}

function fillSelect(id, options, preferred) {
  const select = $(id);
  if (!Array.isArray(options) || !options.length) return;
  const previous = select.value || preferred;
  select.innerHTML = options.map((o) => `<option value="${escapeHtml(o)}">${escapeHtml(o)}</option>`).join('');
  select.value = options.includes(previous) ? previous : options[0];
}

// ------------------------------------------------------------------ config

async function loadConfig() {
  try {
    const cfg = await api('/api/config');
    state.config = {
      r2: Boolean(cfg.r2),
      resultFolder: typeof cfg.resultFolder === 'string' ? cfg.resultFolder : '',
      maxUploadMb: cfg.maxUploadMb ?? 100
    };
  } catch {
    state.config = { r2: false, resultFolder: '', maxUploadMb: 100 };
  }
  $('open-library').classList.toggle('hidden', !state.config.r2);
  $('settings').classList.toggle('hidden', !state.config.r2);
  $('storage-hint').textContent = state.config.r2
    ? '素材存在 Cloudflare R2，直传不经过服务器'
    : '素材暂存在服务器（未配置 R2）';
}

// ------------------------------------------------------------------ media

const toEntry = (data, kind) => ({
  kind,
  name: data.originalName ?? data.name ?? 'file',
  size: data.size ?? 0,
  previewUrl: data.previewUrl ?? data.url ?? null,
  url: data.url ?? null,
  assetId: data.id ?? null,
  uploadId: data.uploadId ?? null
});

function renderMedia() {
  const grid = $('image-grid');
  grid.innerHTML = state.images.map((item, index) => `
    <div class="thumb" data-image-index="${index}" title="点击放大">
      <img src="${escapeHtml(item.previewUrl)}" alt="${escapeHtml(item.name)}">
      <span class="idx">${index + 1}</span>
      <button class="remove" type="button" data-remove-image="${index}" title="移除">×</button>
    </div>
  `).join('');

  $('audio-list').innerHTML = state.audios.map((item, index) => `
    <div class="ref-media">
      <div class="ref-media-head">
        <span class="name">🎵 ${escapeHtml(item.name)}</span>
        <button type="button" data-remove-audio="${index}">移除</button>
      </div>
      ${item.previewUrl
        ? `<audio src="${escapeHtml(item.previewUrl)}" controls preload="metadata"></audio>`
        : ''}
    </div>
  `).join('');

  $('video-list').innerHTML = state.video ? `
    <div class="ref-media">
      <div class="ref-media-head">
        <span class="name">🎬 ${escapeHtml(state.video.name)}</span>
        <button type="button" data-remove-video="1">移除</button>
      </div>
      ${state.video.previewUrl
        ? `<video src="${escapeHtml(state.video.previewUrl)}" controls playsinline preload="metadata"></video>`
        : ''}
    </div>
  ` : '';

  if (state.config.r2) renderLibrary();
}

$('image-grid').addEventListener('click', (event) => {
  const button = event.target.closest('[data-remove-image]');
  if (!button) return;
  state.images.splice(Number(button.dataset.removeImage), 1);
  renderMedia();
});

$('audio-list').addEventListener('click', (event) => {
  const button = event.target.closest('[data-remove-audio]');
  if (!button) return;
  state.audios.splice(Number(button.dataset.removeAudio), 1);
  renderMedia();
});

$('video-list').addEventListener('click', (event) => {
  if (!event.target.closest('[data-remove-video]')) return;
  state.video = null;
  renderMedia();
});

// ------------------------------------------------------------------ viewer

function openViewer(item) {
  const url = item.url ?? item.previewUrl;
  if (!url) return;
  $('view-name').textContent = item.name ?? '预览';
  const src = escapeHtml(url);
  const media = item.kind === 'image'
    ? `<img src="${src}" alt="${escapeHtml(item.name ?? '')}">`
    : item.kind === 'video'
      ? `<video src="${src}" controls playsinline preload="metadata"></video>`
      : `<audio src="${src}" controls preload="metadata"></audio>`;
  $('view-body').innerHTML = media;
  const download = $('view-download');
  download.href = item.assetId ? `/api/assets/${item.assetId}/download` : url;
  $('view-dialog').classList.remove('hidden');
}

function closeViewer() {
  $('view-body').innerHTML = '';
  $('view-dialog').classList.add('hidden');
}

$('view-close').addEventListener('click', closeViewer);
$('view-dialog').addEventListener('click', (event) => {
  if (event.target.id === 'view-dialog') closeViewer();
});
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (!$('view-dialog').classList.contains('hidden')) closeViewer();
  else if (state.pickOpen) closeLibraryPicker();
  else if (!$('settings-dialog').classList.contains('hidden')) closeSettings();
});

$('image-grid').addEventListener('click', (event) => {
  if (event.target.closest('[data-remove-image]')) return;
  const thumb = event.target.closest('[data-image-index]');
  if (!thumb) return;
  const item = state.images[Number(thumb.dataset.imageIndex)];
  if (item) openViewer({ ...item, kind: 'image' });
});

async function uploadToR2(file, kind) {
  // Uploads land at the library root; /assets is where folders are managed.
  const folder = '';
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

/**
 * Direct-to-bucket when CORS allows it; otherwise the server relays the same
 * bytes into R2. Without R2 at all, the file stays on the Railway volume.
 */
async function storeFile(file, kind) {
  if (state.config.r2 && state.direct) {
    try {
      return await uploadToR2(file, kind);
    } catch (err) {
      console.warn('[upload] R2 直传失败，改用服务器中转', err);
      state.direct = false;
    }
  }
  const form = new FormData();
  form.append('kind', kind);
  form.append('folder', '');
  form.append('file', file);
  return api(state.config.r2 ? '/api/assets/upload' : '/api/uploads', { method: 'POST', body: form });
}

function addEntry(entry) {
  if (entry.kind === 'image') state.images.push(entry);
  else if (entry.kind === 'audio') state.audios.push(entry);
  else state.video = entry;
}

async function uploadFiles(files, kind) {
  const list = [...files];
  const limits = { image: 9 - state.images.length, audio: 3 - state.audios.length, video: state.video ? 0 : 1 };
  if (kind === 'video') list.splice(1);
  const room = limits[kind];
  if (room <= 0) {
    showError('form-error', kind === 'image' ? '参考图最多 9 张' : kind === 'audio' ? '参考音频最多 3 个' : '参考视频最多 1 个');
    return;
  }
  const accepted = list.slice(0, room);
  if (list.length > room) showError('form-error', `超出数量上限，只上传前 ${room} 个`);

  for (const file of accepted) {
    const maxMb = state.config.maxUploadMb ?? 100;
    if (file.size > maxMb * 1024 * 1024) {
      showError('form-error', `${file.name} 超过 ${maxMb} MB`);
      continue;
    }
    state.uploading += 1;
    $('upload-status').textContent = `上传中…（${state.uploading} 个）`;
    try {
      const data = await storeFile(file, kind);
      addEntry(toEntry(data, kind));
      if (data.id) state.library.unshift(data);
      renderMedia();
    } catch (err) {
      showError('form-error', `${file.name}：${err.message}`);
    } finally {
      state.uploading -= 1;
    }
  }
  $('upload-status').textContent = state.uploading ? `上传中…（${state.uploading} 个）` : '';
  // New uploads are library assets too; keep the picker's copy in sync.
  if (state.config.r2 && accepted.length) await loadLibrary();
}

// ------------------------------------------------------------------ library picker

const KIND_LABEL = { image: '图片', audio: '音频', video: '视频' };
const KIND_ICON = { image: '', audio: '🎵', video: '🎬' };
const KIND_LIMIT = { image: 9, audio: 3, video: 1 };
const KIND_REF = { image: '参考图', audio: '参考音频', video: '参考视频' };

/** Entries that came from the "＋ 参考图/音频/视频" uploads, not the library. */
function localEntries(kind) {
  const list = kind === 'image'
    ? state.images
    : kind === 'audio'
      ? state.audios
      : (state.video ? [state.video] : []);
  return list.filter((item) => !item.assetId);
}

function pickedEntries(kind) {
  const ids = state.pickById[kind];
  return state.library.filter((item) => item.kind === kind && ids.has(item.id));
}

async function loadLibrary() {
  if (!state.config.r2) return;
  try {
    // The picker also serves as the library browser, so ask for a full page.
    const data = await api('/api/assets?limit=500');
    state.library = data.assets ?? [];
    state.folders = data.folders ?? [];
    if (state.pickOpen) renderPicker();
  } catch (err) {
    if (state.pickOpen) $('pick-status').textContent = err.message;
  }
}

function openLibraryPicker() {
  if (!state.config.r2) return;
  state.pickOpen = true;
  state.pickKind = 'image';
  state.pickFolder = '';
  state.pickById = { image: new Set(), audio: new Set(), video: new Set() };
  for (const entry of [...state.images, ...state.audios, ...(state.video ? [state.video] : [])]) {
    if (entry.assetId && state.pickById[entry.kind]) state.pickById[entry.kind].add(entry.assetId);
  }
  $('library-dialog').classList.remove('hidden');
  $('pick-hint').textContent = '';
  renderPicker();
  loadLibrary(); // refresh in the background
}

function closeLibraryPicker() {
  state.pickOpen = false;
  $('library-dialog').classList.add('hidden');
  $('pick-hint').textContent = '';
}

function renderPicker() {
  if (!state.pickOpen) return;
  const kind = state.pickKind;
  const folder = state.pickFolder;
  const all = state.library.filter((item) => item.kind === kind);
  const items = folder === ''
    ? all
    : folder === '__none__'
      ? all.filter((item) => !item.folder)
      : all.filter((item) => item.folder === folder || item.folder?.startsWith(`${folder}/`));
  const picked = state.pickById[kind];
  const local = localEntries(kind).length;
  const room = Math.max(0, KIND_LIMIT[kind] - local);

  document.querySelectorAll('[data-pick-kind]').forEach((button) => {
    button.classList.toggle('active', button.dataset.pickKind === kind);
  });

  const options = [
    '<option value="">全部文件夹</option>',
    '<option value="__none__">未分类</option>'
  ].concat(state.folders.map((entry) => `<option value="${escapeHtml(entry.path)}">${escapeHtml(entry.path)}</option>`));
  const select = $('pick-folder');
  select.innerHTML = options.join('');
  select.value = folder;

  $('pick-status').textContent = `${items.length} 个${KIND_LABEL[kind]}素材`;
  $('pick-count').textContent =
    `${KIND_REF[kind]}已选 ${picked.size}/${room}${local ? ` · 另有 ${local} 个上传文件` : ''}`;

  $('pick-grid').innerHTML = items.length ? items.map((item) => {
    const preview = item.kind === 'image'
      ? `<img src="${escapeHtml(item.url)}" alt="${escapeHtml(item.name)}" loading="lazy">`
      : item.kind === 'video'
        ? `<video class="asset-thumb" src="${escapeHtml(item.url)}" preload="metadata" muted playsinline></video><span class="play-badge">▶</span>`
        : `<span class="asset-glyph">${KIND_ICON[item.kind]}</span>`;
    const folderTag = item.folder
      ? `<span class="asset-folder">📁 ${escapeHtml(item.folder)}</span>`
      : '';
    return `
      <div class="asset pick-asset${picked.has(item.id) ? ' selected' : ''}" data-pick="${item.id}" title="${escapeHtml(item.name)}">
        ${preview}
        ${folderTag}
        <span class="asset-name">${escapeHtml(item.name)}</span>
        <span class="pick-check">${picked.has(item.id) ? '✓' : ''}</span>
      </div>
    `;
  }).join('') : '<p class="muted pick-empty">这个分类下还没有素材，可以先去「资产管理」上传或建文件夹。</p>';
}

/** Keep uploaded files and library picks in their current order, drop unpicked. */
function mergePicked(existing, chosen, kind) {
  const ids = state.pickById[kind];
  const kept = existing.filter((item) => !item.assetId || ids.has(item.assetId));
  const have = new Set(kept.filter((item) => item.assetId).map((item) => item.assetId));
  return [...kept, ...chosen.filter((item) => !have.has(item.assetId))];
}

$('open-library').addEventListener('click', openLibraryPicker);
$('pick-close').addEventListener('click', closeLibraryPicker);
$('pick-cancel').addEventListener('click', closeLibraryPicker);
$('library-dialog').addEventListener('click', (event) => {
  if (event.target.id === 'library-dialog') closeLibraryPicker();
});

document.querySelectorAll('[data-pick-kind]').forEach((button) => {
  button.addEventListener('click', () => {
    state.pickKind = button.dataset.pickKind;
    $('pick-hint').textContent = '';
    renderPicker();
  });
});

$('pick-folder').addEventListener('change', (event) => {
  state.pickFolder = event.target.value;
  renderPicker();
});

$('pick-grid').addEventListener('click', (event) => {
  const tile = event.target.closest('[data-pick]');
  if (!tile) return;
  const kind = state.pickKind;
  const picked = state.pickById[kind];
  const id = tile.dataset.pick;
  if (picked.has(id)) {
    picked.delete(id);
  } else {
    const room = KIND_LIMIT[kind] - localEntries(kind).length;
    if (picked.size >= room) {
      $('pick-hint').textContent = room <= 0
        ? `${KIND_REF[kind]}最多 ${KIND_LIMIT[kind]} 个，本地上传已经占满`
        : `${KIND_REF[kind]}最多 ${KIND_LIMIT[kind]} 个（本地上传的也算在内）`;
      return;
    }
    picked.add(id);
  }
  $('pick-hint').textContent = '';
  renderPicker();
});

$('pick-confirm').addEventListener('click', () => {
  const chosen = {
    image: pickedEntries('image').map((item) => toEntry(item, 'image')),
    audio: pickedEntries('audio').map((item) => toEntry(item, 'audio')),
    video: pickedEntries('video').map((item) => toEntry(item, 'video'))
  };
  for (const kind of Object.keys(KIND_LIMIT)) {
    const local = localEntries(kind).length;
    if (local + chosen[kind].length > KIND_LIMIT[kind]) {
      $('pick-hint').textContent =
        `${KIND_REF[kind]}最多 ${KIND_LIMIT[kind]} 个：上传已有 ${local} 个，素材库又选了 ${chosen[kind].length} 个`;
      return;
    }
  }
  state.images = mergePicked(state.images, chosen.image, 'image');
  state.audios = mergePicked(state.audios, chosen.audio, 'audio');
  state.video = chosen.video[0] ?? (state.video && !state.video.assetId ? state.video : null);
  closeLibraryPicker();
  renderMedia();
});

// ------------------------------------------------------------------ settings

function cleanFolderInput(value) {
  return String(value ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
}

function updateSettingsPreview() {
  const folder = cleanFolderInput($('settings-result-folder').value);
  $('settings-preview').textContent = `成片会存到：results/${folder ? `${folder}/` : ''}<任务ID>.mp4`;
}

/** Build a nested tree from the flat folder paths the assets API returns. */
function folderTree(paths) {
  const root = { path: '', name: 'results', children: new Map() };
  for (const path of paths) {
    if (!path) continue;
    let node = root;
    for (const segment of path.split('/')) {
      const childPath = node.path ? `${node.path}/${segment}` : segment;
      if (!node.children.has(segment)) {
        node.children.set(segment, { path: childPath, name: segment, children: new Map() });
      }
      node = node.children.get(segment);
    }
  }
  return root;
}

function expandAncestors(path) {
  const parts = path ? path.split('/') : [];
  for (let i = 1; i < parts.length; i += 1) {
    state.settingsOpen.add(parts.slice(0, i).join('/'));
  }
}

function renderSettingsNode(node, depth, selected) {
  const children = [...node.children.values()]
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  const open = state.settingsOpen.has(node.path);
  const toggle = children.length
    ? `<button class="tree-toggle" type="button" data-tree-toggle="${escapeHtml(node.path)}" aria-label="${open ? '收起' : '展开'}">${open ? '▾' : '▸'}</button>`
    : '<span class="tree-toggle" aria-hidden="true"></span>';
  return `
    <div class="settings-tree-row${node.path === selected ? ' selected' : ''}" style="padding-left:${8 + depth * 16}px">
      ${toggle}
      <button class="tree-label" type="button" data-tree-select="${escapeHtml(node.path)}" title="${escapeHtml(node.path)}">📁 ${escapeHtml(node.name)}</button>
    </div>
    ${children.length && open ? children.map((child) => renderSettingsNode(child, depth + 1, selected)).join('') : ''}
  `;
}

function renderSettingsTree() {
  const selected = cleanFolderInput($('settings-result-folder').value);
  expandAncestors(selected);
  const paths = new Set(state.settingsFolders);
  if (selected) paths.add(selected);
  const tree = folderTree([...paths]);
  const children = [...tree.children.values()]
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  $('settings-tree').innerHTML = `
    <div class="settings-tree-row${selected === '' ? ' selected' : ''}" style="padding-left:8px">
      <span class="tree-toggle" aria-hidden="true"></span>
      <button class="tree-label" type="button" data-tree-select="" title="results/">📂 results/（根目录）</button>
    </div>
    ${children.map((child) => renderSettingsNode(child, 1, selected)).join('')}
  `;
  $('settings-tree-hint').textContent = paths.size
    ? `共 ${paths.size} 个文件夹`
    : '还没有文件夹；点「＋ 新建文件夹」创建，或直接输入路径。';
}

async function openSettings() {
  if (!state.config.r2) return;
  $('settings-result-folder').value = state.config.resultFolder ?? '';
  $('settings-hint').textContent = '';
  $('settings-new-row').classList.add('hidden');
  $('settings-new-name').value = '';
  state.settingsOpen = new Set();
  state.settingsFolders = [];
  updateSettingsPreview();
  renderSettingsTree();
  $('settings-dialog').classList.remove('hidden');
  $('settings-result-folder').focus();
  try {
    // Results are library items too, so this also lists folders used before.
    const data = await api('/api/assets?limit=1');
    state.settingsFolders = (data.folders ?? []).map((entry) => entry.path);
  } catch { /* folders are optional; typed paths still work */ }
  if ($('settings-dialog').classList.contains('hidden')) return;
  renderSettingsTree();
}

function closeSettings() {
  $('settings-dialog').classList.add('hidden');
  $('settings-hint').textContent = '';
  $('settings-new-row').classList.add('hidden');
}

async function createSettingsFolder() {
  const base = cleanFolderInput($('settings-result-folder').value);
  const name = $('settings-new-name').value.trim();
  if (!name) {
    $('settings-hint').textContent = '请输入文件夹名称';
    return;
  }
  const path = cleanFolderInput(base ? `${base}/${name}` : name);
  const button = $('settings-new-create');
  button.disabled = true;
  $('settings-hint').textContent = '';
  try {
    const created = await api('/api/assets/folders', { method: 'POST', body: { path } });
    if (!state.settingsFolders.includes(created.path)) state.settingsFolders.push(created.path);
    $('settings-result-folder').value = created.path;
    $('settings-new-name').value = '';
    $('settings-new-row').classList.add('hidden');
    updateSettingsPreview();
    renderSettingsTree();
  } catch (err) {
    $('settings-hint').textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

$('settings').addEventListener('click', openSettings);
$('settings-close').addEventListener('click', closeSettings);
$('settings-cancel').addEventListener('click', closeSettings);
$('settings-dialog').addEventListener('click', (event) => {
  if (event.target.id === 'settings-dialog') closeSettings();
});
$('settings-result-folder').addEventListener('input', () => {
  updateSettingsPreview();
  renderSettingsTree();
});

$('settings-tree').addEventListener('click', (event) => {
  const toggle = event.target.closest('[data-tree-toggle]');
  if (toggle) {
    const { treeToggle } = toggle.dataset;
    if (state.settingsOpen.has(treeToggle)) state.settingsOpen.delete(treeToggle);
    else state.settingsOpen.add(treeToggle);
    renderSettingsTree();
    return;
  }
  const label = event.target.closest('[data-tree-select]');
  if (!label) return;
  $('settings-result-folder').value = label.dataset.treeSelect;
  $('settings-hint').textContent = '';
  updateSettingsPreview();
  renderSettingsTree();
});

$('settings-new-toggle').addEventListener('click', () => {
  const row = $('settings-new-row');
  row.classList.toggle('hidden');
  if (!row.classList.contains('hidden')) $('settings-new-name').focus();
});
$('settings-new-cancel').addEventListener('click', () => {
  $('settings-new-row').classList.add('hidden');
  $('settings-new-name').value = '';
  $('settings-hint').textContent = '';
});
$('settings-new-create').addEventListener('click', createSettingsFolder);
$('settings-new-name').addEventListener('keydown', (event) => {
  if (event.key === 'Enter') {
    event.preventDefault();
    createSettingsFolder();
  }
});

$('settings-save').addEventListener('click', async () => {
  const button = $('settings-save');
  button.disabled = true;
  $('settings-hint').textContent = '';
  try {
    const data = await api('/api/settings', {
      method: 'POST',
      body: { resultFolder: cleanFolderInput($('settings-result-folder').value) }
    });
    state.config.resultFolder = data.resultFolder ?? '';
    closeSettings();
  } catch (err) {
    $('settings-hint').textContent = err.message;
  } finally {
    button.disabled = false;
  }
});

$('image-input').addEventListener('change', (event) => {
  uploadFiles(event.target.files, 'image');
  event.target.value = '';
});
$('audio-input').addEventListener('change', (event) => {
  uploadFiles(event.target.files, 'audio');
  event.target.value = '';
});
$('video-input').addEventListener('change', (event) => {
  uploadFiles(event.target.files, 'video');
  event.target.value = '';
});

// ------------------------------------------------------------------ prompt

const updateCount = () => {
  $('prompt-count').textContent = `${$('prompt').value.length} 字符`;
};
$('prompt').addEventListener('input', updateCount);

$('load-example').addEventListener('click', async () => {
  try {
    const data = await api('/api/prompt-template');
    if ($('prompt').value.trim() && !confirm('会覆盖当前提示词，继续？')) return;
    $('prompt').value = data.text;
    updateCount();
  } catch (err) {
    showError('form-error', err.message);
  }
});

$('load-skeleton').addEventListener('click', () => {
  if ($('prompt').value.trim() && !confirm('会覆盖当前提示词，继续？')) return;
  $('prompt').value = SKELETON;
  updateCount();
});

$('clear-prompt').addEventListener('click', () => {
  $('prompt').value = '';
  updateCount();
});

$('megapixels').addEventListener('input', () => {
  $('mp-value').textContent = Number($('megapixels').value).toFixed(2);
});

$('random-seed').addEventListener('click', () => {
  $('seed').value = String(Math.floor(Math.random() * 2 ** 48));
});

// ------------------------------------------------------------------ jobs

async function refresh() {
  if (document.hidden) return;
  try {
    const [pod, jobsData] = await Promise.all([
      api('/api/pod'),
      api('/api/jobs')
    ]);
    renderPod(pod);
    // Fire and forget: a slow /system_stats must not hold up the job list.
    loadGpuStats();
    const list = jobsData.jobs ?? [];
    // Drama jobs get their own progress UI; keep them out of the single-shot list.
    renderJobs(list.filter((job) => job.kind !== 'drama'));
    $('queue').textContent = jobsData.depth ? `队列 ${jobsData.depth}` : '';

    const fresh = list.find((job) => job.result?.assetId && !state.library.some((a) => a.id === job.result.assetId));
    if (fresh && state.config.r2) await loadLibrary();
    if (state.view === 'drama') refreshDrama().catch(() => {});
  } catch (err) {
    $('pod-dot').className = 'dot error';
    $('pod-status').textContent = err.message;
  }
}

function renderJobs(jobs) {
  const sig = jobs.map((j) => `${j.id}:${j.status}:${j.error ?? ''}`).join('|');
  if (sig === state.jobSig) return;
  state.jobSig = sig;

  const container = $('jobs');
  if (!jobs.length) {
    container.innerHTML = '<p class="muted">还没有任务</p>';
    return;
  }

  container.innerHTML = jobs.map((job) => {
    const label = STATUS_LABEL[job.status] ?? job.status;
    const bits = [
      `${job.duration}s`,
      `${Number(job.megapixels).toFixed(1)} MP`,
      job.images ? `${job.images} 图` : null,
      job.audios ? `${job.audios} 音频` : null,
      job.video ? '1 视频' : null,
      `seed ${job.seed}`
    ].filter(Boolean);

    const actions = [];
    if (job.status === 'done') {
      actions.push(`<a href="/api/jobs/${job.id}/stream" target="_blank" rel="noopener">预览</a>`);
      actions.push(`<a href="/api/jobs/${job.id}/result">下载</a>`);
    } else if (['queued', 'waking', 'uploading', 'submitting', 'generating', 'downloading'].includes(job.status)) {
      actions.push(`<button class="ghost small" type="button" data-cancel="${job.id}">取消</button>`);
    }

    return `
      <div class="job">
        <div class="job-top">
          <span class="pill ${job.status}">${label}</span>
          <span class="tiny muted">#${job.id.slice(0, 8)}</span>
          <span class="time">${fmtTime(job.createdAt)}</span>
        </div>
        <div class="job-meta muted tiny">${bits.map(escapeHtml).join(' · ')}</div>
        ${job.error ? `<p class="error">${escapeHtml(job.error)}</p>` : ''}
        ${actions.length ? `<div class="job-actions">${actions.join('')}</div>` : ''}
        ${job.status === 'done' ? `<video controls preload="none" src="/api/jobs/${job.id}/stream"></video>` : ''}
      </div>
    `;
  }).join('');
}

$('jobs').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-cancel]');
  if (!button) return;
  if (!confirm('取消这个任务？')) return;
  button.disabled = true;
  try {
    await api(`/api/jobs/${button.dataset.cancel}/cancel`, { method: 'POST' });
  } catch (err) {
    alert(err.message);
  }
  state.jobSig = '';
  await refresh();
});

// ------------------------------------------------------------------ generate

$('generate').addEventListener('click', async () => {
  showError('form-error', '');
  const prompt = $('prompt').value.trim();
  if (!prompt) return showError('form-error', '提示词不能为空');
  if (state.uploading) return showError('form-error', '素材还在上传，请稍等');
  if (state.busy) return;

  const params = {
    aspect_ratio: $('aspect').value,
    megapixels: Number($('megapixels').value),
    duration: Number($('duration').value),
    steps: Number($('steps').value),
    sampler: $('sampler').value,
    scheduler: $('scheduler').value,
    lora1: Number($('lora1').value),
    lora2: Number($('lora2').value),
    tau: Number($('tau').value),
    seed: $('seed').value === '' ? 'random' : Number($('seed').value)
  };

  const ref = (item) => item.assetId ?? item.uploadId;

  setBusy(true, '提交后会先唤醒 GPU（若已停止），冷启动约 4–5 分钟');
  try {
    await api('/api/jobs', {
      method: 'POST',
      body: {
        prompt,
        params,
        assets: {
          images: state.images.map(ref),
          audios: state.audios.map(ref),
          video: state.video ? ref(state.video) : null
        }
      }
    });
    state.jobSig = '';
    await refresh();
  } catch (err) {
    showError('form-error', err.message);
  } finally {
    setBusy(false);
  }
});

// ------------------------------------------------------------------ boot

updateCount();

(async () => {
  try {
    const me = await api('/api/me', { allow401: true });
    if (me.authenticated) await showApp();
    else showLogin();
  } catch {
    showLogin();
  }
})();
