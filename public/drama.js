// Short-drama workbench: asset library, LLM storyboard + asset plan, per-shot
// prompt records, and explicit stage confirmations. Nothing auto-advances in
// manual mode; external generation happens outside the platform.
import { api, closeModal, escapeHtml, fmtTime, formatDuration, openModal, toast } from './lib.js';
import {
  BACKEND_STAGES,
  DISPLAY_STEPS,
  displayStepIndex,
  displayStepOf,
  gateState,
  groupProjects,
  groupSubjects,
  nextAction,
  plainError,
  plainPromptSource,
  plainShotState,
  plainStatus,
  progressSummary,
  stageForDisplayStep,
  canDeleteProject
} from './drama-flow.js';
import {
  DEFAULT_VARIANT_ID,
  DEFAULT_VARIANT_LABEL,
  activeVariantId,
  collectShotVariants,
  normalizeVariantLabel,
  planVariantRows,
  rowVariantId,
  shotVariantOptions,
  shotVariantValue,
  subjectInShot,
  variantDisplayLabel
} from './variant-ui.js';
import {
  categoryOptions,
  defaultReferenceImage,
  folderSummary,
  isActiveJob,
  jobRows,
  referenceChoices
} from './look-studio-ui.js';
import {
  ASSET_SIZE_KINDS,
  IMAGE_KIND_DEFAULT,
  SIZE_DEFAULT_VALUE,
  imageSizeOptions,
  imageSizeValue,
  parseImageSizeValue
} from './image-sizes.js';

const $ = (id) => document.getElementById(id);
const ACTIVE = new Set(['queued', 'running', 'assembling']);
const EDITABLE = new Set(['draft', 'paused', 'failed', 'canceled']);
// Same strings ComfyUI's ResolutionSelector accepts; anything else is rejected.
const DEFAULT_ASPECTS = [
  '16:9 (Widescreen)', '9:16 (Portrait Widescreen)', '1:1 (Square)', '4:3 (Standard)',
  '3:4 (Portrait Standard)', '3:2 (Photo)', '2:3 (Portrait Photo)', '21:9 (Ultrawide)'
];
// Fallbacks only: /api/config carries the real list so server and UI agree.
const DEFAULT_PACINGS = [
  { key: '舒缓', label: '舒缓', description: '镜头更长、留白更多，适合情绪和氛围。', minSeconds: 60, maxSeconds: 100 },
  { key: '标准', label: '标准', description: '叙事与节奏平衡。', minSeconds: 35, maxSeconds: 65 },
  { key: '紧凑', label: '紧凑', description: '镜头更短、信息更密，适合强情节。', minSeconds: 20, maxSeconds: 40 }
];
const DEFAULT_PACING = '标准';
const KIND_LABEL = { character: '角色', scene: '场景', prop: '道具' };
// Mirrors the server's SIX_VIEWS so a look created from the library form gets
// the same six-view sheet as one created with the default layout.
const SIX_VIEWS = [
  'head_front', 'head_three_quarter', 'head_back',
  'body_front', 'body_three_quarter', 'body_back'
];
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
  screen: 'list', // list | library | project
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
  // `${shotId}:${newDuration}:${promptDuration}` — a declined offer is not
  // repeated on every blur until one of the numbers changes.
  promptDurationAsked: new Set(),
  busy: new Set(),
  editing: false,
  pendingDetail: null,
  pickOpen: false,
  pickKey: null,
  pickVariantId: DEFAULT_VARIANT_ID,
  pickSelected: null,
  pickAssets: [],
  pickLoading: false,
  pickError: '',
  // Active look tab per asset-plan subject key (asset stage only).
  assetTab: {},
  // Qwen asset-image tasks for the open project (server-side queue mirror).
  imageTasks: [],
  imageSig: '',
  // Library folders: expanded ids survive every innerHTML re-render.
  openCharFolders: new Set(),
  // Look studio: one open panel at a time; form values live here so polling
  // and reloads never wipe what the user is typing.
  lookCategories: [],
  lookJobs: [],
  lookPollTimer: null,
  look: {
    characterId: '',
    categoryId: '',
    prompt: '',
    variantLabel: '',
    description: '',
    referenceImageId: '',
    size: SIZE_DEFAULT_VALUE,
    error: '',
    busy: ''
  }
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
    (character.images ?? []).map((image) => image.variantId ?? '').join(','),
    (character.variants ?? []).map((variant) => [
      variant.id,
      variant.label,
      variant.sheetLayout,
      variant.description?.length ?? 0,
      variant.imagePrompt?.length ?? 0
    ].join('~')).join(','),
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
  (project.assetPlan?.subjects ?? []).map((subject) => {
    const looks = (subject.variants ?? []).map((row) => [
      row.variantId,
      row.libraryVariantId ?? '',
      row.imageCount,
      row.approvedImageId ?? '',
      row.approved ? 1 : 0,
      row.used ? 1 : 0,
      row.missing ? 1 : 0,
      (row.imagePromptFinal ?? '').length
    ].join('~')).join('+');
    return `${subject.key}:${subject.libraryId}:${subject.imageCount}:${subject.audioCount ?? 0}:${(subject.audios ?? []).map((audio) => audio.id).join('+')}:${subject.approvedImageId ?? ''}:${subject.approved ? 1 : 0}:${subject.used ? 1 : 0}:${looks}`;
  }).join(','),
  project.shots.map((shot) => [
    shot.id,
    shot.status,
    shot.attempts,
    shot.promptUpdatedAt ?? 0,
    (shot.promptFinal ?? '').length,
    shot.error ?? '',
    JSON.stringify(shot.characterVariants ?? {}),
    (shot.dialogueLines ?? []).map((line) => `${line.speakerId ?? ''}>${line.text ?? ''}>${line.delivery ?? ''}`).join('~')
  ].join(':')).join(',')
].join('|');

function showError(message) {
  $('drama-error').textContent = plainError(message);
}

function showDetailError(message) {
  state.detailError = plainError(message);
  $('detail-error').textContent = state.detailError;
}

function showCharError(message) {
  $('char-error').textContent = plainError(message);
}

const externalKey = (projectId) => `h3-drama-external:${projectId}`;

function loadExternalChecked(projectId) {
  try {
    const raw = localStorage.getItem(externalKey(projectId));
    const list = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(list) ? list : []);
  } catch {
    return new Set();
  }
}

function persistExternalChecked() {
  if (!state.currentId) return;
  try {
    localStorage.setItem(externalKey(state.currentId), JSON.stringify([...state.externalChecked]));
  } catch {
    // Private mode: the checklist is a convenience, not project data.
  }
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
  if (stage === 'assembling') return BACKEND_STAGES.length - 1;
  const index = BACKEND_STAGES.indexOf(stage);
  return index === -1 ? 0 : index;
}

function stageLabel(stage) {
  if (stage === 'assembling') return '合成成片';
  const step = displayStepOf(stage);
  if (step.key === 'generate') return stage === 'external' ? '生成视频 · 平台 / AI 工具' : '生成视频 · 检查视频';
  return step.label;
}

