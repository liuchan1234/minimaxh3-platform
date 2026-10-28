// Short-drama tab: character library, LLM storyboard, shot editor, progress.
import { api, escapeHtml, fmtTime, formatDuration, statusLabel } from './lib.js';

const $ = (id) => document.getElementById(id);
const ACTIVE = new Set(['queued', 'running', 'assembling']);
const EDITABLE = new Set(['draft', 'paused', 'failed', 'canceled']);
const DEFAULT_ASPECTS = [
  '16:9 (Widescreen)', '9:16 (Portrait)', '1:1 (Square)', '4:3 (Standard)',
  '3:4 (Portrait)', '3:2 (Landscape)', '2:3 (Portrait)', '21:9 (Cinematic)'
];

const state = {
  bound: false,
  visible: false,
  config: null,
  characters: [],
  projects: [],
  selected: new Set(),
  current: null,
  currentId: null,
  dirty: false,
  charEditId: null,
  charSig: '',
  projectSig: '',
  detailSig: ''
};

const newId = () => (globalThis.crypto?.randomUUID
  ? crypto.randomUUID()
  : `tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`);

const characterSig = (list) => list.map((c) => `${c.id}:${c.updatedAt}:${c.images.length}`).join('|');
const projectListSig = (list) => list.map((p) => `${p.id}:${p.status}:${p.progress.completed}:${p.hasFinal ? 1 : 0}`).join('|');
const detailSig = (p) => [
  p.status,
  p.progress.completed,
  p.error ?? '',
  p.result?.size ?? 0,
  p.shots.map((s) => `${s.id}:${s.status}:${s.attempts}`).join(',')
].join('|');

function showError(message) {
  $('drama-error').textContent = message ?? '';
}

function showDetailError(message) {
  $('detail-error').textContent = message ?? '';
}

function editable(project) {
  return Boolean(project) && EDITABLE.has(project.status);
}

function allDone(project) {
  return Boolean(project) && project.shots.length > 0 && project.shots.every((shot) => shot.status === 'done');
}

// ------------------------------------------------------------------ init

export async function initDrama() {
  if (!state.bound) {
    bind();
    state.bound = true;
  }
  try {
    const [config, chars, projects] = await Promise.all([
      api('/api/config'),
      api('/api/characters'),
      api('/api/drama/projects')
    ]);
    state.config = config;
    applyConfig();
    populateAspects();
    setCharacters(chars.characters ?? []);
    renderCharacters();
    renderCharPicker();
    state.projects = projects.projects ?? [];
    state.projectSig = projectListSig(state.projects);
    renderProjects();
  } catch (err) {
    showError(err.message);
  }
}

export function setDramaVisible(visible) {
  state.visible = Boolean(visible);
  if (!state.visible) return;
  if (!state.config) initDrama().catch(() => {});
  else refreshDrama().catch(() => {});
}

export async function refreshDrama() {
  if (!state.visible || !state.config) return;
  try {
    const [chars, projects] = await Promise.all([
      api('/api/characters'),
      api('/api/drama/projects')
    ]);
    setCharacters(chars.characters ?? []);
    state.projects = projects.projects ?? [];
    const sig = projectListSig(state.projects);
    if (sig !== state.projectSig) {
      state.projectSig = sig;
      renderProjects();
    }

    if (!state.currentId) return;
    const summary = state.projects.find((item) => item.id === state.currentId);
    if (!summary) {
      state.current = null;
      state.currentId = null;
      $('drama-detail').classList.add('hidden');
      return;
    }
    if (state.dirty) return;
    const active = ACTIVE.has(summary.status);
    if (active || summary.status !== state.current?.status) {
      const project = await api(`/api/drama/projects/${state.currentId}`);
      applyDetail(project);
    }
  } catch (err) {
    showError(err.message);
  }
}

