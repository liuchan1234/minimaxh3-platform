import { closeDramaCreateDialog, closeDramaModal, initDrama, refreshDrama, setDramaVisible } from './drama.js';
import { activeJob, jobRowsForDisplay } from './job-list.js';
import { api, closeModal, escapeHtml, fmtTime, openModal, toast, topModal, trapFocus } from './lib.js';
import { closeShotBatchPicker, initShotBatch, setShotBatchPageVisible } from './shot-batch.js';
import { storeFile, toEntry } from './upload.js';

const $ = (id) => document.getElementById(id);

const SKELETON = `=== SPEC ===
Duration: 5s | Ratio: 9:16 | Shot: single continuous take, locked-off camera

=== SUBJECT DEFINITIONS ===
<Subject 1> — identity and appearance reference from <Picture 1>.
Appearance to preserve (visual constraint only — never spoken, never narrated, never read aloud):
Write the English look here. Face, hair, body shape and costume must stay identical to the reference.
<Audio 1> is the voice-timbre reference for <Subject 1>.

=== CONTENT ===
One or two English sentences: what happens, where, and how the emotion turns.

=== RETENTION ===
<Subject 1>: fully preserved — face, hairstyle, body proportions and costume remain identical throughout the shot; identity comes from the reference, while light and color come from this shot's design.

=== STYLE ===
Genre: cinematic live-action short drama
Lens: 35mm
Lighting: directional motivated light with natural contrast
Color grade: natural color with restrained contrast
Production design: sets, props and surfaces consistent with the references
Skin keeps real texture and visible pores, subtle film grain; no beauty retouching, no waxy or plastic skin.

=== SHOT 1 (0.0–5.0s) ===
Camera locked off, no movement. Handheld-free, tripod-steady.
0.0–1.5  first timed phase: action and performance
1.5–3.0  second timed phase: action and performance
3.0–5.0  third timed phase: action and performance
At 00:01.000–00:02.500, <Subject 1> says, using the vocal identity and timbre of <Audio 1>: <d>[Chinese] 台词</d>
Lip movement occurs only within this window and matches Mandarin pronunciation. Outside it the lips stay closed or move only with natural breathing.

=== SOUND ===
Diegetic: rain, footsteps, props
Non-diegetic: N/A

=== HARD CONSTRAINTS ===
This shot contains exactly one human utterance: the Chinese sentence inside the single <d> tag at 00:01.000–00:02.500. Every other word in this prompt is a visual constraint only and must never be spoken.
No narration, no voice-over, no subtitles, no readable text anywhere in frame.
No beauty filter, no plastic or waxy skin, no duplicated figures, no warped fingers.
除了角色台词外，不许有中文`;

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
  jobSig: null,
  jobList: [],
  showAllJobs: false,
  podSig: '',
  timer: null,
  config: { r2: false, resultFolder: '', maxUploadMb: 100, shotBatch: null },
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
  imagePod: null,
  imagePodAt: 0,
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
  document.querySelector('.composer')?.classList.toggle('is-busy', busy);
  $('view-single').setAttribute('aria-busy', busy ? 'true' : 'false');
}

function showError(target, message) {
  $(target).textContent = message ?? '';
}

function setUploadStatus(message, isError = false) {
  const el = $('upload-status');
  el.textContent = message ?? '';
  el.classList.toggle('error', Boolean(message) && isError);
}

// ------------------------------------------------------------------ job labels

const JOB_META_KEY = 'h3-job-meta';

