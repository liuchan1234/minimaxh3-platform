// Multi-shot batch composer for the quick-generate page.

import { api, closeModal, escapeHtml, fmtTime, openModal, toast } from './lib.js';
import { storeFile, toEntry } from './upload.js';
import {
  addShot,
  batchSignature,
  buildBody,
  createShot,
  isBatchActive,
  listSignature,
  moveShot,
  removeShot,
  retryableShots,
  shouldPoll,
  statusText,
  validateDraft
} from './shot-batch-ui.js';

const $ = (id) => document.getElementById(id);
const MODE_KEY = 'h3-compose-mode';
const POLL_MS = 5000;

const state = {
  config: {
    r2: false,
    maxUploadMb: 100,
    shotBatch: { enabled: false, maxShots: 12, maxImagesPerShot: 9, maxPromptChars: 8000 }
  },
  ready: false,
  visible: false,
  mode: 'single',
  shots: [createShot()],
  uploading: 0,
  busy: false,
  batches: [],
  listSig: '',
  openBatchId: null,
  details: new Map(),
  detailLoading: new Set(),
  pick: null,
  timer: null
};

// ------------------------------------------------------------------ init

export function initShotBatch(config = {}) {
  state.config = {
    r2: Boolean(config.r2),
    maxUploadMb: config.maxUploadMb ?? 100,
    shotBatch: {
      enabled: Boolean(config.shotBatch?.enabled),
      maxShots: config.shotBatch?.maxShots ?? 12,
      maxImagesPerShot: config.shotBatch?.maxImagesPerShot ?? 9,
      maxPromptChars: config.shotBatch?.maxPromptChars ?? 8000
    }
  };
  if (state.ready) return;
  state.ready = true;

  $('shot-batch-composer').classList.toggle('no-r2', !state.config.r2);
  state.shots = [createShot()];
  renderShots();

  let saved = 'single';
  try { saved = localStorage.getItem(MODE_KEY) === 'multi' ? 'multi' : 'single'; } catch { /* private mode */ }
  setMode(saved);
}

/** Called from showView(); polling must only run on the quick-generate page. */
export function setShotBatchPageVisible(visible) {
  state.visible = Boolean(visible);
  if (state.visible && state.mode === 'multi') {
    refreshRecords();
    syncPolling();
  } else {
    stopPoll();
  }
}

export function closeShotBatchPicker() {
  state.pick = null;
  $('sb-pick-hint').textContent = '';
  closeModal('sb-pick-dialog');
}

// ------------------------------------------------------------------ mode

function setMode(mode) {
  state.mode = mode === 'multi' ? 'multi' : 'single';
  const multi = state.mode === 'multi';
  $('view-single').classList.toggle('mode-multi', multi);
  for (const [id, active] of [['mode-single', !multi], ['mode-multi', multi]]) {
    $(id).classList.toggle('active', active);
    $(id).setAttribute('aria-selected', active ? 'true' : 'false');
  }
  $('single-composer').classList.toggle('hidden', multi);
  $('single-actionbar').classList.toggle('hidden', multi);
  $('shot-batch-composer').classList.toggle('hidden', !multi);
  $('shot-batch-actionbar').classList.toggle('hidden', !multi);
  $('shot-batch-records').classList.toggle('hidden', !multi);

  try { localStorage.setItem(MODE_KEY, multi ? 'multi' : 'single'); } catch { /* private mode */ }
  if (multi && state.visible) refreshRecords();
  syncPolling();
}

// ------------------------------------------------------------------ shots

function currentShot(key) {
  return state.shots.find((shot) => shot.key === key) ?? null;
}

function showError(target, message) {
  $(target).textContent = message ?? '';
}

function updateCounts() {
  const count = state.shots.length;
  $('shot-batch-count').textContent =
    `共 ${count} 条${state.uploading ? ` · ${state.uploading} 张参考图上传中` : ''}`;
  $('shot-batch-generate').textContent = state.busy ? '提交中…' : `生成全部 ${count} 条分镜`;
  $('shot-batch-generate').disabled = state.busy;
}

