// Short-drama workbench: asset library, LLM storyboard + asset plan, per-shot
// prompt records, and explicit stage confirmations. Nothing auto-advances in
// manual mode; external generation happens outside the platform.
import { api, escapeHtml, fmtTime, formatDuration, statusLabel } from './lib.js';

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
  config: null,
  characters: [],
  projects: [],
  selected: new Set(),
  current: null,
  currentId: null,
  dirty: false,
  videoBusy: null,
  charEditId: null,
  charSig: '',
  projectSig: '',
  detailSig: '',
  pickOpen: false,
  pickKey: null,
  pickSelected: null,
  pickAssets: [],
  pickLoading: false,
  pickError: ''
};

const newId = () => (globalThis.crypto?.randomUUID
  ? crypto.randomUUID()
  : `tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`);

const characterSig = (list) => list
  .map((character) => `${character.id}:${character.updatedAt}:${character.kind}:${character.images.length}`)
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
  (project.assetPlan?.subjects ?? []).map((subject) => `${subject.key}:${subject.libraryId}:${subject.imageCount}`).join(','),
  project.shots.map((shot) => [
    shot.id,
    shot.status,
    shot.attempts,
    shot.promptUpdatedAt ?? 0,
    (shot.promptFinal ?? '').length,
    shot.error ?? ''
  ].join(':')).join(',')
].join('|');

function showError(message) {
  $('drama-error').textContent = message ?? '';
}

function showDetailError(message) {
  $('detail-error').textContent = message ?? '';
}

function showCharError(message) {
  $('char-error').textContent = message ?? '';
}