function readJobMeta() {
  try {
    const parsed = JSON.parse(localStorage.getItem(JOB_META_KEY) ?? '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** The jobs API never returns the prompt, so remember a snippet locally. */
function rememberJob(jobId, prompt) {
  if (!jobId) return;
  const meta = readJobMeta();
  const first = prompt.split('\n').map((line) => line.trim()).find(Boolean) ?? '未命名提示词';
  meta[jobId] = {
    title: first.slice(0, 40),
    excerpt: prompt.replace(/\s+/g, ' ').trim().slice(0, 120),
    at: Date.now()
  };
  const keys = Object.keys(meta).sort((a, b) => (meta[a].at ?? 0) - (meta[b].at ?? 0));
  for (const key of keys.slice(0, Math.max(0, keys.length - 40))) delete meta[key];
  try { localStorage.setItem(JOB_META_KEY, JSON.stringify(meta)); } catch { /* private mode */ }
}

// ------------------------------------------------------------------ auth

// Workspaces that live in embedded iframes inside the shell. Keeping them
// alive in the same document means switching modules never reloads the page.
const EMBED_PAGES = { images: '/images', novel: '/novel', assets: '/assets' };
const EMBED_TITLES = { images: '生图工作台', novel: '小说工坊', assets: '资产库' };
const embedState = { current: null, frames: new Map() };

function embedRouteFromLocation() {
  const path = location.pathname;
  for (const [name, url] of Object.entries(EMBED_PAGES)) {
    if (path === url) return name;
  }
  return null;
}

function frameFor(name) {
  const existing = embedState.frames.get(name);
  if (existing) return existing;
  const frame = document.createElement('iframe');
  frame.className = 'embed-frame';
  frame.dataset.page = name;
  frame.title = `${EMBED_TITLES[name]} · MiniMax H3`;
  frame.src = `${EMBED_PAGES[name]}?embed=1`;
  $('embed-views').appendChild(frame);
  embedState.frames.set(name, frame);
  return frame;
}

function setEmbedNav(name) {
  document.querySelectorAll('#main-nav a.nav-link').forEach((link) => {
    const active = Boolean(name) && link.getAttribute('href') === EMBED_PAGES[name];
    link.classList.toggle('active', active);
    if (active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
  if (name) {
    for (const id of ['tab-single', 'tab-drama']) {
      const tab = $(id);
      tab.classList.remove('active');
      tab.removeAttribute('aria-current');
    }
  }
}

function hideEmbeds() {
  embedState.current = null;
  $('embed-views')?.classList.add('hidden');
  document.body.classList.remove('embed-route');
  for (const frame of embedState.frames.values()) frame.classList.remove('active');
  setEmbedNav(null);
}

function teardownEmbeds() {
  hideEmbeds();
  for (const frame of embedState.frames.values()) frame.remove();
  embedState.frames.clear();
}

function showEmbed(name, { push = false } = {}) {
  if (!EMBED_PAGES[name]) return;
  embedState.current = name;
  $('view-single').classList.add('hidden');
  $('view-drama').classList.add('hidden');
  $('embed-views').classList.remove('hidden');
  document.body.classList.add('embed-route');
  setEmbedNav(name);
  for (const [key, frame] of embedState.frames) frame.classList.toggle('active', key === name);
  frameFor(name).classList.add('active');
  closeMenu();
  setGpuOpen(false);
  document.title = `${EMBED_TITLES[name]} · MiniMax H3`;
  window.scrollTo(0, 0);
  if (push) {
    try { history.pushState({ page: name }, '', EMBED_PAGES[name]); } catch { /* ignore */ }
  }
}

function preloadEmbeds() {
  if ($('app').classList.contains('hidden')) return;
  for (const name of Object.keys(EMBED_PAGES)) frameFor(name);
}

function showLogin() {
  clearInterval(state.timer);
  state.timer = null;
  setDramaVisible(false);
  teardownEmbeds();
  $('app').classList.add('hidden');
  $('login').classList.remove('hidden');
  $('password').focus();
}

window.addEventListener('app:unauthorized', () => showLogin());

// An embedded workspace that hits a 401 shows its own login overlay; hand
// control back to the shell login immediately.
window.addEventListener('message', (event) => {
  if (event.origin !== location.origin) return;
  if (event.data?.type === 'h3-embed-auth' && event.data.authed === false) showLogin();
});

function paintView(view) {
  const drama = view === 'drama';
  state.view = drama ? 'drama' : 'single';
  $('view-single').classList.toggle('hidden', drama);
  $('view-drama').classList.toggle('hidden', !drama);
  for (const [id, active] of [['tab-single', !drama], ['tab-drama', drama]]) {
    const tab = $(id);
    tab.classList.toggle('active', active);
    if (active) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
}

function showView(view, { push = false } = {}) {
  const drama = view === 'drama';
  hideEmbeds();
  paintView(view);
  setDramaVisible(drama);
  setShotBatchPageVisible(!drama);
  closeMenu();
  setGpuOpen(false);
  try { localStorage.setItem('h3-view', state.view); } catch { /* private mode */ }
  document.title = drama ? '短剧工坊 · MiniMax H3' : 'MiniMax H3 生成台';
  window.scrollTo(0, 0);
  if (push) {
    try { history.pushState({ view: state.view }, '', drama ? '/?view=drama' : '/'); } catch { /* ignore */ }
  }
}

$('tab-single').addEventListener('click', () => showView('single', { push: true }));
$('tab-drama').addEventListener('click', () => showView('drama', { push: true }));

// The brand means "生成台", not "wherever I was last": reset to quick generate
// without a reload (a plain href="/" would restore h3-view and land on 短剧).
document.querySelector('.brand')?.addEventListener('click', (event) => {
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  showView('single');
  try { history.replaceState(null, '', '/'); } catch { /* ignore */ }
});

function closeMenu() {
  $('app').classList.remove('menu-open');
  $('menu-toggle').setAttribute('aria-expanded', 'false');
}

$('menu-toggle').addEventListener('click', (event) => {
  event.stopPropagation();
  const open = !$('app').classList.contains('menu-open');
  $('app').classList.toggle('menu-open', open);
  $('menu-toggle').setAttribute('aria-expanded', open ? 'true' : 'false');
});

$('main-nav').addEventListener('click', (event) => {
  closeMenu();
  const link = event.target.closest('a.nav-link');
  if (!link) return;
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const href = link.getAttribute('href');
  const name = Object.keys(EMBED_PAGES).find((key) => EMBED_PAGES[key] === href);
  if (!name) return;
  event.preventDefault();
  showEmbed(name, { push: true });
});

window.addEventListener('popstate', () => {
  const route = embedRouteFromLocation();
  if (route) {
    showEmbed(route);
    return;
  }
  const view = new URLSearchParams(location.search).get('view') === 'drama' ? 'drama' : 'single';
  showView(view);
});

function setGpuOpen(open) {
  $('gpu-card').classList.toggle('hidden', !open);
  $('gpu-pill').setAttribute('aria-expanded', open ? 'true' : 'false');
  if (!open) return;
  renderGpu();
  loadGpuStats();
  renderImagePod();
  refreshImagePod();
}

$('gpu-pill').addEventListener('click', (event) => {
  event.stopPropagation();
  setGpuOpen($('gpu-card').classList.contains('hidden'));
});

document.addEventListener('click', (event) => {
  if (!event.target.closest('#gpu-pill') && !event.target.closest('#gpu-card')) setGpuOpen(false);
  if (!event.target.closest('#main-nav') && !event.target.closest('#menu-toggle')) closeMenu();
});

async function showApp() {
  $('login').classList.add('hidden');
  // Pick the target view/route before anything is fetched and paint it before
  // revealing #app, so a deep link never flashes the single-shot page first.
  const initialRoute = embedRouteFromLocation();
  let requested = '';
  try { requested = new URLSearchParams(location.search).get('view') ?? ''; } catch { /* odd URL */ }
  let saved = 'single';
  if (requested === 'single' || requested === 'drama') {
    saved = requested;
  } else {
    try { saved = localStorage.getItem('h3-view') === 'drama' ? 'drama' : 'single'; } catch { /* private mode */ }
  }
  if (initialRoute) {
    embedState.current = initialRoute;
    $('view-single').classList.add('hidden');
    $('view-drama').classList.add('hidden');
    $('embed-views').classList.remove('hidden');
    document.body.classList.add('embed-route');
    setEmbedNav(initialRoute);
    frameFor(initialRoute).classList.add('active');
    document.title = `${EMBED_TITLES[initialRoute]} · MiniMax H3`;
  } else {
    paintView(saved);
  }
  $('app').classList.remove('hidden');
  await Promise.all([loadConfig(), loadOptions()]);
  initShotBatch(state.config);
  renderImagePod();
  await refresh();
  if (state.config.r2) await loadLibrary();
  await initDrama();
  if (initialRoute) {
    showEmbed(initialRoute);
  } else {
    showView(saved);
    if (requested === 'single' || requested === 'drama') {
      try { history.replaceState(null, '', location.pathname); } catch { /* ignore */ }
    }
  }
  clearInterval(state.timer);
  state.timer = setInterval(refresh, 5000);
  // Warm the other workspaces shortly after the current one settles.
  setTimeout(preloadEmbeds, 600);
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
  try { history.replaceState(null, '', '/'); } catch { /* ignore */ }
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
    const stateName = pod.status === 'running' ? 'running' : 'error';
    dot.className = `dot ${stateName}`;
    $('gpu-pill').dataset.state = stateName;
    label.textContent = pod.status === 'running' ? '外部 ComfyUI 已连接' : '外部 ComfyUI 不可达';
    $('pod-cost').textContent = '';
    return;
  }
  if (pod.mode === 'none') {
    dot.className = 'dot error';
    $('gpu-pill').dataset.state = 'error';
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
    limited: ['starting', 'GPU 状态受限'],
    unconfigured: ['error', '未配置']
  };
  const [cls, text] = map[pod.status] ?? ['error', `状态：${pod.status}`];
  dot.className = `dot ${cls}`;
  $('gpu-pill').dataset.state = cls;
  label.textContent = text;

  if (pod.status === 'running') {
    $('pod-cost').textContent = `已运行 ${pod.runningHours.toFixed(2)} 小时 · 约 $${pod.estimatedUsd.toFixed(2)}（$${pod.hourlyUsd}/h）`;
  } else if (pod.status === 'starting') {
    $('pod-cost').textContent = '首次冷启动约 4–5 分钟';
  } else if (pod.status === 'limited') {
    // ComfyUI did not answer either, so we cannot tell running from stopped.
    // Never claim "不计费" here: the pod may well be burning GPU time.
    // Name the real reason (rate limit vs. network/DNS) instead of guessing.
    $('pod-cost').textContent = pod.warning ? `状态暂不可查：${pod.warning}` : 'RunPod 控制接口暂不可用，状态查不到';
  } else {
    $('pod-cost').textContent = '不计费';
  }

  if (sig !== state.podSig) state.podSig = sig;
  // Always re-sync: a failed start/stop request leaves the button disabled
  // locally, and the next poll must be able to re-enable it.
  start.disabled = pod.status === 'running' || pod.status === 'starting';
  stop.disabled = pod.status !== 'running' && pod.status !== 'starting';
}

$('pod-start').addEventListener('click', async () => {
  if (!confirm('启动会现租一台 4090（约 $0.89/小时，冷启动 4–5 分钟），确认启动？')) return;
  $('pod-start').disabled = true;
  try {
    await api('/api/pod/start', { method: 'POST' });
    $('pod-status').textContent = 'GPU 启动中';
    toast('GPU 启动中，冷启动约 4–5 分钟', { type: 'success' });
  } catch (err) {
    toast(err.message, { type: 'error' });
  }
  await refresh();
});

$('pod-stop').addEventListener('click', async () => {
  if (!confirm('停止会删除这台 pod（模型和 ComfyUI 环境都在网络卷里，不会丢），正在跑的任务会中断。确认停止？')) return;
  $('pod-stop').disabled = true;
  try {
    await api('/api/pod/stop', { method: 'POST' });
    $('pod-status').textContent = 'GPU 已停止';
    toast('GPU 已停止，不再计费', { type: 'success' });
  } catch (err) {
    toast(err.message, { type: 'error' });
  }
  await refresh();
});

// -------------------------------------------------------------- image pod

// The image GPU has its own costs and its own lifecycle, so it lives in the
// same popover as the video GPU instead of being scattered across the drama
// workspace. Hidden entirely unless image generation is configured.
function renderImagePod() {
  const section = $('image-pod');
  if (!section) return;
  const enabled = Boolean(state.config?.drama?.imageGen);
  section.classList.toggle('hidden', !enabled);
  const actions = $('image-pod-actions');
  actions?.classList.toggle('hidden', !enabled);
  if (!enabled) return;

  const pod = state.imagePod;
  const status = $('image-pod-status');
  const cost = $('image-pod-cost');
  const hint = $('image-pod-hint');
  const start = $('image-pod-start');
  const stop = $('image-pod-stop');

  const running = pod?.status === 'running';
  const starting = pod?.status === 'starting';
  // The video/生图 group sits in the popover header; only a managed pod has
  // Start/Stop at all, so hide the whole group rather than an empty label.
  actions?.classList.toggle('hidden', !enabled || pod?.mode !== 'managed');
  start.classList.toggle('hidden', pod?.mode !== 'managed');
  stop.classList.toggle('hidden', pod?.mode !== 'managed');
  // Re-sync every render: a failed start/stop must not leave buttons stuck.
  start.disabled = running || starting;
  stop.disabled = !running && !starting;

  cost.textContent = '';
  hint.textContent = '';
  if (!pod) {
    status.textContent = '状态未知';
  } else if (pod.status === 'running') {
    status.textContent = '运行中';
    if (pod.startedAt) {
      cost.textContent = `已运行 ${Number(pod.runningHours).toFixed(2)} 小时 · 约 $${Number(pod.estimatedUsd).toFixed(2)}`;
    }
    if (Number(pod.idleStopMinutes) > 0) hint.textContent = `空闲 ${pod.idleStopMinutes} 分钟自动停机`;
  } else if (pod.status === 'starting') {
    status.textContent = '启动中';
    cost.textContent = '冷启动约 11 分钟';
  } else if (pod.status === 'limited') {
    status.textContent = '状态受限';
    cost.textContent = pod.warning ? `状态暂不可查：${pod.warning}` : 'RunPod 控制接口暂不可用，状态查不到';
  } else if (['stopped', 'absent', 'deleted'].includes(pod.status)) {
    status.textContent = '已停止';
    cost.textContent = '不计费';
    hint.textContent = '第一次生图会自动启动';
  } else if (pod.status === 'unreachable') {
    status.textContent = '连不上';
  } else {
    status.textContent = '未配置';
  }
}

async function refreshImagePod({ force = false } = {}) {
  if (!state.config?.drama?.imageGen) {
    renderImagePod();
    return;
  }
  // A pod takes minutes to boot; 30s is plenty and avoids hammering RunPod.
  if (!force && Date.now() - state.imagePodAt < 30_000) return;
  try {
    state.imagePod = await api('/api/image/pod');
  } catch {
    state.imagePod = { status: 'unreachable' };
  }
  state.imagePodAt = Date.now();
  renderImagePod();
}

$('image-pod-start').addEventListener('click', async () => {
  if (!confirm('启动生图 GPU 会现租一台 4090（约 $0.89/小时，冷启动约 11 分钟），确认启动？')) return;
  $('image-pod-start').disabled = true;
  try {
    await api('/api/image/pod/start', { method: 'POST' });
    toast('生图 GPU 启动中，冷启动约 11 分钟', { type: 'success' });
  } catch (err) {
    toast(err.message, { type: 'error' });
  }
  await refreshImagePod({ force: true });
});

$('image-pod-stop').addEventListener('click', async () => {
  if (!confirm('停止会删除这台生图 pod，正在排队或正在生成的图会中断。确认停止？')) return;
  $('image-pod-stop').disabled = true;
  const stop = (force) => api('/api/image/pod/stop', { method: 'POST', ...(force ? { body: { force: true } } : {}) });
  try {
    await stop(false);
    toast('生图 GPU 已停止，不再计费', { type: 'success' });
  } catch (err) {
    // 409 means images are still queued; the confirmation above already covered it.
    if (err.status !== 409) {
      toast(err.message, { type: 'error' });
    } else {
      try {
        await stop(true);
        toast('生图 GPU 已停止，未生成的图已中断', { type: 'success' });
      } catch (retryErr) {
        toast(retryErr.message, { type: 'error' });
      }
    }
  }
  await refreshImagePod({ force: true });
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
  const data = $('gpu-data');
  if (!gpuVisible()) {
    data.classList.add('hidden');
    state.gpu = null;
    state.gpuSamples = [];
    return;
  }
  data.classList.remove('hidden');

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
  updateParamsSummary();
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
      maxUploadMb: cfg.maxUploadMb ?? 100,
      // The GPU popover shows the image pod only when image generation exists.
      drama: cfg.drama ?? null,
      shotBatch: cfg.shotBatch ?? null
    };
  } catch {
    state.config = { r2: false, resultFolder: '', maxUploadMb: 100, drama: null, shotBatch: null };
  }
  $('open-library').classList.toggle('hidden', !state.config.r2);
  $('settings').classList.toggle('hidden', !state.config.r2);
  $('storage-hint').textContent = state.config.r2
    ? '素材存在 Cloudflare R2，直传不经过服务器'
    : '素材暂存在服务器（未配置 R2）';
}

// ------------------------------------------------------------------ media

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
  openModal('view-dialog');
}

function closeViewer() {
  closeModal('view-dialog');
  $('view-body').innerHTML = '';
}

$('view-close').addEventListener('click', closeViewer);
$('view-dialog').addEventListener('click', (event) => {
  if (event.target.id === 'view-dialog') closeViewer();
});
document.addEventListener('keydown', (event) => {
  trapFocus(event);
  if (event.key !== 'Escape') return;
  const modal = topModal();
  if (modal) {
    if (modal.id === 'view-dialog') closeViewer();
    else if (modal.id === 'library-dialog') closeLibraryPicker();
    else if (modal.id === 'drama-asset-dialog') closeDramaModal();
    else if (modal.id === 'drama-create-dialog') closeDramaCreateDialog();
    else if (modal.id === 'sb-pick-dialog') closeShotBatchPicker();
    else if (modal.id === 'settings-dialog') closeSettings();
    else modal.classList.add('hidden');
    return;
  }
  if ($('app').classList.contains('menu-open')) {
    closeMenu();
    return;
  }
  setGpuOpen(false);
});

$('image-grid').addEventListener('click', (event) => {
  if (event.target.closest('[data-remove-image]')) return;
  const thumb = event.target.closest('[data-image-index]');
  if (!thumb) return;
  const item = state.images[Number(thumb.dataset.imageIndex)];
  if (item) openViewer({ ...item, kind: 'image' });
});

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
    setUploadStatus(kind === 'image' ? '参考图最多 9 张' : kind === 'audio' ? '参考音频最多 3 个' : '参考视频最多 1 个', true);
    return;
  }
  const accepted = list.slice(0, room);
  let failure = list.length > room ? `超出数量上限，只上传前 ${room} 个` : '';

  for (const file of accepted) {
    const maxMb = state.config.maxUploadMb ?? 100;
    if (file.size > maxMb * 1024 * 1024) {
      failure = `${file.name} 超过 ${maxMb} MB`;
      continue;
    }
    state.uploading += 1;
    setUploadStatus(`上传中…（${state.uploading} 个）`);
    try {
      const data = await storeFile(file, kind, { r2: state.config.r2 });
      addEntry(toEntry(data, kind));
      if (data.id) state.library.unshift(data);
      renderMedia();
    } catch (err) {
      failure = `${file.name}：${err.message}`;
    } finally {
      state.uploading -= 1;
    }
  }
  if (state.uploading) setUploadStatus(`上传中…（${state.uploading} 个）`);
  else setUploadStatus(failure, Boolean(failure));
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
  $('pick-hint').textContent = '';
  renderPicker();
  openModal('library-dialog');
  loadLibrary(); // refresh in the background
}

function closeLibraryPicker() {
  state.pickOpen = false;
  $('pick-hint').textContent = '';
  closeModal('library-dialog');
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
  openModal('settings-dialog');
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
  $('settings-hint').textContent = '';
  $('settings-new-row').classList.add('hidden');
  closeModal('settings-dialog');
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
    toast('设置已保存', { type: 'success' });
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

$('prompt').addEventListener('keydown', (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.key !== 'Enter') return;
  event.preventDefault();
  $('generate').click();
});

function updateParamsSummary() {
  const aspect = ($('aspect').value || '').split(' ')[0];
  const duration = $('duration').value;
  const steps = $('steps').value;
  $('params-summary').textContent = [
    aspect,
    duration ? `${duration} 秒` : '',
    steps ? `${steps} 步` : ''
  ].filter(Boolean).join(' · ');
}

for (const id of ['aspect', 'duration', 'steps']) {
  $(id).addEventListener('input', updateParamsSummary);
  $(id).addEventListener('change', updateParamsSummary);
}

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
    // Only while the popover is open; it costs a RunPod API call each time.
    if (!$('gpu-card').classList.contains('hidden')) refreshImagePod();
    const list = jobsData.jobs ?? [];
    // Drama and shot-batch jobs have their own progress UIs; keep them out of
    // the single-shot list.
    state.jobList = list.filter((job) => job.kind !== 'drama' && job.kind !== 'shot-batch');
    renderJobs(state.jobList);
    $('queue').textContent = jobsData.depth ? `队列 ${jobsData.depth}` : '';

    const fresh = list.find((job) => job.result?.assetId && !state.library.some((a) => a.id === job.result.assetId));
    if (fresh && state.config.r2) await loadLibrary();
    if (state.view === 'drama') refreshDrama().catch(() => {});
  } catch (err) {
    $('pod-dot').className = 'dot error';
    $('gpu-pill').dataset.state = 'error';
    $('pod-status').textContent = err.message;
    // A failed poll never reaches renderPod, so nothing would re-enable the
    // buttons that a failed start/stop click left disabled — the UI used to
    // stay stuck for as long as RunPod kept rejecting status reads.
    $('pod-start').disabled = false;
    $('pod-stop').disabled = false;
  }
}