function renderShots() {
  const maxImages = state.config.shotBatch.maxImagesPerShot;
  const maxChars = state.config.shotBatch.maxPromptChars;
  $('shot-batch-shots').innerHTML = state.shots.map((shot, index) => `
    <article class="sb-shot" data-sb-key="${escapeHtml(shot.key)}">
      <header class="sb-shot-head">
        <span class="sb-shot-index">第 ${index + 1} 镜</span>
        <div class="sb-shot-tools">
          <button class="btn ghost sm" type="button" data-sb-move="up" title="上移" ${index === 0 ? 'disabled' : ''}>↑</button>
          <button class="btn ghost sm" type="button" data-sb-move="down" title="下移" ${index === state.shots.length - 1 ? 'disabled' : ''}>↓</button>
          <button class="btn ghost sm danger" type="button" data-sb-remove ${state.shots.length <= 1 ? 'disabled' : ''}>删除</button>
        </div>
      </header>
      <textarea data-sb-prompt rows="6" spellcheck="false" maxlength="${maxChars}"
        placeholder="第 ${index + 1} 镜的提示词：主体、动作、镜头、光线……">${escapeHtml(shot.prompt)}</textarea>
      <div class="row wrap sb-shot-row">
        <label class="field inline">
          <span>时长（秒）</span>
          <input data-sb-duration type="number" min="2" max="12" step="1" value="${escapeHtml(shot.duration)}">
        </label>
        <label class="field inline">
          <span>种子</span>
          <input data-sb-seed type="number" min="0" step="1" placeholder="留空 = 随机" value="${escapeHtml(shot.seed)}">
        </label>
        <label class="upload-btn">＋ 参考图<input data-sb-files type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden></label>
        <button class="btn ghost sm" type="button" data-sb-pick>📚 素材库</button>
        <span class="muted tiny">${shot.images.length}/${maxImages} 张</span>
      </div>
      ${shot.images.length ? `<div class="sb-ref-grid">${shot.images.map((image, refIndex) => `
        <div class="sb-ref" title="${escapeHtml(image.name)}">
          <img src="${escapeHtml(image.previewUrl ?? image.url ?? '')}" alt="${escapeHtml(image.name)}" loading="lazy">
          <button class="remove" type="button" data-sb-remove-ref="${refIndex}" title="移除">×</button>
        </div>`).join('')}</div>` : ''}
    </article>
  `).join('');
  updateCounts();
}

$('shot-batch-shots')?.addEventListener('input', (event) => {
  const card = event.target.closest('[data-sb-key]');
  if (!card) return;
  const shot = currentShot(card.dataset.sbKey);
  if (!shot) return;
  if (event.target.matches('[data-sb-prompt]')) shot.prompt = event.target.value;
  else if (event.target.matches('[data-sb-duration]')) shot.duration = event.target.value;
  else if (event.target.matches('[data-sb-seed]')) shot.seed = event.target.value;
});

$('shot-batch-shots')?.addEventListener('click', (event) => {
  const card = event.target.closest('[data-sb-key]');
  if (!card) return;
  const key = card.dataset.sbKey;
  const shot = currentShot(key);
  if (!shot) return;

  if (event.target.closest('[data-sb-remove]')) {
    state.shots = removeShot(state.shots, key);
    renderShots();
    return;
  }
  const move = event.target.closest('[data-sb-move]');
  if (move) {
    state.shots = moveShot(state.shots, key, move.dataset.sbMove === 'up' ? -1 : 1);
    renderShots();
    return;
  }
  const removeRef = event.target.closest('[data-sb-remove-ref]');
  if (removeRef) {
    shot.images.splice(Number(removeRef.dataset.sbRemoveRef), 1);
    renderShots();
    return;
  }
  if (event.target.closest('[data-sb-pick]')) openPicker(key);
});

$('shot-batch-shots')?.addEventListener('change', async (event) => {
  if (!event.target.matches('[data-sb-files]')) return;
  const card = event.target.closest('[data-sb-key]');
  const shot = card ? currentShot(card.dataset.sbKey) : null;
  const files = [...(event.target.files ?? [])];
  event.target.value = '';
  if (!shot || !files.length) return;

  const maxImages = state.config.shotBatch.maxImagesPerShot;
  const room = Math.max(0, maxImages - shot.images.length);
  if (room <= 0) {
    showError('shot-batch-error', `每条分镜最多 ${maxImages} 张参考图`);
    return;
  }
  const accepted = files.slice(0, room);
  let failure = files.length > room ? `每条分镜最多 ${maxImages} 张，只上传前 ${room} 张` : '';
  const maxMb = state.config.maxUploadMb;

  for (const file of accepted) {
    if (file.size > maxMb * 1024 * 1024) {
      failure = `${file.name} 超过 ${maxMb} MB`;
      continue;
    }
    state.uploading += 1;
    updateCounts();
    try {
      const data = await storeFile(file, 'image', { r2: state.config.r2 });
      shot.images.push(toEntry(data, 'image'));
      renderShots();
    } catch (err) {
      failure = `${file.name}：${err.message}`;
    } finally {
      state.uploading -= 1;
    }
  }
  updateCounts();
  if (failure) showError('shot-batch-error', failure);
});