function flash(message) {
  $('detail-save-hint').textContent = message ?? (state.dirty ? '有未保存修改' : '');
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
    const stageChanged = summary.stage !== state.current?.stage;
    if (active || summary.status !== state.current?.status || stageChanged) {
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
  if (!drama.ffmpeg) hints.push('ffmpeg 不可用，无法合成成片');
  $('drama-config-hint').textContent = hints.join(' · ') || `单集 ≤${drama.maxProjectSeconds ?? 60} 秒`;

  const create = $('drama-create');
  create.disabled = !drama.llm;
  $('drama-create-hint').textContent = drama.llm
    ? `DeepSeek 拆镜约 10 秒，自动列出资产清单`
    : '先配置 DEEPSEEK_API_KEY';

  $('char-file-hint').textContent = imageHint();
}

function imageHint() {
  const max = state.config?.drama?.characterImagesMax ?? 6;
  return `每个资产最多 ${max} 张；角色建议 1 张六视图板`;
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
  $('char-voice').placeholder = kind === 'character' ? '声音特点（可选）' : '声音特点（仅角色用）';
}

function resetCharacterForm() {
  state.charEditId = null;
  $('character-form').reset();
  $('char-kind').value = 'character';
  $('char-sheet').value = '2x3';
  syncCharKind();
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

async function onCharacterSubmit(event) {
  event.preventDefault();
  showCharError('');
  const kind = $('char-kind').value;
  const name = $('char-name').value.trim();
  const description = $('char-desc').value.trim();
  const voice = kind === 'character' ? $('char-voice').value.trim() : '';
  const sheetLayout = kind === 'character' ? $('char-sheet').value : '';
  const files = [...$('char-files').files];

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
    const mode = project.mode === 'auto' ? '自动' : stageLabel(project.stage);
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

async function reloadDetail() {
  if (!state.currentId) return;
  const project = await api(`/api/drama/projects/${state.currentId}`);
  state.dirty = false;
  applyDetail(project, { force: true });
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
  renderStepper(project);
  $('detail-actions').innerHTML = actionButtons(project);
  $('detail-final').innerHTML = finalBlock(project);
  $('detail-assets').innerHTML = assetPlanBlock(project);
  $('detail-shots').innerHTML = project.shots.map((shot) => shotCard(project, shot)).join('');

  const canEdit = editable(project);
  $('detail-save').classList.toggle('hidden', !canEdit);
  $('detail-add-shot').classList.toggle('hidden', !canEdit);
  $('detail-generate-prompts').classList.toggle('hidden', !canEdit);
  $('detail-copy-prompts').classList.toggle('hidden', !project.shots.some((shot) => shot.promptFinal));
  $('detail-duration').textContent = durationLine(project);
  $('detail-duration').classList.toggle('over', project.totalDuration > (state.config?.drama?.maxProjectSeconds ?? 60));
  $('detail-save-hint').textContent = state.dirty ? '有未保存修改' : '';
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
  const current = stageIndex(project.stage);
  container.innerHTML = MANUAL_STAGES.map((item, index) => {
    const cls = index < current ? 'done' : index === current ? 'current' : '';
    return `<span class="step ${cls}">${escapeHtml(item.label)}</span>`;
  }).join('');
}

function actionButtons(project) {
  const buttons = [];
  const active = ACTIVE.has(project.status);
  const canEdit = EDITABLE.has(project.status);

  if (project.mode === 'manual') {
    if (canEdit) {
      if (project.stage === 'storyboard') {
        buttons.push('<button class="primary small" type="button" data-action="stage" data-stage="assets">确认分镜 → 资产</button>');
      } else if (project.stage === 'assets') {
        buttons.push('<button class="primary small" type="button" data-action="stage" data-stage="prompts">确认资产 → 提示词</button>');
        buttons.push('<button class="ghost small" type="button" data-action="stage" data-stage="prompts" data-force="1">跳过缺失</button>');
      } else if (project.stage === 'prompts') {
        buttons.push('<button class="ghost small" type="button" data-action="gen-prompts">生成全部提示词</button>');
        buttons.push('<button class="primary small" type="button" data-action="stage" data-stage="external">确认提示词 → 外部生成</button>');
      } else if (project.stage === 'external') {
        buttons.push('<button class="ghost small" type="button" data-action="stage" data-stage="prompts">← 返回修改提示词</button>');
        buttons.push('<button class="primary small" type="button" data-action="stage" data-stage="videos">外部生成完成 → 回传视频</button>');
      } else if (project.stage === 'videos') {
        buttons.push('<button class="ghost small" type="button" data-action="stage" data-stage="prompts">← 返回修改提示词</button>');
        const pending = project.shots.filter((shot) => shot.status !== 'done').length;
        const ready = pending === 0 && state.config?.drama?.ffmpeg;
        if (pending) buttons.push(`<span class="muted tiny">还有 ${pending} 镜未回传</span>`);
        if (pending === 0 && !state.config?.drama?.ffmpeg) {
          buttons.push('<span class="muted tiny">服务器未安装 ffmpeg，无法合成</span>');
        }
        buttons.push(`<button class="primary small" type="button" data-action="assemble"${ready ? '' : ' disabled'}>合成成片</button>`);
      }
    } else if (project.status === 'done') {
      buttons.push('<button class="ghost small" type="button" data-action="reopen">重新编辑视频</button>');
      const disabled = state.config?.drama?.ffmpeg ? '' : ' disabled';
      buttons.push(`<button class="ghost small" type="button" data-action="assemble"${disabled}>重新合成</button>`);
    }
  } else {
    const done = allDone(project);
    if (canEdit) {
      const label = done ? '合成成片' : project.status === 'draft' ? '开始生成' : '继续生成';
      const disabled = state.config?.drama?.ffmpeg ? '' : ' disabled';
      buttons.push(`<button class="primary small" type="button" data-action="start"${disabled}>${label}</button>`);
    }
    if (active) buttons.push('<button class="ghost small" type="button" data-action="cancel">取消</button>');
    if (done && !active && !canEdit) {
      buttons.push('<button class="ghost small" type="button" data-action="assemble">重新合成</button>');
    }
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

// ------------------------------------------------------------------ asset plan

function planViews(subject) {
  if (subject.kind === 'scene') {
    return subject.requiredViews?.length ? subject.requiredViews : subject.sheetViews;
  }
  if (subject.kind === 'character' && subject.sheet) return subject.sheetViews;
  return [];
}

function assetPlanBlock(project) {
  const plan = project.assetPlan;
  if (!plan?.subjects?.length) {
    return '<p class="muted tiny">还没有资产清单。重新拆镜后会自动生成。</p>';
  }
  const missing = plan.missing ?? [];
  const warning = missing.length
    ? `<p class="plan-warning">还有 ${missing.length} 个资产没有图片：${missing
      .slice(0, 6).map((subject) => `${KIND_LABEL[subject.kind] ?? '资产'}「${subject.name}」`).join('、')}
      ${missing.length > 6 ? '…' : ''}。补图后本镜提示词才能引用它们。</p>`
    : '';

  const rows = plan.subjects.map((subject) => {
    const kind = subject.kind ?? 'character';
    const views = planViews(subject);
    const viewText = views.length
      ? ` · ${views.map((view) => VIEW_LABEL[view] ?? view).join(' / ')}`
      : '';
    const requirement = kind === 'character'
      ? (subject.sheet ? '六视图角色板（一张图，2×3）' : '角色参考图')
      : kind === 'scene' ? '场景图（可按视角分张上传）' : '道具图';
    const thumbs = subject.images.map((image) => `
      <span class="plan-thumb-item">
        <span class="thumb" title="${escapeHtml((image.view ? (VIEW_LABEL[image.view] ?? image.view) : '') || image.originalName || '')}">
          <img src="${escapeHtml(image.url)}" alt="${escapeHtml(subject.name)}" loading="lazy">
        </span>
        ${image.view ? `<span class="plan-view">${escapeHtml(VIEW_LABEL[image.view] ?? image.view)}</span>` : ''}
      </span>
    `).join('');
    const upload = `
      <label class="upload-btn small">＋ 图片
        <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden data-asset-upload="${escapeHtml(subject.key)}">
      </label>
    `;
    const pick = state.config?.r2
      ? `<button class="ghost small" type="button" data-asset-pick="${escapeHtml(subject.key)}">从我的资产选择</button>`
      : '';
    const viewPicker = kind === 'scene' && views.length
      ? `<select class="char-kind" data-asset-view="${escapeHtml(subject.key)}" aria-label="这张图的视角">
          <option value="">不标注视角</option>
          ${views.map((view) => `<option value="${escapeHtml(view)}">${escapeHtml(VIEW_LABEL[view] ?? view)}</option>`).join('')}
        </select>`
      : '';
    const libraryState = subject.inLibrary
      ? '<span class="muted tiny">已在资产库</span>'
      : '<span class="muted tiny">上传 / 选择后自动加入资产库</span>';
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
        </div>
        <div class="plan-thumbs">${thumbs || '<span class="muted tiny">还没有图片</span>'}</div>
        <div class="plan-actions">${upload}${viewPicker}${pick}${libraryState}</div>
        ${prompt}
      </div>
    `;
  }).join('');

  return `
    <div class="plan-head">
      <b>资产清单</b>
      <span class="muted tiny">${plan.summary.withImage}/${plan.summary.total} 项有图${plan.summary.missing ? ` · 缺 ${plan.summary.missing}` : ''}</span>
    </div>
    ${warning}
    ${rows}
  `;
}

// ------------------------------------------------------------------ prompts

function promptBlock(project, shot, locked = false) {
  const canEdit = editable(project) && !locked;
  const ro = canEdit ? '' : ' disabled';
  const source = shot.promptSource === 'edited' ? '已手改' : shot.promptSource === 'auto' ? '自动生成' : '还没生成';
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
    area.value = text;
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  flash(message);
  return true;
}

function allPromptsText(project) {
  const parts = [`# ${project.title}`, ''];
  for (const shot of project.shots) {
    parts.push(`## 镜头 ${shot.index} · ${shot.duration} 秒${shot.framing ? ` · ${shot.framing}` : ''}${shot.angle ? ` · ${shot.angle}` : ''}`);
    parts.push(shot.promptFinal || '（还没有生成提示词）');
    parts.push('');
  }
  return parts.join('\n');
}

// ------------------------------------------------------------------ shot card

function videoBlock(project, shot) {
  if (project.mode !== 'manual' || !editable(project)) return '';
  if (stageIndex(project.stage) < stageIndex('videos')) return '';
  const result = shot.result;
  const busy = state.videoBusy === shot.id;
  const info = result
    ? `已回传 ${formatDuration(result.duration)} · ${result.width}×${result.height} · ${result.hasAudio ? '有音轨' : '无音轨'}${result.originalName ? ` · ${escapeHtml(result.originalName)}` : ''}`
    : 'mp4，必须带音轨；时长接近分镜，画幅与项目一致';
  return `
    <div class="shot-video">
      <div class="shot-video-row">
        <label class="upload-btn small">${result ? '换这段视频' : '回传视频'}
          <input type="file" accept="video/mp4,.mp4" data-shot-video="${escapeHtml(shot.id)}"${busy ? ' disabled' : ''}>
        </label>
        ${result ? '<button class="ghost small" type="button" data-shot-video-remove>删除视频</button>' : ''}
        <span class="muted tiny">${busy ? '上传并校验中…' : info}</span>
      </div>
    </div>
  `;
}

function shotCard(project, shot) {
  const canEdit = editable(project);
  const locked = shot.status === 'done';
  const ro = canEdit && !locked ? '' : ' disabled';

  const refChips = (shot.references ?? []).map((ref) => {
    const image = ref.images?.[0];
    const pictures = ref.pictureStart === ref.pictureEnd
      ? `P${ref.pictureStart}`
      : `P${ref.pictureStart}-${ref.pictureEnd}`;
    return `<span class="ref-chip${image ? '' : ' no-image'}">
      ${image ? `<img src="${escapeHtml(image.url)}" alt="">` : ''}
      ${escapeHtml(ref.name)} · ${pictures}
    </span>`;
  }).join('') || '<span class="muted tiny">本镜还没有可用参考图</span>';

  const subjects = (project.assetPlan?.subjects ?? []).map((subject) => {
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

  const speakerOptions = (project.assetPlan?.subjects ?? [])
    .filter((subject) => subject.kind === 'character' && subject.libraryId && (shot.characterIds ?? []).includes(subject.libraryId))
    .map((subject) => `<option value="${escapeHtml(subject.libraryId)}" ${shot.speakerId === subject.libraryId ? 'selected' : ''}>${escapeHtml(subject.name)}</option>`)
    .join('');

  const preview = shot.status === 'done' && shot.streamUrl
    ? `<video controls preload="none" src="${escapeHtml(shot.streamUrl)}"></video>`
    : '';
  const controls = canEdit && !locked ? `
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
        <span class="muted tiny">${shot.duration} 秒 · ${escapeHtml(shot.framing || '未写景别')} · ${escapeHtml(shot.angle || '未写机位')} · seed ${shot.seed}</span>
        ${controls}
      </div>
      ${shot.error ? `<p class="error tiny">${escapeHtml(shot.error)}</p>` : ''}
      ${preview}
      ${videoBlock(project, shot)}
      <div class="shot-refs">${refChips}</div>
      <label class="field">
        <span>画面描述</span>
        <textarea rows="3" data-field="prompt"${ro}>${escapeHtml(shot.prompt)}</textarea>
      </label>
      <div class="shot-grid">
        <label class="field"><span>时长（2–15 秒）</span><input type="number" min="2" max="15" step="1" value="${shot.duration}" data-field="duration"${ro}></label>
        <label class="field"><span>景别</span><input type="text" maxlength="40" value="${escapeHtml(shot.framing ?? '')}" data-field="framing"${ro}></label>
        <label class="field"><span>机位</span><input type="text" maxlength="40" value="${escapeHtml(shot.angle ?? '')}" data-field="angle"${ro}></label>
        <label class="field"><span>说话人</span><select data-field="speakerId"${ro}><option value="">（无台词）</option>${speakerOptions}</select></label>
        <label class="field"><span>台词</span><input type="text" maxlength="1000" value="${escapeHtml(shot.dialogue)}" data-field="dialogue"${ro}></label>
        <label class="field"><span>环境声</span><input type="text" maxlength="1000" value="${escapeHtml(shot.sound)}" data-field="sound"${ro}></label>
        <label class="field"><span>种子</span><input type="number" min="0" step="1" value="${shot.seed}" data-field="seed"${ro}></label>
      </div>
      <div class="shot-chars"><span class="muted tiny">本镜资产</span>${subjects}</div>
      ${promptBlock(project, shot, locked)}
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
    subjectKeys: [...(shot.subjectKeys ?? [])],
    speakerId: shot.speakerId ?? null,
    framing: shot.framing ?? '',
    angle: shot.angle ?? '',
    dialogue: shot.dialogue,
    sound: shot.sound,
    seed: Number(shot.seed),
    promptFinal: shot.promptFinal ?? ''
  }));
}

async function saveProject({ silent = false } = {}) {
  if (!state.current || !editable(state.current)) return true;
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
    if (!silent) flash('已保存');
    return true;
  } catch (err) {
    showDetailError(err.message);
    return false;
  } finally {
    $('detail-save').disabled = false;
  }
}

async function generatePrompts(shotId = null) {
  if (!state.current) return;
  if (state.dirty && !(await saveProject({ silent: true }))) return;
  try {
    const data = await api(`/api/drama/projects/${state.current.id}/prompts`, {
      method: 'POST',
      body: shotId ? { shotId } : {}
    });
    state.current = data;
    state.detailSig = detailSig(data);
    renderDetail();
    const warnings = data.promptWarnings ?? [];
    flash(warnings.length ? `已生成，注意：${warnings.slice(0, 2).join('；')}` : '提示词已生成并保存');
    await reloadProjectsOnly();
  } catch (err) {
    showDetailError(err.message);
  }
}

async function confirmStage(stage, force = false) {
  if (!state.current) return;
  if (state.dirty && !(await saveProject({ silent: true }))) return;
  try {
    const project = await api(`/api/drama/projects/${state.current.id}/confirm`, {
      method: 'POST',
      body: { stage, force }
    });
    state.current = project;
    state.detailSig = detailSig(project);
    renderDetail();
    flash(stage === 'external'
      ? '提示词已确认，逐条复制到外部生成即可'
      : stage === 'videos' ? '可以逐镜回传视频了' : '');
    await reloadProjectsOnly();
  } catch (err) {
    showDetailError(err.message);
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
  if (!state.config?.drama?.ffmpeg) return showDetailError('服务器未安装 ffmpeg，无法合成');
  if (state.dirty && !(await saveProject({ silent: true }))) return;
  try {
    await api(`/api/drama/projects/${state.current.id}/assemble`, { method: 'POST' });
    flash('已开始合成，完成后会显示成片');
    setTimeout(() => openProject(state.currentId, { force: true }), 1200);
  } catch (err) {
    showDetailError(err.message);
  }
}

async function uploadShotVideo(shotId, file) {
  if (!state.current || !file || !editable(state.current)) return;
  if (!/\.mp4$/i.test(file.name)) return showDetailError('只支持 mp4 视频');
  const maxMb = state.config?.maxUploadMb ?? 100;
  if (file.size > maxMb * 1024 * 1024) {
    return showDetailError(`视频超过 ${maxMb} MB`);
  }
  if (state.dirty && !(await saveProject({ silent: true }))) return;

  state.videoBusy = shotId;
  showDetailError('');
  renderShotsOnly();
  const body = new FormData();
  body.append('video', file);
  try {
    const project = await api(`/api/drama/projects/${state.current.id}/shots/${shotId}/video`, {
      method: 'POST',
      body
    });
    state.current = project;
    state.detailSig = detailSig(project);
    renderDetail();
    await reloadProjectsOnly();
    const index = project.shots.find((shot) => shot.id === shotId)?.index ?? '';
    flash(`第 ${index} 镜视频已回传并校验通过`);
  } catch (err) {
    showDetailError(err.message);
  } finally {
    state.videoBusy = null;
    if (state.current) renderShotsOnly();
  }
}

async function removeShotVideo(shotId) {
  if (!state.current || !editable(state.current)) return;
  if (!confirm('删除这段回传视频？镜头会回到未回传状态，可以重新上传。')) return;
  try {
    const project = await api(`/api/drama/projects/${state.current.id}/shots/${shotId}/video`, {
      method: 'DELETE'
    });
    state.current = project;
    state.detailSig = detailSig(project);
    renderDetail();
    await reloadProjectsOnly();
    flash('已删除该镜视频');
  } catch (err) {
    showDetailError(err.message);
  }
}

async function reopenProject() {
  if (!state.current || state.current.mode !== 'manual') return;
  if (!confirm('重新编辑视频？当前成片会被删除，已回传的镜头保留。')) return;
  try {
    const project = await api(`/api/drama/projects/${state.current.id}/reopen`, { method: 'POST' });
    state.current = project;
    state.detailSig = detailSig(project);
    renderDetail();
    await reloadProjectsOnly();
    flash('已回到回传视频阶段');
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
  hint.textContent = '模型拆分镜并整理资产中…';
  try {
    const project = await api('/api/drama/projects', {
      method: 'POST',
      body: {
        story,
        characterIds: [...state.selected],
        mode: $('drama-mode').value,
        targetSeconds: Number($('drama-target').value) || 0,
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
    await api(`/api/characters/${asset.id}/images`, { method: 'POST', body });
    await reloadCharacters();
    await reloadDetail();
    flash(`已添加 ${files.length} 张图到「${subject.name}」`);
  } catch (err) {
    showDetailError(err.message);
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
  $('drama-asset-dialog').classList.remove('hidden');
  renderAssetPicker();
  loadPickAssets();
}

function closeAssetPicker() {
  state.pickOpen = false;
  state.pickLoading = false;
  $('drama-asset-dialog').classList.add('hidden');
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
    await api(`/api/characters/${asset.id}/images`, {
      method: 'POST',
      body: { assetId: state.pickSelected, view: $('drama-pick-view').value }
    });
    closeAssetPicker();
    await reloadCharacters();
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

  $('drama-projects').addEventListener('click', (event) => {
    const button = event.target.closest('[data-project]');
    if (button) openProject(button.dataset.project);
  });

  $('detail-actions').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-action]');
    if (!button || !state.current) return;
    const action = button.dataset.action;
    if (action === 'stage') return confirmStage(button.dataset.stage, button.dataset.force === '1');
    if (action === 'gen-prompts') return generatePrompts();
    if (action === 'start') return startProject();
    if (action === 'cancel') return cancelProject();
    if (action === 'assemble') return assembleProject();
    if (action === 'reopen') return reopenProject();
    if (action === 'rename') return renameProject();
    if (action === 'delete') return deleteProject();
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
    if (!editable(state.current)) return;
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

  $('detail-assets').addEventListener('click', (event) => {
    if (!state.current) return;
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
  if (event.target.closest('[data-shot-video]')) return;
  const card = event.target.closest('[data-shot-id]');
  if (!card) return;
  const shot = state.current.shots.find((item) => item.id === card.dataset.shotId);
  if (!shot) return;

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

      // Keep the speaker dropdown in step without re-rendering the whole shot.
      if (key.startsWith('character:')) {
        const select = card.querySelector('select[data-field="speakerId"]');
        if (select) {
          const existing = [...select.options].find((option) => option.value === id);
          if (event.target.checked && !existing) {
            const subject = findPlanSubject(key);
            select.add(new Option(subject?.name ?? key, id));
          } else if (!event.target.checked && existing) {
            existing.remove();
          }
          select.value = shot.speakerId ?? '';
        }
      }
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
  const inherit = state.current.shots.at(-1);
  state.current.shots.push({
    id: newId(),
    index: state.current.shots.length + 1,
    status: 'pending',
    prompt: '',
    dialogue: '',
    sound: '',
    duration: 6,
    seed: Math.floor(Math.random() * 2 ** 48),
    framing: '',
    angle: '',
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
  });
  state.dirty = true;
  renderShotsOnly();
}
