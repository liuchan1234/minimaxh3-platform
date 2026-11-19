// Standalone image workbench: free-form prompt -> Qwen image, with references,
// batches, a local history gallery and optional save-to-R2-library.

import {
  api,
  closeModal,
  escapeHtml,
  openModal,
  toast,
  topModal,
  trapFocus
} from './lib.js';
import {
  IMAGE_SIZE_PRESETS,
  formatParams,
  groupJobs,
  isActiveJob,
  jobStatusText,
  presetFor,
  presetKeyFor,
  randomSeed,
  requestBody,
  validateImageForm
} from './images-ui.js';

const $ = (id) => document.getElementById(id);

const state = {
  config: null,
  image: null,
  started: false,
  jobs: [],
  refs: [],
  uploading: 0,
  submitting: false,
  filter: '',
  previewJobId: null,
  saveJobId: null,
  pickOpen: false,
  pickFolder: '',
  pickIds: new Set(),
  library: [],
  folders: [],
  signature: '',
  pollTimer: null,
  podTimer: null
};

const fmtWhen = (ts) => (ts
  ? new Date(ts).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false
  })
  : '');

const refPreview = (ref) => ref.previewUrl || ref.url || '';
const nonAssetRefs = () => state.refs.filter((ref) => ref.source !== 'asset');

// ------------------------------------------------------------------ auth

function showLogin() {
  state.started = false;
  stopPolling();
  clearInterval(state.podTimer);
  state.podTimer = null;
  $('app').classList.add('hidden');
  $('login').classList.remove('hidden');
  $('password').focus();
}

async function logout() {
  await fetch('/api/logout', { method: 'POST' }).catch(() => {});
  state.jobs = [];
  history.replaceState({}, '', '/images');
  showLogin();
}