$('shot-batch-add')?.addEventListener('click', () => {
  if (state.shots.length >= state.config.shotBatch.maxShots) {
    return showError('shot-batch-error', `分镜最多 ${state.config.shotBatch.maxShots} 条`);
  }
  showError('shot-batch-error', '');
  state.shots = addShot(state.shots);
  renderShots();
  $('shot-batch-shots').lastElementChild?.querySelector('textarea')?.focus();
});

$('shot-batch-shots')?.addEventListener('keydown', (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.key !== 'Enter') return;
  event.preventDefault();
  submit();
});

$('mode-single')?.addEventListener('click', () => setMode('single'));
$('mode-multi')?.addEventListener('click', () => setMode('multi'));

// ------------------------------------------------------------------ picker

async function openPicker(shotKey) {
  if (!state.config.r2) return toast('没有配置 R2，直接用本地上传', { type: 'error' });
  const shot = currentShot(shotKey);
  if (!shot) return;
  const maxImages = state.config.shotBatch.maxImagesPerShot;
  const room = Math.max(0, maxImages - shot.images.length);
  if (!room) return showError('shot-batch-error', `这一镜已经有 ${maxImages} 张参考图`);

  const index = state.shots.indexOf(shot) + 1;
  state.pick = {
    shotKey,
    room,
    chosen: new Set(shot.images.filter((image) => image.assetId).map((image) => image.assetId)),
    items: []
  };
  $('sb-pick-title').textContent = `为第 ${index} 镜选择参考图`;
  $('sb-pick-hint').textContent = '';
  $('sb-pick-count').textContent = '';
  $('sb-pick-grid').innerHTML = '<p class="muted">加载素材库…</p>';
  openModal('sb-pick-dialog');
  try {
    const data = await api('/api/assets?kind=image&limit=200');
    if (!state.pick) return;
    state.pick.items = data.assets ?? [];
    renderPicker();
  } catch (err) {
    $('sb-pick-hint').textContent = err.message;
  }
}

function renderPicker() {
  const pick = state.pick;
  if (!pick) return;
  $('sb-pick-count').textContent = `已选 ${pick.chosen.size}/${pick.room}`;
  $('sb-pick-grid').innerHTML = pick.items.length ? pick.items.map((item) => `
    <div class="asset pick-asset${pick.chosen.has(item.id) ? ' selected' : ''}"
      data-sb-pick-asset="${escapeHtml(item.id)}" title="${escapeHtml(item.name)}">
      <img src="${escapeHtml(item.url)}" alt="${escapeHtml(item.name)}" loading="lazy">
      <span class="asset-name">${escapeHtml(item.name)}</span>
      <span class="pick-check">${pick.chosen.has(item.id) ? '✓' : ''}</span>
    </div>
  `).join('') : '<p class="muted pick-empty">素材库里还没有图片，可以先去「资产库」上传。</p>';
}

$('sb-pick-grid')?.addEventListener('click', (event) => {
  const tile = event.target.closest('[data-sb-pick-asset]');
  const pick = state.pick;
  if (!tile || !pick) return;
  const id = tile.dataset.sbPickAsset;
  if (pick.chosen.has(id)) {
    pick.chosen.delete(id);
  } else {
    if (pick.chosen.size >= pick.room) {
      $('sb-pick-hint').textContent = `这一镜最多再选 ${pick.room} 张`;
      return;
    }
    pick.chosen.add(id);
  }
  $('sb-pick-hint').textContent = '';
  renderPicker();
});

$('sb-pick-close')?.addEventListener('click', closeShotBatchPicker);
$('sb-pick-cancel')?.addEventListener('click', closeShotBatchPicker);
$('sb-pick-dialog')?.addEventListener('click', (event) => {
  if (event.target.id === 'sb-pick-dialog') closeShotBatchPicker();
});

$('sb-pick-confirm')?.addEventListener('click', () => {
  const pick = state.pick;
  if (!pick) return;
  const shot = currentShot(pick.shotKey);
  if (!shot) return closeShotBatchPicker();
  for (const item of pick.items) {
    if (!pick.chosen.has(item.id)) continue;
    if (shot.images.some((image) => image.assetId === item.id)) continue;
    shot.images.push(toEntry(item, 'image'));
  }
  closeShotBatchPicker();
  renderShots();
});