const JOB_PHASES = ['queued', 'waking', 'uploading', 'submitting', 'generating', 'downloading'];

function jobPhase(status) {
  if (status === 'done') return 6;
  const index = JOB_PHASES.indexOf(status);
  return index < 0 ? 0 : index + 1;
}

function renderJobs(jobs) {
  const meta = readJobMeta();
  const rows = jobRowsForDisplay(jobs, { showAll: state.showAllJobs });
  const sig = jobs
    .map((job) => [
      job.id,
      job.status,
      job.error ?? '',
      job.progress?.completed ?? '',
      job.progress?.total ?? '',
      meta[job.id]?.title ?? ''
    ].join(':'))
    .join('|') + `|${state.showAllJobs}`;
  if (sig === state.jobSig) return;
  state.jobSig = sig;

  const container = $('jobs');
  if (!jobs.length) {
    container.innerHTML = `
      <div class="empty">
        <b>还没有任务</b>
        <span>写好提示词后按 Ctrl / ⌘ + Enter，或点下方「开始生成」。</span>
        <button class="btn ghost sm" type="button" data-focus-prompt>写第一条提示词</button>
      </div>
    `;
    return;
  }

  container.innerHTML = rows.visible.map((job) => {
    const label = STATUS_LABEL[job.status] ?? job.status;
    const info = meta[job.id];
    const title = info?.title || `任务 #${job.id.slice(0, 8)}`;
    const bits = [
      job.duration ? `${job.duration}s` : null,
      Number.isFinite(job.megapixels) ? `${Number(job.megapixels).toFixed(1)} MP` : null,
      job.images ? `${job.images} 图` : null,
      job.audios ? `${job.audios} 音频` : null,
      job.video ? '1 视频' : null,
      job.seed ? `seed ${job.seed}` : null
    ].filter(Boolean);

    const actions = [];
    if (job.status === 'done') {
      actions.push(`<a href="/api/jobs/${job.id}/stream" target="_blank" rel="noopener">预览</a>`);
      actions.push(`<a href="/api/jobs/${job.id}/result">下载</a>`);
    } else if (activeJob(job)) {
      actions.push(`<button class="ghost small" type="button" data-cancel="${job.id}">取消</button>`);
    }
    if (!activeJob(job)) {
      actions.push(`<button class="ghost small danger" type="button" data-delete-job="${job.id}">删除</button>`);
    }

    const phase = jobPhase(job.status);
    return `
      <div class="job">
        <div class="job-top">
          <span class="pill ${job.status}">${label}</span>
          <span class="job-title" title="${escapeHtml(title)}">${escapeHtml(title)}</span>
          <span class="time">${fmtTime(job.createdAt)}</span>
        </div>
        ${info?.excerpt ? `<p class="job-excerpt">${escapeHtml(info.excerpt)}</p>` : ''}
        <div class="job-meta muted tiny">#${job.id.slice(0, 8)}${bits.length ? ` · ${bits.map(escapeHtml).join(' · ')}` : ''}</div>
        ${activeJob(job) && phase
          ? `<progress max="6" value="${phase}" aria-label="进度"></progress>`
          : ''}
        ${job.error ? `<p class="error">${escapeHtml(job.error)}</p>` : ''}
        ${actions.length ? `<div class="job-actions">${actions.join('')}</div>` : ''}
        ${job.status === 'done' ? `<video controls preload="none" src="/api/jobs/${job.id}/stream"></video>` : ''}
      </div>
    `;
  }).join('') + (rows.olderCount
    ? `<button class="btn ghost sm jobs-more" type="button" data-jobs-more>${state.showAllJobs
      ? '收起较早任务'
      : `显示更早的 ${rows.olderCount} 条任务`}</button>`
    : '');
}