async function onLogin(event) {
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
    await startApp();
  } catch (err) {
    $('login-error').textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

window.addEventListener('app:unauthorized', showLogin);

// ------------------------------------------------------------------ config

function fillSizes() {
  $('size-preset').innerHTML = [
    ...IMAGE_SIZE_PRESETS.map((item) => `<option value="${item.key}">${item.label}</option>`),
    '<option value="">自定义</option>'
  ].join('');
  $('size-preset').value = presetKeyFor(Number($('width').value), Number($('height').value));
}

function applyConfig() {
  const image = state.image ?? {};
  if (Number.isFinite(Number(image.steps))) $('steps').value = image.steps;
  if (Number.isFinite(Number(image.cfg))) $('cfg').value = image.cfg;

  const maxBatch = Math.max(1, Number(image.maxBatch) || 4);
  $('count').innerHTML = Array.from(
    { length: maxBatch },
    (_, index) => `<option value="${index + 1}">${index + 1} 张</option>`
  ).join('');

  const r2 = Boolean(state.config?.r2);
  $('refs-pick').classList.toggle('hidden', !r2);
  $('preview-save').classList.toggle('hidden', !r2);
  $('refs-hint').classList.toggle('hidden', Boolean(image.editEnabled));
  $('refs-input').closest('label').classList.toggle('disabled', !image.editEnabled);
  $('refs-input').disabled = !image.editEnabled;

  renderRefs();
  updateSubmit();
}

function updateSubmit() {
  const image = state.image ?? {};
  const ready = Boolean(image.enabled);
  $('submit').disabled = state.submitting || !ready;
  $('submit').textContent = state.submitting ? '提交中…' : '开始生成';
  $('submit-hint').textContent = ready
    ? `每张单独排队，共用同一个 GPU；参考图最多 ${image.maxReferences ?? 3} 张。`
    : '生图未配置：需要图片工作流和生图 GPU（或 IMAGE_COMFY_URL）。';
  $('submit-hint').classList.toggle('error', !ready);
}

// ------------------------------------------------------------------ refs

function renderRefs() {
  const max = Number(state.image?.maxReferences) || 3;
  $('refs-count').textContent = `${state.refs.length} / ${max}`;
  $('refs-grid').innerHTML = state.refs.map((ref, index) => {
    const preview = refPreview(ref);
    return `
      <div class="images-ref" title="${escapeHtml(ref.name || '参考图')}">
        ${preview
          ? `<img src="${escapeHtml(preview)}" alt="${escapeHtml(ref.name || `参考图 ${index + 1}`)}">`
          : '<span class="images-ref-fallback">图片</span>'}
        <span class="images-ref-tag">${ref.source === 'asset' ? '资产库' : '本地上传'}</span>
        <button class="images-ref-remove" type="button" data-remove-ref="${index}" aria-label="移除参考图">×</button>
      </div>
    `;
  }).join('');
  $('refs-status').textContent = state.uploading ? `上传中…（${state.uploading} 个）` : '';
}

async function uploadRefs(files) {
  const max = Number(state.image?.maxReferences) || 3;
  const room = Math.max(0, max - state.refs.length);
  if (room <= 0) {
    $('refs-status').textContent = `参考图最多 ${max} 张`;
    return;
  }
  const accepted = [...files].slice(0, room);
  let failure = files.length > room ? `超出上限，只上传前 ${room} 张` : '';

  for (const file of accepted) {
    if (file.size > 20 * 1024 * 1024) {
      failure = `${file.name} 超过 20 MB`;
      continue;
    }
    state.uploading += 1;
    renderRefs();
    try {
      const form = new FormData();
      form.append('kind', 'image');
      form.append('file', file);
      const data = await api('/api/uploads', { method: 'POST', body: form });
      state.refs.push({
        source: 'upload',
        uploadId: data.uploadId,
        storedName: data.storedName,
        name: file.name,
        previewUrl: data.previewUrl
      });
    } catch (err) {
      failure = `${file.name}：${err.message}`;
    } finally {
      state.uploading -= 1;
      renderRefs();
    }
  }
  $('refs-status').textContent = failure;
  $('refs-status').classList.toggle('error', Boolean(failure));
}

// ------------------------------------------------------------------ library picker

function loadLibrary() {
  return api('/api/assets?kind=image&limit=500').then((data) => {
    state.library = data.assets ?? [];
    state.folders = data.folders ?? [];
    return data;
  });
}

async function openPicker() {
  if (!state.config?.r2) return;
  state.pickOpen = true;
  state.pickFolder = '';
  state.pickIds = new Set(
    state.refs.filter((ref) => ref.source === 'asset').map((ref) => ref.assetId)
  );
  $('pick-hint').textContent = '';
  renderPicker();
  openModal('picker-dialog');
  try {
    await loadLibrary();
    renderPicker();
  } catch (err) {
    $('pick-status').textContent = err.message;
  }
}

function closePicker() {
  state.pickOpen = false;
  $('pick-hint').textContent = '';
  closeModal('picker-dialog');
}

function renderPicker() {
  if (!state.pickOpen) return;
  const folder = state.pickFolder;
  const all = state.library.filter((item) => item.kind === 'image');
  const items = folder === ''
    ? all
    : folder === '__none__'
      ? all.filter((item) => !item.folder)
      : all.filter((item) => item.folder === folder || item.folder?.startsWith(`${folder}/`));
  const max = Number(state.image?.maxReferences) || 3;
  const room = Math.max(0, max - nonAssetRefs().length);

  $('pick-folder').innerHTML = [
    '<option value="">全部文件夹</option>',
    '<option value="__none__">未分类</option>',
    ...state.folders.map((entry) => `<option value="${escapeHtml(entry.path)}">${escapeHtml(entry.path)}</option>`)
  ].join('');
  $('pick-folder').value = folder;
  $('pick-status').textContent = `${items.length} 张图片`;
  $('pick-count').textContent = `已选 ${state.pickIds.size}/${room}`;

  $('pick-grid').innerHTML = items.length ? items.map((item) => `
    <div class="asset pick-asset${state.pickIds.has(item.id) ? ' selected' : ''}" data-pick="${item.id}" title="${escapeHtml(item.name)}">
      <img src="${escapeHtml(item.url)}" alt="${escapeHtml(item.name)}" loading="lazy">
      ${item.folder ? `<span class="asset-folder">📁 ${escapeHtml(item.folder)}</span>` : ''}
      <span class="asset-name">${escapeHtml(item.name)}</span>
      <span class="pick-check">${state.pickIds.has(item.id) ? '✓' : ''}</span>
    </div>
  `).join('') : '<p class="muted pick-empty">资产库里还没有图片，可以先去「资产库」上传。</p>';
}

function confirmPicker() {
  const room = Math.max(0, (Number(state.image?.maxReferences) || 3) - nonAssetRefs().length);
  const picked = state.library.filter((item) => state.pickIds.has(item.id)).slice(0, room);
  state.refs = [
    ...nonAssetRefs(),
    ...picked.map((item) => ({
      source: 'asset',
      assetId: item.id,
      name: item.name,
      url: item.url
    }))
  ];
  closePicker();
  renderRefs();
}

// ------------------------------------------------------------------ submit

function formValues() {
  return {
    prompt: $('prompt').value,
    negative: $('negative').value,
    width: Number($('width').value),
    height: Number($('height').value),
    steps: Number($('steps').value),
    cfg: Number($('cfg').value),
    seed: $('seed').value.trim(),
    count: Number($('count').value),
    references: state.refs
  };
}

function setFormError(message) {
  $('form-error').textContent = message ?? '';
}

async function submit() {
  const image = state.image ?? {};
  const values = formValues();
  const error = validateImageForm({
    prompt: values.prompt,
    count: values.count,
    references: values.references,
    enabled: image.enabled,
    editEnabled: image.editEnabled,
    maxBatch: image.maxBatch ?? 4,
    maxReferences: image.maxReferences ?? 3
  });
  if (error) {
    setFormError(error);
    return;
  }
  setFormError('');
  state.submitting = true;
  updateSubmit();
  try {
    const result = await api('/api/images/jobs', {
      method: 'POST',
      body: requestBody(values)
    });
    state.jobs = [...result.jobs, ...state.jobs];
    toast(result.jobs.length > 1 ? `已提交 ${result.jobs.length} 张，逐张生成` : '已提交，开始生成');
    renderResults(true);
    schedulePoll();
  } catch (err) {
    setFormError(err.message);
  } finally {
    state.submitting = false;
    updateSubmit();
  }
}

// ------------------------------------------------------------------ polling

function stopPolling() {
  clearTimeout(state.pollTimer);
  state.pollTimer = null;
}

function pollDelay() {
  return state.jobs.some(isActiveJob) ? 1500 : 8000;
}

function schedulePoll() {
  stopPolling();
  if (!state.started) return;
  state.pollTimer = setTimeout(async () => {
    if (!state.started) return;
    if (!document.hidden) await loadJobs();
    schedulePoll();
  }, pollDelay());
}

async function loadJobs() {
  try {
    const data = await api('/api/images/jobs?limit=200');
    state.jobs = data.jobs ?? [];
    renderResults();
    $('gallery-status').textContent = '';
  } catch (err) {
    $('gallery-status').textContent = err.message;
    $('gallery-status').classList.add('error');
  }
}

// ------------------------------------------------------------------ rendering

function sortedJobs() {
  return [...state.jobs].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
}

function renderResults(force = false) {
  const signature = [
    state.filter,
    ...state.jobs.map((job) => `${job.id}:${job.status}:${job.progress}:${job.savedAssetId ?? ''}`)
  ].join('|');
  if (!force && signature === state.signature) return;
  state.signature = signature;
  renderQueue();
  renderGallery();
}

function renderQueue() {
  const active = state.jobs.filter(isActiveJob);
  const groups = groupJobs(active);
  $('queue-empty').classList.toggle('hidden', groups.length > 0);
  $('queue-count').textContent = active.length ? `${active.length} 张进行中` : '';
  $('queue-list').innerHTML = groups.map((batch) => `
    <article class="images-batch">
      <div class="images-batch-head">
        <p class="images-batch-prompt" title="${escapeHtml(batch.prompt)}">${escapeHtml(batch.prompt.slice(0, 90))}</p>
        <span class="pill queued">${batch.jobs.length} 张</span>
      </div>
      <div class="images-batch-jobs">
        ${batch.jobs.map((job) => `
          <div class="images-job" data-id="${job.id}">
            <div class="images-job-meta">
              <span class="pill ${job.status}">${escapeHtml(jobStatusText(job))}</span>
              <span class="muted tiny">${escapeHtml(formatParams(job))}</span>
              <span class="spacer"></span>
              <button class="btn ghost sm" type="button" data-action="cancel" data-id="${job.id}">
                ${job.status === 'queued' ? '取消' : '停止'}
              </button>
            </div>
            <progress max="100" value="${Math.max(0, Math.min(100, Number(job.progress) || 0))}"></progress>
          </div>
        `).join('')}
      </div>
    </article>
  `).join('');
}

function galleryMatches(job) {
  // Active work lives in the queue card until it reaches a terminal state.
  if (isActiveJob(job)) return false;
  if (!state.filter) return true;
  if (state.filter === 'failed') return job.status === 'failed';
  return job.status === state.filter;
}

function renderGallery() {
  const jobs = sortedJobs().filter(galleryMatches);
  $('gallery').innerHTML = jobs.map((job) => {
    const ready = job.status === 'done' && !job.fileMissing;
    const thumb = ready
      ? `<button class="images-thumb-btn" type="button" data-action="preview" data-id="${job.id}" aria-label="预览大图">
           <img src="${escapeHtml(job.fileUrl)}" alt="${escapeHtml(job.prompt.slice(0, 80))}" loading="lazy">
         </button>`
      : `<div class="images-thumb-fallback">
           <span class="pill ${job.status}">${escapeHtml(jobStatusText(job))}</span>
           ${job.error ? `<span class="muted tiny">${escapeHtml(job.error)}</span>` : ''}
         </div>`;
    const actions = ready
      ? `
        <button class="btn ghost sm" type="button" data-action="preview" data-id="${job.id}">预览</button>
        <a class="btn ghost sm" href="${escapeHtml(job.downloadUrl)}" download>下载</a>
        ${state.config?.r2 && !job.savedAssetId
          ? `<button class="btn ghost sm" type="button" data-action="save" data-id="${job.id}">存入资产库</button>`
          : ''}
        <button class="btn ghost sm" type="button" data-action="reuse" data-id="${job.id}">再来一张</button>
        <button class="btn ghost sm danger" type="button" data-action="delete" data-id="${job.id}">删除</button>
      `
      : `
        <button class="btn ghost sm" type="button" data-action="reuse" data-id="${job.id}">再来一张</button>
        <button class="btn ghost sm danger" type="button" data-action="delete" data-id="${job.id}">删除</button>
      `;
    const saved = job.savedAssetId
      ? `<a class="images-saved" href="/assets" title="${escapeHtml(job.savedFolder || '根目录')}">已存入资产库</a>`
      : '';
    return `
      <article class="images-card" data-id="${job.id}">
        ${thumb}
        <div class="images-card-body">
          <p class="images-card-prompt" title="${escapeHtml(job.prompt)}">${escapeHtml(job.prompt.slice(0, 100))}</p>
          <p class="muted tiny">${escapeHtml(formatParams(job))}</p>
          <p class="muted tiny">${escapeHtml(fmtWhen(job.finishedAt ?? job.createdAt))} ${saved}</p>
          <div class="row wrap images-card-actions">${actions}</div>
        </div>
      </article>
    `;
  }).join('');
  $('gallery-empty').classList.toggle('hidden', jobs.length > 0);
}

// ------------------------------------------------------------------ job actions

async function cancelJob(id) {
  try {
    await api(`/api/images/jobs/${id}/cancel`, { method: 'POST' });
    await loadJobs();
  } catch (err) {
    toast(err.message, { type: 'error' });
  }
}

async function deleteJob(id) {
  if (!window.confirm('删除这张图？本地文件会一起删除；已存入资产库的副本不受影响。')) return;
  try {
    await api(`/api/images/jobs/${id}`, { method: 'DELETE' });
    state.jobs = state.jobs.filter((job) => job.id !== id);
    renderResults(true);
    toast('已删除');
  } catch (err) {
    toast(err.message, { type: 'error' });
  }
}

function openPreview(id) {
  const job = state.jobs.find((item) => item.id === id);
  if (!job || job.status !== 'done' || job.fileMissing) return;
  state.previewJobId = id;
  $('preview-title').textContent = job.prompt.slice(0, 60) || '预览';
  $('preview-body').innerHTML = `<img src="${escapeHtml(job.fileUrl)}" alt="${escapeHtml(job.prompt.slice(0, 80))}">`;
  $('preview-download').href = job.downloadUrl;
  openModal('preview-dialog');
}

async function fillFromJob(id) {
  const job = state.jobs.find((item) => item.id === id);
  if (!job) return;
  $('prompt').value = job.prompt ?? '';
  $('negative').value = job.negative ?? '';
  $('width').value = job.width ?? 864;
  $('height').value = job.height ?? 1536;
  $('steps').value = job.steps ?? 30;
  $('cfg').value = job.cfg ?? 3.5;
  $('seed').value = job.seed ?? '';
  $('count').value = '1';
  $('size-preset').value = presetKeyFor(job.width, job.height);
  updatePromptCount();

  // Asset references carry no URL in the job record; resolve names against the
  // library so the thumbnails still render.
  const needsLibrary = (job.references ?? []).some((ref) => ref.source === 'asset');
  if (needsLibrary && state.config?.r2 && !state.library.length) {
    await loadLibrary().catch(() => {});
  }
  state.refs = (job.references ?? []).map((ref) => {
    if (ref.source === 'asset') {
      const item = state.library.find((entry) => entry.id === ref.assetId);
      return { source: 'asset', assetId: ref.assetId, name: ref.name || item?.name || '', url: item?.url ?? '' };
    }
    return {
      source: 'upload',
      uploadId: ref.uploadId,
      storedName: ref.storedName,
      name: ref.name ?? '',
      previewUrl: ref.previewUrl ?? ''
    };
  });
  renderRefs();
  window.scrollTo({ top: 0, behavior: 'smooth' });
  toast('参数已填回，调整后可以直接生成');
}

// ------------------------------------------------------------------ save to library

async function openSave(id) {
  const job = state.jobs.find((item) => item.id === id);
  if (!job || job.status !== 'done') return;
  if (!state.config?.r2) {
    toast('没有配置 R2，无法存入资产库', { type: 'error' });
    return;
  }
  state.saveJobId = id;
  $('save-name').value = (job.prompt ?? '').replace(/\s+/g, ' ').slice(0, 40);
  $('save-new-folder').value = '';
  $('save-status').textContent = '';
  $('save-folder').innerHTML = '<option value="">根目录（不分类）</option>';
  openModal('save-dialog');
  try {
    const data = await api('/api/assets?limit=1');
    state.folders = data.folders ?? [];
    $('save-folder').innerHTML = [
      '<option value="">根目录（不分类）</option>',
      ...state.folders.map((entry) => `<option value="${escapeHtml(entry.path)}">${escapeHtml(entry.path)}</option>`)
    ].join('');
    if (state.folders.some((entry) => entry.path === '生图')) $('save-folder').value = '生图';
  } catch (err) {
    $('save-status').textContent = err.message;
  }
}

async function confirmSave() {
  if (!state.saveJobId) return;
  const button = $('save-confirm');
  button.disabled = true;
  $('save-status').textContent = '';
  try {
    const folder = $('save-new-folder').value.trim() || $('save-folder').value;
    const result = await api(`/api/images/jobs/${state.saveJobId}/save`, {
      method: 'POST',
      body: { folder, name: $('save-name').value.trim() }
    });
    const index = state.jobs.findIndex((job) => job.id === state.saveJobId);
    if (index >= 0 && result.job) state.jobs[index] = result.job;
    state.saveJobId = null;
    closeModal('save-dialog');
    renderResults(true);
    toast('已存入资产库');
  } catch (err) {
    $('save-status').textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

// ------------------------------------------------------------------ pod

const POD_LABEL = {
  running: '运行中',
  starting: '启动中',
  stopped: '已停止',
  absent: '未启动',
  deleted: '已删除',
  limited: '状态受限',
  unreachable: '无法连接',
  unconfigured: '未配置',
  external: '外部模式'
};

async function refreshPod() {
  try {
    const pod = await api('/api/image/pod');
    const external = pod.mode === 'external';
    const status = pod.mode === 'none' ? 'unconfigured' : pod.status;
    $('image-pod-status').textContent = external
      ? (status === 'running' ? '外部 ComfyUI 已连接' : '外部 ComfyUI 未连接')
      : (POD_LABEL[status] ?? status ?? '未知');
    $('image-pod-status').className = `pill ${status === 'running' ? 'done' : status}`;
    const bits = [];
    if (pod.estimatedUsd) bits.push(`本次约 $${pod.estimatedUsd}`);
    if (pod.idleStopMinutes) bits.push(`空闲 ${pod.idleStopMinutes} 分钟自动停机`);
    if (external) bits.push('使用 IMAGE_COMFY_URL');
    $('image-pod-hint').textContent = bits.join(' · ');
    $('image-pod-start').classList.toggle('hidden', external || pod.mode === 'none');
    $('image-pod-stop').classList.toggle('hidden', external || pod.mode === 'none');
  } catch (err) {
    $('image-pod-status').textContent = '查询失败';
    $('image-pod-hint').textContent = err.message;
  }
}

async function startPod() {
  const button = $('image-pod-start');
  button.disabled = true;
  try {
    await api('/api/image/pod/start', { method: 'POST' });
    toast('生图 GPU 正在启动，首次就绪约需几分钟');
  } catch (err) {
    toast(err.message, { type: 'error' });
  } finally {
    button.disabled = false;
    await refreshPod();
  }
}

async function stopPod() {
  if (!window.confirm('停止生图 GPU？排队或生成中的图片会失败。')) return;
  const button = $('image-pod-stop');
  button.disabled = true;
  try {
    await api('/api/image/pod/stop', { method: 'POST' });
    toast('已请求停止生图 GPU');
  } catch (err) {
    if (err.status === 409) {
      if (window.confirm(`${err.message}\n仍然强制停止？`)) {
        await api('/api/image/pod/stop', { method: 'POST', body: { force: true } })
          .catch((retry) => toast(retry.message, { type: 'error' }));
      }
    } else {
      toast(err.message, { type: 'error' });
    }
  } finally {
    button.disabled = false;
    await refreshPod();
  }
}

// ------------------------------------------------------------------ bindings

function setMenu(open) {
  $('app').classList.toggle('menu-open', open);
  $('images-menu').setAttribute('aria-expanded', open ? 'true' : 'false');
}

function updatePromptCount() {
  $('prompt-count').textContent = `${$('prompt').value.length} / 4000`;
  $('negative-count').textContent = `${$('negative').value.length} / 1000`;
}

async function startApp() {
  $('login').classList.add('hidden');
  $('app').classList.remove('hidden');
  setMenu(false);
  state.started = true;
  try {
    state.config = await api('/api/config');
    state.image = state.config.image ?? {};
    applyConfig();
    fillSizes();
    await loadJobs();
    renderResults(true);
    await refreshPod();
    schedulePoll();
    clearInterval(state.podTimer);
    state.podTimer = setInterval(() => {
      if (!document.hidden) refreshPod();
    }, 30_000);
  } catch (err) {
    toast(err.message, { type: 'error' });
  }
}

function bind() {
  $('login-form').addEventListener('submit', onLogin);
  $('images-logout').addEventListener('click', logout);
  $('images-menu').addEventListener('click', () => {
    setMenu(!$('app').classList.contains('menu-open'));
  });
  $('images-nav').addEventListener('click', () => setMenu(false));
  document.addEventListener('click', (event) => {
    if (!$('app').classList.contains('menu-open')) return;
    if (event.target.closest('#images-nav') || event.target.closest('#images-menu')) return;
    setMenu(false);
  });

  $('prompt').addEventListener('input', updatePromptCount);
  $('negative').addEventListener('input', updatePromptCount);
  $('seed-random').addEventListener('click', () => {
    $('seed').value = randomSeed();
  });

  $('refs-input').addEventListener('change', async (event) => {
    const files = [...event.target.files];
    event.target.value = '';
    if (files.length) await uploadRefs(files);
  });
  $('refs-grid').addEventListener('click', (event) => {
    const button = event.target.closest('[data-remove-ref]');
    if (!button) return;
    state.refs.splice(Number(button.dataset.removeRef), 1);
    renderRefs();
  });

  $('size-preset').addEventListener('change', (event) => {
    const preset = presetFor(event.target.value);
    if (!preset) return;
    $('width').value = preset.width;
    $('height').value = preset.height;
  });
  for (const id of ['width', 'height']) {
    $(id).addEventListener('input', () => {
      $('size-preset').value = presetKeyFor(Number($('width').value), Number($('height').value));
    });
  }

  $('submit').addEventListener('click', submit);
  $('prompt').addEventListener('keydown', (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
      event.preventDefault();
      submit();
    }
  });

  document.querySelectorAll('[data-filter]').forEach((button) => {
    button.addEventListener('click', () => {
      state.filter = button.dataset.filter;
      document.querySelectorAll('[data-filter]').forEach((item) => {
        item.classList.toggle('active', item === button);
      });
      state.signature = '';
      renderResults();
    });
  });

  $('queue-list').addEventListener('click', (event) => {
    const button = event.target.closest('[data-action="cancel"]');
    if (button) cancelJob(button.dataset.id);
  });

  $('gallery').addEventListener('click', (event) => {
    const button = event.target.closest('[data-action]');
    if (!button) return;
    const id = button.dataset.id;
    if (button.dataset.action === 'preview') openPreview(id);
    else if (button.dataset.action === 'save') openSave(id);
    else if (button.dataset.action === 'reuse') fillFromJob(id);
    else if (button.dataset.action === 'delete') deleteJob(id);
  });

  $('preview-close').addEventListener('click', () => closeModal('preview-dialog'));
  $('preview-save').addEventListener('click', () => {
    const id = state.previewJobId;
    closeModal('preview-dialog');
    if (id) openSave(id);
  });

  $('save-close').addEventListener('click', () => closeModal('save-dialog'));
  $('save-cancel').addEventListener('click', () => closeModal('save-dialog'));
  $('save-confirm').addEventListener('click', confirmSave);

  $('refs-pick').addEventListener('click', openPicker);
  $('pick-close').addEventListener('click', closePicker);
  $('pick-cancel').addEventListener('click', closePicker);
  $('pick-folder').addEventListener('change', (event) => {
    state.pickFolder = event.target.value;
    renderPicker();
  });
  $('pick-grid').addEventListener('click', (event) => {
    const tile = event.target.closest('[data-pick]');
    if (!tile) return;
    const id = tile.dataset.pick;
    const max = Number(state.image?.maxReferences) || 3;
    const room = Math.max(0, max - nonAssetRefs().length);
    if (state.pickIds.has(id)) {
      state.pickIds.delete(id);
      $('pick-hint').textContent = '';
    } else if (state.pickIds.size >= room) {
      $('pick-hint').textContent = `参考图最多 ${max} 张`;
    } else {
      state.pickIds.add(id);
      $('pick-hint').textContent = '';
    }
    renderPicker();
  });
  $('pick-confirm').addEventListener('click', confirmPicker);

  $('image-pod-start').addEventListener('click', startPod);
  $('image-pod-stop').addEventListener('click', stopPod);

  for (const modal of document.querySelectorAll('.modal')) {
    modal.addEventListener('mousedown', (event) => {
      if (event.target !== modal) return;
      if (modal.id === 'picker-dialog') closePicker();
      else closeModal(modal.id);
    });
  }

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      const modal = topModal();
      if (modal) {
        if (modal.id === 'picker-dialog') closePicker();
        else closeModal(modal.id);
        return;
      }
      setMenu(false);
    }
    trapFocus(event);
  });

  document.addEventListener('visibilitychange', () => {
    if (state.started && !document.hidden) {
      loadJobs();
      schedulePoll();
    }
  });
}

(async () => {
  bind();
  fillSizes();
  updatePromptCount();
  try {
    const me = await api('/api/me', { allow401: true });
    if (me.authenticated) await startApp();
    else showLogin();
  } catch {
    showLogin();
  }
})();