// ------------------------------------------------------------------ submit

function readParams() {
  return {
    aspect_ratio: $('aspect').value,
    megapixels: Number($('megapixels').value),
    steps: Number($('steps').value),
    sampler: $('sampler').value,
    scheduler: $('scheduler').value,
    lora1: Number($('lora1').value),
    lora2: Number($('lora2').value),
    tau: Number($('tau').value)
  };
}

async function submit() {
  showError('shot-batch-error', '');
  if (state.busy) return;
  const limits = state.config.shotBatch;
  const check = validateDraft({ shots: state.shots }, {
    maxShots: limits.maxShots,
    maxPromptChars: limits.maxPromptChars,
    maxImagesPerShot: limits.maxImagesPerShot,
    uploading: state.uploading
  });
  if (!check.ok) return showError('shot-batch-error', check.error);

  const body = buildBody({ title: $('shot-batch-title').value, shots: state.shots, params: readParams() });
  state.busy = true;
  updateCounts();
  $('shot-batch-hint').textContent = '提交后按顺序逐镜生成；整批只占一个队列位';
  try {
    await api('/api/shot-batches', { method: 'POST', body });
    toast(`已提交 ${body.shots.length} 条分镜`, { type: 'success' });
    state.shots = [createShot()];
    $('shot-batch-title').value = '';
    renderShots();
    await refreshRecords(true);
  } catch (err) {
    showError('shot-batch-error', err.message);
  } finally {
    state.busy = false;
    $('shot-batch-hint').textContent = '';
    updateCounts();
  }
}

$('shot-batch-generate')?.addEventListener('click', submit);

// ------------------------------------------------------------------ records

async function refreshRecords(force = false) {
  if (!state.config.shotBatch.enabled) return;
  try {
    const data = await api('/api/shot-batches?limit=30');
    const batches = data.batches ?? [];
    state.batches = batches;
    const active = batches.filter(isBatchActive).length;
    $('sb-records-count').textContent = data.total
      ? `${active ? `${active} 个进行中 · ` : ''}共 ${data.total} 批`
      : '';

    const sig = listSignature(batches);
    if (force || sig !== state.listSig) {
      state.listSig = sig;
      renderRecords();
      const open = batches.find((batch) => batch.id === state.openBatchId);
      if (open) loadDetail(open.id, batchSignature(open));
    }
    syncPolling();
  } catch (err) {
    $('sb-records-count').textContent = err.message;
  }
}

function renderRecords() {
  const container = $('sb-records');
  if (!state.batches.length) {
    container.innerHTML = '<p class="muted tiny">还没有分镜批次。写好多条分镜后提交，记录会保存在这里。</p>';
    return;
  }
  container.innerHTML = state.batches.map((batch) => {
    const open = batch.id === state.openBatchId;
    const total = batch.progress?.total ?? batch.shots?.length ?? 0;
    const done = batch.progress?.completed ?? 0;
    return `
      <details class="sb-batch" data-sb-batch="${escapeHtml(batch.id)}" ${open ? 'open' : ''}>
        <summary>
          <span class="pill ${escapeHtml(batch.status)}">${escapeHtml(statusText(batch.status))}</span>
          <span class="sb-batch-title" title="${escapeHtml(batch.title)}">${escapeHtml(batch.title)}</span>
          <span class="muted tiny sb-batch-progress">${done}/${total}</span>
          <span class="time">${fmtTime(batch.createdAt)}</span>
        </summary>
        <div class="sb-batch-body" data-sb-body="${escapeHtml(batch.id)}">${open ? detailHtml(batch.id) : ''}</div>
      </details>
    `;
  }).join('');
}

