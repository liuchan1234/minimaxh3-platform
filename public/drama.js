// Short-drama workbench: asset library, LLM storyboard + asset plan, per-shot
// prompt records, and explicit stage confirmations. Nothing auto-advances in
// manual mode; external generation happens outside the platform.
import { api, closeModal, escapeHtml, fmtTime, formatDuration, openModal, statusLabel, toast } from './lib.js';

const $ = (id) => document.getElementById(id);
const ACTIVE = new Set(['queued', 'running', 'assembling']);
const EDITABLE = new Set(['draft', 'paused', 'failed', 'canceled']);
const DEFAULT_ASPECTS = [
  '16:9 (Widescreen)', '9:16 (Portrait)', '1:1 (Square)', '4:3 (Standard)',
  '3:4 (Portrait)', '3:2 (Landscape)', '2:3 (Portrait)', '21:9 (Cinematic)'
];
const MANUAL_STAGES = [
  { key: 'storyboard', label: '① 分镜' },
  { key: 'assets', label: '② 资产' },
  { key: 'prompts', label: '③ 提示词' },
  { key: 'external', label: '④ 外部生成' },
  { key: 'videos', label: '⑤ 回传视频' },
  { key: 'done', label: '⑥ 合成成片' }
];
const KIND_LABEL = { character: '角色', scene: '场景', prop: '道具' };
const AUDIO_ACCEPT = 'audio/mpeg,audio/wav,audio/x-wav,audio/flac,audio/mp4,audio/ogg,audio/aac';
// Fallbacks only: the real lists come from /api/config so server and UI agree.
const FRAMINGS = ['大特写', '特写', '近景', '中近景', '中景', '全景', '远景'];
const ANGLES = ['平视', '俯拍', '仰拍', '过肩', '侧面', '背面'];
const MOVEMENTS = ['固定', '推近', '拉远', '左摇', '右摇', '上移', '下移', '跟拍', '手持', '环绕'];
const TRANSITION_LABEL = { cut: '切（新镜头）', continuous: '连续（同一镜）' };
const VIEW_LABEL = {
  head_front: '头正',
  head_three_quarter: '头侧',
  head_back: '头背',
  body_front: '全身正',
  body_three_quarter: '全身侧',
  body_back: '全身背',
  wide_establishing: '大全景',
  reverse_wide: '反打大全景',
  medium: '中景',
  detail: '细节'
};

const state = {
  bound: false,
  visible: false,
  screen: 'list', // list | project
  config: null,
  characters: [],
  projects: [],
  selected: new Set(),
  current: null,
  currentId: null,
  dirty: false,
  videoBusy: null,
  videoErrors: new Map(),
  charEditId: null,
  charSig: '',
  projectSig: '',
  detailSig: '',
  panelSig: '',
  detailError: '',
  viewStage: null,
  actualStage: null,
  expandedShots: new Set(),
  externalChecked: new Set(),
  busy: new Set(),
  editing: false,
  pendingDetail: null,
  pickOpen: false,
  pickKey: null,
  pickSelected: null,
  pickAssets: [],
  pickLoading: false,
  pickError: '',
  // Qwen asset-image tasks for the open project (server-side queue mirror).
  imageTasks: [],
  imageSig: ''
};

const newId = () => (globalThis.crypto?.randomUUID
  ? crypto.randomUUID()
  : `tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`);

const characterSig = (list) => list
  .map((character) => [
    character.id,
    character.updatedAt,
    character.kind,
    character.images.length,
    (character.audios ?? []).map((audio) => audio.id).join(',')
  ].join(':'))
  .join('|');
const projectListSig = (list) => list
  .map((project) => `${project.id}:${project.status}:${project.stage}:${project.progress.completed}:${project.hasFinal ? 1 : 0}`)
  .join('|');
const detailSig = (project) => [
  project.status,
  project.stage,
  project.updatedAt,
  project.error ?? '',
  project.result?.size ?? 0,
  (project.assetPlan?.subjects ?? []).map((subject) => `${subject.key}:${subject.libraryId}:${subject.imageCount}:${subject.audioCount ?? 0}:${(subject.audios ?? []).map((audio) => audio.id).join('+')}:${subject.approvedImageId ?? ''}:${subject.approved ? 1 : 0}:${subject.used ? 1 : 0}`).join(','),
  project.shots.map((shot) => [
    shot.id,
    shot.status,
    shot.attempts,
    shot.promptUpdatedAt ?? 0,
    (shot.promptFinal ?? '').length,
    shot.error ?? '',
    (shot.dialogueLines ?? []).map((line) => `${line.speakerId ?? ''}>${line.text ?? ''}>${line.delivery ?? ''}`).join('~')
  ].join(':')).join(',')
].join('|');

function showError(message) {
  $('drama-error').textContent = message ?? '';
}

function showDetailError(message) {
  state.detailError = message ?? '';
  $('detail-error').textContent = state.detailError;
}

function showCharError(message) {
  $('char-error').textContent = message ?? '';
}

/** Legacy call sites now surface feedback as toasts; the save hint stays status-only. */
function flash(message) {
  if (message) toast(message);
}

function saveHint() {
  if (state.busy.has('save')) return '保存中…';
  return state.dirty ? '有未保存修改' : '';
}

function actualStage(project) {
  if (!project) return 'storyboard';
  return project.stage === 'assembling' ? 'done' : (project.stage ?? 'storyboard');
}

function currentStageIndex(project) {
  return stageIndex(actualStage(project));
}

/** Read-only history only; never lets the view jump ahead of the real stage. */
function viewingStage(project) {
  if (!project || project.mode !== 'manual' || !state.viewStage) return null;
  return stageIndex(state.viewStage) < currentStageIndex(project) ? state.viewStage : null;
}

function viewedStage(project) {
  return viewingStage(project) ?? actualStage(project);
}

function isViewing(project) {
  return Boolean(viewingStage(project));
}

async function withBusy(key, fn) {
  if (state.busy.has(key)) return undefined;
  state.busy.add(key);
  if (state.current) {
    renderActionBar(state.current);
    syncDetailChrome(state.current);
  }
  try {
    return await fn();
  } finally {
    state.busy.delete(key);
    if (state.current && state.screen === 'project') {
      renderActionBar(state.current);
      syncDetailChrome(state.current);
    }
  }
}

function editable(project) {
  return Boolean(project) && EDITABLE.has(project.status);
}

function allDone(project) {
  return Boolean(project) && project.shots.length > 0 && project.shots.every((shot) => shot.status === 'done');
}

function stageIndex(stage) {
  if (stage === 'assembling') return MANUAL_STAGES.length - 1;
  const index = MANUAL_STAGES.findIndex((item) => item.key === stage);
  return index === -1 ? 0 : index;
}

function stageLabel(stage) {
  if (stage === 'assembling') return '⑥ 合成中';
  return MANUAL_STAGES.find((item) => item.key === stage)?.label ?? stage;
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

    if (!state.currentId || state.screen !== 'project') return;
    const summary = state.projects.find((item) => item.id === state.currentId);
    if (!summary) {
      closeWorkspace({ skipConfirm: true });
      return;
    }
    // Image tasks are cheap to poll and drive their own progress strip; fetch
    // them even while the project detail waits for an idle editor.
    if (state.config?.drama?.imageGen) {
      const tasks = await api(`/api/drama/projects/${state.currentId}/asset-images`).catch(() => null);
      if (tasks) setImageTasks(tasks.tasks ?? []);
    }

    // Never replace inputs under the user's cursor.
    if (state.dirty || state.editing || state.busy.size) return;
    const active = ACTIVE.has(summary.status);
    const stageChanged = summary.stage !== state.current?.stage;
    const statusChanged = summary.status !== state.current?.status;
    const updated = Boolean(summary.updatedAt) && summary.updatedAt !== state.current?.updatedAt;
    if (active || statusChanged || stageChanged || updated) {
      const project = await api(`/api/drama/projects/${state.currentId}`);
      applyDetail(project);
    }
  } catch (err) {
    showError(err.message);
  }
}

function openWorkspace(project) {
  state.screen = 'project';
  state.currentId = project.id;
  state.current = project;
  state.viewStage = null;
  state.actualStage = actualStage(project);
  state.expandedShots.clear();
  state.externalChecked.clear();
  state.videoErrors.clear();
  state.imageTasks = [];
  state.imageSig = '';
  state.detailError = '';
  state.pendingDetail = null;
  state.panelSig = '';
  state.detailSig = '';
  state.dirty = false;
  state.editing = false;
  $('drama-list-view').classList.add('hidden');
  $('drama-detail').classList.remove('hidden');
  applyDetail(project, { force: true });
  renderProjects();
  window.scrollTo(0, 0);
}

function closeWorkspace({ skipConfirm = false } = {}) {
  if (!skipConfirm && state.dirty && !confirm('有未保存的修改，返回列表会丢失，继续？')) return false;
  state.screen = 'list';
  state.current = null;
  state.currentId = null;
  state.dirty = false;
  state.detailSig = '';
  state.panelSig = '';
  state.detailError = '';
  state.viewStage = null;
  state.actualStage = null;
  state.pendingDetail = null;
  state.editing = false;
  state.expandedShots.clear();
  state.externalChecked.clear();
  state.videoErrors.clear();
  state.imageTasks = [];
  state.imageSig = '';
  $('drama-detail').classList.add('hidden');
  $('drama-list-view').classList.remove('hidden');
  renderProjects();
  window.scrollTo(0, 0);
  return true;
}

export function closeDramaModal() {
  if (!state.pickOpen) return false;
  closeAssetPicker();
  return true;
}

function applyConfig() {
  const drama = state.config?.drama ?? {};
  const hints = [];
  if (!drama.llm) hints.push('未配置 DeepSeek，自动拆镜不可用');
  if (!drama.ffmpeg) hints.push('ffmpeg 不可用，无法合成成片');
  $('drama-config-hint').textContent = hints.join(' · ') || `单集 ≤${drama.maxProjectSeconds ?? 60} 秒`;

  const create = $('drama-create');
  create.disabled = !drama.llm;
  $('drama-create-hint').textContent = drama.llm
    ? `DeepSeek 拆镜约 10 秒，自动列出资产清单`
    : '先配置 DEEPSEEK_API_KEY';

  $('char-file-hint').textContent = imageHint();
  populateStyles();
}

function imageHint() {
  const max = state.config?.drama?.characterImagesMax ?? 6;
  return `每个资产最多 ${max} 张；角色建议 1 张六视图板`;
}

// ------------------------------------------------------------------ style presets

function styleList() {
  const list = state.config?.drama?.styles;
  return Array.isArray(list) && list.length ? list : [{ id: '', label: '智能（由分镜决定）' }];
}