function applyConfig() {
  const drama = state.config?.drama ?? {};
  const hints = [];
  if (!drama.llm) hints.push('未配置 DeepSeek，自动拆镜不可用');
  if (!drama.ffmpeg) hints.push('ffmpeg 不可用，无法合成');
  $('drama-config-hint').textContent = hints.join(' · ') || `单集 ≤${drama.maxProjectSeconds ?? 60} 秒`;

  const create = $('drama-create');
  create.disabled = !drama.llm;
  $('drama-create-hint').textContent = drama.llm
    ? `DeepSeek 拆镜约 10 秒，最多 ${drama.maxShots ?? 10} 镜`
    : '先配置 DEEPSEEK_API_KEY';

  $('char-file-hint').textContent = `每个角色最多 ${drama.characterImagesMax ?? 3} 张`;
}

function populateAspects() {
  const select = $('drama-aspect');
  if (select.options.length) return;
  const fromSingle = [...$('aspect').options].map((option) => option.value);
  const list = fromSingle.length ? fromSingle : DEFAULT_ASPECTS;
  select.innerHTML = list
    .map((value) => `<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`)
    .join('');
  select.value = list.includes('9:16 (Portrait)') ? '9:16 (Portrait)' : list[0];
}

// ------------------------------------------------------------------ characters

function setCharacters(list) {
  state.characters = list;
  for (const id of [...state.selected]) {
    if (!list.some((character) => character.id === id)) state.selected.delete(id);
  }
  const sig = characterSig(list);
  if (sig !== state.charSig) {
    state.charSig = sig;
    renderCharacters();
    renderCharPicker();
  }
}

function renderCharacters() {
  const container = $('characters');
  $('char-count').textContent = state.characters.length
    ? `${state.characters.length} / ${state.config?.drama?.maxCharacters ?? 6}`
    : '';
  if (!state.characters.length) {
    container.innerHTML = '<p class="muted">还没有角色，先添加一个。</p>';
    return;
  }
  const max = state.config?.drama?.characterImagesMax ?? 3;
  container.innerHTML = state.characters.map((character) => {
    const images = character.images.map((image) => `
      <span class="thumb">
        <img src="${escapeHtml(image.url)}" alt="${escapeHtml(character.name)}" loading="lazy">
        <button class="thumb-remove" type="button" data-char-image="${escapeHtml(image.id)}" title="删除这张图">×</button>
      </span>
    `).join('');
    const add = character.images.length < max
      ? `<label class="thumb thumb-add" title="添加定妆图">＋<input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden data-char-add="${escapeHtml(character.id)}"></label>`
      : '';
    return `
      <div class="character-card" data-char-id="${escapeHtml(character.id)}">
        <div class="character-head">
          <b>${escapeHtml(character.name)}</b>
          <span class="muted tiny">${character.images.length} / ${max} 张</span>
        </div>
        <p class="tiny muted">${escapeHtml(character.description || '没有外形描述')}</p>
        <p class="tiny muted">${escapeHtml(character.voice || '没有声音描述')}</p>
        <div class="character-images">${images}${add}</div>
        <div class="job-actions">
          <button class="ghost small" type="button" data-char-edit="${escapeHtml(character.id)}">改资料</button>
          <button class="ghost small" type="button" data-char-delete="${escapeHtml(character.id)}">删除</button>
        </div>
      </div>
    `;
  }).join('');
}

function renderCharPicker() {
  const container = $('drama-char-picker');
  if (!state.characters.length) {
    container.innerHTML = '<span class="muted tiny">先添加角色（每镜需要定妆图保持一致性）</span>';
    return;
  }
  container.innerHTML = state.characters.map((character) => `
    <label class="check">
      <input type="checkbox" value="${escapeHtml(character.id)}" data-char-check ${state.selected.has(character.id) ? 'checked' : ''}>
      ${escapeHtml(character.name)}
    </label>
  `).join('');
}

function resetCharacterForm() {
  state.charEditId = null;
  $('character-form').reset();
  $('char-submit').textContent = '添加角色';
  $('char-cancel').classList.add('hidden');
  $('char-file-hint').textContent = `每个角色最多 ${state.config?.drama?.characterImagesMax ?? 3} 张`;
  showError('');
}

async function reloadCharacters() {
  const data = await api('/api/characters');
  setCharacters(data.characters ?? []);
}

async function uploadCharacterImages(id, files) {
  if (!files.length) return;
  const character = state.characters.find((item) => item.id === id);
  const max = state.config?.drama?.characterImagesMax ?? 3;
  if (character && character.images.length + files.length > max) {
    throw new Error(`每个角色最多 ${max} 张定妆图`);
  }
  const body = new FormData();
  for (const file of files) body.append('files', file);
  await api(`/api/characters/${id}/images`, { method: 'POST', body });
  await reloadCharacters();
}