function detailHtml(id) {
  const entry = state.details.get(id);
  if (!entry) return '<p class="muted tiny">加载中…</p>';
  const batch = entry.data;
  const total = batch.progress?.total ?? batch.shots.length;
  const done = batch.progress?.completed ?? 0;
  const actions = [];

  if (isBatchActive(batch)) {
    actions.push(`<button class="btn ghost sm" type="button" data-sb-cancel="${escapeHtml(id)}">取消批次</button>`);
  } else {
    const retryable = retryableShots(batch);
    if (retryable.length) {
      actions.push(`<button class="btn ghost sm" type="button" data-sb-retry="${escapeHtml(id)}">重试未完成 ${retryable.length} 镜</button>`);
      actions.push(`<button class="btn ghost sm" type="button" data-sb-retry-reseed="${escapeHtml(id)}">换种子重试</button>`);
    }
    actions.push(`<button class="btn ghost sm" type="button" data-sb-copy="${escapeHtml(id)}">复制到编辑器</button>`);
    actions.push(`<button class="btn ghost sm danger" type="button" data-sb-delete="${escapeHtml(id)}">删除</button>`);
  }

  return `
    <progress max="${total}" value="${done}" aria-label="批次进度"></progress>
    ${batch.error ? `<p class="error tiny">${escapeHtml(batch.error)}</p>` : ''}
    <div class="row wrap sb-batch-actions">${actions.join('')}</div>
    <ol class="sb-shot-status-list">
      ${batch.shots.map((shot) => `
        <li class="sb-shot-status">
          <div class="sb-shot-status-head">
            <span class="pill ${escapeHtml(shot.status)}">${escapeHtml(statusText(shot.status))}</span>
            <b>第 ${shot.index} 镜</b>
            <span class="muted tiny">${shot.duration}s · seed ${shot.seed} · ${shot.imageCount} 图</span>
          </div>
          <details class="sb-shot-detail">
            <summary>提示词与参考图</summary>
            <p class="sb-prompt">${escapeHtml(shot.prompt ?? shot.promptPreview ?? '')}</p>
            ${(shot.refs ?? []).length ? `<div class="sb-ref-grid">${shot.refs.map((ref) => `
              <div class="sb-ref" title="${escapeHtml(ref.name)}">
                <img src="${escapeHtml(ref.url)}" alt="${escapeHtml(ref.name)}" loading="lazy">
              </div>`).join('')}</div>` : ''}
          </details>
          ${shot.error ? `<p class="error tiny">${escapeHtml(shot.error)}</p>` : ''}
          ${shot.fileMissing ? '<p class="error tiny">成片文件已丢失</p>' : ''}
          ${shot.result?.fileUrl ? `
            <video class="sb-clip" controls preload="none" src="${escapeHtml(shot.result.fileUrl)}"></video>
            <a class="btn ghost sm" href="${escapeHtml(shot.result.downloadUrl)}" download>下载成片</a>` : ''}
        </li>
      `).join('')}
    </ol>
  `;
}

function updateDetailBody(id) {
  for (const body of document.querySelectorAll('[data-sb-body]')) {
    if (body.dataset.sbBody === id) body.innerHTML = detailHtml(id);
  }
}

async function loadDetail(id, sig = '') {
  const cached = state.details.get(id);
  if (cached && sig && cached.sig === sig) return;
  if (state.detailLoading.has(id)) return;
  state.detailLoading.add(id);
  try {
    const data = await api(`/api/shot-batches/${id}`);
    state.details.set(id, { data: data.batch, sig: sig || batchSignature(data.batch) });
    if (state.openBatchId === id) updateDetailBody(id);
  } catch (err) {
    if (state.openBatchId === id) {
      for (const body of document.querySelectorAll('[data-sb-body]')) {
        if (body.dataset.sbBody === id) body.innerHTML = `<p class="error tiny">${escapeHtml(err.message)}</p>`;
      }
    }
  } finally {
    state.detailLoading.delete(id);
  }
}

$('sb-records')?.addEventListener('toggle', (event) => {
  const details = event.target.closest?.('[data-sb-batch]');
  if (!details) return;
  const id = details.dataset.sbBatch;
  if (details.open) {
    state.openBatchId = id;
    const batch = state.batches.find((item) => item.id === id);
    loadDetail(id, batch ? batchSignature(batch) : '');
    updateDetailBody(id);
  } else if (state.openBatchId === id) {
    state.openBatchId = null;
  }
}, true);