function fillStyleSelect(select) {
  if (!select) return;
  const list = styleList();
  const current = select.value;
  select.innerHTML = list
    .map((item) => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.label)}</option>`)
    .join('');
  if (list.some((item) => item.id === current)) select.value = current;
}

function populateStyles() {
  fillStyleSelect($('drama-style'));
  fillStyleSelect($('detail-style'));
  renderStyleHint();
}

function renderStyleHint() {
  const list = styleList();
  const create = $('drama-style');
  if (create) create.title = list.find((item) => item.id === create.value)?.hint ?? '';
  const hint = $('detail-style-hint');
  if (hint) hint.textContent = list.find((item) => item.id === $('detail-style').value)?.hint ?? '';
}

async function saveStyle() {
  const project = state.current;
  if (!project || !editable(project)) return;
  const stylePreset = $('detail-style').value;
  const styleExtra = $('detail-style-extra').value.trim();
  if (stylePreset === (project.stylePreset ?? '') && styleExtra === (project.styleExtra ?? '')) {
    renderStyleHint();
    return;
  }
  try {
    const updated = await api(`/api/drama/projects/${project.id}`, {
      method: 'PATCH',
      body: { stylePreset, styleExtra }
    });
    applyProject(updated);
    renderStyleHint();
    toast('画面风格已更新；已生成的资产图需要重新生成才会换成新风格');
    await reloadProjectsOnly();
  } catch (err) {
    showDetailError(err.message);
  }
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

// ------------------------------------------------------------------ asset library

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
    ? `${state.characters.length} / ${state.config?.drama?.maxCharacters ?? 12}`
    : '';
  if (!state.characters.length) {
    container.innerHTML = '<p class="muted">还没有资产，先添加角色 / 场景 / 道具。</p>';
    return;
  }
  const max = state.config?.drama?.characterImagesMax ?? 6;
  const maxAudios = state.config?.drama?.characterAudiosMax ?? 1;
  container.innerHTML = state.characters.map((character) => {
    const kind = character.kind ?? 'character';
    const images = character.images.map((image) => `
      <span class="thumb" title="${escapeHtml((image.view ? (VIEW_LABEL[image.view] ?? image.view) : '') || image.originalName || '')}">
        <img src="${escapeHtml(image.url)}" alt="${escapeHtml(character.name)}" loading="lazy">
        <button class="thumb-remove" type="button" data-char-image="${escapeHtml(image.id)}" title="删除这张图">×</button>
      </span>
    `).join('');
    const add = character.images.length < max
      ? `<label class="thumb thumb-add" title="添加图片">＋<input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden data-char-add="${escapeHtml(character.id)}"></label>`
      : '';
    const sheet = kind === 'character' && character.sheetLayout === '2x3'
      ? '<span class="kind-badge">六视图板</span>'
      : '';
    const audios = character.audios ?? [];
    const audioBlock = kind === 'character' && maxAudios > 0 ? `
      <div class="character-audios">
        ${audios.map((audio) => `
          <div class="ref-media">
            <div class="ref-media-head">
              <span class="name">🎵 ${escapeHtml(audio.originalName || '参考音频')}</span>
              <button type="button" class="ghost small" data-char-audio="${escapeHtml(audio.id)}">删除</button>
            </div>
            <audio src="${escapeHtml(audio.url)}" controls preload="none"></audio>
          </div>
        `).join('')}
        <label class="upload-btn">${audios.length ? '替换音频' : '＋ 参考音频'}
          <input type="file" accept="${AUDIO_ACCEPT}" hidden data-char-audio-add="${escapeHtml(character.id)}">
        </label>
      </div>` : '';
    return `
      <div class="character-card" data-char-id="${escapeHtml(character.id)}">
        <div class="character-head">
          <b>${escapeHtml(character.name)}</b>
          <span class="kind-badge ${escapeHtml(kind)}">${escapeHtml(KIND_LABEL[kind] ?? kind)}</span>
          ${sheet}
          <span class="muted tiny">${character.images.length} / ${max} 张</span>
        </div>
        <p class="tiny muted">${escapeHtml(character.description || '没有描述')}</p>
        ${kind === 'character' && character.voice ? `<p class="tiny muted">声音：${escapeHtml(character.voice)}</p>` : ''}
        ${sheet ? '<p class="tiny muted">头正 / 头侧 / 头背 / 全身正 / 全身侧 / 全身背</p>' : ''}
        <div class="character-images">${images}${add}</div>
        ${audioBlock}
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
    container.innerHTML = '<span class="muted tiny">先添加角色 / 场景 / 道具（每镜需要参考图保持一致性）</span>';
    return;
  }
  const groups = ['character', 'scene', 'prop'].map((kind) => {
    const items = state.characters.filter((character) => (character.kind ?? 'character') === kind);
    if (!items.length) return '';
    const checks = items.map((character) => `
      <label class="check">
        <input type="checkbox" value="${escapeHtml(character.id)}" data-char-check ${state.selected.has(character.id) ? 'checked' : ''}>
        ${escapeHtml(character.name)}
      </label>
    `).join('');
    return `<span class="muted tiny">${KIND_LABEL[kind]}</span>${checks}`;
  }).join('');
  container.innerHTML = groups;
}

function syncCharKind() {
  const kind = $('char-kind').value;
  $('char-sheet-row').classList.toggle('hidden', kind !== 'character');
  const audioRow = $('char-audio-row');
  if (audioRow) audioRow.classList.toggle('hidden', kind !== 'character');
  $('char-voice').placeholder = kind === 'character' ? '声音特点（文字描述）' : '声音特点（仅角色用）';
}

function audioHint() {
  const max = state.config?.drama?.characterAudiosMax ?? 1;
  if (max < 1) return '服务端未开启角色参考音频';
  return `每个角色 ${max} 条，5–15 秒单人干声；重新上传会替换`;
}

function resetCharacterForm() {
  state.charEditId = null;
  $('character-form').reset();
  $('char-kind').value = 'character';
  $('char-sheet').value = '2x3';
  syncCharKind();
  $('char-audio-hint').textContent = audioHint();
  $('char-submit').textContent = '添加资产';
  $('char-cancel').classList.add('hidden');
  $('char-file-hint').textContent = imageHint();
  showCharError('');
}

async function reloadCharacters() {
  const data = await api('/api/characters');
  setCharacters(data.characters ?? []);
}

async function uploadCharacterImages(id, files) {
  if (!files.length) return;
  const character = state.characters.find((item) => item.id === id);
  const max = state.config?.drama?.characterImagesMax ?? 6;
  if (character && character.images.length + files.length > max) {
    throw new Error(`每个资产最多 ${max} 张图`);
  }
  const body = new FormData();
  for (const file of files) body.append('files', file);
  await api(`/api/characters/${id}/images`, { method: 'POST', body });
  await reloadCharacters();
}

async function uploadCharacterAudio(id, files) {
  if (!files.length) return;
  const body = new FormData();
  for (const file of files) body.append('files', file);
  await api(`/api/characters/${id}/audios`, { method: 'POST', body });
  await reloadCharacters();
}

async function onCharacterSubmit(event) {
  event.preventDefault();
  showCharError('');
  const kind = $('char-kind').value;
  const name = $('char-name').value.trim();
  const description = $('char-desc').value.trim();
  const voice = kind === 'character' ? $('char-voice').value.trim() : '';
  const sheetLayout = kind === 'character' ? $('char-sheet').value : '';
  const files = [...$('char-files').files];
  const audios = kind === 'character' ? [...$('char-audio-files').files] : [];

  if (!name) return showCharError('名称不能为空');
  const button = $('char-submit');
  button.disabled = true;
  let createdNow = false;
  try {
    let character;
    if (state.charEditId) {
      character = (await api(`/api/characters/${state.charEditId}`, {
        method: 'PATCH',
        body: { name, description, voice, kind, sheetLayout }
      })).character;
    } else {
      if (!files.length) {
        const ok = confirm('还没有图片，这个资产暂时不能用于生成。仍然添加吗？');
        if (!ok) return;
      }
      character = (await api('/api/characters', {
        method: 'POST',
        body: { name, description, voice, kind, sheetLayout }
      })).character;
      createdNow = true;
    }
    if (files.length) await uploadCharacterImages(character.id, files);
    if (audios.length) await uploadCharacterAudio(character.id, audios);
    await reloadCharacters();
    if (createdNow) {
      state.selected.add(character.id);
      renderCharPicker();
    }
    resetCharacterForm();
  } catch (err) {
    showCharError(err.message);
  } finally {
    button.disabled = false;
  }
}