$('jobs').addEventListener('click', async (event) => {
  if (event.target.closest('[data-focus-prompt]')) {
    $('prompt').focus();
    return;
  }
  if (event.target.closest('[data-jobs-more]')) {
    state.showAllJobs = !state.showAllJobs;
    renderJobs(state.jobList);
    return;
  }
  const deleteButton = event.target.closest('[data-delete-job]');
  if (deleteButton) {
    const message = state.config.r2
      ? '删除这条任务记录？本机成片文件会一起删除，R2 素材库里的副本不受影响。'
      : '删除这条任务记录？本机成片文件也会删除，不能恢复。';
    if (!confirm(message)) return;
    deleteButton.disabled = true;
    try {
      await api(`/api/jobs/${deleteButton.dataset.deleteJob}`, { method: 'DELETE' });
      toast('已删除任务记录', { type: 'success' });
      state.jobSig = '';
      await refresh();
    } catch (err) {
      toast(err.message, { type: 'error' });
      deleteButton.disabled = false;
    }
    return;
  }
  const button = event.target.closest('[data-cancel]');
  if (!button) return;
  if (!confirm('取消这个任务？')) return;
  button.disabled = true;
  try {
    await api(`/api/jobs/${button.dataset.cancel}/cancel`, { method: 'POST' });
    toast('已取消任务', { type: 'success' });
  } catch (err) {
    toast(err.message, { type: 'error' });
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
    const data = await api('/api/jobs', {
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
    rememberJob(data.jobId ?? data.id, prompt);
    state.jobSig = '';
    toast('任务已提交，队列会自动唤醒 GPU', { type: 'success' });
    await refresh();
  } catch (err) {
    showError('form-error', err.message);
  } finally {
    setBusy(false);
  }
});

// ------------------------------------------------------- drama handoff

/**
 * Fill the single-shot workbench from a storyboard shot (④ 外部生成 → 载入单镜
 * 工作台). Everything is downloaded before the current workbench is touched, so
 * a failed download never destroys work the user already had. Generation is
 * left to the user: this never clicks 开始生成.
 */
async function prefillSingleShot(detail) {
  if (!detail?.prompt) return toast('这一镜还没有提示词，先在提示词阶段生成', { type: 'error' });
  if (state.uploading) return toast('素材还在上传，等上传完成后再载入', { type: 'error' });
  const hasWork = Boolean($('prompt').value.trim() || state.images.length || state.audios.length || state.video);
  if (hasWork && !confirm('单镜工作台已有提示词或素材，载入会覆盖它们。继续？')) return;

  // Download everything first: any failure aborts before the workbench is cleared.
  let images = [];
  let audios = [];
  try {
    const download = async (item, kind) => {
      const response = await fetch(item.url, { credentials: 'same-origin' });
      if (!response.ok) throw new Error(`${item.name ?? kind}（${response.status}）`);
      const blob = await response.blob();
      return new File([blob], item.name ?? `${kind}-${Date.now()}`, {
        type: item.mime || blob.type || 'application/octet-stream'
      });
    };
    images = await Promise.all((detail.images ?? []).map((item) => download(item, 'image')));
    audios = await Promise.all((detail.audios ?? []).map((item) => download(item, 'audio')));
  } catch (err) {
    return toast(`素材下载失败，工作台未改动：${err.message}`, { type: 'error' });
  }

  state.images = [];
  state.audios = [];
  state.video = null;
  renderMedia();

  $('prompt').value = detail.prompt;
  updateCount();
  applyPrefillParams(detail.params);

  // Upload order is Figure/Audio order: keep the prefill sequence intact.
  if (images.length) await uploadFiles(images, 'image');
  if (audios.length) await uploadFiles(audios, 'audio');

  showView('single');
  const index = detail.shot?.index ? `第 ${detail.shot.index} 镜` : '这一镜';
  const warn = detail.warnings?.length ? `；注意：${detail.warnings.join('；')}` : '';
  toast(`已载入${index}：${images.length} 图 / ${audios.length} 音频，确认后点开始生成${warn}`, { timeout: 8000 });
}

/** Write prefill params into the single-shot controls without submitting. */
function applyPrefillParams(params = {}) {
  const setValue = (id, value) => {
    const el = $(id);
    if (!el || value === undefined || value === null || value === '') return;
    const text = String(value);
    if (el.tagName === 'SELECT' && ![...el.options].some((option) => option.value === text)) {
      el.add(new Option(text, text));
    }
    el.value = text;
  };
  // Prefill may carry a label from an older list (`9:16 (Portrait)`). Match it
  // to the same ratio in the current options instead of injecting a value
  // ComfyUI would reject.
  const wantedAspect = String(params.aspect_ratio ?? '').split(' ')[0];
  const sameAspect = [...$('aspect').options].find((option) => option.value.split(' ')[0] === wantedAspect);
  setValue('aspect', sameAspect?.value ?? params.aspect_ratio);
  setValue('megapixels', params.megapixels);
  setValue('duration', params.duration);
  setValue('steps', params.steps);
  setValue('seed', params.seed);
  setValue('sampler', params.sampler);
  setValue('scheduler', params.scheduler);
  setValue('lora1', params.lora1);
  setValue('lora2', params.lora2);
  setValue('tau', params.tau);
  $('mp-value').textContent = Number($('megapixels').value).toFixed(2);
  updateParamsSummary();
}

window.addEventListener('h3:prefill', (event) => {
  // The drama module dispatches this after fetching the read-only prefill.
  prefillSingleShot(event.detail).catch((err) => toast(err.message, { type: 'error' }));
});

window.addEventListener('h3:preview', (event) => {
  // Opening a still from the drama workspace reuses the shared viewer.
  const detail = event.detail ?? {};
  if (detail.url) openViewer({ url: detail.url, name: detail.name, kind: detail.kind ?? 'image' });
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