async function onCharacterSubmit(event) {
  event.preventDefault();
  showError('');
  const name = $('char-name').value.trim();
  const description = $('char-desc').value.trim();
  const voice = $('char-voice').value.trim();
  const files = [...$('char-files').files];

  if (!name) return showError('角色名不能为空');
  const button = $('char-submit');
  button.disabled = true;
  let createdNow = false;
  try {
    let character;
    if (state.charEditId) {
      character = (await api(`/api/characters/${state.charEditId}`, {
        method: 'PATCH',
        body: { name, description, voice }
      })).character;
    } else {
      if (!files.length) {
        const ok = confirm('没有定妆图，这个角色暂时不能用于生成。仍然添加吗？');
        if (!ok) return;
      }
      character = (await api('/api/characters', {
        method: 'POST',
        body: { name, description, voice }
      })).character;
      createdNow = true;
    }
    if (files.length) await uploadCharacterImages(character.id, files);
    await reloadCharacters();
    if (createdNow) {
      state.selected.add(character.id);
      renderCharPicker();
    }
    resetCharacterForm();
  } catch (err) {
    showError(err.message);
  } finally {
    button.disabled = false;
  }
}

function editCharacter(id) {
  const character = state.characters.find((item) => item.id === id);
  if (!character) return;
  state.charEditId = id;
  $('char-name').value = character.name;
  $('char-desc').value = character.description;
  $('char-voice').value = character.voice;
  $('char-submit').textContent = '保存角色';
  $('char-cancel').classList.remove('hidden');
  $('char-name').focus();
  $('character-form').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function deleteCharacter(id) {
  const character = state.characters.find((item) => item.id === id);
  if (!character) return;
  if (!confirm(`删除角色「${character.name}」？`)) return;
  try {
    await api(`/api/characters/${id}`, { method: 'DELETE' });
    state.selected.delete(id);
    if (state.charEditId === id) resetCharacterForm();
    await reloadCharacters();
  } catch (err) {
    showError(err.message);
  }
}

async function removeCharacterImage(characterId, imageId) {
  if (!confirm('删除这张定妆图？')) return;
  try {
    await api(`/api/characters/${characterId}/images/${imageId}`, { method: 'DELETE' });
    await reloadCharacters();
  } catch (err) {
    showError(err.message);
  }
}

// ------------------------------------------------------------------ projects list

function renderProjects() {
  const container = $('drama-projects');
  $('drama-projects-count').textContent = state.projects.length ? `${state.projects.length} 个` : '';
  if (!state.projects.length) {
    container.innerHTML = '<p class="muted">还没有项目</p>';
    return;
  }
  container.innerHTML = state.projects.map((project) => {
    const active = project.id === state.currentId ? ' active' : '';
    return `
      <button type="button" class="project-item${active}" data-project="${escapeHtml(project.id)}">
        <span class="project-row">
          <b>${escapeHtml(project.title)}</b>
          <span class="pill ${escapeHtml(project.status)}">${escapeHtml(statusLabel(project.status))}</span>
        </span>
        <span class="project-row muted tiny">
          <span>${project.progress.completed}/${project.progress.total} 镜 · ${project.totalDuration} 秒${project.hasFinal ? ' · 有成片' : ''}</span>
          <span>${fmtTime(project.updatedAt)}</span>
        </span>
      </button>
    `;
  }).join('');
}

async function openProject(id, { force = false } = {}) {
  if (!force && state.dirty && !confirm('有未保存的修改，放弃并切换项目？')) return;
  showDetailError('');
  try {
    const project = await api(`/api/drama/projects/${id}`);
    state.currentId = id;
    state.dirty = false;
    applyDetail(project, { force: true });
    renderProjects();
  } catch (err) {
    showError(err.message);
  }
}

function applyDetail(project, { force = false } = {}) {
  const sig = detailSig(project);
  if (!force && sig === state.detailSig) return;
  state.current = project;
  state.detailSig = sig;
  renderDetail();
}

async function reloadProjectsOnly() {
  const data = await api('/api/drama/projects');
  state.projects = data.projects ?? [];
  state.projectSig = projectListSig(state.projects);
  renderProjects();
}

// ------------------------------------------------------------------ detail

function renderDetail() {
  const project = state.current;
  if (!project) {
    $('drama-detail').classList.add('hidden');
    return;
  }
  $('drama-detail').classList.remove('hidden');
  $('detail-title').textContent = project.title;
  $('detail-status').className = `pill ${project.status}`;
  $('detail-status').textContent = statusLabel(project.status);
  $('detail-error').textContent = project.error ?? '';
  $('detail-meta').textContent = metaLine(project);
  $('detail-actions').innerHTML = actionButtons(project);
  $('detail-final').innerHTML = finalBlock(project);
  $('detail-shots').innerHTML = project.shots.map((shot) => shotCard(project, shot)).join('');

  const canEdit = editable(project);
  $('detail-save').classList.toggle('hidden', !canEdit);
  $('detail-add-shot').classList.toggle('hidden', !canEdit);
  $('detail-duration').textContent = durationLine(project);
  $('detail-duration').classList.toggle('over', project.totalDuration > (state.config?.drama?.maxProjectSeconds ?? 60));
  $('detail-save-hint').textContent = state.dirty ? '有未保存修改' : '';
}

function metaLine(project) {
  const bits = [
    `${project.progress.completed}/${project.progress.total} 镜`,
    `总时长 ${project.totalDuration} 秒`,
    `第 ${project.runNumber || 0} 次运行`
  ];
  if (!['done', 'canceled'].includes(project.status) && project.estimate) {
    bits.push(`预计 ${project.estimate.gpuMinutes} 分钟 / $${project.estimate.usd.toFixed(2)}`);
  }
  if (project.startedAt && !project.finishedAt) bits.push(`开始于 ${fmtTime(project.startedAt)}`);
  if (project.finishedAt) bits.push(`结束于 ${fmtTime(project.finishedAt)}`);
  return bits.join(' · ');
}

function actionButtons(project) {
  const buttons = [];
  const canStart = EDITABLE.has(project.status);
  const active = ACTIVE.has(project.status);
  const done = allDone(project);

  if (canStart) {
    const label = done ? '合成成片' : project.status === 'draft' ? '开始生成' : '继续生成';
    const disabled = state.config?.drama?.ffmpeg ? '' : ' disabled';
    buttons.push(`<button class="primary small" type="button" data-action="start"${disabled}>${label}</button>`);
  }
  if (active) {
    buttons.push('<button class="ghost small" type="button" data-action="cancel">取消</button>');
  }
  if (done && !active && !canStart) {
    buttons.push('<button class="ghost small" type="button" data-action="assemble">重新合成</button>');
  }
  if (!active) {
    buttons.push('<button class="ghost small" type="button" data-action="rename">改标题</button>');
    buttons.push('<button class="ghost small danger" type="button" data-action="delete">删除项目</button>');
  }
  return buttons.join('');
}

function finalBlock(project) {
  if (!project.result) return '';
  return `
    <div class="final-video">
      <video controls preload="metadata" src="${escapeHtml(project.result.streamUrl)}"></video>
      <div class="job-actions">
        <a href="${escapeHtml(project.result.downloadUrl)}">下载成片</a>
        <span class="muted tiny">${formatDuration(project.result.duration)} · ${(project.result.size / 1024 / 1024).toFixed(1)} MB</span>
      </div>
    </div>
  `;
}

function durationLine(project) {
  return `总时长 ${project.totalDuration} / ${state.config?.drama?.maxProjectSeconds ?? 60} 秒`;
}

function shotCard(project, shot) {
  const canEdit = editable(project);
  const ro = canEdit ? '' : ' disabled';
  const chars = (project.characters ?? []).map((character) => `
    <label class="check">
      <input type="checkbox" data-shot-char="${escapeHtml(character.id)}" ${shot.characterIds.includes(character.id) ? 'checked' : ''}${ro}>
      ${escapeHtml(character.name)}
    </label>
  `).join('') || '<span class="muted tiny">没有可绑定角色</span>';

  const preview = shot.status === 'done' && shot.streamUrl
    ? `<video controls preload="none" src="${escapeHtml(shot.streamUrl)}"></video>`
    : '';
  const controls = canEdit ? `
    <span class="shot-tools">
      <button class="ghost small" type="button" data-shot-move="up" ${shot.index === 1 ? 'disabled' : ''}>↑</button>
      <button class="ghost small" type="button" data-shot-move="down" ${shot.index === project.shots.length ? 'disabled' : ''}>↓</button>
      <button class="ghost small" type="button" data-shot-delete>删除</button>
    </span>
  ` : '';

  return `
    <div class="shot" data-shot-id="${escapeHtml(shot.id)}">
      <div class="shot-head">
        <span class="shot-index">#${shot.index}</span>
        <span class="pill ${escapeHtml(shot.status)}">${escapeHtml(statusLabel(shot.status))}</span>
        <span class="muted tiny">${shot.duration} 秒 · seed ${shot.seed}${shot.attempts > 1 ? ` · 尝试 ${shot.attempts} 次` : ''}</span>
        ${controls}
      </div>
      ${shot.error ? `<p class="error tiny">${escapeHtml(shot.error)}</p>` : ''}
      ${preview}
      <label class="field">
        <span>画面描述</span>
        <textarea rows="3" data-field="prompt"${ro}>${escapeHtml(shot.prompt)}</textarea>
      </label>
      <div class="shot-grid">
        <label class="field"><span>时长（2–15 秒）</span><input type="number" min="2" max="15" step="1" value="${shot.duration}" data-field="duration"${ro}></label>
        <label class="field"><span>台词</span><input type="text" maxlength="1000" value="${escapeHtml(shot.dialogue)}" data-field="dialogue"${ro}></label>
        <label class="field"><span>环境声</span><input type="text" maxlength="1000" value="${escapeHtml(shot.sound)}" data-field="sound"${ro}></label>
        <label class="field"><span>种子</span><input type="number" min="0" step="1" value="${shot.seed}" data-field="seed"${ro}></label>
      </div>
      <div class="shot-chars"><span class="muted tiny">角色</span>${chars}</div>
    </div>
  `;
}

function updateDurationLabel() {
  if (!state.current) return;
  state.current.totalDuration = state.current.shots.reduce((sum, shot) => sum + (Number(shot.duration) || 0), 0);
  $('detail-duration').textContent = durationLine(state.current);
  $('detail-duration').classList.toggle(
    'over',
    state.current.totalDuration > (state.config?.drama?.maxProjectSeconds ?? 60)
  );
  $('detail-save-hint').textContent = state.dirty ? '有未保存修改' : '';
}

function collectShots() {
  return state.current.shots.map((shot) => ({
    id: shot.id,
    prompt: shot.prompt,
    duration: Number(shot.duration),
    characterIds: [...shot.characterIds],
    dialogue: shot.dialogue,
    sound: shot.sound,
    seed: Number(shot.seed)
  }));
}

async function saveProject() {
  if (!state.current || !editable(state.current)) return;
  showDetailError('');
  $('detail-save').disabled = true;
  try {
    const updated = await api(`/api/drama/projects/${state.current.id}`, {
      method: 'PATCH',
      body: { shots: collectShots() }
    });
    state.current = updated;
    state.detailSig = detailSig(updated);
    state.dirty = false;
    renderDetail();
    await reloadProjectsOnly();
  } catch (err) {
    showDetailError(err.message);
  } finally {
    $('detail-save').disabled = false;
  }
}

async function startProject() {
  if (!state.config?.drama?.ffmpeg) return showDetailError('服务器未安装 ffmpeg，无法合成');
  if (state.dirty) await saveProject();
  if (state.dirty) return;
  const endpoint = state.current.status === 'draft' ? 'start' : 'resume';
  showDetailError('');
  try {
    const data = await api(`/api/drama/projects/${state.current.id}/${endpoint}`, { method: 'POST' });
    state.current = data.project;
    state.detailSig = detailSig(data.project);
    renderDetail();
    await reloadProjectsOnly();
  } catch (err) {
    showDetailError(err.message);
  }
}

async function cancelProject() {
  if (!confirm('取消这个项目？已完成的镜头会保留。')) return;
  try {
    const project = await api(`/api/drama/projects/${state.current.id}/cancel`, { method: 'POST' });
    state.current = project;
    state.detailSig = detailSig(project);
    renderDetail();
    await reloadProjectsOnly();
  } catch (err) {
    showDetailError(err.message);
  }
}

async function assembleProject() {
  try {
    await api(`/api/drama/projects/${state.current.id}/assemble`, { method: 'POST' });
    showDetailError('已开始合成，稍后刷新查看');
    setTimeout(() => openProject(state.currentId, { force: true }), 1500);
  } catch (err) {
    showDetailError(err.message);
  }
}

async function renameProject() {
  const title = prompt('新的标题', state.current.title);
  if (title === null) return;
  try {
    const project = await api(`/api/drama/projects/${state.current.id}`, {
      method: 'PATCH',
      body: { title }
    });
    state.current = project;
    state.detailSig = detailSig(project);
    renderDetail();
    await reloadProjectsOnly();
  } catch (err) {
    showDetailError(err.message);
  }
}

async function deleteProject() {
  if (!confirm(`删除项目「${state.current.title}」？镜头和成片都会删除。`)) return;
  try {
    await api(`/api/drama/projects/${state.current.id}`, { method: 'DELETE' });
    state.current = null;
    state.currentId = null;
    state.dirty = false;
    $('drama-detail').classList.add('hidden');
    await reloadProjectsOnly();
  } catch (err) {
    showDetailError(err.message);
  }
}

async function createProject() {
  showError('');
  const story = $('drama-story').value.trim();
  if (!story) return showError('请先粘贴故事文本');
  const maxStory = state.config?.drama?.maxStoryChars ?? 12_000;
  if (story.length > maxStory) return showError(`故事超过 ${maxStory} 字`);
  if (!state.config?.drama?.llm) return showError('服务端没有配置 DEEPSEEK_API_KEY');

  const button = $('drama-create');
  const hint = $('drama-create-hint');
  button.disabled = true;
  hint.textContent = '模型拆分镜中…';
  try {
    const project = await api('/api/drama/projects', {
      method: 'POST',
      body: {
        story,
        characterIds: [...state.selected],
        params: {
          aspect_ratio: $('drama-aspect').value,
          megapixels: Number($('drama-megapixels').value),
          steps: Number($('drama-steps').value)
        }
      }
    });
    await reloadProjectsOnly();
    state.dirty = false;
    state.currentId = project.id;
    applyDetail(project, { force: true });
    renderProjects();
    if (project.warnings?.length) {
      showError(`已生成，注意：${project.warnings.slice(0, 3).join('；')}`);
    }
  } catch (err) {
    showError(err.message);
  } finally {
    button.disabled = !state.config?.drama?.llm;
    hint.textContent = state.config?.drama?.llm
      ? `DeepSeek 拆镜约 10 秒，最多 ${state.config.drama.maxShots ?? 10} 镜`
      : '先配置 DEEPSEEK_API_KEY';
  }
}

// ------------------------------------------------------------------ events

function bind() {
  $('character-form').addEventListener('submit', onCharacterSubmit);
  $('char-cancel').addEventListener('click', resetCharacterForm);
  $('char-files').addEventListener('change', () => {
    const count = $('char-files').files.length;
    const max = state.config?.drama?.characterImagesMax ?? 3;
    $('char-file-hint').textContent = count
      ? `已选 ${count} 张${count > max ? '（超过上限）' : ''}`
      : `每个角色最多 ${max} 张`;
  });

  $('characters').addEventListener('click', (event) => {
    const card = event.target.closest('[data-char-id]');
    if (!card) return;
    const id = card.dataset.charId;
    const edit = event.target.closest('[data-char-edit]');
    if (edit) return editCharacter(id);
    const remove = event.target.closest('[data-char-delete]');
    if (remove) return deleteCharacter(id);
    const image = event.target.closest('[data-char-image]');
    if (image) return removeCharacterImage(id, image.dataset.charImage);
  });

  $('characters').addEventListener('change', async (event) => {
    const input = event.target.closest('[data-char-add]');
    if (!input) return;
    const files = [...input.files];
    input.value = '';
    if (!files.length) return;
    try {
      await uploadCharacterImages(input.dataset.charAdd, files);
    } catch (err) {
      showError(err.message);
    }
  });

  $('drama-char-picker').addEventListener('change', (event) => {
    const input = event.target.closest('[data-char-check]');
    if (!input) return;
    if (input.checked) state.selected.add(input.value);
    else state.selected.delete(input.value);
  });

  $('drama-megapixels').addEventListener('input', () => {
    $('drama-mp-value').textContent = Number($('drama-megapixels').value).toFixed(2);
  });

  $('drama-create').addEventListener('click', createProject);

  $('drama-projects').addEventListener('click', (event) => {
    const button = event.target.closest('[data-project]');
    if (button) openProject(button.dataset.project);
  });

  $('detail-actions').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-action]');
    if (!button || !state.current) return;
    const action = button.dataset.action;
    if (action === 'start') return startProject();
    if (action === 'cancel') return cancelProject();
    if (action === 'assemble') return assembleProject();
    if (action === 'rename') return renameProject();
    if (action === 'delete') return deleteProject();
  });

  $('detail-save').addEventListener('click', saveProject);
  $('detail-add-shot').addEventListener('click', addShot);

  $('detail-shots').addEventListener('input', onShotInput);
  $('detail-shots').addEventListener('change', onShotInput);

  $('detail-shots').addEventListener('click', (event) => {
    if (!state.current || !editable(state.current)) return;
    const card = event.target.closest('[data-shot-id]');
    if (!card) return;
    const id = card.dataset.shotId;
    const shots = state.current.shots;
    const index = shots.findIndex((shot) => shot.id === id);
    if (index === -1) return;

    if (event.target.closest('[data-shot-delete]')) {
      if (shots[index].status === 'done') return showDetailError('已完成的镜头不能删除');
      shots.splice(index, 1);
      renumber();
      state.dirty = true;
      renderShotsOnly();
      return;
    }
    const move = event.target.closest('[data-shot-move]');
    if (move) {
      const to = move.dataset.shotMove === 'up' ? index - 1 : index + 1;
      if (to < 0 || to >= shots.length) return;
      [shots[index], shots[to]] = [shots[to], shots[index]];
      renumber();
      state.dirty = true;
      renderShotsOnly();
    }
  });
}