function editCharacter(id) {
  const character = state.characters.find((item) => item.id === id);
  if (!character) return;
  state.charEditId = id;
  $('char-kind').value = character.kind ?? 'character';
  $('char-name').value = character.name;
  $('char-desc').value = character.description;
  $('char-voice').value = character.voice;
  $('char-sheet').value = character.sheetLayout === '' ? '' : '2x3';
  syncCharKind();
  const audioCount = (character.audios ?? []).length;
  $('char-audio-hint').textContent = audioCount
    ? `已有 ${audioCount} 条参考音频，重新选择会替换`
    : audioHint();
  $('char-submit').textContent = '保存资产';
  $('char-cancel').classList.remove('hidden');
  $('char-name').focus();
  $('character-form').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function deleteCharacter(id) {
  const character = state.characters.find((item) => item.id === id);
  if (!character) return;
  if (!confirm(`删除${KIND_LABEL[character.kind] ?? '资产'}「${character.name}」？`)) return;
  try {
    await api(`/api/characters/${id}`, { method: 'DELETE' });
    state.selected.delete(id);
    if (state.charEditId === id) resetCharacterForm();
    await reloadCharacters();
    if (state.currentId) await reloadDetailSaved();
  } catch (err) {
    showCharError(err.message);
  }
}

async function removeCharacterImage(characterId, imageId) {
  if (!confirm('删除这张图片？')) return;
  try {
    await api(`/api/characters/${characterId}/images/${imageId}`, { method: 'DELETE' });
    await reloadCharacters();
    if (state.currentId) await reloadDetailSaved();
  } catch (err) {
    showCharError(err.message);
  }
}

async function removeCharacterAudio(characterId, audioId) {
  if (!confirm('删除这条参考音频？之后该角色说话时不会附带音色参考。')) return;
  try {
    await api(`/api/characters/${characterId}/audios/${audioId}`, { method: 'DELETE' });
    await reloadCharacters();
    if (state.currentId) await reloadDetailSaved();
  } catch (err) {
    showCharError(err.message);
  }
}

// ------------------------------------------------------------------ projects list

function renderProjects() {
  const container = $('drama-projects');
  $('drama-projects-count').textContent = state.projects.length ? `${state.projects.length} 个` : '';
  if (!state.projects.length) {
    container.innerHTML = `
      <div class="empty">
        <b>还没有项目</b>
        <span>先在左侧粘贴故事，模型会拆成镜头并列出资产。</span>
        <button class="btn ghost sm" type="button" data-focus-story>写段故事</button>
      </div>
    `;
    return;
  }
  container.innerHTML = state.projects.map((project) => {
    const active = project.id === state.currentId ? ' active' : '';
    const stage = project.stage === 'assembling' ? 'done' : project.stage;
    const mode = project.mode === 'auto' ? '自动逐镜' : stageLabel(stage);
    return `
      <button type="button" class="project-item${active}" data-project="${escapeHtml(project.id)}">
        <span class="project-row">
          <b>${escapeHtml(project.title)}</b>
          <span class="pill ${escapeHtml(project.status)}">${escapeHtml(statusLabel(project.status))}</span>
        </span>
        <span class="project-row muted tiny">
          <span>${escapeHtml(mode)} · ${project.shots?.length ?? project.progress.total} 镜 · ${project.totalDuration} 秒${project.hasFinal ? ' · 有成片' : ''}</span>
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
    openWorkspace(project);
  } catch (err) {
    showError(err.message);
  }
}

function applyDetail(project, { force = false } = {}) {
  if (state.screen !== 'project' || !state.currentId) return;
  const sig = detailSig(project);
  if (!force) {
    if (sig === state.detailSig) return;
    if (state.editing || state.dirty || state.busy.size) {
      state.pendingDetail = project;
      return;
    }
  }
  state.pendingDetail = null;
  const nextStage = project.mode === 'manual' ? actualStage(project) : null;
  if (state.actualStage !== nextStage) {
    state.actualStage = nextStage;
    state.viewStage = null;
  }
  state.current = project;
  state.detailSig = sig;
  state.panelSig = '';
  renderDetail({ force: true });
}

// ------------------------------------------------------- asset image tasks

const imageTaskSig = (tasks) => tasks
  .map((task) => `${task.id}:${task.status}:${task.progress}`)
  .join('|');

function setImageTasks(tasks) {
  const sig = imageTaskSig(tasks);
  state.imageTasks = tasks;
  if (sig === state.imageSig) return;
  state.imageSig = sig;
  if (!state.current || state.screen !== 'project') return;
  if (state.dirty || state.editing || state.busy.size) return;
  const viewed = state.current.mode === 'manual' ? viewedStage(state.current) : 'auto';
  if (viewed !== 'assets') return;
  state.panelSig = '';
  renderStage(state.current, { force: true });
}

/** Newest task for one plan subject, if the queue has touched it. */
function imageTaskFor(key) {
  let found = null;
  for (const task of state.imageTasks) {
    if (task.subjectKey === key) found = task;
  }
  return found;
}

const IMAGE_STATUS = {
  queued: '排队中',
  running: '生成中',
  done: '已出图',
  failed: '失败',
  canceled: '已取消'
};

async function startAssetImages(subjectKeys = null) {
  if (!state.current) return;
  try {
    const res = await api(`/api/drama/projects/${state.current.id}/asset-images`, {
      method: 'POST',
      body: subjectKeys ? { subjectKeys } : {}
    });
    state.imageTasks = res.tasks ?? [];
    state.imageSig = imageTaskSig(state.imageTasks);
    renderStage(state.current, { force: true });
    toast(`已排队 ${res.tasks?.length ?? 0} 张图；生图 GPU 启动后开始，完成后自动进资产库`, { timeout: 5000 });
  } catch (err) {
    showError(err.message);
  }
}

async function reloadDetail() {
  if (!state.currentId) return;
  const project = await api(`/api/drama/projects/${state.currentId}`);
  state.dirty = false;
  applyDetail(project, { force: true });
}

/** Adopt a project returned by one of our own actions. */
function applyProject(project) {
  state.pendingDetail = null;
  state.current = project;
  state.detailSig = detailSig(project);
  state.panelSig = '';
  state.dirty = false;
  const nextStage = project.mode === 'manual' ? actualStage(project) : null;
  if (state.actualStage !== nextStage) {
    state.actualStage = nextStage;
    state.viewStage = null;
  }
  renderDetail({ force: true });
}

/** Save first so a library change never silently drops shot edits. */
async function reloadDetailSaved() {
  if (state.dirty && !(await saveProject({ silent: true }))) return;
  await reloadDetail();
}

async function reloadProjectsOnly() {
  const data = await api('/api/drama/projects');
  state.projects = data.projects ?? [];
  state.projectSig = projectListSig(state.projects);
  renderProjects();
}

// ------------------------------------------------------------------ detail

function renderDetail({ force = false } = {}) {
  const project = state.current;
  if (!project || state.screen !== 'project') {
    $('drama-detail').classList.add('hidden');
    return;
  }
  $('drama-detail').classList.remove('hidden');
  renderWorkspaceHeader(project);
  renderStepper(project);
  renderStage(project, { force });
  renderActionBar(project);
  syncDetailChrome(project);
}

function renderWorkspaceHeader(project) {
  $('detail-title').textContent = project.title;
  const manualDraft = project.mode === 'manual' && project.status === 'draft';
  $('detail-status').className = `pill ${project.status}`;
  $('detail-status').textContent = manualDraft
    ? stageLabel(actualStage(project))
    : statusLabel(project.status);
  $('detail-error').textContent = state.detailError || project.error || '';
  $('detail-meta').textContent = metaLine(project);

  const styleSelect = $('detail-style');
  if (!styleSelect.options.length) populateStyles();
  if (document.activeElement !== styleSelect) styleSelect.value = project.stylePreset ?? '';
  const styleExtra = $('detail-style-extra');
  if (document.activeElement !== styleExtra) styleExtra.value = project.styleExtra ?? '';
  const canStyle = editable(project);
  styleSelect.disabled = !canStyle;
  styleExtra.disabled = !canStyle;
  renderStyleHint();
}

function hidePanels() {
  for (const id of ['detail-progress', 'detail-final', 'detail-assets', 'detail-shots']) {
    const panel = $(id);
    panel.classList.add('hidden');
    panel.innerHTML = '';
  }
}

function showPanel(id, html) {
  const panel = $(id);
  panel.classList.remove('hidden');
  panel.innerHTML = html;
}

function stageHeading(title, hint, extra = '') {
  return `
    <div class="stage-head"><h2>${escapeHtml(title)}</h2>${extra}</div>
    ${hint ? `<p class="stage-hint">${escapeHtml(hint)}</p>` : ''}
  `;
}

function progressBlock(project, title) {
  const total = project.progress?.total ?? project.shots.length;
  const done = project.progress?.completed ?? 0;
  return `
    <div class="assemble-progress">
      <span class="spinner" aria-hidden="true"></span>
      <div>
        <b>${escapeHtml(title)}</b>
        <p class="muted tiny">${done}/${total} 镜完成${project.status === 'assembling' ? ' · ffmpeg 正在拼接' : ''}</p>
      </div>
    </div>
  `;
}

function renderStage(project, { force = false } = {}) {
  const key = project.mode === 'manual' ? viewedStage(project) : 'auto';
  const sig = [
    key,
    state.detailSig,
    [...state.expandedShots].sort().join(','),
    [...state.externalChecked].sort().join(','),
    state.videoBusy ?? '',
    state.dirty ? 1 : 0
  ].join('|');
  if (!force && sig === state.panelSig) return;
  state.panelSig = sig;

  hidePanels();
  if (project.mode !== 'manual') {
    renderAutoStage(project);
    return;
  }
  const readOnly = isViewing(project);
  if (key === 'storyboard') renderStoryboardStage(project, readOnly);
  else if (key === 'assets') renderAssetsStage(project, readOnly);
  else if (key === 'prompts') renderPromptsStage(project, readOnly);
  else if (key === 'external') renderExternalStage(project, readOnly);
  else if (key === 'videos') renderVideosStage(project, readOnly);
  else renderDoneStage(project);
}

function renderStoryboardStage(project, readOnly) {
  const max = state.config?.drama?.maxProjectSeconds ?? 60;
  const canEdit = editable(project) && !readOnly;
  const hint = `调整顺序、时长与画面描述。总时长 ${project.totalDuration} 秒${project.totalDuration > max ? `，超过 ${max} 秒上限` : `（上限 ${max} 秒）`}。`;
  const extra = canEdit && canReanalyze(project)
    ? '<button class="btn ghost sm" type="button" data-action="reanalyze">重新拆镜</button>'
    : '';
  const cards = project.shots.length
    ? project.shots.map((shot) => shotCard(project, shot, 'storyboard', { readOnly })).join('')
    : '<div class="empty"><b>还没有镜头</b><span>点底部「＋ 镜头」手动添加，或重新拆镜。</span></div>';
  showPanel('detail-shots', stageHeading('分镜', hint, extra) + cards);
}

function renderAssetsStage(project, readOnly) {
  const missing = project.assetPlan?.missing ?? [];
  const unapproved = project.assetPlan?.unapproved ?? [];
  const missingCharacters = missing.filter((subject) => subject.kind === 'character');
  const hint = missing.length
    ? `还有 ${missing.length} 个资产缺图。补图后才能在镜头里绑定并生成提示词。`
    : unapproved.length
      ? `还有 ${unapproved.length} 个角色没有采用定妆图。点缩略图下的「采用」，每镜只引用采用的那一张。`
      : '资产图片齐了。确认后进入逐镜提示词阶段。';
  const canGen = Boolean(state.config?.drama?.imageGen) && editable(project) && !readOnly;
  const extra = [
    canGen && missingCharacters.length
      ? `<button class="btn ghost sm" type="button" data-action="gen-assets-characters">AI 生成角色定妆图（${missingCharacters.length}）</button>`
      : '',
    canGen && missing.length > missingCharacters.length
      ? `<button class="btn ghost sm" type="button" data-action="gen-assets-missing">AI 补齐 ${missing.length} 项缺图</button>`
      : '',
    canGen
      ? '<span class="muted tiny">生图 GPU 在右上角 GPU 状态里启停；第一次生图会自动启动</span>'
      : ''
  ].join('');
  showPanel('detail-assets', stageHeading('资产', hint, extra) + assetPlanBlock(project, { readOnly }));
}

function renderPromptsStage(project, readOnly) {
  const blank = project.shots.filter((shot) => !String(shot.promptFinal ?? '').trim());
  const hint = blank.length
    ? `还有 ${blank.length} 镜没有最终提示词：第 ${blank.map((shot) => shot.index).join('、')} 镜。`
    : '提示词已齐。展开逐镜检查，确认后进入外部生成。';
  const cards = project.shots.map((shot) => shotCard(project, shot, 'prompts', { readOnly })).join('');
  showPanel('detail-shots', stageHeading('最终提示词', hint) + cards);
}

function renderExternalStage(project, readOnly) {
  const checked = project.shots.filter((shot) => state.externalChecked.has(shot.id)).length;
  const total = project.shots.length;
  const hint = '逐条复制到外部工具生成视频。「已生成」只是本机进度记录，不影响平台阶段。';
  const extra = `
    <span class="muted tiny">已标记 ${checked}/${total}</span>
    <button class="btn ghost sm" type="button" data-action="export-prompts">导出 .md</button>
  `;
  const steps = `
    <div class="external-steps">
      <div class="external-step"><b>1 复制</b>逐镜复制最终提示词，连同参考图一起放进外部工具。</div>
      <div class="external-step"><b>2 生成</b>沿用同一画幅与时长，尽量保持角色一致。</div>
      <div class="external-step"><b>3 标记</b>生成完一镜就勾上「已生成」，便于核对。</div>
    </div>
  `;
  const cards = project.shots.map((shot) => shotCard(project, shot, 'external', { readOnly })).join('');
  showPanel('detail-shots', stageHeading('外部生成', hint, extra) + steps + cards);
}

function renderVideosStage(project, readOnly) {
  const done = project.shots.filter((shot) => shot.status === 'done').length;
  const total = project.shots.length;
  const hint = readOnly
    ? '回看已回传的视频。回到当前阶段才能替换或删除。'
    : '把 mp4 拖进对应卡片或点选择。平台会校验音轨、时长与画幅；全部到位后合成。';
  const extra = `<span class="muted tiny">已回传 ${done}/${total}</span>`;
  const cards = project.shots.map((shot) => shotCard(project, shot, 'videos', { readOnly })).join('');
  showPanel('detail-shots', stageHeading('回传视频', hint, extra) + cards);
}

function renderDoneStage(project) {
  if (project.status === 'assembling') {
    showPanel('detail-progress', progressBlock(project, '正在合成成片…'));
    return;
  }
  if (project.result) {
    showPanel('detail-final', finalBlock(project));
    return;
  }
  showPanel('detail-final', '<div class="empty"><b>还没有成片</b><span>回到视频阶段检查回传后再合成。</span></div>');
}

function renderAutoStage(project) {
  const total = project.shots.length;
  const done = project.progress?.completed ?? 0;
  const cards = project.shots.map((shot) => autoShotCard(project, shot)).join('')
    || '<div class="empty"><b>还没有镜头</b><span>模型没有拆出镜头，检查故事文本。</span></div>';
  showPanel('detail-shots', stageHeading('镜头', `${done}/${total} 镜完成 · 自动逐镜生成并拼接`, '') + cards);
  if (project.status === 'assembling') {
    showPanel('detail-progress', progressBlock(project, '正在合成成片…'));
  } else if (project.result) {
    showPanel('detail-final', finalBlock(project));
  }
}

function autoShotCard(project, shot) {
  const preview = shot.status === 'done' && shot.streamUrl
    ? `<div class="shot-body"><video controls preload="none" src="${escapeHtml(shot.streamUrl)}"></video></div>`
    : '';
  return `
    <div class="shot-card" data-shot-id="${escapeHtml(shot.id)}">
      <div class="shot-summary">
        <div class="shot-summary-main">
          <span class="shot-index">#${shot.index}</span>
          <span class="pill ${escapeHtml(shot.status)}">${escapeHtml(statusLabel(shot.status))}</span>
          <span class="shot-excerpt">${escapeHtml(shotExcerpt(shot))}</span>
          <span class="muted tiny">${shot.duration} 秒</span>
          ${shot.error ? '<span class="prompt-stale">有错误</span>' : ''}
        </div>
      </div>
      ${preview}
    </div>
  `;
}

function metaLine(project) {
  const bits = [];
  if (project.mode === 'manual') bits.push(`手动工作台 · ${stageLabel(project.stage)}`);
  else bits.push('自动生成');
  bits.push(`${project.progress.completed}/${project.progress.total} 镜`);
  bits.push(`总时长 ${project.totalDuration} 秒`);
  if (project.targetSeconds) bits.push(`目标 ${project.targetSeconds} 秒`);
  if (project.mode !== 'manual' && !['done', 'canceled'].includes(project.status) && project.estimate) {
    bits.push(`预计 ${project.estimate.gpuMinutes} 分钟 / $${project.estimate.usd.toFixed(2)}`);
  }
  if (project.startedAt && !project.finishedAt) bits.push(`开始于 ${fmtTime(project.startedAt)}`);
  if (project.finishedAt) bits.push(`结束于 ${fmtTime(project.finishedAt)}`);
  return bits.join(' · ');
}

function renderStepper(project) {
  const container = $('detail-stepper');
  if (project.mode !== 'manual') {
    container.innerHTML = '';
    return;
  }
  const actual = currentStageIndex(project);
  const view = viewingStage(project);
  const viewIndex = view ? stageIndex(view) : actual;
  const steps = MANUAL_STAGES.map((item, index) => {
    const classes = ['step'];
    if (index < actual) classes.push('done');
    if (index === actual) classes.push('current');
    if (index === viewIndex && index !== actual) classes.push('viewing');
    if (index > actual) classes.push('locked');
    const locked = index > actual;
    const current = index === actual ? ' aria-current="step"' : '';
    return `<button class="${classes.join(' ')}" type="button" data-action="view-stage" data-stage="${item.key}"${locked ? ' disabled' : ''}${current}>${escapeHtml(item.label)}</button>`;
  }).join('');
  container.innerHTML = `<div class="stagebar-track">${steps}</div>`;
}

function canReanalyze(project) {
  return Boolean(state.config?.drama?.llm)
    && project.status === 'draft'
    && actualStage(project) === 'storyboard';
}

function actionPlan(project) {
  const buttons = [];
  const extras = [];
  let reason = '';
  const busyAny = state.busy.size > 0;
  const off = (condition) => (condition || busyAny ? ' disabled' : '');
  const primary = (attrs, label, isOff = false) =>
    `<button class="btn primary" type="button" ${attrs}${off(isOff)}>${escapeHtml(label)}</button>`;
  const ghost = (attrs, label, extra = '', isOff = false) =>
    `<button class="btn ghost${extra}" type="button" ${attrs}${off(isOff)}>${escapeHtml(label)}</button>`;

  if (isViewing(project)) {
    return {
      buttons: ['<button class="btn primary" type="button" data-action="view-current">回到当前阶段</button>'],
      extras: [],
      reason: `正在回看「${stageLabel(viewingStage(project))}」，只读；修改请回到当前阶段。`
    };
  }

  const active = ACTIVE.has(project.status);
  const canEdit = editable(project);
  const stage = actualStage(project);

  if (project.mode === 'manual') {
    if (canEdit) {
      if (stage === 'storyboard') {
        if (!project.shots.length) reason = '还没有镜头：先新增镜头或重新拆镜';
        buttons.push(primary('data-action="stage" data-stage="assets"', '确认分镜 → 资产', !project.shots.length));
      } else if (stage === 'assets') {
        const missing = project.assetPlan?.missing ?? [];
        const unapproved = project.assetPlan?.unapproved ?? [];
        if (missing.length) {
          reason = `还有 ${missing.length} 个资产缺图：${missing.slice(0, 4).map((subject) => subject.name).join('、')}${missing.length > 4 ? '…' : ''}`;
        } else if (unapproved.length) {
          reason = `还有 ${unapproved.length} 个角色没有采用定妆图：${unapproved.slice(0, 4).map((subject) => subject.name).join('、')}${unapproved.length > 4 ? '…' : ''}。点图下的「采用」`;
        }
        buttons.push(primary(
          'data-action="stage" data-stage="prompts"',
          '确认资产 → 提示词',
          missing.length > 0 || unapproved.length > 0
        ));
        if (missing.length || unapproved.length) {
          buttons.push(ghost('data-action="stage" data-stage="prompts" data-force="1"', '跳过缺失 / 未采用'));
        }
      } else if (stage === 'prompts') {
        const blank = project.shots.filter((shot) => !String(shot.promptFinal ?? '').trim());
        if (blank.length) reason = `第 ${blank.map((shot) => shot.index).join('、')} 镜还没有最终提示词`;
        // 补图只能在资产阶段做，所以这里必须留一条回头路；提示词会按新资产
        // 重新编号并标「可能过期」，不会悄悄沿用旧编号。
        buttons.push(ghost('data-action="stage" data-stage="assets"', '← 返回补图'));
        buttons.push(primary('data-action="stage" data-stage="external"', '确认提示词 → 外部生成', blank.length > 0));
      } else if (stage === 'external') {
        buttons.push(ghost('data-action="stage" data-stage="prompts"', '← 返回修改提示词'));
        buttons.push(primary('data-action="stage" data-stage="videos"', '外部生成完成 → 回传视频'));
      } else if (stage === 'videos') {
        const pending = project.shots.filter((shot) => shot.status !== 'done').length;
        const noFfmpeg = !state.config?.drama?.ffmpeg;
        const maxSeconds = state.config?.drama?.maxProjectSeconds ?? 60;
        if (pending) reason = `还有 ${pending} 镜未回传视频`;
        else if (noFfmpeg) reason = '服务器未安装 ffmpeg，无法合成';
        else if ((project.uploadedDuration ?? 0) > maxSeconds) {
          reason = `实际片段合计 ${project.uploadedDuration.toFixed(1)} 秒，超过 ${maxSeconds} 秒上限，成片也会这么长`;
        }
        buttons.push(ghost('data-action="stage" data-stage="prompts"', '← 返回修改提示词'));
        buttons.push(primary('data-action="assemble"', '合成成片', pending > 0 || noFfmpeg));
      }
    } else if (project.status === 'assembling') {
      reason = 'ffmpeg 正在拼接，完成后可播放与下载';
      buttons.push('<button class="btn primary" type="button" disabled>合成中…</button>');
    } else if (project.result) {
      const noFfmpeg = !state.config?.drama?.ffmpeg;
      if (noFfmpeg) reason = '服务器未安装 ffmpeg，无法重新合成';
      buttons.push(`<a class="btn primary" href="${escapeHtml(project.result.downloadUrl)}">下载成片</a>`);
      buttons.push(ghost('data-action="reopen"', '重新编辑视频'));
      buttons.push(ghost('data-action="assemble"', '重新合成', '', noFfmpeg));
    }
  } else {
    const done = allDone(project);
    if (canEdit) {
      const noFfmpeg = !state.config?.drama?.ffmpeg;
      if (noFfmpeg) reason = '服务器未安装 ffmpeg，无法合成';
      const label = done ? '合成成片' : project.status === 'draft' ? '开始生成' : '继续生成';
      buttons.push(primary('data-action="start"', label, noFfmpeg));
    }
    if (active) buttons.push(ghost('data-action="cancel"', '取消生成', ' danger'));
    if (project.result) {
      buttons.push(`<a class="btn primary" href="${escapeHtml(project.result.downloadUrl)}">下载成片</a>`);
      buttons.push(ghost('data-action="assemble"', '重新合成'));
    }
  }

  if (!active) {
    extras.push(ghost('data-action="rename"', '改标题'));
    extras.push(ghost('data-action="delete"', '删除项目', ' danger'));
  }
  return { buttons, extras, reason };
}

function renderActionBar(project) {
  const plan = actionPlan(project);
  $('detail-actions-primary').innerHTML = plan.buttons.join('');
  $('detail-actions-extra').innerHTML = plan.extras.join('');
  $('detail-action-reason').textContent = plan.reason || '';
}

function syncDetailChrome(project) {
  const canEdit = editable(project) && !isViewing(project);
  const stage = viewedStage(project);
  const hasPrompts = project.shots.some((shot) => shot.promptFinal);
  // Secondary controls belong to the stage that uses them; keeping them all
  // visible made the sticky bar a wall of buttons on mobile.
  $('detail-save').classList.toggle('hidden', !(canEdit && state.dirty));
  $('detail-add-shot').classList.toggle('hidden', !(canEdit && stage === 'storyboard'));
  $('detail-generate-prompts').classList.toggle('hidden', !(canEdit && stage === 'prompts'));
  $('detail-copy-prompts').classList.toggle('hidden', !(hasPrompts && (stage === 'prompts' || stage === 'external')));
  $('detail-duration').textContent = durationLine(project);
  $('detail-duration').classList.toggle(
    'over',
    project.totalDuration > (state.config?.drama?.maxProjectSeconds ?? 60)
  );
  $('detail-save-hint').textContent = saveHint();
  $('detail-save').disabled = state.busy.has('save');
  $('detail-add-shot').disabled = state.busy.size > 0;
  $('detail-generate-prompts').disabled = state.busy.size > 0;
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

// ------------------------------------------------------------------ asset plan

function planViews(subject) {
  if (subject.kind === 'scene') {
    return subject.requiredViews?.length ? subject.requiredViews : subject.sheetViews;
  }
  if (subject.kind === 'character' && subject.sheet) return subject.sheetViews;
  return [];
}

function assetPlanBlock(project, { readOnly = false } = {}) {
  const plan = project.assetPlan;
  if (!plan?.subjects?.length) {
    return '<p class="muted tiny">还没有资产清单。重新拆镜后会自动生成。</p>';
  }
  const missing = plan.missing ?? [];
  const unapproved = plan.unapproved ?? [];
  const warning = [
    missing.length
      ? `<p class="plan-warning">还有 ${missing.length} 个资产没有图片：${missing
        .slice(0, 6).map((subject) => `${KIND_LABEL[subject.kind] ?? '资产'}「${subject.name}」`).join('、')}
        ${missing.length > 6 ? '…' : ''}。补图后本镜提示词才能引用它们。</p>`
      : '',
    unapproved.length
      ? `<p class="plan-warning">还有 ${unapproved.length} 个角色没有采用定妆图：${unapproved
        .slice(0, 6).map((subject) => `「${subject.name}」`).join('、')}
        ${unapproved.length > 6 ? '…' : ''}。每个用到的角色采用一张，镜头只引用这一张。</p>`
      : ''
  ].join('');

  const canGen = Boolean(state.config?.drama?.imageGen) && editable(project) && !readOnly;

  const rows = plan.subjects.map((subject) => {
    const kind = subject.kind ?? 'character';
    const task = imageTaskFor(subject.key);
    const taskRunning = Boolean(task) && ['queued', 'running'].includes(task.status);
    const views = planViews(subject);
    const viewText = views.length
      ? ` · ${views.map((view) => VIEW_LABEL[view] ?? view).join(' / ')}`
      : '';
    const requirement = kind === 'character'
      ? (subject.sheet ? '六视图角色板（一张图，2×3）' : '角色参考图')
      : kind === 'scene' ? '场景图（可按视角分张上传）' : '道具图';
    const approvalRequired = Boolean(subject.approvalRequired);
    const approvedId = subject.approvedImageId ?? '';
    const thumbs = subject.images.map((image) => {
      const approved = approvalRequired && approvedId === image.id;
      const adopt = approvalRequired && !readOnly
        ? `<button class="thumb-approve${approved ? ' is-approved' : ''}" type="button" data-approve-image="${escapeHtml(subject.key)}" data-image-id="${escapeHtml(image.id)}"${approved ? ' disabled' : ''}>${approved ? '✓ 已采用' : '采用'}</button>`
        : approved
          ? '<span class="thumb-approve is-approved">✓ 已采用</span>'
          : '';
      return `
      <span class="plan-thumb-item${approved ? ' approved' : ''}">
        <span class="thumb" title="${escapeHtml((image.view ? (VIEW_LABEL[image.view] ?? image.view) : '') || image.originalName || '')}">
          <img src="${escapeHtml(image.url)}" alt="${escapeHtml(subject.name)}" loading="lazy">
          ${approved ? '<span class="thumb-badge">已采用</span>' : ''}
        </span>
        ${image.view ? `<span class="plan-view">${escapeHtml(VIEW_LABEL[image.view] ?? image.view)}</span>` : ''}
        ${adopt}
      </span>
    `;
    }).join('');
    const upload = readOnly ? '' : `
      <label class="upload-btn small">＋ 图片
        <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden data-asset-upload="${escapeHtml(subject.key)}">
      </label>
    `;
    const pick = !readOnly && state.config?.r2
      ? `<button class="ghost small" type="button" data-asset-pick="${escapeHtml(subject.key)}">从我的资产选择</button>`
      : '';
    const viewPicker = !readOnly && kind === 'scene' && views.length
      ? `<select class="char-kind" data-asset-view="${escapeHtml(subject.key)}" aria-label="这张图的视角">
          <option value="">不标注视角</option>
          ${views.map((view) => `<option value="${escapeHtml(view)}">${escapeHtml(VIEW_LABEL[view] ?? view)}</option>`).join('')}
        </select>`
      : '';
    const libraryState = subject.inLibrary
      ? '<span class="muted tiny">已在资产库</span>'
      : '<span class="muted tiny">上传 / 选择后自动加入资产库</span>';
    const gen = canGen
      ? `<button class="ghost small" type="button" data-action="gen-asset" data-key="${escapeHtml(subject.key)}"${taskRunning ? ' disabled' : ''}>${subject.hasImage ? 'AI 重生' : 'AI 生图'}</button>`
      : '';
    const genState = taskRunning
      ? `<span class="muted tiny">${IMAGE_STATUS[task.status] ?? task.status}</span>`
      : task?.status === 'failed'
        ? `<span class="prompt-stale" title="${escapeHtml(task.error ?? '')}">生图失败</span>`
        : '';
    const prompt = subject.imagePrompt
      ? `<details class="plan-prompt">
          <summary>绘图提示词</summary>
          <pre>${escapeHtml(subject.imagePrompt)}</pre>
          <button class="ghost small" type="button" data-copy-image-prompt="${escapeHtml(subject.key)}">复制提示词</button>
        </details>`
      : '';
    return `
      <div class="plan-row${subject.missing ? ' missing' : ''}" data-plan-key="${escapeHtml(subject.key)}">
        <div class="plan-main">
          <span class="kind-badge ${escapeHtml(kind)}">${escapeHtml(KIND_LABEL[kind] ?? kind)}</span>
          <span class="plan-name">${escapeHtml(subject.name)}</span>
          <span class="plan-meta">${escapeHtml(requirement)}${escapeHtml(viewText)}</span>
          ${subject.usedInShots.length ? `<span class="plan-shots">用于第 ${subject.usedInShots.join('、')} 镜</span>` : '<span class="plan-shots">未使用</span>'}
          ${subject.missing ? '<span class="prompt-stale">缺图</span>' : ''}
          ${approvalRequired && subject.used && subject.hasImage && !subject.approved
            ? '<span class="prompt-stale">待采用</span>'
            : ''}
          ${subject.hasAudio ? `<span class="kind-badge" title="说话时附带该角色的声音参考（${subject.audioCount ?? 1} 条）">🎙 已配音</span>` : ''}
        </div>
        <div class="plan-thumbs">${thumbs || '<span class="muted tiny">还没有图片</span>'}</div>
        <div class="plan-actions">${upload}${viewPicker}${pick}${gen}${genState}${libraryState}</div>
        ${prompt}
      </div>
    `;
  }).join('');

  const activeTask = state.imageTasks.find((task) => task.projectId === project.id && task.status === 'running')
    ?? state.imageTasks.find((task) => task.projectId === project.id && task.status === 'queued');
  const pending = state.imageTasks.filter((task) => (
    task.projectId === project.id && ['queued', 'running'].includes(task.status)
  )).length;
  const taskStrip = activeTask
    ? `<p class="plan-tasks"><span class="spinner" aria-hidden="true"></span>生图队列 ${pending} 张，正在处理「${escapeHtml(activeTask.name)}」。完成后自动进资产库并刷新。</p>`
    : '';

  return `
    <div class="plan-head">
      <b>资产清单</b>
      <span class="muted tiny">${plan.summary.withImage}/${plan.summary.total} 项有图${plan.summary.missing ? ` · 缺 ${plan.summary.missing}` : ''}${unapproved.length ? ` · 待采用 ${unapproved.length}` : ''}</span>
    </div>
    ${taskStrip}
    ${warning}
    ${rows}
  `;
}

// ------------------------------------------------------------------ prompts

function promptBlock(project, shot, locked = false) {
  const canEdit = editable(project) && !locked;
  const ro = canEdit ? '' : ' disabled';
  const source = shot.promptSource === 'edited'
    ? '已手改'
    : shot.promptSource === 'director'
      ? '导演稿'
      : shot.promptSource === 'auto'
        ? '自动生成'
        : '还没生成';
  const stale = shot.promptStale ? '<span class="prompt-stale">分镜改过，提示词可能过期</span>' : '';
  return `
    <div class="prompt-final">
      <div class="prompt-final-head">
        <span class="muted tiny">最终提示词 · ${source}${locked ? ' · 已回传视频，删除视频后可改' : ''}</span>
        ${stale}
        <button class="ghost small" type="button" data-shot-prompt${canEdit ? '' : ' disabled'}>重新生成</button>
        <button class="ghost small" type="button" data-copy-shot>复制</button>
      </div>
      <textarea rows="8" spellcheck="false" data-field="promptFinal"${ro} placeholder="点「重新生成」或上面的「生成全部提示词」">${escapeHtml(shot.promptFinal ?? '')}</textarea>
      ${shot.referenceWarnings?.length ? `<p class="muted tiny">${escapeHtml(shot.referenceWarnings.join('；'))}</p>` : ''}
    </div>
  `;
}

async function copyText(text, message = '已复制') {
  if (!text) {
    flash('还没有可复制的内容，先生成或手写提示词');
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = document.createElement('textarea');
    area.className = 'copy-fallback';
    area.value = text;
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  flash(message);
  return true;
}

/**
 * Hand one shot to the single-shot workbench: prompt, params, reference images
 * and every speaker's own audio clip are prefilled there, then the user presses
 * generate. Nothing is started here.
 */
async function loadShotIntoWorkbench(shot) {
  if (!state.current) return;
  try {
    const data = await api(`/api/drama/projects/${state.current.id}/shots/${shot.id}/prefill`);
    window.dispatchEvent(new CustomEvent('h3:prefill', { detail: data }));
    flash(`已载入第 ${shot.index} 镜到单镜工作台：${data.images?.length ?? 0} 图 / ${data.audios?.length ?? 0} 音频，确认后手动点开始生成`);
  } catch (err) {
    showDetailError(err.message);
  }
}

function allPromptsText(project) {
  const parts = [`# ${project.title}`, ''];
  for (const shot of project.shots) {
    const look = [shot.framing, shot.angle, shot.movement].filter(Boolean).map((item) => ` · ${item}`).join('');
    parts.push(`## 镜头 ${shot.index} · ${shot.duration} 秒${look}`);
    parts.push(shot.promptFinal || '（还没有生成提示词）');
    parts.push('');
  }
  return parts.join('\n');
}

// ------------------------------------------------------------------ shot card

function shotExcerpt(shot) {
  const text = String(shot.promptFinal || shot.prompt || shot.dialogue || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '（空镜头）';
  return text.length > 64 ? `${text.slice(0, 64)}…` : text;
}

function shotReferenceChips(shot) {
  return (shot.references ?? []).map((ref) => {
    const image = ref.images?.[0];
    const pictures = ref.pictureStart === ref.pictureEnd
      ? `P${ref.pictureStart}`
      : `P${ref.pictureStart}-${ref.pictureEnd}`;
    return `<span class="ref-chip${image ? '' : ' no-image'}">
      ${image ? `<img src="${escapeHtml(image.url)}" alt="">` : ''}
      ${escapeHtml(ref.name)} · ${pictures}
    </span>`;
  }).join('') || '<span class="muted tiny">本镜还没有可用参考图</span>';
}

function shotSubjectChecks(project, shot, ro) {
  return (project.assetPlan?.subjects ?? []).map((subject) => {
    const key = subject.key;
    const checked = (shot.subjectKeys ?? []).includes(key)
      || (subject.kind === 'character' && shot.characterIds?.includes(subject.libraryId));
    // Without a library record the server cannot resolve this key, so keep it
    // disabled instead of saving a binding that silently disappears.
    const unbound = !subject.libraryId;
    return `
      <label class="check${unbound ? ' muted' : ''}"${unbound ? ' title="先在资产清单里补图，才能绑定到这一镜"' : ''}>
        <input type="checkbox" data-shot-subject="${escapeHtml(key)}" data-subject-id="${escapeHtml(subject.libraryId ?? '')}" ${checked ? 'checked' : ''}${ro}${unbound ? ' disabled' : ''}>
        ${escapeHtml(subject.name)}${unbound ? '（待补图）' : ''}
      </label>
    `;
  }).join('') || '<span class="muted tiny">还没有可绑定的资产</span>';
}

/** Characters bound to this shot: the only legal speakers for its lines. */
function shotSpeakerSubjects(project, shot) {
  return (project.assetPlan?.subjects ?? []).filter((subject) => (
    subject.kind === 'character'
    && subject.libraryId
    && (shot.characterIds ?? []).includes(subject.libraryId)
  ));
}

/**
 * Multi-line dialogue editor: up to four lines, each with its own speaker and
 * optional delivery hint. One H3 generation still plays them in order; each
 * line is voiced by its own speaker's reference clip, never someone else's.
 */
function shotDialogueEditor(project, shot, ro) {
  const lines = Array.isArray(shot.dialogueLines) ? shot.dialogueLines : [];
  const speakers = shotSpeakerSubjects(project, shot);
  const rows = lines.map((line, index) => {
    const speakerId = line.speakerId ?? '';
    const known = speakers.some((subject) => subject.libraryId === speakerId);
    const options = [
      `<option value=""${speakerId ? '' : ' selected'}>（未指定说话人）</option>`,
      ...speakers.map((subject) => (
        `<option value="${escapeHtml(subject.libraryId)}"${speakerId === subject.libraryId ? ' selected' : ''}>${escapeHtml(subject.name)}</option>`
      )),
      speakerId && !known
        ? `<option value="${escapeHtml(speakerId)}" selected>${escapeHtml(line.speakerName || '（说话人不在本镜）')}</option>`
        : ''
    ].join('');
    return `
      <div class="dialogue-row${speakerId && !known ? ' invalid' : ''}">
        <select data-dialogue-speaker="${index}" aria-label="第 ${index + 1} 句的说话人"${ro}>${options}</select>
        <input type="text" maxlength="60" value="${escapeHtml(line.text ?? '')}" placeholder="台词（≤60 字，中文原句）" data-dialogue-text="${index}"${ro}>
        <input type="text" maxlength="40" value="${escapeHtml(line.delivery ?? '')}" placeholder="表演提示（可选）" data-dialogue-delivery="${index}"${ro}>
        <button class="btn ghost sm danger" type="button" data-dialogue-remove="${index}"${ro || lines.length <= 1 ? ' disabled' : ''} title="删除这句">×</button>
      </div>
      ${speakerId && !known ? '<p class="dialogue-warning">说话人不在本镜：保存时这句会被丢弃，先在本镜资产里勾上该角色或改说话人。</p>' : ''}
    `;
  }).join('');
  const add = lines.length < 4
    ? `<button class="btn ghost sm" type="button" data-dialogue-add${ro}>＋ 加一句</button>`
    : '<span class="muted tiny">一镜最多 4 句</span>';
  return `
    <div class="dialogue-block">
      <div class="dialogue-head">
        <span>台词</span>
        <span class="muted tiny">${lines.length}/4 句 · 每句挂说话人自己的音色</span>
      </div>
      ${rows || '<p class="muted tiny">无台词</p>'}
      <div class="dialogue-actions">${add}</div>
    </div>
  `;
}

function shotVideoDropzone(project, shot, readOnly) {
  const result = shot.result;
  const busy = state.videoBusy === shot.id;
  const error = state.videoErrors.get(shot.id);
  const info = result
    ? `已回传 ${formatDuration(result.duration)} · ${result.width}×${result.height} · ${result.hasAudio ? '有音轨' : '无音轨'}${result.originalName ? ` · ${escapeHtml(result.originalName)}` : ''}`
    : 'mp4，必须带音轨；时长接近分镜，画幅与项目一致';
  const controls = readOnly ? '' : `
    <div class="row wrap">
      <label class="upload-btn">${result ? '换这段视频' : '＋ 选择视频'}
        <input type="file" accept="video/mp4,.mp4" hidden data-shot-video="${escapeHtml(shot.id)}"${busy ? ' disabled' : ''}>
      </label>
      ${result ? '<button class="btn ghost sm danger" type="button" data-shot-video-remove>删除视频</button>' : ''}
    </div>
  `;
  const preview = result && shot.streamUrl
    ? `<video controls preload="none" src="${escapeHtml(shot.streamUrl)}"></video>`
    : '';
  return `
    <div class="dropzone${result ? ' has-file' : ''}${busy ? ' is-busy' : ''}" data-drop-shot="${escapeHtml(shot.id)}">
      <div class="dropzone-main">
        <b>${busy ? '上传并校验中…' : result ? '已回传' : '拖入或选择这一镜的 mp4'}</b>
        <span class="muted tiny">${busy ? '校验音轨、时长与画幅' : info}</span>
        ${controls}
        ${error ? `<p class="error">${escapeHtml(error)}</p>` : ''}
      </div>
      ${preview}
    </div>
  `;
}

/** Select options for a controlled vocabulary, keeping any legacy free text. */
function enumOptions(values, current, emptyLabel) {
  const value = String(current ?? '').trim();
  const list = Array.isArray(values) ? values : [];
  const parts = [`<option value=""${value ? '' : ' selected'}>${emptyLabel}</option>`];
  for (const option of list) {
    parts.push(
      `<option value="${escapeHtml(option)}"${option === value ? ' selected' : ''}>${escapeHtml(option)}</option>`
    );
  }
  if (value && !list.includes(value)) {
    parts.push(`<option value="${escapeHtml(value)}" selected>${escapeHtml(value)}（非标准）</option>`);
  }
  return parts.join('');
}

function transitionOptions(current) {
  const value = String(current ?? '').trim();
  const parts = [`<option value=""${value ? '' : ' selected'}>（自动判断）</option>`];
  for (const key of ['cut', 'continuous']) {
    parts.push(`<option value="${key}"${value === key ? ' selected' : ''}>${TRANSITION_LABEL[key]}</option>`);
  }
  if (value && !TRANSITION_LABEL[value]) {
    parts.push(`<option value="${escapeHtml(value)}" selected>${escapeHtml(value)}（非标准）</option>`);
  }
  return parts.join('');
}

function shotBody(project, shot, stage, { stageEditable, locked, ro }) {
  if (stage === 'storyboard') {
    const dramaConfig = state.config?.drama ?? {};
    const maxShotSeconds = dramaConfig.maxShotSeconds ?? 12;
    const preview = shot.status === 'done' && shot.streamUrl
      ? `<video controls preload="none" src="${escapeHtml(shot.streamUrl)}"></video>`
      : '';
    return `
      ${shot.error ? `<p class="error">${escapeHtml(shot.error)}</p>` : ''}
      ${preview}
      <div class="shot-refs">${shotReferenceChips(shot)}</div>
      <label class="field">
        <span>画面描述</span>
        <textarea rows="3" data-field="prompt"${ro}>${escapeHtml(shot.prompt)}</textarea>
      </label>
      <div class="shot-grid">
        <label class="field"><span>时长（2–${maxShotSeconds} 秒）</span><input type="number" min="2" max="${maxShotSeconds}" step="1" value="${shot.duration}" data-field="duration"${ro}></label>
        <label class="field"><span>景别</span><select data-field="framing"${ro}>${enumOptions(dramaConfig.framings ?? FRAMINGS, shot.framing, '（未指定）')}</select></label>
        <label class="field"><span>机位</span><select data-field="angle"${ro}>${enumOptions(dramaConfig.angles ?? ANGLES, shot.angle, '（未指定）')}</select></label>
        <label class="field"><span>运镜</span><select data-field="movement"${ro}>${enumOptions(dramaConfig.movements ?? MOVEMENTS, shot.movement, '（未指定）')}</select></label>
        <label class="field"><span>接上一镜</span><select data-field="transition"${ro}>${transitionOptions(shot.transition)}</select></label>
        <label class="field"><span>表演情绪</span><input type="text" maxlength="40" value="${escapeHtml(shot.mood ?? '')}" data-field="mood"${ro}></label>
        <label class="field"><span>环境声</span><input type="text" maxlength="1000" value="${escapeHtml(shot.sound)}" data-field="sound"${ro}></label>
        <label class="field"><span>种子</span><input type="number" min="0" step="1" value="${shot.seed}" data-field="seed"${ro}></label>
      </div>
      <div class="shot-chars"><span class="muted tiny">本镜资产</span>${shotSubjectChecks(project, shot, ro)}</div>
      ${shotDialogueEditor(project, shot, ro)}
    `;
  }
  if (stage === 'prompts') {
    return promptBlock(project, shot, locked || !stageEditable);
  }
  if (stage === 'external') {
    return `
      <div class="prompt-final">
        <div class="prompt-final-head">
          <span class="muted tiny">最终提示词${shot.promptStale ? ' · 分镜改过，可能过期' : ''}</span>
          <button class="btn ghost sm" type="button" data-copy-shot>复制</button>
          <button class="btn ghost sm" type="button" data-load-single title="把提示词、参数、参考图和角色音频载入单镜工作台，不会自动开始生成">载入单镜工作台</button>
        </div>
        <textarea rows="6" readonly>${escapeHtml(shot.promptFinal ?? '')}</textarea>
      </div>
      <div class="shot-refs">${shotReferenceChips(shot)}</div>
    `;
  }
  if (stage === 'videos') return shotVideoDropzone(project, shot, !stageEditable || !editable(project));
  return '';
}

/** How a finished clip picked up the shot before it, plus the measured match. */
function anchorBadge(shot) {
  const anchor = shot?.result?.anchor;
  if (!anchor) return '';
  if (anchor.mode !== 'frame') return '<span class="muted tiny">承接上一镜视频</span>';
  const similarity = Number(anchor.similarity);
  if (!Number.isFinite(similarity)) return '<span class="muted tiny">末帧开画</span>';
  return `<span class="muted tiny">首帧对齐 ${Math.round(similarity * 100)}%</span>`;
}

function shotCard(project, shot, stage, { readOnly = false } = {}) {
  const stageEditable = editable(project) && !readOnly;
  const locked = shot.status === 'done';
  const ro = stageEditable && !locked ? '' : ' disabled';
  const expanded = stage === 'videos' ? true : state.expandedShots.has(shot.id);
  const showExpand = stage !== 'videos';

  const externalCheck = stage === 'external'
    ? `<label class="check"><input type="checkbox" data-external-check="${escapeHtml(shot.id)}" ${state.externalChecked.has(shot.id) ? 'checked' : ''}>已生成</label>`
    : '';
  const badges = [
    stage === 'prompts' && shot.promptStale ? '<span class="prompt-stale">可能过期</span>' : '',
    shot.error ? '<span class="prompt-stale">有错误</span>' : '',
    stage === 'videos' && shot.result
      ? `<span class="muted tiny">${formatDuration(shot.result.duration)} · ${shot.result.width}×${shot.result.height}</span>`
      : '',
    stage === 'videos' ? anchorBadge(shot) : ''
  ].join('');
  const tools = stage === 'storyboard' && stageEditable && !locked
    ? `<span class="shot-tools">
        <button class="btn ghost sm" type="button" data-shot-move="up" ${shot.index === 1 ? 'disabled' : ''}>↑</button>
        <button class="btn ghost sm" type="button" data-shot-move="down" ${shot.index === project.shots.length ? 'disabled' : ''}>↓</button>
        <button class="btn ghost sm danger" type="button" data-shot-delete>删除</button>
      </span>`
    : '';

  const body = expanded
    ? `<div class="shot-body">${shotBody(project, shot, stage, { stageEditable, locked, ro })}</div>`
    : '';

  return `
    <div class="shot-card" data-shot-id="${escapeHtml(shot.id)}">
      <div class="shot-summary">
        <div class="shot-summary-main">
          <span class="shot-index">#${shot.index}</span>
          <span class="pill ${escapeHtml(shot.status)}">${escapeHtml(statusLabel(shot.status))}</span>
          <span class="shot-excerpt">${escapeHtml(shotExcerpt(shot))}</span>
          <span class="muted tiny">${shot.duration} 秒${[shot.framing, shot.angle, shot.movement].filter(Boolean).map((item) => ` · ${escapeHtml(item)}`).join('')}</span>
          ${badges}
          ${externalCheck}
        </div>
        ${tools}
        ${showExpand
          ? `<button class="btn ghost sm shot-expand" type="button" data-action="toggle-shot" aria-expanded="${expanded}">${expanded ? '收起' : '展开'}</button>`
          : ''}
      </div>
      ${body}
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
  $('detail-save-hint').textContent = saveHint();
}

/** `dialogueLines` is canonical; keep the legacy fields in step for old clients. */
function syncDialogueDerived(shot) {
  const lines = Array.isArray(shot.dialogueLines) ? shot.dialogueLines : [];
  shot.dialogue = lines.map((line) => String(line.text ?? '')).filter(Boolean).join('\n');
  shot.speakerId = lines.find((line) => line.speakerId)?.speakerId ?? null;
}

function collectShots() {
  return state.current.shots.map((shot) => {
    syncDialogueDerived(shot);
    return {
      id: shot.id,
      prompt: shot.prompt,
      duration: Number(shot.duration),
      characterIds: [...shot.characterIds],
      subjectKeys: [...(shot.subjectKeys ?? [])],
      speakerId: shot.speakerId ?? null,
      framing: shot.framing ?? '',
      angle: shot.angle ?? '',
      movement: shot.movement ?? '',
      transition: shot.transition ?? '',
      mood: shot.mood ?? '',
      dialogue: shot.dialogue,
      dialogueLines: (shot.dialogueLines ?? []).map((line) => ({
        speakerId: line.speakerId ?? null,
        speakerName: line.speakerName ?? '',
        text: String(line.text ?? ''),
        delivery: String(line.delivery ?? '')
      })),
      sound: shot.sound,
      seed: Number(shot.seed),
      promptFinal: shot.promptFinal ?? ''
    };
  });
}

async function saveProject({ silent = false } = {}) {
  if (!state.current || !editable(state.current)) return true;
  if (state.busy.has('save')) return false;
  state.busy.add('save');
  showDetailError('');
  syncDetailChrome(state.current);
  try {
    const updated = await api(`/api/drama/projects/${state.current.id}`, {
      method: 'PATCH',
      body: { shots: collectShots() }
    });
    applyProject(updated);
    await reloadProjectsOnly();
    if (!silent) flash('已保存');
    return true;
  } catch (err) {
    showDetailError(err.message);
    return false;
  } finally {
    state.busy.delete('save');
    if (state.current && state.screen === 'project') {
      renderActionBar(state.current);
      syncDetailChrome(state.current);
    }
  }
}

async function generatePrompts(shotId = null) {
  if (!state.current) return;
  await withBusy('prompts', async () => {
    if (state.dirty && !(await saveProject({ silent: true }))) return;
    showDetailError('');
    try {
      const data = await api(`/api/drama/projects/${state.current.id}/prompts`, {
        method: 'POST',
        body: shotId ? { shotId } : {}
      });
      applyProject(data);
      const warnings = data.promptWarnings ?? [];
      toast(warnings.length ? `已生成，注意：${warnings.slice(0, 2).join('；')}` : '提示词已生成并保存');
      await reloadProjectsOnly();
    } catch (err) {
      showDetailError(err.message);
    }
  });
}

async function confirmStage(stage, force = false) {
  if (!state.current) return;
  await withBusy('stage', async () => {
    if (state.dirty && !(await saveProject({ silent: true }))) return;
    showDetailError('');
    try {
      const project = await api(`/api/drama/projects/${state.current.id}/confirm`, {
        method: 'POST',
        body: { stage, force }
      });
      applyProject(project);
      const message = stage === 'external'
        ? '提示词已确认，逐条复制到外部生成即可'
        : stage === 'videos' ? '可以逐镜回传视频了' : '';
      if (message) toast(message);
      await reloadProjectsOnly();
    } catch (err) {
      showDetailError(err.message);
    }
  });
}

async function startProject() {
  if (!state.config?.drama?.ffmpeg) return showDetailError('服务器未安装 ffmpeg，无法合成');
  await withBusy('start', async () => {
    if (state.dirty && !(await saveProject({ silent: true }))) return;
    const endpoint = state.current.status === 'draft' ? 'start' : 'resume';
    showDetailError('');
    try {
      const data = await api(`/api/drama/projects/${state.current.id}/${endpoint}`, { method: 'POST' });
      applyProject(data.project);
      await reloadProjectsOnly();
    } catch (err) {
      showDetailError(err.message);
    }
  });
}

async function cancelProject() {
  if (!confirm('取消这个项目？已完成的镜头会保留。')) return;
  await withBusy('cancel', async () => {
    try {
      const project = await api(`/api/drama/projects/${state.current.id}/cancel`, { method: 'POST' });
      applyProject(project);
      await reloadProjectsOnly();
    } catch (err) {
      showDetailError(err.message);
    }
  });
}

async function assembleProject() {
  if (!state.config?.drama?.ffmpeg) return showDetailError('服务器未安装 ffmpeg，无法合成');
  await withBusy('assemble', async () => {
    if (state.dirty && !(await saveProject({ silent: true }))) return;
    showDetailError('');
    try {
      await api(`/api/drama/projects/${state.current.id}/assemble`, { method: 'POST' });
      state.current.status = 'assembling';
      state.current.stage = 'assembling';
      state.detailSig = detailSig(state.current);
      state.panelSig = '';
      state.actualStage = 'done';
      renderDetail({ force: true });
      toast('已开始合成，完成后会显示成片');
      setTimeout(() => reloadDetail().catch(() => {}), 1500);
    } catch (err) {
      showDetailError(err.message);
    }
  });
}

async function reanalyzeProject() {
  if (!state.current || !canReanalyze(state.current)) return;
  if (!confirm('重新拆镜会覆盖当前所有镜头（包括已完成的镜头），确认继续？')) return;
  await withBusy('stage', async () => {
    showDetailError('');
    try {
      const project = await api(`/api/drama/projects/${state.current.id}/reanalyze`, { method: 'POST' });
      applyProject(project);
      await reloadProjectsOnly();
      toast('已重新拆镜');
    } catch (err) {
      showDetailError(err.message);
    }
  });
}

function exportPrompts(project) {
  const blob = new Blob([allPromptsText(project)], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${String(project.title || '分镜提示词').replace(/[\\/:*?"<>|]/g, '_')}.md`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast('已导出提示词');
}

async function uploadShotVideo(shotId, file) {
  if (!state.current || !file || !editable(state.current)) return;
  if (!/\.mp4$/i.test(file.name)) return showDetailError('只支持 mp4 视频');
  const maxMb = state.config?.maxUploadMb ?? 100;
  if (file.size > maxMb * 1024 * 1024) {
    return showDetailError(`视频超过 ${maxMb} MB`);
  }
  state.videoErrors.delete(shotId);

  await withBusy('upload', async () => {
    if (state.dirty && !(await saveProject({ silent: true }))) return;
    const projectId = state.current.id;
    state.videoBusy = shotId;
    showDetailError('');
    state.panelSig = '';
    renderStage(state.current, { force: true });
    renderActionBar(state.current);
    const body = new FormData();
    body.append('video', file);
    try {
      const project = await api(`/api/drama/projects/${projectId}/shots/${shotId}/video`, {
        method: 'POST',
        body
      });
      applyProject(project);
      await reloadProjectsOnly();
      const index = project.shots.find((shot) => shot.id === shotId)?.index ?? '';
      toast(`第 ${index} 镜视频已回传并校验通过`);
    } catch (err) {
      state.videoErrors.set(shotId, err.message);
      toast(err.message, { type: 'error' });
    } finally {
      state.videoBusy = null;
      if (state.current) {
        state.panelSig = '';
        renderStage(state.current, { force: true });
        renderActionBar(state.current);
      }
    }
  });
}

async function removeShotVideo(shotId) {
  if (!state.current || !editable(state.current)) return;
  if (!confirm('删除这段回传视频？镜头会回到未回传状态，可以重新上传。')) return;
  await withBusy('upload', async () => {
    try {
      const project = await api(`/api/drama/projects/${state.current.id}/shots/${shotId}/video`, {
        method: 'DELETE'
      });
      state.videoErrors.delete(shotId);
      applyProject(project);
      await reloadProjectsOnly();
      toast('已删除该镜视频');
    } catch (err) {
      showDetailError(err.message);
    }
  });
}

async function reopenProject() {
  if (!state.current || state.current.mode !== 'manual') return;
  if (!confirm('重新编辑视频？当前成片会被删除，已回传的镜头保留。')) return;
  await withBusy('reopen', async () => {
    try {
      const project = await api(`/api/drama/projects/${state.current.id}/reopen`, { method: 'POST' });
      applyProject(project);
      await reloadProjectsOnly();
      toast('已回到回传视频阶段');
    } catch (err) {
      showDetailError(err.message);
    }
  });
}

async function renameProject() {
  const title = prompt('新的标题', state.current.title);
  if (title === null) return;
  await withBusy('rename', async () => {
    try {
      const project = await api(`/api/drama/projects/${state.current.id}`, {
        method: 'PATCH',
        body: { title }
      });
      applyProject(project);
      await reloadProjectsOnly();
    } catch (err) {
      showDetailError(err.message);
    }
  });
}

async function deleteProject() {
  if (!confirm(`删除项目「${state.current.title}」？镜头和成片都会删除。`)) return;
  try {
    await api(`/api/drama/projects/${state.current.id}`, { method: 'DELETE' });
    closeWorkspace({ skipConfirm: true });
    toast('项目已删除');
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
  hint.textContent = '模型拆分镜并整理资产中…';
  try {
    const project = await api('/api/drama/projects', {
      method: 'POST',
      body: {
        story,
        characterIds: [...state.selected],
        mode: $('drama-mode').value,
        targetSeconds: Number($('drama-target').value) || 0,
        stylePreset: $('drama-style').value,
        styleExtra: $('drama-style-extra').value.trim(),
        params: {
          aspect_ratio: $('drama-aspect').value,
          megapixels: Number($('drama-megapixels').value),
          steps: Number($('drama-steps').value)
        }
      }
    });
    await reloadProjectsOnly();
    state.dirty = false;
    openWorkspace(project);
    if (project.warnings?.length) {
      toast(`已生成，注意：${project.warnings.slice(0, 3).join('；')}`);
    }
  } catch (err) {
    showError(err.message);
  } finally {
    button.disabled = !state.config?.drama?.llm;
    hint.textContent = state.config?.drama?.llm
      ? 'DeepSeek 拆镜约 10 秒，自动列出资产清单'
      : '先配置 DEEPSEEK_API_KEY';
  }
}

// ------------------------------------------------------------------ asset actions

function findPlanSubject(key) {
  return (state.current?.assetPlan?.subjects ?? []).find((subject) => subject.key === key) ?? null;
}

/** Create (or reuse) the library record backing a plan subject, then map it. */
async function ensureLibraryAsset(subject) {
  if (subject.libraryId) return { id: subject.libraryId };
  const list = (await api('/api/characters')).characters ?? [];
  let asset = list.find((item) => (
    (item.kind ?? 'character') === subject.kind
    && item.name.trim().toLowerCase() === subject.name.trim().toLowerCase()
  ));

  if (!asset) {
    asset = (await api('/api/characters', {
      method: 'POST',
      body: {
        name: subject.name,
        kind: subject.kind,
        description: subject.description ?? '',
        imagePrompt: subject.imagePrompt ?? '',
        sheetLayout: subject.kind === 'character' ? (subject.sheetLayout || '2x3') : '',
        sheetViews: subject.kind === 'character'
          ? subject.sheetViews
          : (subject.kind === 'scene' ? subject.requiredViews : [])
      }
    })).character;
  }

  const project = await api(`/api/drama/projects/${state.current.id}/asset-plan`, {
    method: 'PATCH',
    body: { subjectKey: subject.key, libraryId: asset.id }
  });
  state.current = project;
  state.detailSig = detailSig(project);
  await reloadCharacters();
  return asset;
}

async function uploadPlanImage(key, files, view = '') {
  if (!files.length) return;
  const subject = findPlanSubject(key);
  if (!subject) return;
  if (state.dirty && !(await saveProject({ silent: true }))) return;
  try {
    const asset = await ensureLibraryAsset(subject);
    const body = new FormData();
    for (const file of files) body.append('files', file);
    if (view) body.append('view', view);
    const res = await api(`/api/characters/${asset.id}/images`, { method: 'POST', body });
    await reloadCharacters();
    await adoptNewImage(subject, res);
    await reloadDetail();
    flash(`已添加 ${files.length} 张图到「${subject.name}」`);
  } catch (err) {
    showDetailError(err.message);
  }
}

/** Accept one still as the only image this subject contributes to shots. */
async function approvePlanImage(key, imageId) {
  if (!state.current || !imageId) return;
  if (state.dirty && !(await saveProject({ silent: true }))) return;
  try {
    const project = await api(`/api/drama/projects/${state.current.id}/asset-plan`, {
      method: 'PATCH',
      body: { subjectKey: key, approvedImageId: imageId }
    });
    const subject = (project.assetPlan?.subjects ?? []).find((item) => item.key === key);
    applyProject(project);
    flash(`已采用「${subject?.name ?? ''}」的这张定妆图`);
  } catch (err) {
    showDetailError(err.message);
  }
}

/**
 * A fresh upload from the asset stage is almost always the still the user just
 * judged; take it automatically. Failures leave the image pending instead of
 * failing the upload.
 */
async function adoptNewImage(subject, res) {
  if (subject?.kind !== 'character') return;
  const addedIds = Array.isArray(res?.addedIds) ? res.addedIds : [];
  const imageId = addedIds.at(-1);
  if (!imageId || !state.current) return;
  try {
    const project = await api(`/api/drama/projects/${state.current.id}/asset-plan`, {
      method: 'PATCH',
      body: { subjectKey: subject.key, approvedImageId: imageId }
    });
    state.current = project;
    state.detailSig = detailSig(project);
  } catch (err) {
    console.warn('[drama] 自动采用新图失败', err);
  }
}

function openAssetPicker(key) {
  if (!state.config?.r2) return showDetailError('没有配置 R2 资产库');
  const subject = findPlanSubject(key);
  if (!subject) return;
  state.pickOpen = true;
  state.pickKey = key;
  state.pickSelected = null;
  state.pickAssets = [];
  state.pickLoading = true;
  state.pickError = '';
  const views = subject.requiredViews ?? [];
  $('drama-pick-title').textContent = `为「${subject.name}」选择图片`;
  $('drama-pick-view-row').classList.toggle('hidden', !views.length);
  $('drama-pick-view').innerHTML = [
    '<option value="">不标注视角</option>',
    ...views.map((view) => `<option value="${escapeHtml(view)}">${escapeHtml(VIEW_LABEL[view] ?? view)}</option>`)
  ].join('');
  $('drama-pick-view').value = '';
  renderAssetPicker();
  openModal('drama-asset-dialog');
  loadPickAssets();
}

function closeAssetPicker() {
  state.pickOpen = false;
  state.pickLoading = false;
  closeModal('drama-asset-dialog');
}

async function loadPickAssets() {
  try {
    const data = await api('/api/assets?kind=image&limit=500');
    state.pickAssets = data.assets ?? [];
  } catch (err) {
    state.pickError = err.message;
  } finally {
    state.pickLoading = false;
    if (state.pickOpen) renderAssetPicker();
  }
}

function renderAssetPicker() {
  if (!state.pickOpen) return;
  const grid = $('drama-pick-grid');
  $('drama-pick-hint').textContent = state.pickError;
  $('drama-pick-count').textContent = state.pickSelected ? '已选 1 张' : '选择一张图片';
  if (state.pickLoading) {
    grid.innerHTML = '<p class="muted pick-empty">正在读取素材库…</p>';
    return;
  }
  if (!state.pickAssets.length) {
    grid.innerHTML = state.pickError
      ? ''
      : '<p class="muted pick-empty">素材库里还没有图片，可以先去「资产管理」上传。</p>';
    return;
  }
  grid.innerHTML = state.pickAssets.map((item) => `
    <div class="asset pick-asset${state.pickSelected === item.id ? ' selected' : ''}" data-drama-pick="${escapeHtml(item.id)}" title="${escapeHtml(item.name)}">
      <img src="${escapeHtml(item.url)}" alt="${escapeHtml(item.name)}" loading="lazy">
      ${item.folder ? `<span class="asset-folder">📁 ${escapeHtml(item.folder)}</span>` : ''}
      <span class="asset-name">${escapeHtml(item.name)}</span>
      <span class="pick-check">${state.pickSelected === item.id ? '✓' : ''}</span>
    </div>
  `).join('');
}

async function confirmAssetPick() {
  if (!state.pickSelected) {
    state.pickError = '先选一张图片';
    renderAssetPicker();
    return;
  }
  const subject = findPlanSubject(state.pickKey);
  if (!subject) return closeAssetPicker();
  if (state.dirty && !(await saveProject({ silent: true }))) return;
  try {
    const asset = await ensureLibraryAsset(subject);
    const res = await api(`/api/characters/${asset.id}/images`, {
      method: 'POST',
      body: { assetId: state.pickSelected, view: $('drama-pick-view').value }
    });
    closeAssetPicker();
    await reloadCharacters();
    await adoptNewImage(subject, res);
    await reloadDetail();
    flash(`已把所选图片加入「${subject.name}」`);
  } catch (err) {
    state.pickError = err.message;
    renderAssetPicker();
  }
}

// ------------------------------------------------------------------ events

function bind() {
  $('character-form').addEventListener('submit', onCharacterSubmit);
  $('char-cancel').addEventListener('click', resetCharacterForm);
  $('char-kind').addEventListener('change', syncCharKind);
  $('char-files').addEventListener('change', () => {
    const count = $('char-files').files.length;
    const max = state.config?.drama?.characterImagesMax ?? 6;
    $('char-file-hint').textContent = count
      ? `已选 ${count} 张${count > max ? '（超过上限）' : ''}`
      : imageHint();
  });
  $('char-audio-files').addEventListener('change', () => {
    const names = [...$('char-audio-files').files].map((file) => file.name);
    $('char-audio-hint').textContent = names.length
      ? `已选：${names.join('、')}（保存后生效${(state.characters.find((item) => item.id === state.charEditId)?.audios ?? []).length ? '，会替换旧音频' : ''}）`
      : audioHint();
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
    const audio = event.target.closest('[data-char-audio]');
    if (audio) return removeCharacterAudio(id, audio.dataset.charAudio);
  });

  $('characters').addEventListener('change', async (event) => {
    const imageInput = event.target.closest('[data-char-add]');
    const audioInput = event.target.closest('[data-char-audio-add]');
    if (!imageInput && !audioInput) return;
    const files = [...(imageInput ?? audioInput).files];
    (imageInput ?? audioInput).value = '';
    if (!files.length) return;
    try {
      if (imageInput) await uploadCharacterImages(imageInput.dataset.charAdd, files);
      else await uploadCharacterAudio(audioInput.dataset.charAudioAdd, files);
      if (state.currentId) await reloadDetailSaved();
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

  $('detail-style').addEventListener('change', () => saveStyle());
  $('detail-style-extra').addEventListener('change', () => saveStyle());
  $('detail-style-extra').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') saveStyle();
  });
  $('drama-style').addEventListener('change', () => renderStyleHint());

  $('drama-projects').addEventListener('click', (event) => {
    if (event.target.closest('[data-focus-story]')) {
      $('drama-story').focus();
      $('drama-story').scrollIntoView({ block: 'center', behavior: 'smooth' });
      return;
    }
    const button = event.target.closest('[data-project]');
    if (button) openProject(button.dataset.project);
  });

  $('detail-back').addEventListener('click', () => {
    if (!closeWorkspace()) return;
  });

  $('drama-detail').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-action]');
    if (!button || !state.current) return;
    const action = button.dataset.action;

    if (action === 'view-stage') {
      const index = stageIndex(button.dataset.stage);
      const actual = currentStageIndex(state.current);
      if (index > actual) return;
      state.viewStage = index === actual ? null : button.dataset.stage;
      state.expandedShots.clear();
      state.panelSig = '';
      renderDetail({ force: true });
      return;
    }
    if (action === 'view-current') {
      state.viewStage = null;
      state.expandedShots.clear();
      state.panelSig = '';
      renderDetail({ force: true });
      return;
    }
    if (action === 'toggle-shot') {
      const card = button.closest('[data-shot-id]');
      if (!card) return;
      const id = card.dataset.shotId;
      if (state.expandedShots.has(id)) state.expandedShots.delete(id);
      else state.expandedShots.add(id);
      state.panelSig = '';
      renderStage(state.current, { force: true });
      return;
    }
    if (action === 'export-prompts') return exportPrompts(state.current);
    if (action === 'reanalyze') return reanalyzeProject();
    if (action === 'gen-asset') return startAssetImages([button.dataset.key]);
    if (action === 'gen-assets-missing') return startAssetImages(null);
    if (action === 'gen-assets-characters') {
      const keys = (state.current?.assetPlan?.missing ?? [])
        .filter((subject) => subject.kind === 'character')
        .map((subject) => subject.key);
      return startAssetImages(keys);
    }
    if (action === 'stage') return confirmStage(button.dataset.stage, button.dataset.force === '1');
    if (action === 'gen-prompts') return generatePrompts();
    if (action === 'start') return startProject();
    if (action === 'cancel') return cancelProject();
    if (action === 'assemble') return assembleProject();
    if (action === 'reopen') return reopenProject();
    if (action === 'rename') return renameProject();
    if (action === 'delete') return deleteProject();
  });

  $('drama-detail').addEventListener('focusin', (event) => {
    if (!event.target.matches('input, textarea, select')) return;
    state.editing = true;
  });

  $('drama-detail').addEventListener('focusout', () => {
    queueMicrotask(() => {
      const active = document.activeElement;
      const stillEditing = active
        && $('drama-detail').contains(active)
        && active.matches('input, textarea, select');
      if (stillEditing) return;
      state.editing = false;
      if (!state.dirty && state.pendingDetail) {
        const project = state.pendingDetail;
        state.pendingDetail = null;
        applyDetail(project, { force: true });
      }
    });
  });

  $('detail-save').addEventListener('click', () => saveProject());
  $('detail-add-shot').addEventListener('click', addShot);
  $('detail-generate-prompts').addEventListener('click', () => generatePrompts());
  $('detail-copy-prompts').addEventListener('click', () => {
    if (!state.current) return;
    copyText(allPromptsText(state.current), '已复制全部提示词');
  });

  $('detail-shots').addEventListener('input', onShotInput);
  $('detail-shots').addEventListener('change', onShotInput);
  $('detail-shots').addEventListener('change', (event) => {
    const input = event.target.closest('[data-shot-video]');
    if (!input) return;
    const file = input.files?.[0] ?? null;
    input.value = '';
    if (!file) return;
    const card = input.closest('[data-shot-id]');
    if (card) uploadShotVideo(card.dataset.shotId, file);
  });

  $('detail-shots').addEventListener('change', (event) => {
    const box = event.target.closest('[data-external-check]');
    if (!box || !state.current) return;
    if (box.checked) state.externalChecked.add(box.dataset.externalCheck);
    else state.externalChecked.delete(box.dataset.externalCheck);
    state.panelSig = '';
    renderStage(state.current, { force: true });
    renderActionBar(state.current);
  });

  const dropZone = (event) => event.target.closest('[data-drop-shot]');
  $('detail-shots').addEventListener('dragover', (event) => {
    const zone = dropZone(event);
    if (!zone) return;
    event.preventDefault();
    zone.classList.add('over');
  });
  $('detail-shots').addEventListener('dragleave', (event) => {
    const zone = dropZone(event);
    if (zone) zone.classList.remove('over');
  });
  $('detail-shots').addEventListener('drop', (event) => {
    const zone = dropZone(event);
    if (!zone) return;
    event.preventDefault();
    zone.classList.remove('over');
    const file = event.dataTransfer?.files?.[0];
    if (file) uploadShotVideo(zone.dataset.dropShot, file);
  });

  $('detail-shots').addEventListener('click', async (event) => {
    if (!state.current) return;
    const card = event.target.closest('[data-shot-id]');
    if (!card) return;
    const id = card.dataset.shotId;
    const shot = state.current.shots.find((item) => item.id === id);
    if (!shot) return;

    if (event.target.closest('[data-copy-shot]')) {
      await copyText(shot.promptFinal, `已复制第 ${shot.index} 镜提示词`);
      return;
    }
    if (event.target.closest('[data-load-single]')) {
      await loadShotIntoWorkbench(shot);
      return;
    }
    if (!editable(state.current)) return;
    if (event.target.closest('[data-dialogue-add]')) {
      const lines = shot.dialogueLines ?? (shot.dialogueLines = []);
      if (lines.length >= 4) return;
      lines.push({ speakerId: null, speakerName: '', text: '', delivery: '' });
      state.dirty = true;
      renderShotsOnly();
      renderActionBar(state.current);
      return;
    }
    if (event.target.closest('[data-dialogue-remove]')) {
      const index = Number(event.target.closest('[data-dialogue-remove]').dataset.dialogueRemove);
      const lines = shot.dialogueLines ?? [];
      if (!Number.isInteger(index) || index < 0 || index >= lines.length) return;
      lines.splice(index, 1);
      syncDialogueDerived(shot);
      state.dirty = true;
      renderShotsOnly();
      renderActionBar(state.current);
      return;
    }
    if (event.target.closest('[data-shot-video-remove]')) {
      await removeShotVideo(id);
      return;
    }
    if (event.target.closest('[data-shot-prompt]')) {
      await generatePrompts(id);
      return;
    }

    const shots = state.current.shots;
    const index = shots.findIndex((item) => item.id === id);

    if (event.target.closest('[data-shot-delete]')) {
      if (shots[index].status === 'done') return showDetailError('已完成的镜头不能删除');
      if (shots.length <= 1) return showDetailError('至少保留一个镜头');
      shots.splice(index, 1);
      state.expandedShots.delete(id);
      renumber();
      state.dirty = true;
      renderShotsOnly();
      renderActionBar(state.current);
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
      renderActionBar(state.current);
    }
  });

  $('detail-assets').addEventListener('click', (event) => {
    if (!state.current) return;
    const approve = event.target.closest('[data-approve-image]');
    if (approve) return approvePlanImage(approve.dataset.approveImage, approve.dataset.imageId);
    const pick = event.target.closest('[data-asset-pick]');
    if (pick) return openAssetPicker(pick.dataset.assetPick);
    const copy = event.target.closest('[data-copy-image-prompt]');
    if (copy) {
      const subject = findPlanSubject(copy.dataset.copyImagePrompt);
      return copyText(subject?.imagePrompt ?? '', `已复制「${subject?.name ?? ''}」的绘图提示词`);
    }
  });

  $('detail-assets').addEventListener('change', (event) => {
    const input = event.target.closest('[data-asset-upload]');
    if (!input) return;
    const files = [...input.files];
    input.value = '';
    if (!files.length) return;
    const row = input.closest('.plan-row');
    const view = row?.querySelector('[data-asset-view]')?.value ?? '';
    uploadPlanImage(input.dataset.assetUpload, files, view);
  });

  $('drama-pick-close').addEventListener('click', closeAssetPicker);
  $('drama-pick-cancel').addEventListener('click', closeAssetPicker);
  $('drama-pick-confirm').addEventListener('click', confirmAssetPick);
  $('drama-asset-dialog').addEventListener('click', (event) => {
    if (event.target.id === 'drama-asset-dialog') closeAssetPicker();
  });
  $('drama-pick-grid').addEventListener('click', (event) => {
    const tile = event.target.closest('[data-drama-pick]');
    if (!tile) return;
    state.pickSelected = state.pickSelected === tile.dataset.dramaPick ? null : tile.dataset.dramaPick;
    state.pickError = '';
    renderAssetPicker();
  });
}

function onShotInput(event) {
  if (!state.current || !editable(state.current)) return;
  if (event.target.closest('[data-shot-video], [data-external-check]')) return;
  const card = event.target.closest('[data-shot-id]');
  if (!card) return;
  const shot = state.current.shots.find((item) => item.id === card.dataset.shotId);
  if (!shot) return;

  // Multi-line dialogue editor. Text/delivery edits update in place so the
  // caret survives; a speaker change re-renders to refresh validity hints.
  const { dialogueSpeaker, dialogueText, dialogueDelivery } = event.target.dataset;
  if (dialogueSpeaker !== undefined) {
    const line = (shot.dialogueLines ?? [])[Number(dialogueSpeaker)];
    if (!line) return;
    const id = event.target.value || null;
    line.speakerId = id;
    line.speakerName = shotSpeakerSubjects(state.current, shot)
      .find((subject) => subject.libraryId === id)?.name ?? '';
    syncDialogueDerived(shot);
    state.dirty = true;
    renderShotsOnly();
    renderActionBar(state.current);
    syncDetailChrome(state.current);
    return;
  }
  if (dialogueText !== undefined || dialogueDelivery !== undefined) {
    const index = Number(dialogueText !== undefined ? dialogueText : dialogueDelivery);
    const line = (shot.dialogueLines ?? [])[index];
    if (!line) return;
    if (dialogueText !== undefined) line.text = event.target.value;
    else line.delivery = event.target.value;
    syncDialogueDerived(shot);
    state.dirty = true;
    updateDurationLabel();
    renderActionBar(state.current);
    syncDetailChrome(state.current);
    return;
  }

  if (event.target.dataset.field) {
    const field = event.target.dataset.field;
    if (field === 'duration' || field === 'seed') {
      shot[field] = Number(event.target.value);
    } else if (field === 'speakerId') {
      shot.speakerId = event.target.value || null;
    } else {
      shot[field] = event.target.value;
    }
  } else if (event.target.dataset.shotSubject) {
    const key = event.target.dataset.shotSubject;
    const id = event.target.dataset.subjectId;
    const keys = new Set(shot.subjectKeys ?? []);
    if (event.target.checked) keys.add(key);
    else keys.delete(key);
    shot.subjectKeys = [...keys];

    if (id) {
      const ids = new Set(shot.characterIds ?? []);
      if (event.target.checked && key.startsWith('character:')) ids.add(id);
      if (!event.target.checked) ids.delete(id);
      shot.characterIds = [...ids];
      if (shot.speakerId && !ids.has(shot.speakerId)) shot.speakerId = null;
      syncDialogueDerived(shot);

      // Legal speakers changed: re-render so every dialogue row's dropdown and
      // its "说话人不在本镜" hint follow the new cast.
      if (key.startsWith('character:')) {
        state.dirty = true;
        renderShotsOnly();
        renderActionBar(state.current);
        syncDetailChrome(state.current);
        return;
      }
    }
  } else {
    return;
  }
  state.dirty = true;
  updateDurationLabel();
  // Stage gates read live shot data: a freshly typed prompt may unlock the
  // next-stage button before the next save.
  renderActionBar(state.current);
  syncDetailChrome(state.current);
}

function renumber() {
  state.current.shots.forEach((shot, index) => { shot.index = index + 1; });
}

function renderShotsOnly() {
  if (!state.current) return;
  state.panelSig = '';
  renderStage(state.current, { force: true });
  updateDurationLabel();
}

function addShot() {
  if (!state.current || !editable(state.current)) return;
  const max = state.config?.drama?.maxShots ?? 10;
  if (state.current.shots.length >= max) return showDetailError(`最多 ${max} 个镜头`);
  const inherit = state.current.shots.at(-1);
  const shot = {
    id: newId(),
    index: state.current.shots.length + 1,
    status: 'pending',
    prompt: '',
    dialogue: '',
    dialogueLines: [],
    sound: '',
    duration: 6,
    seed: Math.floor(Math.random() * 2 ** 48),
    framing: '',
    angle: '',
    movement: '',
    transition: '',
    mood: '',
    speakerId: null,
    characterIds: [...(inherit?.characterIds ?? [])],
    subjectKeys: [...(inherit?.subjectKeys ?? [])],
    promptFinal: '',
    promptSource: null,
    promptUpdatedAt: null,
    references: [],
    attempts: 0,
    error: null,
    result: null,
    streamUrl: null
  };
  state.current.shots.push(shot);
  state.expandedShots.add(shot.id);
  state.dirty = true;
  renderShotsOnly();
  renderActionBar(state.current);
}