function isAuto(project) {
  return project?.mode === 'auto';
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
  if (!state.visible) {
    // Leaving the drama tab hides the library without changing state.screen,
    // so stop the look-job poll instead of calling it every 1.5s unseen.
    stopLookPolling();
    return;
  }
  if (!state.config) {
    initDrama().catch(() => {});
    return;
  }
  refreshDrama().catch(() => {});
  // Pick the look poll back up where it was left; renderCharacters() there also
  // clears a "换装生成中" chip whose job finished while the tab was hidden.
  if (state.screen === 'library' && state.look.characterId) refreshLookPanel().catch(() => {});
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

function showScreen(screen) {
  state.screen = screen;
  $('drama-list-view').classList.toggle('hidden', screen !== 'list');
  $('drama-library-view').classList.toggle('hidden', screen !== 'library');
  $('drama-detail').classList.toggle('hidden', screen !== 'project');
  if (screen !== 'library') stopLookPolling();
  window.scrollTo(0, 0);
}

function openLibrary() {
  showScreen('library');
  renderCharacters();
  $('characters-back').focus();
  if (state.look.characterId) refreshLookPanel().catch(() => {});
}

function closeLibrary() {
  showScreen('list');
  renderProjects();
  $('drama-open-library').focus();
}

function openWorkspace(project) {
  state.screen = 'project';
  state.currentId = project.id;
  state.current = project;
  state.viewStage = null;
  state.actualStage = actualStage(project);
  state.expandedShots.clear();
  state.externalChecked = loadExternalChecked(project.id);
  state.promptDurationAsked.clear();
  state.videoErrors.clear();
  state.imageTasks = [];
  state.imageSig = '';
  state.detailError = '';
  state.pendingDetail = null;
  state.panelSig = '';
  state.detailSig = '';
  state.dirty = false;
  state.editing = false;
  showScreen('project');
  applyDetail(project, { force: true });
  renderProjects();
  $('detail-title').focus({ preventScroll: true });
}

function closeWorkspace({ skipConfirm = false } = {}) {
  if (!skipConfirm && state.dirty && !confirm('有未保存的修改，返回列表会丢失，继续？')) return false;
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
  state.promptDurationAsked.clear();
  state.videoErrors.clear();
  state.imageTasks = [];
  state.imageSig = '';
  showScreen('list');
  renderProjects();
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
  if (!drama.llm) hints.push('未配置 DeepSeek，暂时不能创建短剧');
  else if (!drama.ffmpeg) hints.push('服务器暂时不能合成视频，自动生成暂不可用');
  $('drama-config-hint').textContent = hints.join(' · ')
    || `单集最长 ${drama.maxProjectSeconds ?? 120} 秒 · AI 会按故事和节奏估算时长`;

  $('char-file-hint').textContent = imageHint();
  populateStyles();
  populateAssetSizeSelects();
  populatePacings();
  syncCreateMode();
}

function selectedMode() {
  return $('drama-mode-auto')?.checked ? 'auto' : 'manual';
}

function syncCreateMode() {
  const drama = state.config?.drama ?? {};
  const auto = $('drama-mode-auto');
  const manual = $('drama-mode-manual');
  if (!auto || !manual) return;
  const autoDisabled = !drama.llm || !drama.ffmpeg;
  auto.disabled = autoDisabled;
  auto.closest('.mode-card')?.classList.toggle('is-disabled', autoDisabled);
  manual.disabled = !drama.llm;
  manual.closest('.mode-card')?.classList.toggle('is-disabled', !drama.llm);
  if (autoDisabled && auto.checked) manual.checked = true;

  const mode = selectedMode();
  const create = $('drama-create');
  if (create) create.disabled = !drama.llm || state.busy.has('create');
  const hint = $('drama-create-hint');
  if (!hint) return;
  if (!drama.llm) {
    hint.textContent = '先配置 DEEPSEEK_API_KEY';
  } else if (mode === 'auto') {
    hint.textContent = drama.imageGen
      ? '拆完镜头脚本先停一下，确认后才开始生成'
      : '拆完镜头脚本先停一下；生图未启用，缺图的角色需要手动上传';
  } else {
    hint.textContent = 'DeepSeek 拆解约 10 秒，之后每一步都由你确认';
  }
}

function imageHint() {
  const max = state.config?.drama?.characterImagesMax ?? 6;
  return `每个素材 / 每个角色造型最多 ${max} 张；角色建议每个造型 1 张六视图板`;
}

// ------------------------------------------------------------------ style presets

function styleList() {
  const list = state.config?.drama?.styles;
  return Array.isArray(list) && list.length ? list : [{ id: '', label: '智能（由镜头脚本决定）' }];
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

// ------------------------------------------------------------------ asset image sizes

const SIZE_SELECT_IDS = {
  character: 'drama-size-character',
  scene: 'drama-size-scene',
  prop: 'drama-size-prop'
};

function sizeOptionsHtml(kind, value) {
  return imageSizeOptions({ kind, value, defaultText: '默认' })
    .map((option) => `<option value="${escapeHtml(option.value)}"${option.selected ? ' selected' : ''}>${escapeHtml(option.label)}</option>`)
    .join('');
}

/** Fill the create dialog's per-kind selects without dropping the user's pick. */
function populateAssetSizeSelects() {
  for (const kind of ASSET_SIZE_KINDS) {
    const select = $(SIZE_SELECT_IDS[kind]);
    if (!select) continue;
    select.innerHTML = sizeOptionsHtml(kind, select.value || SIZE_DEFAULT_VALUE);
  }
}

function readSizeSelect(kind) {
  return parseImageSizeValue($(SIZE_SELECT_IDS[kind])?.value);
}

function renderStyleHint() {
  const list = styleList();
  const create = $('drama-style');
  if (create) create.title = list.find((item) => item.id === create.value)?.hint ?? '';
  const hint = $('detail-style-hint');
  if (hint) hint.textContent = list.find((item) => item.id === $('detail-style').value)?.hint ?? '';
}

// ------------------------------------------------------------------ pacing presets

function pacingList() {
  const list = state.config?.drama?.pacings;
  return Array.isArray(list) && list.length ? list : DEFAULT_PACINGS;
}

function selectedPacing() {
  const checked = document.querySelector('input[name="drama-pacing"]:checked');
  return checked?.value || state.config?.drama?.defaultPacing || DEFAULT_PACING;
}

function populatePacings() {
  const root = $('drama-pacing-cards');
  if (!root) return;
  const current = root.querySelector('input:checked')?.value
    || state.config?.drama?.defaultPacing
    || DEFAULT_PACING;
  root.innerHTML = pacingList().map((item) => {
    const key = item.key ?? item.label;
    const range = item.minSeconds && item.maxSeconds
      ? (item.minSeconds === item.maxSeconds
        ? `约 ${item.minSeconds} 秒`
        : `约 ${item.minSeconds}–${item.maxSeconds} 秒`)
      : '';
    return `
      <label class="mode-card">
        <input type="radio" name="drama-pacing" value="${escapeHtml(key)}"${key === current ? ' checked' : ''}>
        <span class="mode-body">
          <strong>${escapeHtml(item.label ?? key)}</strong>
          <span class="muted tiny">${escapeHtml(item.description ?? '')}</span>
          ${range ? `<span class="muted tiny">${escapeHtml(range)}</span>` : ''}
        </span>
      </label>
    `;
  }).join('');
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
    toast('画面风格已更新；已生成的素材图需要重新生成才会换成新风格');
    await reloadProjectsOnly();
  } catch (err) {
    showDetailError(err.message);
  }
}

// Per-kind AI image size. Generation reads the project at run time, so a change
// affects queued-but-not-started images; finished images are never redrawn.
function assetSizeControls(project, readOnly = false) {
  const disabled = readOnly || !editable(project) ? ' disabled' : '';
  const rows = ASSET_SIZE_KINDS.map((kind) => {
    const def = IMAGE_KIND_DEFAULT[kind];
    const value = imageSizeValue(project.imageSizes?.[kind] ?? null, kind);
    return `
      <label class="field">
        <span>${escapeHtml(def.label)}比例</span>
        <select data-asset-size="${kind}"${disabled}>${sizeOptionsHtml(kind, value)}</select>
      </label>
    `;
  }).join('');
  return `<div class="param-grid">${rows}</div>
    <p class="muted tiny">只影响之后生成的素材图；已生成的图不会重画。</p>`;
}

async function saveAssetSize(kind, value) {
  const project = state.current;
  if (!project || !editable(project)) return;
  const imageSizes = {
    ...(project.imageSizes ?? {}),
    [kind]: parseImageSizeValue(value)
  };
  try {
    const updated = await api(`/api/drama/projects/${project.id}`, {
      method: 'PATCH',
      body: { imageSizes }
    });
    applyProject(updated);
    toast('素材图比例已更新；只影响之后生成的图');
    await reloadProjectsOnly();
  } catch (err) {
    showDetailError(err.message);
    renderStage(state.current, { force: true });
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
  const portrait = list.find((value) => value.startsWith('9:16'));
  select.value = portrait ?? list[0];
}

// ------------------------------------------------------------------ asset library

function setCharacters(list) {
  state.characters = list;
  for (const id of [...state.selected]) {
    if (!list.some((character) => character.id === id)) state.selected.delete(id);
  }
  const open = state.look.characterId
    ? list.find((character) => character.id === state.look.characterId)
    : null;
  if (state.look.characterId && !open) {
    stopLookPolling();
    state.look.characterId = '';
    state.lookJobs = [];
  } else if (open) {
    const stillThere = (open.images ?? []).some(
      (image) => image.id === state.look.referenceImageId
    );
    if (!stillThere) state.look.referenceImageId = defaultReferenceImage(open)?.id ?? '';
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
  const count = state.characters.length
    ? `${state.characters.length} / ${state.config?.drama?.assetLibraryMax ?? 200}`
    : '';
  for (const id of ['char-count', 'library-char-count']) {
    const node = $(id);
    if (node) node.textContent = count;
  }
  if (!state.characters.length) {
    container.innerHTML = '<p class="muted">还没有素材，先添加角色 / 场景 / 道具。</p>';
    return;
  }
  const max = state.config?.drama?.characterImagesMax ?? 6;
  const maxAudios = state.config?.drama?.characterAudiosMax ?? 1;
  container.innerHTML = state.characters.map((character) => {
    const kind = character.kind ?? 'character';
    const looks = kind === 'character' && Array.isArray(character.variants) && character.variants.length > 1
      ? character.variants
      : null;
    const thumb = (image) => `
      <span class="thumb" title="${escapeHtml((image.view ? (VIEW_LABEL[image.view] ?? image.view) : '') || image.originalName || '')}">
        <img src="${escapeHtml(image.url)}" alt="${escapeHtml(character.name)}" loading="lazy">
        <button class="thumb-remove" type="button" data-char-image="${escapeHtml(image.id)}" title="删除这张图">×</button>
      </span>
    `;
    const imageGrid = (list, variantId = '') => {
      const images = list.map(thumb).join('');
      const add = list.length < max
        ? `<label class="thumb thumb-add" title="添加图片">＋<input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden data-char-add="${escapeHtml(character.id)}"${variantId ? ` data-variant-id="${escapeHtml(variantId)}"` : ''}></label>`
        : '';
      return `<div class="character-images">${images}${add}</div>`;
    };
    const lookSection = (look) => {
      const list = (character.images ?? [])
        .filter((image) => (image.variantId ?? DEFAULT_VARIANT_ID) === look.id);
      return `
        <div class="variant-row" data-variant-id="${escapeHtml(look.id)}">
          <div class="variant-row-head">
            <b>${escapeHtml(variantDisplayLabel(look.label))}</b>
            ${look.sheetLayout === '2x3' ? '<span class="kind-badge">六视图板</span>' : ''}
            <span class="muted tiny">${list.length} / ${max} 张</span>
          </div>
          <p class="tiny muted">${escapeHtml(look.description || '没有描述')}</p>
          ${look.imagePrompt ? `<details class="plan-prompt"><summary>生图提示词</summary><p class="tiny muted">${escapeHtml(look.imagePrompt)}</p></details>` : ''}
          ${imageGrid(list, look.id)}
        </div>
      `;
    };
    const knownIds = new Set((looks ?? []).map((look) => look.id));
    const leftovers = looks
      ? (character.images ?? []).filter((image) => !knownIds.has(image.variantId ?? DEFAULT_VARIANT_ID))
      : [];
    const body = looks
      ? `<div class="variant-section">${looks.map(lookSection).join('')}
          ${leftovers.length ? `
            <div class="variant-row">
              <div class="variant-row-head"><b>未归属造型</b><span class="muted tiny">${leftovers.length} 张</span></div>
              <p class="tiny muted">这些图的造型已不存在，可以删除或重新归到上面的造型。</p>
              ${imageGrid(leftovers)}
            </div>` : ''}
        </div>`
      : `<p class="tiny muted">${escapeHtml(character.description || '没有描述')}</p>
         ${kind === 'character' && character.sheetLayout === '2x3' ? '<p class="tiny muted">头正 / 头侧 / 头背 / 全身正 / 全身侧 / 全身背</p>' : ''}
         ${imageGrid(character.images ?? [])}`;
    const sheet = !looks && kind === 'character' && character.sheetLayout === '2x3'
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
    const folder = character.folder || character.id;
    const open = state.openCharFolders.has(character.id);
    const lookBusy = state.look.characterId === character.id
      && state.lookJobs.some((job) => isActiveJob(job));
    return `
      <details class="char-folder" data-char-id="${escapeHtml(character.id)}"${open ? ' open' : ''}>
        <summary class="char-folder-head">
          <span class="folder-caret" aria-hidden="true"></span>
          <b>${escapeHtml(character.name)}</b>
          <span class="kind-badge ${escapeHtml(kind)}">${escapeHtml(KIND_LABEL[kind] ?? kind)}</span>
          ${sheet}
          <span class="muted tiny">${escapeHtml(folderSummary(character))}</span>
          ${kind === 'character' ? `<span class="status-chip busy${lookBusy ? '' : ' hidden'}" data-look-busy>换装生成中</span>` : ''}
          <code class="folder-name" title="磁盘目录">${escapeHtml(folder)}</code>
        </summary>
        <div class="char-folder-body">
          ${kind === 'character' && character.voice ? `<p class="tiny muted">声音：${escapeHtml(character.voice)}</p>` : ''}
          ${body}
          ${audioBlock}
          ${kind === 'character' ? lookStudioHtml(character) : ''}
          <div class="job-actions">
            <button class="ghost small" type="button" data-char-edit="${escapeHtml(character.id)}">改资料</button>
            <button class="ghost small" type="button" data-char-delete="${escapeHtml(character.id)}">删除</button>
          </div>
        </div>
      </details>
    `;
  }).join('');
}

// ------------------------------------------------------------ look studio

function lookStudioHtml(character) {
  const id = character.id;
  if (state.look.characterId !== id) {
    const enabled = Boolean(
      state.config?.drama?.lookStudio?.enabled ?? state.config?.drama?.imageEdit
    );
    return `
      <div class="look-studio-launch">
        <button class="btn ghost sm" type="button" data-look-open="${escapeHtml(id)}"${enabled ? '' : ' disabled'}>✨ 换装生成</button>
        ${enabled ? '' : '<span class="muted tiny">服务端未配置参考图生图</span>'}
      </div>
    `;
  }

  const look = state.look;
  const editEnabled = Boolean(
    state.config?.drama?.lookStudio?.enabled ?? state.config?.drama?.imageEdit
  );
  const llmEnabled = Boolean(state.config?.drama?.llm);
  const categories = categoryOptions(state.lookCategories);
  // A custom category can vanish (deleted in another tab, or a stale saved
  // state). Fall back to the first option so the select and the POST body
  // never disagree about which category is selected.
  const known = categories.some((option) => option.value === look.categoryId);
  const selectedId = known ? look.categoryId : (categories[0]?.value ?? '');
  if (selectedId !== look.categoryId) look.categoryId = selectedId;
  const selectedCategory = state.lookCategories.find((item) => item.id === selectedId);
  const choices = referenceChoices(character, VIEW_LABEL);
  // Same rule for the reference still: if the selected image disappeared (or
  // was never chosen), fall back to the best default instead of posting a
  // stale id the server will reject.
  const chosenReference = choices.some((choice) => choice.id === look.referenceImageId)
    ? look.referenceImageId
    : (choices.find((choice) => choice.selected)?.id ?? '');
  if (chosenReference !== look.referenceImageId) look.referenceImageId = chosenReference;
  const referenceId = chosenReference;
  const busy = Boolean(look.busy);
  const activeJob = state.lookJobs.some((job) => isActiveJob(job));
  const canGenerate = editEnabled && choices.length && selectedId && look.prompt.trim() && !busy && !activeJob;
  const options = categories.length
    ? categories.map((option) => `
        <option value="${escapeHtml(option.value)}"${option.value === selectedId ? ' selected' : ''}>${escapeHtml(option.label)}</option>
      `).join('')
    : '<option value="">（分类加载中）</option>';
  const lookSize = parseImageSizeValue(look.size) ?? IMAGE_KIND_DEFAULT.character;
  const sizeOptions = imageSizeOptions({ kind: 'character', value: look.size })
    .map((option) => `<option value="${escapeHtml(option.value)}"${option.selected ? ' selected' : ''}>${escapeHtml(option.label)}</option>`)
    .join('');

  return `
    <div class="look-studio" data-look-for="${escapeHtml(id)}">
      <div class="look-studio-head">
        <b>✨ 换装生成</b>
        <button class="ghost small" type="button" data-look-close>收起</button>
      </div>
      <div class="look-category-row">
        <select data-look-category aria-label="换装分类">${options}</select>
        <button class="ghost small" type="button" data-look-category-add>＋ 新建分类</button>
        ${selectedCategory?.custom ? '<button class="ghost small danger" type="button" data-look-category-del>删除分类</button>' : ''}
        ${llmEnabled
          ? `<button class="btn ghost sm" type="button" data-look-random${busy ? ' disabled' : ''}>${look.busy === 'prompt' ? '创作中…' : '🎲 随机提示词'}</button>`
          : '<span class="muted tiny">LLM 未配置，可手写提示词</span>'}
      </div>
      <label class="look-field">造型标签
        <input type="text" maxlength="40" data-look-label value="${escapeHtml(look.variantLabel)}" placeholder="如 月下仙子">
      </label>
      <label class="look-field">造型描述
        <textarea rows="2" maxlength="600" data-look-desc placeholder="这套造型的整体感觉">${escapeHtml(look.description)}</textarea>
      </label>
      <label class="look-field">生成提示词
        <textarea rows="3" maxlength="1000" data-look-prompt placeholder="服装、发型、妆容、配饰、颜色……">${escapeHtml(look.prompt)}</textarea>
      </label>
      <label class="look-field">输出尺寸
        <select data-look-size>${sizeOptions}</select>
      </label>
      <p class="muted tiny">非 2:3 尺寸可能裁切六视图排版。</p>
      <div class="look-refs">
        <span class="muted tiny">参考图（优先角色板）</span>
        ${choices.length
          ? `<div class="look-ref-list">${choices.map((choice) => `
              <label class="look-ref${choice.id === referenceId ? ' active' : ''}">
                <input type="radio" name="look-ref-${escapeHtml(id)}" value="${escapeHtml(choice.id)}" data-look-ref${choice.id === referenceId ? ' checked' : ''}>
                <img src="${escapeHtml(choice.url)}" alt="${escapeHtml(choice.label)}" loading="lazy">
                <span class="tiny">${escapeHtml(choice.label)}</span>
              </label>
            `).join('')}</div>`
          : '<p class="tiny muted">这个角色还没有图片，请先上传一张定妆图。</p>'}
      </div>
      <div class="look-actions">
        <button class="btn sm" type="button" data-look-generate${canGenerate ? '' : ' disabled'}>${look.busy === 'generate' ? '提交中…' : '生成预览'}</button>
        <span class="muted tiny">六视图角色板 · ${lookSize.width}×${lookSize.height} · 确认后再保存</span>
      </div>
      <p class="error" data-look-error>${escapeHtml(look.error)}</p>
      <div class="look-job-list" data-look-jobs>${lookJobsHtml()}</div>
    </div>
  `;
}

function lookJobsHtml() {
  const rows = jobRows(state.lookJobs, 5);
  if (!rows.length) {
    return '<p class="muted tiny">还没有生成任务。先随机/手写提示词，再点「生成预览」。</p>';
  }
  return rows.map((row) => {
    const text = escapeHtml(row.text);
    if (row.canSave) {
      return `
        <div class="look-job done">
          <div class="look-job-head">
            <span class="status-chip">${text}</span>
            <button class="ghost small" type="button" data-look-discard="${escapeHtml(row.id)}">丢弃</button>
          </div>
          <a class="look-preview" href="${escapeHtml(row.previewUrl)}" target="_blank" rel="noopener">
            <img src="${escapeHtml(row.previewUrl)}" alt="换装预览" loading="lazy">
          </a>
          <div class="job-actions">
            <button class="btn sm" type="button" data-look-save="${escapeHtml(row.id)}">保存到角色文件夹</button>
            <button class="ghost small" type="button" data-look-regen="${escapeHtml(row.id)}">重新生成</button>
          </div>
        </div>
      `;
    }
    if (row.active) {
      return `
        <div class="look-job ${escapeHtml(row.status)}">
          <div class="look-job-head">
            <span class="status-chip busy">${text}</span>
            <button class="ghost small" type="button" data-look-discard="${escapeHtml(row.id)}">取消</button>
          </div>
        </div>
      `;
    }
    return `
      <div class="look-job ${escapeHtml(row.status)}">
        <span class="muted tiny">${text}</span>
        ${row.status === 'saved' ? '' : `<button class="ghost small" type="button" data-look-discard="${escapeHtml(row.id)}">清除</button>`}
      </div>
    `;
  }).join('');
}

function lookPanelNode(id = state.look.characterId) {
  return id
    ? document.querySelector(`.look-studio[data-look-for="${id}"]`)
    : null;
}

/** Update only the job list so polling never steals focus from the editor. */
function refreshLookJobs(id = state.look.characterId) {
  const panel = lookPanelNode(id);
  if (!panel) return;
  const area = panel.querySelector('[data-look-jobs]');
  if (area) area.innerHTML = lookJobsHtml();
  // The folder header stays visible while the panel is collapsed, so its
  // "generating" chip has to follow the poll too instead of waiting for a
  // full render that may never come once the queue goes idle.
  const busyChip = panel.closest('.char-folder')?.querySelector('[data-look-busy]');
  if (busyChip) {
    busyChip.classList.toggle('hidden', !state.lookJobs.some((job) => isActiveJob(job)));
  }
  updateLookGenerateButton(panel);
}

/**
 * Recompute just the submit button. Typing a prompt must re-enable it without
 * re-rendering the folder (which would drop the caret), and polling must keep
 * it in sync without waiting for a full render that may never come.
 */
function updateLookGenerateButton(panel) {
  const generate = panel?.querySelector('[data-look-generate]');
  if (!generate) return;
  const id = state.look.characterId;
  const character = state.characters.find((item) => item.id === id);
  const choices = referenceChoices(character ?? {}, VIEW_LABEL);
  const editEnabled = Boolean(
    state.config?.drama?.lookStudio?.enabled ?? state.config?.drama?.imageEdit
  );
  generate.disabled = !editEnabled
    || !choices.length
    || !state.look.categoryId
    || !state.look.prompt.trim()
    || Boolean(state.look.busy)
    || state.lookJobs.some((job) => isActiveJob(job));
}

async function ensureLookCategories() {
  if (state.lookCategories.length) return state.lookCategories;
  const data = await api('/api/look-categories');
  state.lookCategories = Array.isArray(data.categories) ? data.categories : [];
  return state.lookCategories;
}

async function reloadLookJobs(id) {
  const data = await api(`/api/characters/${id}/look-jobs`);
  if (state.look.characterId !== id) return;
  state.lookJobs = Array.isArray(data.jobs) ? data.jobs : [];
}

async function openLookStudio(id) {
  const character = state.characters.find((item) => item.id === id);
  if (!character) return;
  const switching = state.look.characterId !== id;
  state.look.characterId = id;
  state.openCharFolders.add(id);
  if (switching) {
    Object.assign(state.look, {
      categoryId: '',
      prompt: '',
      variantLabel: '',
      description: '',
      referenceImageId: '',
      size: SIZE_DEFAULT_VALUE,
      error: '',
      busy: ''
    });
    state.lookJobs = [];
  }
  renderCharacters();
  try {
    await ensureLookCategories();
    if (state.look.characterId !== id) return;
    if (!state.look.categoryId) state.look.categoryId = state.lookCategories[0]?.id ?? '';
    if (!state.look.referenceImageId) {
      state.look.referenceImageId = defaultReferenceImage(character)?.id ?? '';
    }
    await reloadLookJobs(id);
  } catch (err) {
    state.look.error = err.message;
  }
  if (state.look.characterId !== id) return;
  renderCharacters();
  scheduleLookPoll();
}

async function refreshLookPanel() {
  const id = state.look.characterId;
  if (!id) return;
  try {
    await reloadLookJobs(id);
  } catch (err) {
    state.look.error = err.message;
  }
  if (state.look.characterId !== id) return;
  renderCharacters();
  scheduleLookPoll();
}

function closeLookStudio() {
  stopLookPolling();
  state.look.characterId = '';
  state.look.error = '';
  renderCharacters();
}

function stopLookPolling() {
  if (state.lookPollTimer) {
    clearTimeout(state.lookPollTimer);
    state.lookPollTimer = null;
  }
}

function scheduleLookPoll() {
  stopLookPolling();
  if (!state.look.characterId || state.screen !== 'library') return;
  if (!state.lookJobs.some((job) => isActiveJob(job))) return;
  state.lookPollTimer = setTimeout(pollLookJobs, 1500);
}

async function pollLookJobs() {
  state.lookPollTimer = null;
  const id = state.look.characterId;
  if (!id || state.screen !== 'library') return;
  try {
    await reloadLookJobs(id);
    refreshLookJobs(id);
  } catch {
    /* keep the previous list; the next tick retries */
  }
  if (state.look.characterId === id) scheduleLookPoll();
}

async function randomLookPrompt() {
  const look = state.look;
  const id = look.characterId;
  if (!id || !look.categoryId || look.busy) return;
  look.busy = 'prompt';
  look.error = '';
  renderCharacters();
  try {
    const data = await api(`/api/characters/${id}/look-prompt`, {
      method: 'POST',
      body: { categoryId: look.categoryId }
    });
    // The LLM call can take seconds; never paste another character's prompt
    // into the panel the user has switched to in the meantime.
    if (state.look.characterId !== id) return;
    look.variantLabel = data.variantLabel ?? '';
    look.description = data.description ?? '';
    look.prompt = data.prompt ?? '';
  } catch (err) {
    if (state.look.characterId === id) look.error = err.message;
  } finally {
    // Clear our own flag even if the panel was closed meanwhile, but leave a
    // different character's in-flight request alone.
    if (state.look.characterId === id || !state.look.characterId) {
      look.busy = '';
      if (state.look.characterId === id) renderCharacters();
    }
  }
}

async function generateLook() {
  const look = state.look;
  const id = look.characterId;
  if (!id || look.busy) return;
  if (!look.prompt.trim()) {
    look.error = '先生成或填写提示词';
    renderCharacters();
    return;
  }
  look.busy = 'generate';
  look.error = '';
  renderCharacters();
  const lookSize = parseImageSizeValue(look.size) ?? IMAGE_KIND_DEFAULT.character;
  try {
    const data = await api(`/api/characters/${id}/look-jobs`, {
      method: 'POST',
      body: {
        categoryId: look.categoryId,
        prompt: look.prompt,
        variantLabel: look.variantLabel,
        description: look.description,
        referenceImageId: look.referenceImageId,
        width: lookSize.width,
        height: lookSize.height
      }
    });
    if (state.look.characterId === id) {
      state.lookJobs = [
        data.job,
        ...state.lookJobs.filter((job) => job.id !== data.job.id)
      ];
    }
  } catch (err) {
    if (state.look.characterId === id) look.error = err.message;
  } finally {
    if (state.look.characterId === id || !state.look.characterId) {
      look.busy = '';
      if (state.look.characterId === id) {
        renderCharacters();
        scheduleLookPoll();
      }
    }
  }
}

/**
 * Re-run one preview with that job's own inputs. The editor may have moved on,
 * and jobs live in server memory, so after a reload the fields are empty; the
 * row button must restore the saved prompt/category/reference instead of
 * submitting whatever is typed now (or failing on an empty prompt).
 */
async function regenerateLook(jobId) {
  const id = state.look.characterId;
  if (!id || state.look.busy) return;
  const job = state.lookJobs.find((item) => item.id === jobId);
  if (job) {
    const look = state.look;
    const categories = categoryOptions(state.lookCategories);
    if (categories.some((option) => option.value === job.categoryId)) {
      look.categoryId = job.categoryId;
    }
    const character = state.characters.find((item) => item.id === id);
    const choices = referenceChoices(character ?? {}, VIEW_LABEL);
    if (choices.some((choice) => choice.id === job.referenceImageId)) {
      look.referenceImageId = job.referenceImageId;
    }
    if (job.prompt) look.prompt = job.prompt;
    if (job.variantLabel) look.variantLabel = job.variantLabel;
    look.description = job.description ?? look.description;
    // Re-run with that job's own size, not whatever the select says now.
    if (job.width && job.height) look.size = imageSizeValue(job, 'character');
  }
  await generateLook();
}

async function saveLookJob(jobId) {
  const look = state.look;
  const id = look.characterId;
  if (!id || look.busy) return;
  look.busy = 'save';
  look.error = '';
  renderCharacters();
  try {
    await api(`/api/characters/${id}/look-jobs/${jobId}/save`, {
      method: 'POST',
      body: { variantLabel: look.variantLabel, description: look.description }
    });
    await reloadCharacters();
    await reloadLookJobs(id);
    if (state.look.characterId === id) {
      look.prompt = '';
      look.variantLabel = '';
      look.description = '';
    }
    toast('已保存到角色文件夹');
  } catch (err) {
    if (state.look.characterId === id) look.error = err.message;
  } finally {
    if (state.look.characterId === id || !state.look.characterId) {
      look.busy = '';
      if (state.look.characterId === id) {
        renderCharacters();
        scheduleLookPoll();
      }
    }
  }
}

async function discardLookJob(jobId) {
  const id = state.look.characterId;
  // A save is already copying the preview into the folder; discarding now
  // would race it and can leave the image saved under a "cancelled" job.
  if (!id || state.look.busy === 'save') return;
  try {
    const data = await api(`/api/characters/${id}/look-jobs/${jobId}`, { method: 'DELETE' });
    if (state.look.characterId !== id) return;
    state.lookJobs = state.lookJobs
      .map((job) => (job.id === jobId ? data.job : job))
      .sort((a, b) => b.createdAt - a.createdAt);
    refreshLookJobs(id);
    scheduleLookPoll();
  } catch (err) {
    if (state.look.characterId !== id) return;
    state.look.error = err.message;
    renderCharacters();
  }
}

async function addLookCategory() {
  const label = prompt('新换装分类名称（如 蒸汽朋克）');
  if (!label || !label.trim()) return;
  const hint = prompt('分类关键词提示（可选，如 齿轮、黄铜、皮革）') ?? '';
  try {
    const data = await api('/api/look-categories', {
      method: 'POST',
      body: { label, hint }
    });
    state.lookCategories = [...state.lookCategories, data.category];
    state.look.categoryId = data.category.id;
    state.look.error = '';
  } catch (err) {
    state.look.error = err.message;
  }
  renderCharacters();
}

async function deleteLookCategory() {
  const category = state.lookCategories.find((item) => item.id === state.look.categoryId);
  if (!category?.custom) return;
  if (!confirm(`删除自定义分类「${category.label}」？已生成的造型不受影响。`)) return;
  try {
    await api(`/api/look-categories/${encodeURIComponent(category.id)}`, { method: 'DELETE' });
    state.lookCategories = state.lookCategories.filter((item) => item.id !== category.id);
    state.look.categoryId = state.lookCategories[0]?.id ?? '';
    state.look.error = '';
  } catch (err) {
    state.look.error = err.message;
  }
  renderCharacters();
}

function onCharFolderToggle(event) {
  const folder = event.target.closest?.('.char-folder');
  if (!folder) return;
  if (folder.open) state.openCharFolders.add(folder.dataset.charId);
  else state.openCharFolders.delete(folder.dataset.charId);
}

function renderCharPicker() {
  const container = $('drama-char-picker');
  if (!state.characters.length) {
    container.innerHTML = '<span class="muted tiny">还没有素材；也可以不选，AI 会从故事里识别</span>';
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
  const variants = $('char-variants');
  if (variants) variants.classList.toggle('hidden', kind !== 'character');
  $('char-voice').placeholder = kind === 'character' ? '声音特点（文字描述）' : '声音特点（仅角色用）';
}

/** One editable look row in the library form (never the default look). */
function variantRowHtml(variant = {}, { hasImages = false } = {}) {
  const layout = variant.sheetLayout === '' ? '' : '2x3';
  return `
    <div class="variant-row" data-variant-row data-variant-id="${escapeHtml(variant.id ?? '')}">
      <div class="row wrap">
        <input type="text" maxlength="40" value="${escapeHtml(variant.label ?? '')}" placeholder="造型名称（如 古装官服）" data-variant-label>
        <select class="char-kind" data-variant-sheet aria-label="造型图形式">
          <option value="2x3"${layout === '2x3' ? ' selected' : ''}>六视图角色板</option>
          <option value=""${layout === '' ? ' selected' : ''}>单张定妆照</option>
        </select>
        <button class="btn ghost sm danger" type="button" data-variant-remove${hasImages ? ' disabled' : ''} title="${hasImages ? '这个造型还有图片，先删除图片再删造型' : '删除造型'}">×</button>
      </div>
      <textarea rows="2" maxlength="600" placeholder="这套造型的外形：服装、发型、妆容、年龄感……" data-variant-desc>${escapeHtml(variant.description ?? '')}</textarea>
      <textarea rows="2" maxlength="1000" placeholder="这套造型的生图提示词（可选）" data-variant-prompt>${escapeHtml(variant.imagePrompt ?? '')}</textarea>
    </div>
  `;
}

/** Extra looks of the character being edited; the default look is the form. */
function renderVariantEditor(character = null) {
  const rows = $('char-variant-rows');
  if (!rows) return;
  const looks = (character?.variants ?? []).filter((variant) => variant.id !== DEFAULT_VARIANT_ID);
  rows.innerHTML = looks.map((variant) => {
    const hasImages = (character?.images ?? [])
      .some((image) => (image.variantId ?? DEFAULT_VARIANT_ID) === variant.id);
    return variantRowHtml(variant, { hasImages });
  }).join('');
}

/** Read the extra looks from the form; duplicate/empty labels are rejected. */
function collectVariantRows() {
  const editing = state.charEditId
    ? state.characters.find((item) => item.id === state.charEditId)
    : null;
  const byId = new Map((editing?.variants ?? []).map((variant) => [variant.id, variant]));
  const rows = [...$('char-variant-rows').querySelectorAll('[data-variant-row]')];
  const result = [];
  const seen = new Set();
  for (const row of rows) {
    const label = row.querySelector('[data-variant-label]').value.trim();
    if (!label) throw new Error('造型名称不能为空');
    const normalized = normalizeVariantLabel(label);
    if (!normalized) throw new Error('造型名称不能是「默认」');
    if (seen.has(normalized)) throw new Error(`造型「${normalized}」重复`);
    seen.add(normalized);
    const sheetLayout = row.querySelector('[data-variant-sheet]').value;
    const existing = byId.get(row.dataset.variantId);
    result.push({
      ...(row.dataset.variantId ? { id: row.dataset.variantId } : {}),
      label,
      description: row.querySelector('[data-variant-desc]').value.trim(),
      imagePrompt: row.querySelector('[data-variant-prompt]').value.trim(),
      sheetLayout,
      sheetViews: sheetLayout === '2x3'
        ? (existing?.sheetViews?.length ? existing.sheetViews : [...SIX_VIEWS])
        : []
    });
  }
  return result;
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
  $('char-submit').textContent = '添加素材';
  $('char-cancel').classList.add('hidden');
  $('char-file-hint').textContent = imageHint();
  renderVariantEditor();
  showCharError('');
}

async function reloadCharacters() {
  const data = await api('/api/characters');
  setCharacters(data.characters ?? []);
}

async function uploadCharacterImages(id, files, variantId = '') {
  if (!files.length) return;
  const character = state.characters.find((item) => item.id === id);
  const max = state.config?.drama?.characterImagesMax ?? 6;
  const lookId = (character?.kind ?? 'character') === 'character'
    ? (variantId || DEFAULT_VARIANT_ID)
    : DEFAULT_VARIANT_ID;
  const used = (character?.images ?? [])
    .filter((image) => (image.variantId ?? DEFAULT_VARIANT_ID) === lookId).length;
  if (character && used + files.length > max) {
    throw new Error((character.kind ?? 'character') === 'character'
      ? `每个造型最多 ${max} 张图`
      : `每个素材最多 ${max} 张图`);
  }
  const body = new FormData();
  for (const file of files) body.append('files', file);
  if ((character?.kind ?? 'character') === 'character') body.append('variantId', lookId);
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
    const editing = state.charEditId
      ? state.characters.find((item) => item.id === state.charEditId)
      : null;
    const extra = kind === 'character' ? collectVariantRows() : [];
    const existingVariants = editing?.variants ?? [];
    const defaultLook = existingVariants.find((variant) => variant.id === DEFAULT_VARIANT_ID);
    // Send variants only when the character actually has extra looks, so the
    // plain single-look path keeps using the top-level fields (and defaults).
    const needsVariants = kind === 'character' && (extra.length > 0 || existingVariants.length > 1);
    const variants = needsVariants
      ? [
        {
          id: DEFAULT_VARIANT_ID,
          label: '',
          description,
          imagePrompt: defaultLook?.imagePrompt ?? '',
          sheetLayout,
          sheetViews: sheetLayout === '2x3'
            ? (defaultLook?.sheetViews?.length ? defaultLook.sheetViews : [...SIX_VIEWS])
            : []
        },
        ...extra
      ]
      : undefined;
    const body = { name, description, voice, kind, sheetLayout, ...(variants ? { variants } : {}) };

    let character;
    if (state.charEditId) {
      character = (await api(`/api/characters/${state.charEditId}`, {
        method: 'PATCH',
        body
      })).character;
    } else {
      if (!files.length) {
        const ok = confirm('还没有图片，这个素材暂时不能用于生成。仍然添加吗？');
        if (!ok) return;
      }
      character = (await api('/api/characters', { method: 'POST', body })).character;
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
  renderVariantEditor(character);
  syncCharKind();
  const audioCount = (character.audios ?? []).length;
  $('char-audio-hint').textContent = audioCount
    ? `已有 ${audioCount} 条参考音频，重新选择会替换`
    : audioHint();
  $('char-submit').textContent = '保存素材';
  $('char-cancel').classList.remove('hidden');
  $('char-name').focus();
  $('character-form').scrollIntoView({ behavior: 'smooth', block: 'center' });
}

async function deleteCharacter(id) {
  const character = state.characters.find((item) => item.id === id);
  if (!character) return;
  if (!confirm(`删除${KIND_LABEL[character.kind] ?? '素材'}「${character.name}」？`)) return;
  try {
    await api(`/api/characters/${id}`, { method: 'DELETE' });
    state.selected.delete(id);
    state.openCharFolders.delete(id);
    if (state.look.characterId === id) {
      stopLookPolling();
      state.look.characterId = '';
      state.lookJobs = [];
    }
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
  const count = $('drama-projects-count');
  if (count) count.textContent = state.projects.length ? `${state.projects.length} 个` : '';
  if (!state.projects.length) {
    container.innerHTML = `
      <div class="empty">
        <b>还没有短剧项目</b>
        <span>写一段故事，AI 会拆成镜头，再按步骤做成成片。</span>
        <button class="btn primary sm" type="button" data-open-create>＋ 新建短剧</button>
      </div>
    `;
    return;
  }

  const groups = groupProjects(state.projects);
  container.innerHTML = groups.map((group) => `
    <section class="project-group">
      <div class="project-group-head">
        <h2>${escapeHtml(group.title)}</h2>
        <span class="muted tiny">${group.items.length}</span>
      </div>
      <div class="project-cards">
        ${group.items.map(({ project, view }) => {
          const active = project.id === state.currentId ? ' active' : '';
          const total = project.shots?.length ?? project.progress?.total ?? 0;
          const deletable = canDeleteProject(project);
          const deleteTitle = deletable ? '删除项目' : '运行中的项目不能删除';
          const bar = total
            ? `<progress class="project-progress" max="100" value="${view.progress.percent}">${view.progress.percent}%</progress>`
            : '';
          return `
            <div class="project-card-wrap">
              <button type="button" class="project-card${active}" data-project="${escapeHtml(project.id)}">
                <span class="project-card-top">
                  <b>${escapeHtml(project.title)}</b>
                  <span class="pill ${escapeHtml(project.status)}">${escapeHtml(view.statusLabel)}</span>
                </span>
                <span class="project-card-step">${escapeHtml(view.modeLabel)} · ${escapeHtml(view.stepText)} · ${escapeHtml(project.pacing ?? '标准')}节奏</span>
                <span class="project-card-next">${escapeHtml(view.nextText)}</span>
                ${bar}
                <span class="project-card-meta">${total} 个镜头 · ${project.totalDuration ?? 0} 秒${project.estimatedSeconds ? ` · AI 估算 ${project.estimatedSeconds} 秒` : ''} · ${fmtTime(project.updatedAt)}</span>
              </button>
              <button type="button" class="project-card-delete" data-delete-project="${escapeHtml(project.id)}"
                title="${deleteTitle}" aria-label="删除项目「${escapeHtml(project.title)}」"${deletable ? '' : ' disabled'}>删除</button>
            </div>
          `;
        }).join('')}
      </div>
    </section>
  `).join('');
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
  .map((task) => `${task.id}:${task.status}:${task.progress}:${task.variantKey ?? ''}`)
  .join('|');

function setImageTasks(tasks) {
  const sig = imageTaskSig(tasks);
  state.imageTasks = tasks;
  if (sig === state.imageSig) return;
  state.imageSig = sig;
  if (!state.current || state.screen !== 'project') return;
  if (state.dirty || state.editing || state.busy.size) return;
  if (state.current.mode === 'manual' && viewedStage(state.current) !== 'assets') return;
  state.panelSig = '';
  renderStage(state.current, { force: true });
}

/** Newest task for one plan look, if the queue has touched it. */
function imageTaskFor(key, variantId = DEFAULT_VARIANT_ID) {
  let found = null;
  for (const task of state.imageTasks) {
    if (task.subjectKey !== key) continue;
    if ((task.variantId || DEFAULT_VARIANT_ID) !== variantId) continue;
    found = task;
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
    toast(`已排队 ${res.tasks?.length ?? 0} 张图；生图服务启动后开始，完成后会自动刷新`, { timeout: 5000 });
  } catch (err) {
    showDetailError(err.message);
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
  renderNextBanner(project);
  renderStage(project, { force });
  renderActionBar(project);
  syncDetailChrome(project);
}

function renderWorkspaceHeader(project) {
  $('detail-title').textContent = project.title;
  $('detail-status').className = `pill ${project.status}`;
  $('detail-status').textContent = plainStatus(project);
  $('detail-error').textContent = state.detailError || plainError(project.error) || '';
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

function chipHtml(chip) {
  const item = typeof chip === 'string' ? { label: chip } : chip;
  const tone = item.tone ? ` ${item.tone}` : '';
  return `<span class="status-chip${tone}">${escapeHtml(item.label)}</span>`;
}

function stageIntro(project, stage, { title, instruction = '', chips = [], extra = '', auto = false } = {}) {
  const step = displayStepOf(stage);
  const index = displayStepIndex(stage);
  const eyebrow = auto ? '自动生成' : `第 ${index + 1} 步 / 共 ${DISPLAY_STEPS.length} 步`;
  return `
    <div class="stage-intro">
      <div class="stage-intro-head">
        <span class="stage-eyebrow">${escapeHtml(eyebrow)}</span>
        ${extra ? `<div class="stage-head-actions">${extra}</div>` : ''}
      </div>
      <h2>${escapeHtml(title ?? step.label)}</h2>
      ${instruction ? `<p class="stage-instruction">${escapeHtml(instruction)}</p>` : ''}
      ${chips.length ? `<div class="stage-checklist">${chips.map(chipHtml).join('')}</div>` : ''}
    </div>
  `;
}

function viewBanner(project) {
  if (!isViewing(project)) return '';
  const index = displayStepIndex(viewingStage(project));
  return `<div class="view-banner"><b>第 ${index + 1} 步（只读）</b><span>这是已完成的步骤，只能查看。点底部「回到当前步骤」继续制作。</span></div>`;
}

/** Pacing/duration warnings must survive the create toast: they change the cut. */
function warningBlock(project) {
  const warnings = Array.isArray(project?.warnings) ? project.warnings.filter(Boolean) : [];
  if (!warnings.length) return '';
  return `
    <div class="stage-warnings" role="status">
      <b>需要注意</b>
      <ul>${warnings.map((warning) => `<li>${escapeHtml(warning)}</li>`).join('')}</ul>
    </div>
  `;
}

function progressBlock(project, title) {
  const summary = progressSummary(project);
  return `
    <div class="assemble-progress">
      <span class="spinner" aria-hidden="true"></span>
      <div>
        <b>${escapeHtml(title)}</b>
        <p class="muted tiny">已完成 ${summary.completed}/${summary.total || '?'} 个镜头${project.status === 'assembling' ? ' · 正在拼接' : ''}</p>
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
  else renderDoneStage(project, readOnly);
}

/**
 * Replacing innerHTML briefly empties the page, and the browser clamps scrollY
 * to 0; restoring it right after the rebuild keeps a shot expand/collapse in
 * place instead of jumping to the top of the page.
 */
function rerenderStageInPlace() {
  const y = window.scrollY;
  state.panelSig = '';
  renderStage(state.current, { force: true });
  window.scrollTo(0, y);
}

function renderStoryboardStage(project, readOnly) {
  const max = state.config?.drama?.maxProjectSeconds ?? 120;
  const canEdit = editable(project) && !readOnly;
  const dialogue = project.shots.reduce((sum, shot) => sum + (shot.dialogueLines ?? []).length, 0);
  const chips = [
    `${project.shots.length} 个镜头`,
    `${project.pacing ?? '标准'}节奏`,
    project.estimatedSeconds ? `AI 估算 ${project.estimatedSeconds} 秒` : '',
    { label: `总时长 ${project.totalDuration} / ${max} 秒`, tone: project.totalDuration > max ? 'warn' : '' },
    `${dialogue} 句台词`
  ].filter(Boolean);
  const extra = canEdit && canReanalyze(project)
    ? '<button class="btn ghost sm" type="button" data-action="reanalyze">重新拆解故事</button>'
    : '';
  const cards = project.shots.length
    ? project.shots.map((shot) => shotCard(project, shot, 'storyboard', { readOnly })).join('')
    : '<div class="empty"><b>还没有镜头</b><span>可以重新拆解故事，或在「更多」里添加一个镜头。</span></div>';
  showPanel('detail-shots', viewBanner(project) + stageIntro(project, 'storyboard', {
    title: '镜头脚本',
    instruction: DISPLAY_STEPS[0].instruction,
    chips,
    extra
  }) + warningBlock(project) + cards);
}

function pendingCharactersOf(project) {
  const plan = project.assetPlan;
  // Gates are per look: an unused look never blocks, one used look without a
  // confirmed still does.
  if (Array.isArray(plan?.missing) && Array.isArray(plan?.unapproved)) {
    return [...plan.missing, ...plan.unapproved]
      .filter((row) => row.kind === 'character' && row.used);
  }
  return (plan?.subjects ?? []).filter((subject) => (
    subject.kind === 'character'
    && subject.used
    && (!subject.hasImage || (subject.approvalRequired && !subject.approved))
  ));
}

function renderAssetsStage(project, readOnly) {
  const plan = project.assetPlan ?? {};
  const subjects = plan.subjects ?? [];
  const characters = subjects.filter((subject) => (subject.kind ?? 'character') === 'character');
  const others = subjects.filter((subject) => (subject.kind ?? 'character') !== 'character');
  const characterLooks = characters.flatMap((subject) => planVariantRows(subject));
  const approvedCharacters = characterLooks.filter((row) => (
    row.approvalRequired ? row.approved : row.hasImage
  ));
  const imagedOthers = others.filter((subject) => subject.hasImage);
  const missing = plan.missing ?? [];
  const missingCharacters = missing.filter((subject) => subject.kind === 'character');
  const otherMissing = missing.filter((subject) => subject.kind !== 'character');
  const pendingCharacters = pendingCharactersOf(project);
  const instruction = pendingCharacters.length
    ? '先确认每个角色的长相：点「用这张」。角色确认完，才能生成场景和道具。'
    : missing.length
      ? '还有角色或场景缺图。可以上传，也可以让 AI 生成。'
      : '图片齐了，可以进入下一步。';
  const chips = [
    { label: `角色定妆照 ${approvedCharacters.length}/${characterLooks.length} 已确认`, tone: approvedCharacters.length < characterLooks.length ? 'warn' : 'ok' },
    { label: `场景与道具 ${imagedOthers.length}/${others.length} 有图`, tone: imagedOthers.length < others.length ? 'warn' : 'ok' }
  ];
  const canGen = Boolean(state.config?.drama?.imageGen) && editable(project) && !readOnly;
  const extra = [
    canGen && missingCharacters.length
      ? `<button class="btn ghost sm" type="button" data-action="gen-assets-characters">AI 生成角色定妆照（${missingCharacters.length}）</button>`
      : '',
    canGen && !pendingCharacters.length && otherMissing.length
      ? `<button class="btn ghost sm" type="button" data-action="gen-assets-others">AI 生成场景/道具（${otherMissing.length}）</button>`
      : ''
  ].join('');
  const noGenHint = !state.config?.drama?.imageGen && !readOnly
    ? '<p class="stage-note">服务器没有开启 AI 生图，可以手动上传图片。</p>'
    : '';
  showPanel('detail-assets', viewBanner(project) + stageIntro(project, 'assets', {
    title: '角色与场景图',
    instruction,
    chips,
    extra
  }) + noGenHint + assetSizeControls(project, readOnly) + assetPlanBlock(project, { readOnly }));
}

function renderPromptsStage(project, readOnly) {
  const blank = project.shots.filter((shot) => !String(shot.promptFinal ?? '').trim());
  const edited = project.shots.filter((shot) => shot.promptSource === 'edited').length;
  const generated = project.shots.length - blank.length;
  const cards = project.shots.map((shot) => shotCard(project, shot, 'prompts', { readOnly })).join('');
  // Generation lives in the primary slot while prompts are blank (and in the
  // footer afterwards), so the stage header has no duplicate button.
  showPanel('detail-shots', viewBanner(project) + stageIntro(project, 'prompts', {
    title: '画面提示词',
    instruction: DISPLAY_STEPS[2].instruction,
    chips: [
      `${project.shots.length} 个镜头`,
      generated
        ? { label: `${generated} 镜已生成` }
        : { label: '还没生成提示词', tone: 'warn' },
      // "0 镜你改过" is noise; only show the count once something was edited.
      edited ? { label: `${edited} 镜你改过` } : ''
    ].filter(Boolean)
  }) + cards);
}

function renderExternalStage(project, readOnly) {
  const checked = project.shots.filter((shot) => state.externalChecked.has(shot.id)).length;
  const done = project.shots.filter((shot) => shot.status === 'done').length;
  const total = project.shots.length;
  const steps = `
    <div class="external-steps">
      <div class="external-step"><b>1 平台生成</b>点底部「一次生成全部镜头」，平台逐镜生成后进入检查视频。</div>
      <div class="external-step"><b>2 外部工具</b>也可以逐镜复制提示词，连同参考图放进 AI 视频工具。</div>
      <div class="external-step"><b>3 标记</b>外部生成一镜就勾上「外部工具已生成」，方便核对。</div>
    </div>
  `;
  const cards = project.shots.map((shot) => shotCard(project, shot, 'external', { readOnly })).join('');
  showPanel('detail-shots', viewBanner(project) + stageIntro(project, 'external', {
    title: '生成视频',
    instruction: readOnly
      ? '这是之前的生成记录，只能查看。'
      : '可以直接在平台一次生成全部镜头；也可以复制提示词到外部 AI 工具，生成后把视频传回来。展开镜头（或点「展开全部提示词」）可查看每一镜实际使用的最终提示词。',
    chips: [
      `${total} 个镜头`,
      done ? { label: `已有视频 ${done}/${total}`, tone: done === total ? 'ok' : 'warn' } : '',
      { label: `外部工具已标记 ${checked}/${total}`, tone: checked === total && total ? 'ok' : '' }
    ].filter(Boolean),
    extra: `${toggleAllShotsButton(project)}<button class="btn ghost sm" type="button" data-action="export-prompts">导出提示词 .md</button>`
  }) + steps + cards);
}

function renderVideosStage(project, readOnly) {
  const done = project.shots.filter((shot) => shot.status === 'done').length;
  const total = project.shots.length;
  const generated = project.shots.filter((shot) => shot.status === 'done' && shot.result?.source !== 'upload').length;
  const uploaded = project.shots.filter((shot) => shot.status === 'done' && shot.result?.source === 'upload').length;
  const pending = Math.max(0, total - done);
  const active = ACTIVE.has(project.status);
  let instruction;
  if (readOnly) {
    instruction = '这是之前的视频记录，只能查看。回到当前步骤才能重新生成或替换。';
  } else if (active) {
    instruction = '平台正在逐镜生成视频，完成后回到这里检查。可以离开页面，进度会保留。';
  } else if (done) {
    instruction = `已有 ${done}/${total} 镜视频${generated ? `，其中平台生成 ${generated} 镜` : ''}。展开预览，对比本镜提示词与实际画面；有问题的可以重新生成，也可以换成本地视频。全部满意后合成。`;
  } else {
    instruction = '展开每个镜头，可以看到本镜最终提示词；可以直接在平台生成这一镜，或把 mp4 拖进去/点「选择视频」。全部到齐后合成。';
  }
  const cards = project.shots.map((shot) => shotCard(project, shot, 'videos', { readOnly })).join('');
  const progress = active && !readOnly ? progressBlock(project, project.status === 'queued' ? '排队中，等待 GPU…' : '正在逐镜生成视频…') : '';
  showPanel('detail-shots', viewBanner(project) + stageIntro(project, 'videos', {
    title: '检查视频',
    instruction,
    chips: [
      { label: `已有视频 ${done}/${total}`, tone: done === total ? 'ok' : 'warn' },
      generated ? { label: `平台生成 ${generated}` } : '',
      uploaded ? { label: `本地上传 ${uploaded}` } : '',
      pending ? { label: `待补 ${pending}`, tone: 'warn' } : ''
    ].filter(Boolean),
    extra: toggleAllShotsButton(project)
  }) + progress + cards);
}

function renderDoneStage(project) {
  if (project.status === 'assembling') {
    showPanel('detail-progress', stageIntro(project, 'done', {
      title: '合成成片',
      instruction: DISPLAY_STEPS[4].instruction
    }) + progressBlock(project, '正在合成成片…'));
    return;
  }
  if (project.result) {
    showPanel('detail-final', stageIntro(project, 'done', {
      title: '合成成片',
      instruction: '成片已经好了，可以播放或下载。'
    }) + finalBlock(project));
    return;
  }
  showPanel('detail-final', stageIntro(project, 'done', {
    title: '合成成片',
    instruction: DISPLAY_STEPS[4].instruction
  }) + '<div class="empty"><b>还没有成片</b><span>回到第 4 步，确认每个镜头都上传了视频，再合成。</span></div>');
}

function renderAutoStage(project) {
  const summary = progressSummary(project);

  if (project.status === 'assembling') {
    showPanel('detail-progress', stageIntro(project, 'done', {
      title: '合成成片', instruction: DISPLAY_STEPS[4].instruction, auto: true
    }) + progressBlock(project, '正在合成成片…'));
    return;
  }
  if (project.result || project.status === 'done') {
    showPanel('detail-final', stageIntro(project, 'done', {
      title: '合成成片', instruction: '成片已经好了，可以播放或下载。', auto: true
    }) + finalBlock(project));
    return;
  }

  const cards = project.shots.map((shot) => autoShotCard(project, shot)).join('')
    || '<div class="empty"><b>还没有镜头</b><span>AI 没有拆出镜头，可以重新拆解故事。</span></div>';

  if (project.status === 'draft') {
    showPanel('detail-shots', stageIntro(project, 'storyboard', {
      title: '开始前检查',
      instruction: '这是 AI 拆好的镜头脚本。确认没问题后，点底部「开始自动生成」；之后平台会自动生成全部镜头并合成。',
      chips: [
        `${project.shots.length} 个镜头`,
        `${project.pacing ?? '标准'}节奏`,
        project.estimatedSeconds ? `AI 估算 ${project.estimatedSeconds} 秒` : '',
        `总时长 ${project.totalDuration} 秒`
      ].filter(Boolean),
      auto: true
    }) + warningBlock(project) + cards);
    const plan = project.assetPlan ?? {};
    const subjects = plan.subjects ?? [];
    const characters = subjects.filter((subject) => (subject.kind ?? 'character') === 'character');
    const imaged = characters.filter((subject) => subject.hasImage);
    const canGenerateImages = Boolean(state.config?.drama?.imageGen);
    showPanel('detail-assets', stageIntro(project, 'assets', {
      title: '角色与场景图',
      instruction: canGenerateImages
        ? '可以先补图；没图的角色，开始后会自动生成。'
        : '没有图的角色请先上传，否则自动生成会失败。',
      chips: [{
        label: `角色图 ${imaged.length}/${characters.length} 有图`,
        tone: imaged.length < characters.length ? 'warn' : 'ok'
      }],
      auto: true
    }) + assetSizeControls(project) + assetPlanBlock(project, { approval: false }));
    return;
  }

  const paused = ['paused', 'failed', 'canceled'].includes(project.status);
  showPanel('detail-shots', stageIntro(project, 'generate', {
    title: paused ? '自动生成已暂停' : '正在自动生成',
    instruction: paused
      ? '下面是已经完成和还没完成的镜头。点底部「继续生成」接着做。'
      : '平台正在逐镜生成视频，完成后会自动合成。可以离开页面，进度会保留。',
    chips: [
      { label: `完成 ${summary.completed}/${summary.total || '?'} 个镜头`, tone: summary.completed === summary.total ? 'ok' : '' },
      { label: `${summary.percent}%` }
    ],
    auto: true
  }) + cards);
}

function autoShotCard(project, shot) {
  const preview = shot.status === 'done' && shot.streamUrl
    ? `<div class="shot-body"><video controls preload="none" src="${escapeHtml(shot.streamUrl)}"></video></div>`
    : '';
  const error = shot.error
    ? `<div class="shot-body"><p class="error">${escapeHtml(plainError(shot.error))}</p></div>`
    : '';
  return `
    <div class="shot-card" data-shot-id="${escapeHtml(shot.id)}">
      <div class="shot-summary">
        <div class="shot-summary-main">
          <span class="shot-index">第 ${shot.index} 镜</span>
          <span class="pill ${escapeHtml(shot.status)}">${escapeHtml(plainShotState(shot.status))}</span>
          <span class="shot-excerpt">${escapeHtml(shotExcerpt(shot))}</span>
          <span class="muted tiny">${shot.duration} 秒</span>
        </div>
      </div>
      ${error}
      ${preview}
    </div>
  `;
}

function metaLine(project) {
  const summary = progressSummary(project);
  const bits = [];
  if (project.mode === 'manual') {
    bits.push(`精细审核 · 第 ${displayStepIndex(project.stage) + 1}/${DISPLAY_STEPS.length} 步 · ${displayStepOf(project.stage).label}`);
  } else {
    bits.push('自动生成');
  }
  bits.push(`${summary.completed}/${summary.total || '?'} 镜`);
  bits.push(`总时长 ${project.totalDuration} 秒`);
  bits.push(`${project.pacing ?? '标准'}节奏`);
  if (project.estimatedSeconds) bits.push(`AI 估算 ${project.estimatedSeconds} 秒`);
  if (project.mode !== 'manual' && !['done', 'canceled'].includes(project.status) && project.estimate) {
    bits.push(`预计 ${project.estimate.gpuMinutes} 分钟 / $${project.estimate.usd.toFixed(2)}`);
  }
  if (project.startedAt && !project.finishedAt) bits.push(`开始于 ${fmtTime(project.startedAt)}`);
  if (project.finishedAt) bits.push(`结束于 ${fmtTime(project.finishedAt)}`);
  return bits.join(' · ');
}

function renderStepper(project) {
  const container = $('detail-stepper');
  const actual = displayStepIndex(project.stage);
  const view = viewingStage(project);
  const viewIndex = view ? displayStepIndex(view) : actual;
  const interactive = project.mode === 'manual' && !ACTIVE.has(project.status);
  const steps = DISPLAY_STEPS.map((item, index) => {
    const classes = ['step'];
    if (index < actual) classes.push('done');
    if (index === actual) classes.push('current');
    if (index === viewIndex && index !== actual) classes.push('viewing');
    if (index > actual) classes.push('locked');
    const locked = index > actual;
    const current = index === actual ? ' aria-current="step"' : '';
    const label = `<span class="step-no" aria-hidden="true">${index < actual ? '✓' : index + 1}</span><span class="step-label">${escapeHtml(item.label)}</span>`;
    if (!interactive || locked) {
      return `<span class="${classes.join(' ')}"${current}>${label}</span>`;
    }
    return `<button class="${classes.join(' ')}" type="button" data-action="view-stage" data-step="${item.key}"${current}>${label}</button>`;
  }).join('');
  container.innerHTML = `<div class="stagebar-track">${steps}</div>`;
}

function configCaps() {
  return {
    ffmpeg: Boolean(state.config?.drama?.ffmpeg),
    imageGen: Boolean(state.config?.drama?.imageGen)
  };
}

function renderNextBanner(project) {
  const banner = $('detail-next');
  if (!banner) return;
  const summary = progressSummary(project);
  const next = nextAction(project, configCaps());
  const finished = project.status === 'done' || summary.hasFinal;
  if (finished || isViewing(project) || ['none', 'download', 'wait'].includes(next.action)) {
    banner.classList.add('hidden');
    banner.textContent = '';
    return;
  }
  const detail = next.disabled && next.reason ? next.reason : (next.nextLabel || next.label);
  banner.innerHTML = `<b>${next.disabled ? '还差一步' : '下一步'}</b><span>${escapeHtml(detail)}</span>`;
  banner.classList.toggle('is-blocked', Boolean(next.disabled && next.reason));
  banner.classList.remove('hidden');
}

function canReanalyze(project) {
  return Boolean(state.config?.drama?.llm)
    && project.status === 'draft'
    && actualStage(project) === 'storyboard';
}

function actionPlan(project) {
  const buttons = [];
  const extras = [];
  const busyAny = state.busy.size > 0;
  const caps = configCaps();
  const off = (condition) => (condition || busyAny ? ' disabled' : '');
  const primary = (attrs, label, isOff = false) =>
    `<button class="btn primary" type="button" ${attrs}${off(isOff)}>${escapeHtml(label)}</button>`;
  const ghost = (attrs, label, extra = '', isOff = false) =>
    `<button class="btn ghost${extra}" type="button" ${attrs}${off(isOff)}>${escapeHtml(label)}</button>`;

  if (isViewing(project)) {
    return {
      buttons: ['<button class="btn primary" type="button" data-action="view-current">回到当前步骤</button>'],
      extras: [],
      reason: `正在回看第 ${displayStepIndex(viewingStage(project)) + 1} 步「${stageLabel(viewingStage(project))}」，只能查看。`,
      prevStage: null
    };
  }

  const active = ACTIVE.has(project.status);
  const canEdit = editable(project);
  const next = nextAction(project, caps);
  const gate = gateState(project);
  let reason = next.reason || '';

  if (next.action === 'confirm' && actualStage(project) === 'prompts' && gate.blankPrompts.length) {
    // Before anything is written there is no point in a disabled "next": the
    // one thing the operator has to do in this step is generate the prompts.
    const partial = project.shots.some((shot) => shot.promptFinal);
    buttons.push(primary('data-action="gen-prompts-all"', '生成全部提示词'));
    reason = partial
      ? `还有 ${gate.blankPrompts.length} 个镜头没有提示词。生成前会确认是否覆盖已经改过的内容。`
      : `先让 AI 为 ${project.shots.length} 个镜头生成画面描述，之后可以逐个修改。`;
  } else if (next.action === 'confirm') {
    buttons.push(primary(
      `data-action="stage" data-stage="${escapeHtml(next.targetStage)}"`,
      next.label,
      next.disabled
    ));
  } else if (next.action === 'start' || next.action === 'resume') {
    buttons.push(primary('data-action="start"', next.label, next.disabled));
  } else if (next.action === 'generate-all') {
    buttons.push(primary('data-action="generate-all"', next.label, next.disabled));
    if (project.mode === 'manual' && actualStage(project) === 'external') {
      buttons.push(ghost('data-action="stage" data-stage="videos"', '视频已经生成好了，去上传'));
    }
  } else if (next.action === 'assemble') {
    buttons.push(primary('data-action="assemble"', next.label, next.disabled));
  } else if (next.action === 'download') {
    if (project.result) {
      buttons.push(`<a class="btn primary" href="${escapeHtml(project.result.downloadUrl)}">下载成片</a>`);
    }
    if (project.mode === 'manual') extras.push(ghost('data-action="reopen"', '重新剪辑视频'));
    extras.push(ghost('data-action="assemble"', '重新合成', '', !caps.ffmpeg));
  } else if (next.label) {
    buttons.push(`<button class="btn primary" type="button" disabled>${escapeHtml(next.label)}</button>`);
  }
  if (active) extras.push(ghost('data-action="cancel"', '取消生成', ' danger'));

  let prevStage = null;
  const stepIndex = displayStepIndex(project.stage);
  if (project.mode === 'manual' && canEdit && !active && stepIndex > 0) {
    prevStage = stageForDisplayStep(DISPLAY_STEPS[stepIndex - 1].key, project.stage);
  }

  if (canEdit) {
    if (project.mode === 'manual') {
      if (next.allowForce) {
        extras.push(ghost(
          `data-action="stage" data-stage="${escapeHtml(next.targetStage)}" data-force="1"`,
          '仍然继续（跳过未完成的检查）',
          ' danger'
        ));
      }
      if (['prompts', 'external', 'videos'].includes(actualStage(project))) {
        extras.push(ghost('data-action="stage" data-stage="storyboard"', '返回修改镜头脚本'));
      }
      if (canReanalyze(project)) extras.push(ghost('data-action="reanalyze"', '重新拆解故事'));
      if (actualStage(project) === 'storyboard') extras.push(ghost('data-action="add-shot"', '添加一个镜头'));
      if (['prompts', 'external'].includes(actualStage(project))) {
        extras.push(ghost('data-action="gen-prompts-all"', '生成全部提示词'));
      }
      if (project.shots.some((shot) => shot.promptFinal) && ['prompts', 'external'].includes(actualStage(project))) {
        extras.push(ghost('data-action="export-prompts"', '导出提示词 .md'));
      }
    }
  }

  if (!active) {
    extras.push(ghost('data-action="rename"', '改标题'));
    extras.push(ghost('data-action="delete"', '删除项目', ' danger'));
  }
  return { buttons, extras, reason, prevStage };
}

function renderActionBar(project) {
  const plan = actionPlan(project);
  $('detail-actions-primary').innerHTML = plan.buttons.join('');
  $('detail-actions-extra').innerHTML = plan.extras.join('');
  $('detail-more').classList.toggle('hidden', !plan.extras.length);
  $('detail-action-reason').textContent = plan.reason || '';
  const prev = $('detail-prev');
  prev.classList.toggle('hidden', !plan.prevStage);
  if (plan.prevStage) prev.dataset.stage = plan.prevStage;
  else delete prev.dataset.stage;
  prev.disabled = state.busy.size > 0;
}

function syncDetailChrome(project) {
  const canEdit = editable(project) && !isViewing(project);
  const stage = viewedStage(project);
  const hasPrompts = project.shots.some((shot) => shot.promptFinal);
  // Secondary controls belong to the stage that uses them; keeping them all
  // visible made the sticky bar a wall of buttons on mobile.
  $('detail-save').classList.toggle('hidden', !(canEdit && state.dirty));
  $('detail-add-shot').classList.toggle('hidden', !(canEdit && stage === 'storyboard'));
  const blankPrompts = stage === 'prompts' && project.shots.some((shot) => !String(shot.promptFinal ?? '').trim());
  $('detail-generate-prompts').classList.toggle('hidden', !(canEdit && stage === 'prompts' && !blankPrompts));
  $('detail-copy-prompts').classList.toggle('hidden', !(hasPrompts && (stage === 'prompts' || stage === 'external')));
  $('detail-duration').textContent = durationLine(project);
  $('detail-duration').classList.toggle(
    'over',
    project.totalDuration > (state.config?.drama?.maxProjectSeconds ?? 120)
  );
  $('detail-save-hint').textContent = saveHint();
  $('detail-save').disabled = state.busy.has('save');
  $('detail-add-shot').disabled = state.busy.size > 0;
  $('detail-generate-prompts').disabled = state.busy.size > 0;
  $('detail-prev').disabled = state.busy.size > 0;
  const modeNotice = $('detail-step-context');
  if (modeNotice) {
    const projectTip = project.mode === 'auto' && project.status === 'draft'
      ? '拆完镜头脚本会先停一下。确认没问题，再点「开始自动生成」。'
      : '';
    modeNotice.textContent = projectTip;
    modeNotice.classList.toggle('hidden', !projectTip);
  }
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
  const max = state.config?.drama?.maxProjectSeconds ?? 120;
  return `总时长 ${project.totalDuration} / ${max} 秒 · ${project.pacing ?? '标准'}节奏`;
}

// ------------------------------------------------------------------ asset plan

function planViews(row) {
  if (row.kind === 'scene') {
    return row.requiredViews?.length ? row.requiredViews : row.sheetViews;
  }
  if (row.kind === 'character' && row.sheet) return row.sheetViews;
  return [];
}

/** A look's name in warnings and toasts: 「苏念薇（古装官服）」. */
function lookDisplayName(row) {
  const name = row?.name ?? '';
  return row?.variantLabel ? `${name}（${row.variantLabel}）` : name;
}

/** Status badges for one look; the identity-level card aggregates them. */
function lookStatus(row, approvalRequired) {
  const pending = Boolean(approvalRequired && row.used && row.hasImage && !row.approved);
  return {
    pending,
    html: [
      row.missing ? '<span class="prompt-stale">缺图</span>' : '',
      pending ? '<span class="prompt-stale">待确认</span>' : '',
      row.approved && approvalRequired ? '<span class="status-chip ok">已确认</span>' : ''
    ].join('')
  };
}

/**
 * Reference-image picker for one look. "自动" borrows the default look's
 * approved six-view sheet, which is how a second costume keeps the same face.
 */
function referencePicker(subject, row, variantId, readOnly) {
  const enabled = Boolean(state.config?.drama?.imageEdit);
  if (!enabled) return '';
  const images = subject.images ?? [];
  const chosen = row.referenceImageId ?? '';
  const autoId = row.referenceAutoImageId ?? '';
  const effectiveId = row.referenceEffectiveImageId ?? '';
  const mode = row.referenceMode ?? 'none';
  const selected = chosen || (mode === 'disabled' ? 'none' : '');
  const isDefaultLook = variantId === DEFAULT_VARIANT_ID;
  const effective = images.find((image) => image.id === effectiveId);
  const options = images.map((image) => {
    const look = image.variantLabel || DEFAULT_VARIANT_LABEL;
    const view = image.view ? ` · ${VIEW_LABEL[image.view] ?? image.view}` : '';
    return `<option value="${escapeHtml(image.id)}"${image.id === chosen ? ' selected' : ''}>${escapeHtml(look + view)}</option>`;
  }).join('');
  const autoLabel = isDefaultLook
    ? '自动（默认造型按文生图生成）'
    : autoId
      ? '自动（借用默认造型的采用图）'
      : '自动（暂无可用默认造型图）';
  const hint = mode === 'manual'
    ? '固定用这张图的脸'
    : mode === 'auto'
      ? '用默认造型的采用图保持同一张脸'
      : mode === 'disabled'
        ? '这套造型按文生图生成'
        : isDefaultLook
          ? '默认造型按文生图生成'
          : '没有可借用的默认造型图，本次按文生图生成';
  return `
    <div class="asset-reference">
      <label class="muted tiny">参考图（保持同一张脸）
        <select class="char-kind" data-asset-reference="${escapeHtml(subject.key)}" data-variant-id="${escapeHtml(variantId)}"${readOnly ? ' disabled' : ''}>
          <option value=""${selected === '' ? ' selected' : ''}>${autoLabel}</option>
          <option value="none"${selected === 'none' ? ' selected' : ''}>不使用参考图（文生图）</option>
          ${options}
        </select>
      </label>
      ${effective ? `<button class="ref-thumb" type="button" data-preview-src="${escapeHtml(effective.url)}" data-preview-name="${escapeHtml(subject.name)} 参考图" title="查看参考图"><img src="${escapeHtml(effective.url)}" alt="参考图" loading="lazy"></button>` : ''}
      <span class="muted tiny">${escapeHtml(hint)}</span>
    </div>
  `;
}

/** Images, still picker and prompt editor for one look (or a scene/prop). */
function lookBody(row, subject, { readOnly, canGen, gateBlocked, approval = true, showLookLabel = false } = {}) {
  const kind = row.kind ?? 'character';
  const variantId = rowVariantId(row);
  const approvalRequired = approval && Boolean(row.approvalRequired);
  // Characters must pick one still before prompts; scenes and props do not,
  // but picking a main image decides which one leads when a card has several.
  const adoptable = kind === 'character' ? approvalRequired : approval;
  const approvedId = row.approvedImageId ?? '';
  const views = planViews(row);
  const viewText = views.length
    ? ` · ${views.map((view) => VIEW_LABEL[view] ?? view).join(' / ')}`
    : '';
  const requirement = kind === 'character'
    ? (row.sheet ? '六视图角色板（一张图，2×3）' : '角色参考图')
    : kind === 'scene' ? '场景图（可按视角分张上传）' : '道具图';
  const task = imageTaskFor(subject.key, variantId);
  const taskRunning = Boolean(task) && ['queued', 'running'].includes(task.status);
  const taskFailed = task?.status === 'failed';

  const images = (row.images ?? []).map((image) => {
    const approved = adoptable && approvedId === image.id;
    const adopt = adoptable
      ? readOnly
        ? (approved ? '<span class="adopt-btn is-approved">✓ 已用这张</span>' : '')
        : `<button class="btn ${approved ? 'ghost' : 'primary'} sm adopt-btn${approved ? ' is-approved' : ''}" type="button" data-approve-image="${escapeHtml(subject.key)}" data-image-id="${escapeHtml(image.id)}" data-variant-id="${escapeHtml(variantId)}"${approved ? ' disabled' : ''}>${approved ? '✓ 已用这张' : '用这张'}</button>`
      : '';
    return `
      <figure class="asset-shot${approved ? ' is-approved' : ''}">
        <button class="asset-shot-img" type="button" data-preview-src="${escapeHtml(image.url)}" data-preview-name="${escapeHtml(subject.name)}" title="点开放大">
          <img src="${escapeHtml(image.url)}" alt="${escapeHtml(subject.name)}" loading="lazy">
          ${approved ? '<span class="asset-badge">已用这张</span>' : ''}
        </button>
        ${image.view ? `<figcaption class="plan-view">${escapeHtml(VIEW_LABEL[image.view] ?? image.view)}</figcaption>` : ''}
        ${adopt}
      </figure>
    `;
  }).join('');

  const upload = readOnly ? '' : `
    <label class="upload-btn small">＋ 上传图片
      <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden data-asset-upload="${escapeHtml(subject.key)}" data-variant-id="${escapeHtml(variantId)}">
    </label>
  `;
  const pick = !readOnly && state.config?.r2
    ? `<button class="btn ghost sm" type="button" data-asset-pick="${escapeHtml(subject.key)}" data-variant-id="${escapeHtml(variantId)}">从素材库选择</button>`
    : '';
  const viewPicker = !readOnly && kind === 'scene' && views.length
    ? `<select class="char-kind" data-asset-view="${escapeHtml(subject.key)}" aria-label="这张图的视角">
        <option value="">不标注视角</option>
        ${views.map((view) => `<option value="${escapeHtml(view)}">${escapeHtml(VIEW_LABEL[view] ?? view)}</option>`).join('')}
      </select>`
    : '';
  const genLabel = taskFailed ? '重试生成' : (row.hasImage ? '再生成一张' : 'AI 生成图片');
  // Qualified keys address one look; the server treats a plain key as default.
  const genKey = row.variantKey ?? subject.key;
  const gen = canGen
    ? `<button class="btn ghost sm" type="button" data-action="gen-asset" data-key="${escapeHtml(genKey)}" data-variant-id="${escapeHtml(variantId)}"${taskRunning || gateBlocked ? ' disabled' : ''}${gateBlocked ? ' title="先把角色定妆照确认完，再生成场景和道具"' : ''}>${genLabel}</button>`
    : '';
  const tools = upload || pick || gen || viewPicker
    ? `<details class="asset-more">
        <summary class="btn ghost sm">${kind === 'character' ? '换一张' : '添加 / 更换'}</summary>
        <div class="asset-more-body">${upload}${viewPicker}${pick}${gen}</div>
      </details>`
    : '';
  const taskState = taskRunning
    ? `<p class="plan-task"><span class="spinner" aria-hidden="true"></span>${IMAGE_STATUS[task.status] ?? task.status}…</p>`
    : taskFailed
      ? `<p class="plan-task error">生成失败：${escapeHtml(plainError(task.error ?? '未知原因'))}</p>`
      : gateBlocked
        ? '<p class="plan-task muted">先把上面的角色定妆照确认完，再生成场景和道具。</p>'
        : '';
  // The costume/set text H3 is told to shoot. It is a different field from the
  // image prompt below: swapping the picture never changed it, which is why
  // shots kept describing the old costume.
  const descriptionText = row.description ?? '';
  const descriptionPreview = descriptionText.length > 24
    ? `${descriptionText.slice(0, 24)}…`
    : descriptionText;
  const descriptionLabel = kind === 'character'
    ? '镜头提示词里的造型描述'
    : kind === 'scene' ? '镜头提示词里的场景描述' : '镜头提示词里的道具描述';
  const librarySynced = kind === 'character' && Boolean(row.variantLabel && row.libraryVariantId);
  const description = `
    <details class="plan-prompt asset-description">
      <summary>${descriptionLabel}${descriptionPreview ? ` · ${escapeHtml(descriptionPreview)}` : ' · 未填写'}</summary>
      <textarea rows="2" maxlength="600" spellcheck="false" data-asset-description="${escapeHtml(subject.key)}" data-variant-id="${escapeHtml(variantId)}"${readOnly ? ' disabled' : ''} placeholder="${kind === 'character' ? '例如：青灰色窄袖官服，束发，腰佩玉牌' : '例如：木构街署，晨光斜照，青石地面'}">${escapeHtml(descriptionText)}</textarea>
      <p class="muted tiny">镜头提示词里的${kind === 'character' ? '服装' : '外观'}描述只来自这里，换图或改下面的生图提示词都不会改它${librarySynced ? '；这套造型的描述会同步到素材库' : ''}。</p>
      ${readOnly ? '' : `<div class="prompt-actions">
        <button class="btn ghost sm" type="button" data-save-description="${escapeHtml(subject.key)}" data-variant-id="${escapeHtml(variantId)}">保存描述</button>
      </div>`}
    </details>
  `;
  const finalPrompt = row.imagePromptFinal || row.imagePrompt || '';
  const customPrompt = Boolean(row.imagePromptCustom);
  const prompt = finalPrompt
    ? `<details class="plan-prompt">
        <summary>最终生图提示词（含画面风格）${customPrompt ? ' · 已自定义' : ''}</summary>
        <textarea rows="9" spellcheck="false" data-image-prompt="${escapeHtml(subject.key)}" data-variant-id="${escapeHtml(variantId)}">${escapeHtml(finalPrompt)}</textarea>
        ${row.imageNegative ? `<p class="muted tiny">负向：${escapeHtml(row.imageNegative)}</p>` : ''}
        <div class="prompt-actions">
          <button class="btn ghost sm" type="button" data-save-image-prompt="${escapeHtml(subject.key)}" data-variant-id="${escapeHtml(variantId)}">保存提示词</button>
          <button class="btn ghost sm" type="button" data-reset-image-prompt="${escapeHtml(subject.key)}" data-variant-id="${escapeHtml(variantId)}"${customPrompt ? '' : ' disabled'}>恢复自动提示词</button>
          <button class="btn ghost sm" type="button" data-copy-image-prompt="${escapeHtml(subject.key)}" data-variant-id="${escapeHtml(variantId)}">复制</button>
        </div>
      </details>`
    : '';
  const lookPrefix = showLookLabel && kind === 'character'
    ? `${variantDisplayLabel(row.variantLabel)} · `
    : '';
  const usedInShots = row.usedInShots ?? [];

  return `
    <p class="asset-meta">${escapeHtml(lookPrefix)}${escapeHtml(requirement)}${escapeHtml(viewText)}${usedInShots.length ? ` · 用于第 ${usedInShots.join('、')} 镜` : ' · 未使用'}</p>
    <div class="asset-shots">${images || '<span class="muted tiny">还没有图片</span>'}</div>
    ${kind === 'character' ? referencePicker(subject, row, variantId, readOnly) : ''}
    ${taskState}
    <div class="asset-card-foot">
      ${tools}
      ${row.inLibrary ? '<span class="muted tiny">已在素材库</span>' : '<span class="muted tiny">上传后自动加入素材库</span>'}
    </div>
    ${description}
    ${prompt}
  `;
}

/** One look (or scene/prop) card: header badges plus the shared body. */
function lookCard(subject, row, options) {
  const kind = row.kind ?? 'character';
  const variantId = rowVariantId(row);
  const approvalRequired = options.approval !== false && Boolean(row.approvalRequired);
  const { pending, html } = lookStatus(row, approvalRequired);
  return `
    <article class="asset-card${row.missing ? ' missing' : ''}${pending ? ' pending' : ''}" data-plan-key="${escapeHtml(subject.key)}" data-variant-id="${escapeHtml(variantId)}">
      <div class="asset-card-head">
        <span class="kind-badge ${escapeHtml(kind)}">${escapeHtml(KIND_LABEL[kind] ?? kind)}</span>
        <b class="asset-name">${escapeHtml(subject.name)}</b>
        ${html}
        ${row.hasAudio ? `<span class="kind-badge" title="说话时附带该角色的声音参考（${row.audioCount ?? 1} 条）">🎙 已配音</span>` : ''}
      </div>
      ${lookBody(row, subject, options)}
    </article>
  `;
}

/** A character with several looks: identity header, look chips, one panel. */
function variantSubjectCard(subject, rows, options) {
  const activeId = activeVariantId(rows, state.assetTab[subject.key]);
  const active = rows.find((row) => rowVariantId(row) === activeId) ?? rows[0];
  const chips = rows.map((row) => {
    const id = rowVariantId(row);
    const approvalRequired = options.approval !== false && Boolean(row.approvalRequired);
    const { pending } = lookStatus(row, approvalRequired);
    const badge = row.missing ? '缺图' : pending ? '待确认' : (row.approved && approvalRequired ? '✓' : '');
    return `<button class="variant-chip${id === activeId ? ' active' : ''}" type="button" role="tab" aria-selected="${id === activeId}" data-variant-tab="${escapeHtml(id)}" data-plan-key="${escapeHtml(subject.key)}">
      <span>${escapeHtml(variantDisplayLabel(row.variantLabel))}</span>
      ${badge ? `<span class="variant-badge">${escapeHtml(badge)}</span>` : ''}
    </button>`;
  }).join('');
  return `
    <article class="asset-card variant-card" data-plan-key="${escapeHtml(subject.key)}" data-variant-card>
      <div class="asset-card-head">
        <span class="kind-badge character">角色</span>
        <b class="asset-name">${escapeHtml(subject.name)}</b>
        <span class="kind-badge">${rows.length} 个造型</span>
        ${subject.hasAudio ? `<span class="kind-badge" title="说话时附带该角色的声音参考（${subject.audioCount ?? 1} 条）">🎙 已配音</span>` : ''}
      </div>
      <div class="variant-chips" role="tablist" aria-label="${escapeHtml(subject.name)}的造型">${chips}</div>
      ${lookBody(active, subject, { ...options, showLookLabel: true })}
    </article>
  `;
}

/** One plan subject: one card per look, with chips when a character has several. */
function subjectCard(subject, options = {}) {
  const looks = (subject.kind ?? 'character') === 'character' && Array.isArray(subject.variants)
    ? subject.variants
    : null;
  if (looks && looks.length > 1) return variantSubjectCard(subject, looks, options);
  return lookCard(subject, looks?.[0] ?? subject, options);
}

function assetGroup(title, note, subjects, options) {
  if (!subjects.length) return '';
  return `
    <section class="asset-group">
      <div class="asset-group-head">
        <h3>${escapeHtml(title)}</h3>
        ${note ? `<p class="muted tiny">${escapeHtml(note)}</p>` : ''}
      </div>
      <div class="asset-cards">${subjects.map((subject) => subjectCard(subject, options)).join('')}</div>
    </section>
  `;
}

function assetPlanBlock(project, { readOnly = false, approval = true } = {}) {
  const plan = project.assetPlan;
  if (!plan?.subjects?.length) {
    return '<p class="muted tiny">还没有角色和场景清单。重新拆解故事后会生成。</p>';
  }
  const groups = groupSubjects(plan.subjects);
  const characterGroup = groups.find((group) => group.kind === 'character');
  const otherGroups = groups.filter((group) => group.kind !== 'character');
  const characters = characterGroup?.items ?? [];
  const others = otherGroups.flatMap((group) => group.items);
  const characterLooks = characters.flatMap((subject) => planVariantRows(subject));
  const multiLook = characterLooks.length > characters.length;
  const approved = characterLooks.filter((row) => (
    approval && row.approvalRequired ? row.approved : row.hasImage
  )).length;
  const imaged = others.filter((subject) => subject.hasImage).length;
  const canGen = Boolean(state.config?.drama?.imageGen) && editable(project) && !readOnly;
  // Auto mode adopts the latest still itself, so the manual ordering gate
  // (confirm every character before scenes) does not apply to its preflight.
  const gateActive = approval && pendingCharactersOf(project).length > 0;
  const unapproved = approval ? (plan.unapproved ?? []) : [];

  const activeTask = state.imageTasks.find((task) => task.projectId === project.id && task.status === 'running')
    ?? state.imageTasks.find((task) => task.projectId === project.id && task.status === 'queued');
  const pending = state.imageTasks.filter((task) => (
    task.projectId === project.id && ['queued', 'running'].includes(task.status)
  )).length;
  const activeName = activeTask?.variantLabel
    ? `${activeTask.name}（${activeTask.variantLabel}）`
    : (activeTask?.name ?? '');
  const taskStrip = activeTask
    ? `<p class="plan-tasks"><span class="spinner" aria-hidden="true"></span>生图队列 ${pending} 张，正在处理「${escapeHtml(activeName)}」。完成后会自动刷新。</p>`
    : '';

  return `
    ${taskStrip}
    ${assetGroup(
      approval
        ? `A. 角色定妆照（${approved}/${characterLooks.length}${multiLook ? ' 个造型' : ''} 已确认）`
        : `A. 角色定妆照（${approved}/${characterLooks.length}${multiLook ? ' 个造型' : ''} 有图）`,
      approval
        ? `先确认每个角色的长相：点「用这张」。每镜只会引用选中的那一张。${multiLook ? '多造型角色每个造型单独确认。' : ''}`
        : `自动生成会用每个角色最新的图；没图的角色会在开始后自动补图。${multiLook ? '每个造型单独出图。' : ''}`,
      characters,
      { readOnly, canGen, gateBlocked: false, approval }
    )}
    ${otherGroups.length
      ? assetGroup(
        `B. 场景与道具（${imaged}/${others.length} 有图）`,
        gateActive
          ? '先把上面的角色定妆照确认完，再来生成场景和道具。'
          : '场景和道具不需要确认：有图就会自动用；一张卡片有多张图时，点「用这张」指定主图。',
        others,
        { readOnly, canGen, gateBlocked: gateActive, approval }
      )
      : ''}
    ${unapproved.length && !isViewing(project) ? `<p class="plan-warning">还有 ${unapproved.length} 个角色造型没有选定妆照：${unapproved.slice(0, 6).map((row) => `「${lookDisplayName(row)}」`).join('、')}。点图片下的「用这张」。</p>` : ''}
  `;
}

// ------------------------------------------------------------------ prompts

/** The exact prompt generation uses, shown outside the editable prompts stage. */
function readonlyPromptBlock(shot, { loadSingle = false } = {}) {
  return `
    <div class="prompt-final">
      <div class="prompt-final-head">
        <span class="muted tiny">画面提示词${shot.promptStale ? ' · 镜头内容或参考图改过，可能过期' : ''}</span>
        <button class="btn ghost sm" type="button" data-copy-shot>复制</button>
        ${loadSingle ? '<button class="btn ghost sm" type="button" data-load-single title="把提示词、参数、参考图和角色音频载入单镜生成页，不会自动开始生成">载入单镜生成页</button>' : ''}
      </div>
      <textarea rows="6" readonly>${escapeHtml(shot.promptFinal ?? '')}</textarea>
    </div>
  `;
}

/** One click reveals every prompt in the current step-4 list. */
function toggleAllShotsButton(project) {
  if (!project.shots.length) return '';
  const all = project.shots.every((shot) => state.expandedShots.has(shot.id));
  return `<button class="btn ghost sm" type="button" data-action="toggle-all-shots">${all ? '收起全部提示词' : '展开全部提示词'}</button>`;
}

function promptBlock(project, shot, locked = false, { regenerate = true, lockHint = ' · 已有视频，删除视频后可改' } = {}) {
  const canEdit = editable(project) && !locked;
  const ro = canEdit ? '' : ' disabled';
  const source = plainPromptSource(shot.promptSource);
  const stale = shot.promptStale ? '<span class="prompt-stale">镜头内容或参考图改过，提示词可能过期</span>' : '';
  return `
    <div class="prompt-final">
      <div class="prompt-final-head">
        <span class="muted tiny">画面提示词 · ${source}${locked ? lockHint : ''}</span>
        ${stale}
        ${regenerate ? `<button class="btn ghost sm" type="button" data-shot-prompt${canEdit ? '' : ' disabled'}>重新生成这一镜</button>` : ''}
        <button class="btn ghost sm" type="button" data-copy-shot>复制</button>
      </div>
      <textarea rows="8" spellcheck="false" data-field="promptFinal"${ro} placeholder="${regenerate ? '点「重新生成这一镜」或上面的「生成全部提示词」' : '可以直接修改；点「重新生成视频」会先保存再覆盖当前视频'}">${escapeHtml(shot.promptFinal ?? '')}</textarea>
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
    flash(`已载入第 ${shot.index} 镜到单镜生成页：${data.images?.length ?? 0} 图 / ${data.audios?.length ?? 0} 音频，确认后点开始生成`);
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
  // The card summary stays in the operator's language; the full production
  // prompt (which may be the English H3 template) is inside the expanded body.
  const text = String(shot.prompt || shot.promptFinal || shot.dialogue || '')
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
    const look = ref.variantLabel ? `（${escapeHtml(ref.variantLabel)}）` : '';
    return `<span class="ref-chip${image ? '' : ' no-image'}">
      ${image ? `<img src="${escapeHtml(image.url)}" alt="">` : ''}
      ${escapeHtml(ref.name)}${look} · ${pictures}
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
    const looks = subject.kind === 'character' ? shotVariantOptions(subject, key) : [];
    const selected = shotVariantValue(shot, key);
    const lookSelect = looks.length
      ? `<select class="variant-select" data-shot-variant="${escapeHtml(key)}" aria-label="${escapeHtml(subject.name)}的造型"${ro || !checked ? ' disabled' : ''}>
          ${looks.map((look) => `<option value="${escapeHtml(look.id)}"${look.id === selected ? ' selected' : ''}>${escapeHtml(look.label)}</option>`).join('')}
        </select>`
      : '';
    return `
      <span class="shot-char">
        <label class="check${unbound ? ' muted' : ''}"${unbound ? ' title="先在角色与场景图里补图，才能绑定到这一镜"' : ''}>
          <input type="checkbox" data-shot-subject="${escapeHtml(key)}" data-subject-id="${escapeHtml(subject.libraryId ?? '')}" ${checked ? 'checked' : ''}${ro}${unbound ? ' disabled' : ''}>
          ${escapeHtml(subject.name)}${unbound ? '（待补图）' : ''}
        </label>
        ${lookSelect}
      </span>
    `;
  }).join('') || '<span class="muted tiny">还没有可绑定的角色或场景</span>';
}

/**
 * Look picker for the prompts stage: a project may pick up a costume from the
 * asset library after its storyboard was confirmed, so the choice must be
 * reachable without going all the way back to the shot editor. Only characters
 * already in the shot with several looks get a selector.
 */
function shotLookPicker(project, shot, ro) {
  const subjects = (project.assetPlan?.subjects ?? []).filter((subject) => (
    subject.kind === 'character'
    && subjectInShot(shot, subject)
    && shotVariantOptions(subject).length
  ));
  if (!subjects.length) return '';
  const rows = subjects.map((subject) => {
    const options = shotVariantOptions(subject);
    const selected = shotVariantValue(shot, subject.key);
    const chosen = options.find((option) => option.id === selected) ?? options[0];
    const planRow = planVariantRows(subject).find((row) => rowVariantId(row) === chosen?.id);
    const unready = planRow && (
      !planRow.hasImage
      || (planRow.approvalRequired && !planRow.approved)
    );
    const warn = unready
      ? `<span class="variant-cap">「${escapeHtml(chosen.label)}」还没${planRow.hasImage ? '采用定妆照' : '定妆图'}，先回资产阶段补上</span>`
      : '';
    return `
      <label class="shot-char">${escapeHtml(subject.name)}
        <select class="variant-select" data-shot-variant="${escapeHtml(subject.key)}" aria-label="${escapeHtml(subject.name)}的造型"${ro}>
          ${options.map((option) => `<option value="${escapeHtml(option.id)}"${option.id === selected ? ' selected' : ''}>${escapeHtml(option.label)}</option>`).join('')}
        </select>
      </label>
      ${warn}
    `;
  }).join('');
  return `
    <div class="shot-chars">
      <span class="muted tiny">本镜造型</span>
      ${rows}
      ${ro ? '' : '<span class="muted tiny">保存后本镜提示词会按新造型自动重建</span>'}
    </div>
  `;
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
      ${speakerId && !known ? '<p class="dialogue-warning">说话人不在本镜：保存时这句会被丢弃。先在本镜勾上该角色，或改说话人。</p>' : ''}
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
  const shotError = shot.error ? plainError(shot.error) : '';
  const generated = result && result.source !== 'upload';
  const canRegenerate = !readOnly
    && Boolean(configCaps().ffmpeg)
    && !busy
    && state.busy.size === 0;
  const info = result
    ? `${generated ? '平台生成' : '已上传'} ${formatDuration(result.duration)} · ${result.width}×${result.height} · ${result.hasAudio ? '有音轨' : '无音轨'}${result.originalName ? ` · ${escapeHtml(result.originalName)}` : ''}`
    : 'mp4，必须带音轨；时长接近镜头脚本，画幅与项目一致';
  const controls = readOnly ? '' : `
    <div class="row wrap">
      <label class="upload-btn">${result ? '换这段视频' : '＋ 选择视频'}
        <input type="file" accept="video/mp4,.mp4" hidden data-shot-video="${escapeHtml(shot.id)}"${busy ? ' disabled' : ''}>
      </label>
      ${result ? '<button class="btn ghost sm danger" type="button" data-shot-video-remove>删除视频</button>' : ''}
      ${canRegenerate ? `<button class="btn ghost sm" type="button" data-shot-regenerate>${result ? '重新生成视频' : '在平台生成这一镜'}</button>` : ''}
    </div>
  `;
  const preview = result && shot.streamUrl
    ? `<video controls preload="none" src="${escapeHtml(shot.streamUrl)}"></video>`
    : '';
  return `
    <div class="dropzone${result ? ' has-file' : ''}${busy ? ' is-busy' : ''}" data-drop-shot="${escapeHtml(shot.id)}">
      <div class="dropzone-main">
        <b>${busy ? '上传并校验中…' : result ? (generated ? '平台生成' : '已上传') : '拖入或选择这一镜的 mp4'}</b>
        <span class="muted tiny">${busy ? '正在检查音轨、时长与画幅' : info}</span>
        ${controls}
        ${error ? `<p class="error">${escapeHtml(plainError(error))}</p>` : ''}
        ${shotError ? `<p class="error">${escapeHtml(shotError)}</p>` : ''}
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
      <div class="shot-chars"><span class="muted tiny">本镜出现</span>${shotSubjectChecks(project, shot, ro)}</div>
      ${shotDialogueEditor(project, shot, ro)}
    `;
  }
  if (stage === 'prompts') {
    return `
      ${shotLookPicker(project, shot, locked || !stageEditable ? ' disabled' : '')}
      ${promptBlock(project, shot, locked || !stageEditable)}
    `;
  }
  if (stage === 'external') {
    return `
      ${readonlyPromptBlock(shot, { loadSingle: true })}
      <div class="shot-refs">${shotReferenceChips(shot)}</div>
    `;
  }
  if (stage === 'videos') {
    const dramaConfig = state.config?.drama ?? {};
    const maxShotSeconds = dramaConfig.maxShotSeconds ?? 12;
    const canEditHere = stageEditable && editable(project);
    const roHere = canEditHere ? '' : ' disabled';
    const stale = shot.videoStale
      ? '<p class="prompt-stale">时长或提示词改过，当前视频还是旧版本；点「重新生成视频」会先保存修改，再覆盖它。</p>'
      : '';
    return `
      <div class="shot-grid">
        <label class="field"><span>时长（2–${maxShotSeconds} 秒）</span><input type="number" min="2" max="${maxShotSeconds}" step="1" value="${shot.duration}" data-field="duration"${roHere}></label>
      </div>
      <p class="muted tiny">改时长后，可点下面的按钮按新时长重排提示词，或直接手改提示词里的 Duration 和时间码。</p>
      <button class="btn ghost sm" type="button" data-rebuild-prompt${roHere}>按新时长重新生成提示词</button>
      ${stale}
      ${promptBlock(project, shot, !canEditHere, { regenerate: false, lockHint: '' })}
      ${shotVideoDropzone(project, shot, !stageEditable || !editable(project))}
    `;
  }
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
  const expanded = state.expandedShots.has(shot.id);

  const externalCheck = stage === 'external'
    ? `<label class="check"><input type="checkbox" data-external-check="${escapeHtml(shot.id)}" ${state.externalChecked.has(shot.id) ? 'checked' : ''}>外部工具已生成</label>`
    : '';
  const shotWorking = ['uploading', 'submitting', 'generating', 'downloading'].includes(shot.status);
  const uploadedLabel = stage === 'videos'
    ? (shot.status === 'done'
      ? `<span class="status-chip ok">${shot.result?.source === 'upload' ? '已上传' : '平台生成'}</span>`
      : shotWorking ? '' : '<span class="status-chip warn">待补视频</span>')
    : '';
  const badges = [
    stage === 'prompts' && shot.promptStale ? '<span class="prompt-stale">可能过期</span>' : '',
    stage === 'videos' && shot.videoStale ? '<span class="prompt-stale">视频待更新</span>' : '',
    shot.error ? '<span class="prompt-stale">生成失败</span>' : '',
    stage === 'videos' && shot.result
      ? `<span class="muted tiny">${formatDuration(shot.result.duration)} · ${shot.result.width}×${shot.result.height}</span>`
      : '',
    stage === 'videos' ? anchorBadge(shot) : ''
  ].join('');
  const tools = stage === 'storyboard' && stageEditable && !locked
    ? `<span class="shot-tools">
        <button class="btn ghost sm" type="button" data-shot-move="up" ${shot.index === 1 ? 'disabled' : ''} title="上一个">↑</button>
        <button class="btn ghost sm" type="button" data-shot-move="down" ${shot.index === project.shots.length ? 'disabled' : ''} title="下一个">↓</button>
        <button class="btn ghost sm danger" type="button" data-shot-delete>删除</button>
      </span>`
    : '';

  const body = expanded
    ? `<div class="shot-body">${shotBody(project, shot, stage, { stageEditable, locked, ro })}</div>`
    : '';

  return `
    <div class="shot-card${expanded ? ' is-open' : ''}" data-shot-id="${escapeHtml(shot.id)}">
      <div class="shot-summary">
        <div class="shot-summary-main">
          <span class="shot-index">第 ${shot.index} 镜</span>
          <span class="pill ${escapeHtml(shot.status)}">${escapeHtml(plainShotState(shot.status))}</span>
          ${uploadedLabel}
          <span class="shot-excerpt">${escapeHtml(shotExcerpt(shot))}</span>
          <span class="muted tiny">${shot.duration} 秒${[shot.framing, shot.angle, shot.movement].filter(Boolean).map((item) => ` · ${escapeHtml(item)}`).join('')}</span>
          ${badges}
          ${externalCheck}
        </div>
        ${tools}
        <button class="btn ghost sm shot-expand" type="button" data-action="toggle-shot" aria-expanded="${expanded}">${expanded ? '收起' : '展开'}</button>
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
    state.current.totalDuration > (state.config?.drama?.maxProjectSeconds ?? 120)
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
      characterVariants: collectShotVariants(shot, state.current.assetPlan?.subjects ?? []),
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

/** Duration declared inside the saved prompt (`Duration: 12s`), or null. */
function promptDurationSeconds(prompt) {
  const match = String(prompt ?? '').match(/^Duration:\s*(\d+(?:\.\d+)?)s\b/m);
  return match ? Number(match[1]) : null;
}

/** Clamp a typed duration to the configured shot range, or null if invalid. */
function clampShotDuration(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  const min = state.config?.drama?.minShotSeconds ?? 2;
  const max = state.config?.drama?.maxShotSeconds ?? 12;
  return Math.min(max, Math.max(min, number));
}

/** Rewrite one shot's prompt even though its clip exists (duration edit flow). */
async function regenerateShotPrompt(shotId) {
  if (!state.current) return;
  await withBusy('prompts', async () => {
    if (state.dirty && !(await saveProject({ silent: true }))) return;
    showDetailError('');
    try {
      const data = await api(`/api/drama/projects/${state.current.id}/prompts`, {
        method: 'POST',
        body: { shotId, allowLocked: true }
      });
      applyProject(data);
      const warnings = data.promptWarnings ?? [];
      toast(warnings.length
        ? `提示词已按新时长重排，注意：${warnings.slice(0, 2).join('；')}`
        : '提示词已按新时长重新生成；当前视频保留，标记为待更新');
      await reloadProjectsOnly();
    } catch (err) {
      showDetailError(err.message);
    }
  });
}

async function generatePrompts(shotId = null) {
  if (!state.current) return;
  const shots = state.current.shots;
  const withPrompt = shots.filter((shot) => String(shot.promptFinal ?? '').trim());
  const edited = withPrompt.filter((shot) => shot.promptSource === 'edited').length;
  if (shotId) {
    const shot = shots.find((item) => item.id === shotId);
    if (shot?.promptFinal && !confirm(`第 ${shot.index} 镜已经有提示词，重新生成会覆盖它。继续？`)) return;
  } else if (withPrompt.length) {
    const detail = edited ? `，其中 ${edited} 镜是你改过的` : '';
    if (!confirm(`会覆盖 ${withPrompt.length} 镜现有提示词${detail}。继续？`)) return;
  }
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
        ? '提示词已确认，逐镜复制到 AI 视频工具生成即可'
        : stage === 'videos' ? '可以逐镜上传或生成视频了' : '';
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

async function generateAllProject() {
  if (!state.current) return;
  if (!state.config?.drama?.ffmpeg) return showDetailError('服务器暂时不能生成视频，请联系管理员');
  if (!editable(state.current)) return;
  await withBusy('generate-all', async () => {
    if (state.dirty && !(await saveProject({ silent: true }))) return;
    showDetailError('');
    try {
      const data = await api(`/api/drama/projects/${state.current.id}/generate`, { method: 'POST' });
      applyProject(data.project);
      await reloadProjectsOnly();
      toast('已开始逐镜生成，完成后会进入检查视频');
    } catch (err) {
      showDetailError(err.message);
    }
  });
}

async function regenerateShotVideo(shot) {
  if (!state.current || !shot) return;
  if (!state.config?.drama?.ffmpeg) return showDetailError('服务器暂时不能生成视频，请联系管理员');
  if (!editable(state.current)) return;
  if (state.busy.size) return;
  const message = shot.result
    ? `重新生成第 ${shot.index} 镜？会先保存刚改的时长/提示词，当前视频会被覆盖，并换一个新的随机种子；成片需要重新合成。同场景后面的镜头可能也要一起重做。`
    : `在平台生成第 ${shot.index} 镜？会先保存刚改的时长/提示词，生成后可以和其他镜头一起合成。`;
  if (!confirm(message)) return;
  await withBusy('regen', async () => {
    if (state.dirty && !(await saveProject({ silent: true }))) return;
    showDetailError('');
    state.panelSig = '';
    renderStage(state.current, { force: true });
    try {
      const data = await api(`/api/drama/projects/${state.current.id}/shots/${shot.id}/regenerate`, {
        method: 'POST'
      });
      applyProject(data.project);
      await reloadProjectsOnly();
      toast(`已开始生成第 ${shot.index} 镜`);
    } catch (err) {
      showDetailError(err.message);
    } finally {
      if (state.current && state.screen === 'project') {
        state.panelSig = '';
        renderStage(state.current, { force: true });
      }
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
  if (!confirm('重新拆解故事会覆盖当前所有镜头（包括已完成的镜头），确认继续？')) return;
  await withBusy('stage', async () => {
    showDetailError('');
    try {
      const project = await api(`/api/drama/projects/${state.current.id}/reanalyze`, { method: 'POST' });
      applyProject(project);
      await reloadProjectsOnly();
      toast('已重新拆解故事');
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
  link.download = `${String(project.title || '镜头提示词').replace(/[\\/:*?"<>|]/g, '_')}.md`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast('已导出提示词');
}

async function uploadShotVideo(shotId, file) {
  if (!state.current || !file || !editable(state.current)) return;
  const currentShot = state.current.shots.find((shot) => shot.id === shotId);
  if (currentShot?.result && !confirm('这一镜已经上传过视频，重新上传会覆盖它。继续？')) return;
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
      toast(`第 ${index} 镜视频已上传并通过检查`);
    } catch (err) {
      state.videoErrors.set(shotId, err.message);
      toast(plainError(err.message), { type: 'error' });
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
  if (!confirm('删除这段视频？镜头会回到待上传状态，可以重新上传。')) return;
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
  if (!confirm('重新剪辑视频？当前成片会被删除，已上传的镜头会保留。')) return;
  await withBusy('reopen', async () => {
    try {
      const project = await api(`/api/drama/projects/${state.current.id}/reopen`, { method: 'POST' });
      applyProject(project);
      await reloadProjectsOnly();
      toast('已回到上传视频这一步');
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

/** Delete straight from the list card; the workspace stays closed. */
async function deleteProjectFromCard(id) {
  const project = state.projects.find((item) => item.id === id);
  if (!project) return;
  if (!canDeleteProject(project)) {
    toast('运行中的项目不能删除，等它停下来再删', { type: 'error' });
    return;
  }
  if (!confirm(`删除项目「${project.title}」？镜头和成片都会删除。`)) return;
  try {
    await api(`/api/drama/projects/${id}`, { method: 'DELETE' });
    if (state.currentId === id) closeWorkspace({ skipConfirm: true });
    toast('项目已删除');
    await reloadProjectsOnly();
  } catch (err) {
    toast(plainError(err.message), { type: 'error' });
  }
}

function openCreateDialog() {
  showError('');
  openModal('drama-create-dialog');
  populateAssetSizeSelects();
  syncCreateMode();
  setTimeout(() => $('drama-story').focus(), 0);
}

export function closeDramaCreateDialog() {
  closeModal('drama-create-dialog');
}

async function createProject() {
  showError('');
  const story = $('drama-story').value.trim();
  if (!story) return showError('请先粘贴故事文本');
  const maxStory = state.config?.drama?.maxStoryChars ?? 12_000;
  if (story.length > maxStory) return showError(`故事超过 ${maxStory} 字`);
  if (!state.config?.drama?.llm) return showError('服务端没有配置 DEEPSEEK_API_KEY');
  if (state.busy.has('create')) return;

  const button = $('drama-create');
  const hint = $('drama-create-hint');
  const mode = selectedMode();
  state.busy.add('create');
  button.disabled = true;
  hint.textContent = 'AI 正在拆解故事、整理角色和场景…';
  try {
    const project = await api('/api/drama/projects', {
      method: 'POST',
      body: {
        title: $('drama-title').value.trim(),
        story,
        characterIds: [...state.selected],
        mode,
        pacing: selectedPacing(),
        stylePreset: $('drama-style').value,
        styleExtra: $('drama-style-extra').value.trim(),
        imageSizes: {
          character: readSizeSelect('character'),
          scene: readSizeSelect('scene'),
          prop: readSizeSelect('prop')
        },
        params: {
          aspect_ratio: $('drama-aspect').value,
          megapixels: Number($('drama-megapixels').value),
          steps: Number($('drama-steps').value)
        }
      }
    });
    await reloadProjectsOnly();
    state.dirty = false;
    closeDramaCreateDialog();
    $('drama-story').value = '';
    $('drama-title').value = '';
    state.selected.clear();
    renderCharPicker();
    openWorkspace(project);
    toast(mode === 'auto'
      ? '镜头脚本已拆好。检查后点「开始自动生成」'
      : '镜头脚本已拆好，逐步确认即可', { timeout: 5000 });
    if (project.warnings?.length) {
      toast(`已生成，注意：${project.warnings.slice(0, 3).join('；')}`);
    }
  } catch (err) {
    showError(err.message);
  } finally {
    state.busy.delete('create');
    button.disabled = !state.config?.drama?.llm;
    syncCreateMode();
    // The workspace was rendered while `create` was still marked busy, so the
    // primary button came out disabled. Re-render once the flag is cleared.
    if (state.current && state.screen === 'project') {
      renderActionBar(state.current);
      syncDetailChrome(state.current);
    }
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

/**
 * Make sure the library record owns the look a plan row describes, then return
 * that library look id. New looks are created from the plan metadata; the plan
 * is re-mapped afterwards so `libraryVariantId` links them.
 */
async function ensureLibraryLook(subject, variantId = DEFAULT_VARIANT_ID) {
  const asset = await ensureLibraryAsset(subject);
  const wanted = variantId || DEFAULT_VARIANT_ID;
  if (wanted === DEFAULT_VARIANT_ID) return { asset, libraryVariantId: DEFAULT_VARIANT_ID };

  const planLook = planVariantRows(subject).find((row) => rowVariantId(row) === wanted) ?? null;
  if (!planLook) throw new Error('这个造型已经不在资产清单里');
  const label = normalizeVariantLabel(planLook.variantLabel ?? '');
  const data = await api('/api/characters');
  const fresh = (data.characters ?? []).find((item) => item.id === asset.id) ?? asset;
  let look = (fresh.variants ?? []).find((item) => normalizeVariantLabel(item.label) === label);
  if (!look) {
    const updated = (await api(`/api/characters/${asset.id}`, {
      method: 'PATCH',
      body: {
        variants: [
          ...(fresh.variants ?? []),
          {
            label,
            description: planLook.description ?? '',
            imagePrompt: planLook.imagePrompt ?? '',
            sheetLayout: planLook.sheetLayout === '2x3' ? '2x3' : '',
            sheetViews: planLook.sheetViews ?? []
          }
        ]
      }
    })).character;
    look = (updated.variants ?? []).find((item) => normalizeVariantLabel(item.label) === label);
  }
  if (!look) throw new Error('造型创建失败，请稍后重试');

  // Re-bind the plan so libraryVariantId points at this look.
  const project = await api(`/api/drama/projects/${state.current.id}/asset-plan`, {
    method: 'PATCH',
    body: { subjectKey: subject.key, libraryId: asset.id }
  });
  state.current = project;
  state.detailSig = detailSig(project);
  await reloadCharacters();
  return { asset, libraryVariantId: look.id };
}

/** Name shown in toasts for the look a plan row addresses. */
function planLookName(subject, variantId = DEFAULT_VARIANT_ID) {
  const row = planVariantRows(subject)
    .find((item) => rowVariantId(item) === (variantId || DEFAULT_VARIANT_ID));
  return lookDisplayName({ name: subject?.name ?? '', variantLabel: row?.variantLabel });
}

async function uploadPlanImage(key, files, view = '', variantId = DEFAULT_VARIANT_ID) {
  if (!files.length) return;
  const subject = findPlanSubject(key);
  if (!subject) return;
  if (state.dirty && !(await saveProject({ silent: true }))) return;
  try {
    const look = await ensureLibraryLook(subject, variantId);
    const body = new FormData();
    for (const file of files) body.append('files', file);
    if (view) body.append('view', view);
    if ((subject.kind ?? 'character') === 'character') {
      body.append('variantId', look.libraryVariantId);
    }
    const res = await api(`/api/characters/${look.asset.id}/images`, { method: 'POST', body });
    await reloadCharacters();
    const adopted = await adoptNewImage(subject, res, variantId);
    await reloadDetail();
    const who = planLookName(subject, variantId);
    flash(adopted
      ? `已上传并自动选用这张作为「${who}」的定妆照；点其他图的「用这张」可以更换`
      : `已添加 ${files.length} 张图到「${who}」`);
  } catch (err) {
    showDetailError(err.message);
  }
}

/** Save an edited image prompt for one look; empty restores the generated one. */
async function savePlanPrompt(key, promptOverride, variantId = DEFAULT_VARIANT_ID) {
  if (!state.current) return;
  if (state.dirty && !(await saveProject({ silent: true }))) return;
  try {
    const project = await api(`/api/drama/projects/${state.current.id}/asset-plan`, {
      method: 'PATCH',
      body: { subjectKey: key, promptOverride, variantId: variantId || DEFAULT_VARIANT_ID }
    });
    applyProject(project);
    flash(promptOverride
      ? '提示词已保存，下次生成这张图会按它执行'
      : '已恢复自动提示词，会重新套用全片风格');
  } catch (err) {
    showDetailError(err.message);
  }
}

/**
 * Save the costume/set text the shot prompt copies. The server rebuilds every
 * stored prompt with it, so no separate "regenerate prompts" click is needed.
 */
async function savePlanDescription(key, description, variantId = DEFAULT_VARIANT_ID) {
  if (!state.current) return;
  if (state.dirty && !(await saveProject({ silent: true }))) return;
  try {
    const project = await api(`/api/drama/projects/${state.current.id}/asset-plan`, {
      method: 'PATCH',
      body: { subjectKey: key, description, variantId: variantId || DEFAULT_VARIANT_ID }
    });
    applyProject(project);
    flash(description
      ? '描述已保存，已生成的镜头提示词也按新描述同步了（手改过的提示词除外）'
      : '描述已清空：镜头提示词会改用素材库里的资产描述，没有就只按参考图和画面内容生成');
  } catch (err) {
    showDetailError(err.message);
  }
}

/** Pin / auto-select / disable the Qwen-Image-Edit reference for one look. */
async function savePlanReference(key, referenceImageId, variantId = DEFAULT_VARIANT_ID) {
  if (!state.current) return;
  if (state.dirty && !(await saveProject({ silent: true }))) return;
  try {
    const project = await api(`/api/drama/projects/${state.current.id}/asset-plan`, {
      method: 'PATCH',
      body: {
        subjectKey: key,
        referenceImageId,
        variantId: variantId || DEFAULT_VARIANT_ID
      }
    });
    applyProject(project);
    flash(referenceImageId === 'none'
      ? '这套造型改为文生图，不再借用参考图'
      : referenceImageId
        ? '参考图已固定；生成时按这张脸换装'
        : '参考图已改为自动：有默认造型采用图时借用它');
  } catch (err) {
    showDetailError(err.message);
  }
}

/** Accept one still as the only image this look contributes to shots. */
async function approvePlanImage(key, imageId, variantId = DEFAULT_VARIANT_ID) {
  if (!state.current || !imageId) return;
  if (state.dirty && !(await saveProject({ silent: true }))) return;
  try {
    const project = await api(`/api/drama/projects/${state.current.id}/asset-plan`, {
      method: 'PATCH',
      body: { subjectKey: key, approvedImageId: imageId, variantId: variantId || DEFAULT_VARIANT_ID }
    });
    const subject = (project.assetPlan?.subjects ?? []).find((item) => item.key === key);
    const what = (subject?.kind ?? 'character') === 'character' ? '定妆照' : '主图';
    applyProject(project);
    flash(`已选用这张作为「${planLookName(subject, variantId)}」的${what}；其他镜头会引用这一张`);
  } catch (err) {
    showDetailError(err.message);
  }
}

/**
 * A fresh upload from the asset stage is almost always the still the user just
 * judged; take it automatically. Failures leave the image pending instead of
 * failing the upload.
 */
async function adoptNewImage(subject, res, variantId = DEFAULT_VARIANT_ID) {
  if (subject?.kind !== 'character' || !subject.approvalRequired) return '';
  const addedIds = Array.isArray(res?.addedIds) ? res.addedIds : [];
  const imageId = addedIds.at(-1);
  if (!imageId || !state.current) return '';
  try {
    const project = await api(`/api/drama/projects/${state.current.id}/asset-plan`, {
      method: 'PATCH',
      body: { subjectKey: subject.key, approvedImageId: imageId, variantId: variantId || DEFAULT_VARIANT_ID }
    });
    state.current = project;
    state.detailSig = detailSig(project);
    return imageId;
  } catch (err) {
    console.warn('[drama] 自动选用新图失败', err);
    return '';
  }
}

function openAssetPicker(key, variantId = DEFAULT_VARIANT_ID) {
  if (!state.config?.r2) return showDetailError('没有配置素材库');
  const subject = findPlanSubject(key);
  if (!subject) return;
  state.pickOpen = true;
  state.pickKey = key;
  state.pickVariantId = variantId || DEFAULT_VARIANT_ID;
  state.pickSelected = null;
  state.pickAssets = [];
  state.pickLoading = true;
  state.pickError = '';
  const views = subject.requiredViews ?? [];
  $('drama-pick-title').textContent = `为「${planLookName(subject, state.pickVariantId)}」选择图片`;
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
      : '<p class="muted pick-empty">素材库里还没有图片，可以先去「角色与素材库」上传。</p>';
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
  const variantId = state.pickVariantId || DEFAULT_VARIANT_ID;
  try {
    const look = await ensureLibraryLook(subject, variantId);
    const body = { assetId: state.pickSelected, view: $('drama-pick-view').value };
    if ((subject.kind ?? 'character') === 'character') body.variantId = look.libraryVariantId;
    const res = await api(`/api/characters/${look.asset.id}/images`, { method: 'POST', body });
    closeAssetPicker();
    await reloadCharacters();
    const adopted = await adoptNewImage(subject, res, variantId);
    await reloadDetail();
    const who = planLookName(subject, variantId);
    flash(adopted
      ? `已选用这张作为「${who}」的定妆照`
      : `已把所选图片加入「${who}」`);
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
  $('character-form').addEventListener('click', (event) => {
    if (event.target.closest('[data-variant-add]')) {
      $('char-variant-rows')?.insertAdjacentHTML('beforeend', variantRowHtml());
      return;
    }
    const remove = event.target.closest('[data-variant-remove]');
    if (remove) remove.closest('[data-variant-row]')?.remove();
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
    const lookOpen = event.target.closest('[data-look-open]');
    if (lookOpen) return openLookStudio(lookOpen.dataset.lookOpen);
    if (event.target.closest('[data-look-close]')) return closeLookStudio();
    if (event.target.closest('[data-look-random]')) return randomLookPrompt();
    if (event.target.closest('[data-look-category-add]')) return addLookCategory();
    if (event.target.closest('[data-look-category-del]')) return deleteLookCategory();
    if (event.target.closest('[data-look-generate]')) return generateLook();
    const lookRegen = event.target.closest('[data-look-regen]');
    if (lookRegen) return regenerateLook(lookRegen.dataset.lookRegen);
    const lookSave = event.target.closest('[data-look-save]');
    if (lookSave) return saveLookJob(lookSave.dataset.lookSave);
    const lookDiscard = event.target.closest('[data-look-discard]');
    if (lookDiscard) return discardLookJob(lookDiscard.dataset.lookDiscard);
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
    const category = event.target.closest('[data-look-category]');
    if (category) {
      state.look.categoryId = category.value;
      state.look.error = '';
      renderCharacters();
      return;
    }
    const reference = event.target.closest('[data-look-ref]');
    if (reference) {
      state.look.referenceImageId = reference.value;
      renderCharacters();
      return;
    }
    const size = event.target.closest('[data-look-size]');
    if (size) {
      state.look.size = size.value;
      state.look.error = '';
      renderCharacters();
      return;
    }
    const imageInput = event.target.closest('[data-char-add]');
    const audioInput = event.target.closest('[data-char-audio-add]');
    if (!imageInput && !audioInput) return;
    const files = [...(imageInput ?? audioInput).files];
    (imageInput ?? audioInput).value = '';
    if (!files.length) return;
    try {
      if (imageInput) {
        await uploadCharacterImages(
          imageInput.dataset.charAdd,
          files,
          imageInput.dataset.variantId ?? ''
        );
      } else {
        await uploadCharacterAudio(audioInput.dataset.charAudioAdd, files);
      }
      if (state.currentId) await reloadDetailSaved();
    } catch (err) {
      showError(err.message);
    }
  });

  $('characters').addEventListener('input', (event) => {
    const field = event.target;
    if (field.matches('[data-look-label]')) state.look.variantLabel = field.value;
    else if (field.matches('[data-look-desc]')) state.look.description = field.value;
    else if (field.matches('[data-look-prompt]')) {
      state.look.prompt = field.value;
      // The button rendered disabled while the prompt was empty; typing has to
      // re-enable it without a full re-render (which would drop the caret).
      updateLookGenerateButton(lookPanelNode());
    }
  });

  // `toggle` does not bubble, so listen in the capture phase.
  $('characters').addEventListener('toggle', onCharFolderToggle, true);

  $('drama-char-picker').addEventListener('change', (event) => {
    const input = event.target.closest('[data-char-check]');
    if (!input) return;
    if (input.checked) state.selected.add(input.value);
    else state.selected.delete(input.value);
  });

  $('drama-megapixels').addEventListener('input', () => {
    $('drama-mp-value').textContent = Number($('drama-megapixels').value).toFixed(2);
  });

  $('drama-open-library').addEventListener('click', openLibrary);
  $('characters-back').addEventListener('click', closeLibrary);
  $('drama-open-create').addEventListener('click', openCreateDialog);
  $('drama-create-cancel').addEventListener('click', closeDramaCreateDialog);
  $('drama-create-close').addEventListener('click', closeDramaCreateDialog);
  $('drama-create-dialog').addEventListener('click', (event) => {
    if (event.target.id === 'drama-create-dialog') closeDramaCreateDialog();
  });
  for (const input of document.querySelectorAll('input[name="drama-mode"]')) {
    input.addEventListener('change', syncCreateMode);
  }

  $('drama-create').addEventListener('click', createProject);

  $('detail-prev').addEventListener('click', () => {
    const stage = $('detail-prev').dataset.stage;
    if (stage) confirmStage(stage);
  });

  window.addEventListener('beforeunload', (event) => {
    if (!state.dirty) return;
    event.preventDefault();
    event.returnValue = '';
  });

  $('detail-style').addEventListener('change', () => saveStyle());
  $('detail-style-extra').addEventListener('change', () => saveStyle());
  $('detail-style-extra').addEventListener('keydown', (event) => {
    if (event.key === 'Enter') saveStyle();
  });
  $('drama-style').addEventListener('change', () => renderStyleHint());

  $('drama-projects').addEventListener('click', (event) => {
    if (event.target.closest('[data-open-create]')) {
      openCreateDialog();
      return;
    }
    const remove = event.target.closest('[data-delete-project]');
    if (remove) {
      deleteProjectFromCard(remove.dataset.deleteProject);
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
    if (button.closest('#detail-actions-extra')) $('detail-more').open = false;

    if (action === 'view-stage') {
      const index = DISPLAY_STEPS.findIndex((step) => step.key === button.dataset.step);
      const actual = displayStepIndex(state.current.stage);
      if (index < 0 || index > actual) return;
      state.viewStage = index === actual
        ? null
        : stageForDisplayStep(button.dataset.step, state.current.stage);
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
      rerenderStageInPlace();
      return;
    }
    if (action === 'toggle-all-shots') {
      const shots = state.current.shots ?? [];
      const all = shots.every((shot) => state.expandedShots.has(shot.id));
      if (all) state.expandedShots.clear();
      else shots.forEach((shot) => state.expandedShots.add(shot.id));
      rerenderStageInPlace();
      return;
    }
    if (action === 'export-prompts') return exportPrompts(state.current);
    if (action === 'reanalyze') return reanalyzeProject();
    if (action === 'add-shot') return addShot();
    if (action === 'gen-asset') return startAssetImages([button.dataset.key]);
    if (action === 'gen-assets-missing') return startAssetImages(null);
    if (action === 'gen-assets-characters') {
      // Only looks without a still: characters that merely await 采用 must be
      // accepted in the thumbnails, not silently regenerated.
      const keys = (state.current?.assetPlan?.missing ?? [])
        .filter((row) => row.kind === 'character')
        .map((row) => row.variantKey ?? row.key);
      return startAssetImages(keys);
    }
    if (action === 'gen-assets-others') {
      const keys = (state.current?.assetPlan?.missing ?? [])
        .filter((row) => row.kind !== 'character')
        .map((row) => row.variantKey ?? row.key);
      return startAssetImages(keys);
    }
    if (action === 'stage') {
      const force = button.dataset.force === '1';
      if (force && !confirm('会跳过没有完成的检查继续。缺图或没确认的角色可能生成失败，确定继续？')) return;
      return confirmStage(button.dataset.stage, force);
    }
    if (action === 'gen-prompts') return generatePrompts();
    if (action === 'gen-prompts-all') return generatePrompts();
    if (action === 'start') return startProject();
    if (action === 'generate-all') return generateAllProject();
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

  // Video-check page: the duration just changed, but the saved prompt still
  // carries the old `Duration:` line, phase ends and dialogue windows. Ask
  // once per combination instead of silently leaving the two out of sync.
  $('detail-shots').addEventListener('change', async (event) => {
    if (!state.current || state.current.stage !== 'videos') return;
    const input = event.target.closest('input[data-field="duration"]');
    if (!input || input.disabled) return;
    const card = input.closest('[data-shot-id]');
    const shot = state.current.shots.find((item) => item.id === card?.dataset.shotId);
    if (!shot) return;
    // The server clamps to the configured range on save; compare the value
    // that will actually be used, not whatever was typed.
    const duration = clampShotDuration(input.value);
    if (duration === null) return;
    const declared = promptDurationSeconds(shot.promptFinal);
    if (declared === null || declared === duration) return;
    const key = `${shot.id}:${duration}:${declared}`;
    if (state.promptDurationAsked.has(key)) return;
    state.promptDurationAsked.add(key);
    const rewrite = confirm(`镜头时长已改为 ${duration} 秒，但提示词里还写着 ${declared} 秒。\n\n要按新时长重新生成这一镜的提示词吗？会覆盖当前提示词；现有视频保留，但会标记为待更新。`);
    if (rewrite) await regenerateShotPrompt(shot.id);
  });

  $('detail-shots').addEventListener('change', (event) => {
    const box = event.target.closest('[data-external-check]');
    if (!box || !state.current) return;
    if (box.checked) state.externalChecked.add(box.dataset.externalCheck);
    else state.externalChecked.delete(box.dataset.externalCheck);
    persistExternalChecked();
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
    if (event.target.closest('[data-shot-regenerate]')) {
      await regenerateShotVideo(shot);
      return;
    }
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
    if (event.target.closest('[data-rebuild-prompt]')) {
      const duration = clampShotDuration(shot.duration) ?? shot.duration;
      if (!confirm(`按当前 ${duration} 秒重新生成第 ${shot.index} 镜的提示词？会覆盖当前提示词；现有视频保留，但会标记为待更新。`)) return;
      await regenerateShotPrompt(id);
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
    const tab = event.target.closest('[data-variant-tab]');
    if (tab) {
      state.assetTab[tab.dataset.planKey] = tab.dataset.variantTab;
      state.panelSig = '';
      renderStage(state.current, { force: true });
      return;
    }
    const preview = event.target.closest('[data-preview-src]');
    if (preview) {
      window.dispatchEvent(new CustomEvent('h3:preview', {
        detail: {
          url: preview.dataset.previewSrc,
          name: preview.dataset.previewName || '参考图',
          kind: 'image'
        }
      }));
      return;
    }
    const approve = event.target.closest('[data-approve-image]');
    if (approve) {
      return approvePlanImage(
        approve.dataset.approveImage,
        approve.dataset.imageId,
        approve.dataset.variantId || DEFAULT_VARIANT_ID
      );
    }
    const pick = event.target.closest('[data-asset-pick]');
    if (pick) {
      return openAssetPicker(pick.dataset.assetPick, pick.dataset.variantId || DEFAULT_VARIANT_ID);
    }
    const savePrompt = event.target.closest('[data-save-image-prompt]');
    if (savePrompt) {
      const box = savePrompt.closest('.plan-prompt')?.querySelector('textarea');
      return savePlanPrompt(
        savePrompt.dataset.saveImagePrompt,
        box?.value ?? '',
        savePrompt.dataset.variantId || DEFAULT_VARIANT_ID
      );
    }
    const saveDescription = event.target.closest('[data-save-description]');
    if (saveDescription) {
      const box = saveDescription.closest('.plan-prompt')?.querySelector('textarea');
      return savePlanDescription(
        saveDescription.dataset.saveDescription,
        box?.value ?? '',
        saveDescription.dataset.variantId || DEFAULT_VARIANT_ID
      );
    }
    const resetPrompt = event.target.closest('[data-reset-image-prompt]');
    if (resetPrompt) {
      return savePlanPrompt(
        resetPrompt.dataset.resetImagePrompt,
        '',
        resetPrompt.dataset.variantId || DEFAULT_VARIANT_ID
      );
    }
    const copy = event.target.closest('[data-copy-image-prompt]');
    if (copy) {
      const subject = findPlanSubject(copy.dataset.copyImagePrompt);
      const variantId = copy.dataset.variantId || DEFAULT_VARIANT_ID;
      const box = copy.closest('.plan-prompt')?.querySelector('textarea');
      const row = planVariantRows(subject)
        .find((item) => rowVariantId(item) === variantId);
      const text = box?.value ?? row?.imagePromptFinal ?? row?.imagePrompt ?? '';
      return copyText(text, `已复制「${planLookName(subject, variantId)}」的最终生图提示词`);
    }
  });

  $('detail-assets').addEventListener('change', (event) => {
    const size = event.target.closest('[data-asset-size]');
    if (size) return saveAssetSize(size.dataset.assetSize, size.value);
    const reference = event.target.closest('[data-asset-reference]');
    if (reference) {
      return savePlanReference(
        reference.dataset.assetReference,
        reference.value,
        reference.dataset.variantId || DEFAULT_VARIANT_ID
      );
    }
    const input = event.target.closest('[data-asset-upload]');
    if (!input) return;
    const files = [...input.files];
    input.value = '';
    if (!files.length) return;
    // Scenes put the view picker inside the same card; characters have none.
    const card = input.closest('.asset-card');
    const view = card?.querySelector('[data-asset-view]')?.value ?? '';
    uploadPlanImage(
      input.dataset.assetUpload,
      files,
      view,
      input.dataset.variantId || DEFAULT_VARIANT_ID
    );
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

  // Look selector: only non-default choices are stored, so default-only shots
  // keep saving exactly the fields they always did.
  if (event.target.dataset.shotVariant !== undefined) {
    const key = event.target.dataset.shotVariant;
    const variantId = event.target.value || DEFAULT_VARIANT_ID;
    const subject = (state.current.assetPlan?.subjects ?? []).find((item) => item.key === key);
    const known = planVariantRows(subject).some((row) => rowVariantId(row) === variantId);
    const map = { ...(shot.characterVariants ?? {}) };
    if (!known || variantId === DEFAULT_VARIANT_ID) delete map[key];
    else map[key] = variantId;
    shot.characterVariants = map;
    state.dirty = true;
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
    if (!event.target.checked && shot.characterVariants?.[key]) {
      const map = { ...shot.characterVariants };
      delete map[key];
      shot.characterVariants = map;
    }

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
    characterVariants: { ...(inherit?.characterVariants ?? {}) },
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