$('sb-records')?.addEventListener('click', async (event) => {
  if (event.target.closest('summary')) return;
  const button = event.target.closest(
    '[data-sb-cancel],[data-sb-retry],[data-sb-retry-reseed],[data-sb-copy],[data-sb-delete]'
  );
  if (!button) return;
  const batchId = button.dataset.sbCancel ?? button.dataset.sbRetry
    ?? button.dataset.sbRetryReseed ?? button.dataset.sbCopy ?? button.dataset.sbDelete;

  if (button.dataset.sbCancel) {
    if (!confirm('取消这一批分镜？已生成的镜头会保留。')) return;
    button.disabled = true;
    try {
      await api(`/api/shot-batches/${batchId}/cancel`, { method: 'POST' });
      toast('已取消批次', { type: 'success' });
    } catch (err) {
      toast(err.message, { type: 'error' });
      button.disabled = false;
    }
    await refreshRecords(true);
    return;
  }

  if (button.dataset.sbRetry || button.dataset.sbRetryReseed) {
    const entry = state.details.get(batchId);
    const batch = entry?.data ?? state.batches.find((item) => item.id === batchId);
    if (!batch) return toast('先展开批次详情再重试', { type: 'error' });
    const shotIds = retryableShots(batch).map((shot) => shot.id);
    if (!shotIds.length) return toast('没有可以重试的镜头', { type: 'error' });
    const reseed = Boolean(button.dataset.sbRetryReseed);
    if (!confirm(reseed ? `为 ${shotIds.length} 个未完成镜头重新抽取种子并重试？` : `重试 ${shotIds.length} 个未完成镜头？`)) return;
    button.disabled = true;
    try {
      await api(`/api/shot-batches/${batchId}/retry`, {
        method: 'POST',
        body: { shotIds, reseed }
      });
      toast('已重新排队', { type: 'success' });
    } catch (err) {
      toast(err.message, { type: 'error' });
      button.disabled = false;
    }
    await refreshRecords(true);
    return;
  }

  if (button.dataset.sbCopy) {
    button.disabled = true;
    try {
      await copyToEditor(batchId);
    } finally {
      button.disabled = false;
    }
    return;
  }

  if (button.dataset.sbDelete) {
    if (!confirm('删除这个批次？提示词、参考图和成片会一起删除，不能恢复。')) return;
    button.disabled = true;
    try {
      await api(`/api/shot-batches/${batchId}`, { method: 'DELETE' });
      state.details.delete(batchId);
      if (state.openBatchId === batchId) state.openBatchId = null;
      toast('已删除批次', { type: 'success' });
    } catch (err) {
      toast(err.message, { type: 'error' });
      button.disabled = false;
    }
    await refreshRecords(true);
  }
});

// ------------------------------------------------------------------ copy

/** Re-upload staged refs so the copied draft is a normal, submit-ready batch. */
async function copyToEditor(id) {
  const entry = state.details.get(id);
  if (!entry) return toast('先展开批次详情再复制', { type: 'error' });
  const batch = entry.data;
  const hasWork = state.shots.some((shot) => String(shot.prompt ?? '').trim() || shot.images.length);
  if (hasWork && !confirm('会覆盖当前分镜列表，继续？')) return;
  if (state.uploading) return toast('还有参考图在上传，稍后再试', { type: 'error' });

  state.uploading += 1;
  updateCounts();
  const drafts = [];
  let failedRefs = 0;
  try {
    for (const shot of batch.shots) {
      const images = [];
      for (const ref of shot.refs ?? []) {
        try {
          const response = await fetch(ref.url, { credentials: 'same-origin' });
          if (!response.ok) throw new Error(String(response.status));
          const blob = await response.blob();
          const file = new File([blob], ref.name || `ref${ref.ext ?? '.png'}`,
            { type: blob.type || 'image/png' });
          const data = await storeFile(file, 'image', { r2: state.config.r2 });
          images.push(toEntry(data, 'image'));
        } catch {
          failedRefs += 1;
        }
      }
      drafts.push(createShot({
        prompt: shot.prompt ?? shot.promptPreview ?? '',
        duration: shot.duration,
        seed: String(shot.seed ?? ''),
        images
      }));
    }
  } finally {
    state.uploading -= 1;
  }

  if (!drafts.length) {
    updateCounts();
    return toast('这个批次没有可复制的镜头', { type: 'error' });
  }
  state.shots = drafts.slice(0, state.config.shotBatch.maxShots);
  $('shot-batch-title').value = `${batch.title} 副本`.slice(0, 80);
  renderShots();
  toast(failedRefs ? `已复制到编辑器，${failedRefs} 张参考图复制失败` : '已复制到编辑器',
    { type: failedRefs ? 'error' : 'success' });
}

// ------------------------------------------------------------------ polling

function syncPolling() {
  if (shouldPoll({ visible: state.visible, mode: state.mode, batches: state.batches })) startPoll();
  else stopPoll();
}

function startPoll() {
  if (state.timer) return;
  state.timer = setInterval(() => {
    if (document.hidden) return;
    refreshRecords();
  }, POLL_MS);
}

function stopPoll() {
  clearInterval(state.timer);
  state.timer = null;
}