function onShotInput(event) {
  if (!state.current || !editable(state.current)) return;
  const card = event.target.closest('[data-shot-id]');
  if (!card) return;
  const shot = state.current.shots.find((item) => item.id === card.dataset.shotId);
  if (!shot) return;

  if (event.target.dataset.field) {
    const field = event.target.dataset.field;
    shot[field] = field === 'duration' || field === 'seed'
      ? Number(event.target.value)
      : event.target.value;
  } else if (event.target.dataset.shotChar) {
    const id = event.target.dataset.shotChar;
    if (event.target.checked) {
      if (!shot.characterIds.includes(id)) shot.characterIds.push(id);
    } else {
      shot.characterIds = shot.characterIds.filter((item) => item !== id);
    }
  }
  state.dirty = true;
  updateDurationLabel();
}

function renumber() {
  state.current.shots.forEach((shot, index) => { shot.index = index + 1; });
}

function renderShotsOnly() {
  $('detail-shots').innerHTML = state.current.shots.map((shot) => shotCard(state.current, shot)).join('');
  updateDurationLabel();
}

function addShot() {
  if (!state.current || !editable(state.current)) return;
  const max = state.config?.drama?.maxShots ?? 10;
  if (state.current.shots.length >= max) return showDetailError(`最多 ${max} 个镜头`);
  const projectIds = state.current.characters?.map((character) => character.id) ?? [];
  const inherit = state.current.shots.at(-1)?.characterIds ?? state.current.characterIds ?? [];
  state.current.shots.push({
    id: newId(),
    index: state.current.shots.length + 1,
    status: 'pending',
    prompt: '',
    dialogue: '',
    sound: '',
    duration: 6,
    seed: Math.floor(Math.random() * 2 ** 48),
    characterIds: inherit.filter((id) => projectIds.includes(id)),
    attempts: 0,
    error: null,
    result: null,
    streamUrl: null
  });
  state.dirty = true;
  renderShotsOnly();
}
