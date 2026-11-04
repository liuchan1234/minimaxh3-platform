// Novel workspace. One linear chain: outline -> characters -> volume outline
// -> chapter plan -> prose. Every artifact is editable; generation replays the
// whole chain so "按照以上设定" sees exactly what came before.

import {
  api,
  closeModal,
  escapeHtml,
  openModal,
  toast,
  topModal,
  trapFocus
} from './lib.js';

const $ = (id) => document.getElementById(id);

const STAGE_META = {
  outline: {
    label: '故事总纲',
    hint: '先定主线、卷末钩子和爽点节奏。后面的所有生成都以它为地基。'
  },
  characters: {
    label: '人物设定',
    hint: '按出场顺序整理主要人物，统一名字、外貌锚点和说话方式。'
  },
  volume: {
    label: '卷纲',
    hint: '把总纲里的这一卷拆成具体的章节事件和每章结尾钩子。'
  },
  chapterPlan: {
    label: '章纲',
    hint: '为一批章节生成爆款标题、核心事件和伏笔。'
  },
  writing: {
    label: '正文',
    hint: '按章纲和前面已写的正文续写；每次生成都会带上全部前文。'
  }
};

const STAGE_ORDER = ['outline', 'characters', 'volume', 'chapterPlan', 'writing'];

const CHAPTER_STATE = {
  empty: { label: '未写', cls: '' },
  draft: { label: '草稿', cls: 'writing' },
  final: { label: '已定稿', cls: 'done' }
};

const state = {
  projects: [],
  config: null,
  project: null,
  stage: 'outline',
  activeChapter: 1,
  editingId: null,
  promptNode: null,
  promptInfo: null,
  busy: false,
  timer: null,
  saveTimer: null,
  artifactTimer: null,
  saveChain: Promise.resolve(),
  version: 0,
  dirty: false
};

const trim = (value) => String(value ?? '').trim();
const rawOf = (key) => trim(state.project?.artifacts?.[key]?.raw);

function countWords(text) {
  return Array.from(String(text ?? '').replace(/\s+/g, '')).length;
}

function chapterAt(index) {
  return (state.project?.chapters ?? []).find((item) => item.index === Number(index)) ?? null;
}

function fmtElapsed(ms) {
  const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  return total >= 60 ? `${Math.floor(total / 60)} 分 ${total % 60} 秒` : `${total} 秒`;
}

function fmtNumber(value) {
  const number = Number(value) || 0;
  if (number >= 10_000) return `${(number / 10_000).toFixed(number % 10_000 ? 1 : 0)} 万`;
  return String(number);
}

function chapterIndexLabel(index) {
  return `第 ${index} 章`;
}

// ------------------------------------------------------------------ auth

function showLogin() {
  state.project = null;
  $('app').classList.add('hidden');
  $('login').classList.remove('hidden');
  $('password').focus();
}

async function startApp() {
  $('login').classList.add('hidden');
  $('app').classList.remove('hidden');
  setMenu(false);
  await loadProjects();
  const id = new URLSearchParams(window.location.search).get('id');
  if (id) await openProject(id, { replace: true });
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

async function logout() {
  await fetch('/api/logout', { method: 'POST' }).catch(() => {});
  state.projects = [];
  state.project = null;
  history.replaceState({}, '', '/novel');
  showLogin();
}

window.addEventListener('app:unauthorized', showLogin);

// ------------------------------------------------------------------ list

async function loadProjects() {
  try {
    const data = await api('/api/novels');
    state.projects = data.projects ?? [];
    state.config = data.config ?? {};
    renderProjects();
    const bits = [`共 ${state.projects.length} 部`];
    if (state.config.model) bits.push(`模型 ${state.config.model}`);
    if (!state.config.llmEnabled) bits.push('服务端未配置 DEEPSEEK_API_KEY，只能手写');
    $('novel-list-status').textContent = bits.join(' · ');
    if (!state.config.llmEnabled) $('novel-list-status').classList.add('error');
    else $('novel-list-status').classList.remove('error');
  } catch (err) {
    $('novel-list-status').textContent = err.message;
    $('novel-list-status').classList.add('error');
    toast(err.message, { type: 'error' });
  }
}

function renderProjects() {
  const root = $('novel-projects');
  if (!state.projects.length) {
    root.innerHTML = '<div class="novel-empty">还没有小说。点右上角「新建小说」，从一句话创意开始。</div>';
    return;
  }
  root.innerHTML = state.projects.map((project) => {
    const total = Math.max(1, project.progress?.total || 0);
    const written = project.progress?.written || 0;
    const pct = Math.min(100, Math.round((written / total) * 100));
    const step = Math.max(0, STAGE_ORDER.indexOf(project.stage));
    const label = stageLabel(project);
    return `<article class="card novel-card">
      <div class="novel-card-meta">
        <span class="novel-status-chip">第 ${step + 1} 步 · ${escapeHtml(label)}</span>
        <span class="muted tiny">${escapeHtml(project.genre)} · ${escapeHtml(project.audience)}</span>
      </div>
      <h2 title="${escapeHtml(project.title)}">${escapeHtml(project.title)}</h2>
      <p class="novel-card-excerpt">${escapeHtml(project.brief || '还没有简介')}</p>
      <div class="novel-progress" data-progress="${pct}"><span></span></div>
      <div class="novel-card-foot">
        <span class="muted tiny">${written} / ${total} 章 · ${fmtNumber(project.wordCount)} 字</span>
        <button class="btn primary sm" type="button" data-open="${escapeHtml(project.id)}">继续创作</button>
      </div>
    </article>`;
  }).join('');

  for (const bar of root.querySelectorAll('[data-progress]')) {
    const pct = Math.max(0, Math.min(100, Number(bar.dataset.progress) || 0));
    const fill = bar.firstElementChild;
    if (fill) fill.style.width = `${pct}%`;
  }
}

function stageLabel(project) {
  if (project.stage === 'writing') return '写正文';
  return STAGE_META[project.stage]?.label ?? '故事总纲';
}

function showList() {
  state.project = null;
  state.stage = 'outline';
  state.activeChapter = 1;
  $('novel-workspace').classList.add('hidden');
  $('novel-list-view').classList.remove('hidden');
  history.replaceState({}, '', '/novel');
  return loadProjects();
}

// ------------------------------------------------------------------ workspace

async function openProject(id, { replace = false } = {}) {
  try {
    const data = await api(`/api/novels/${encodeURIComponent(id)}`);
    state.project = data.project;
    state.stage = data.project.stage;
    state.activeChapter = firstOpenChapter();
    state.version = 0;
    state.dirty = false;
    state.saveChain = Promise.resolve();
    history[replace ? 'replaceState' : 'pushState']({}, '', `/novel?id=${encodeURIComponent(id)}`);
    $('novel-list-view').classList.add('hidden');
    $('novel-workspace').classList.remove('hidden');
    renderAll();
    window.scrollTo({ top: 0 });
  } catch (err) {
    toast(err.message, { type: 'error' });
    await showList();
  }
}

function firstOpenChapter() {
  const chapters = state.project?.chapters ?? [];
  const empty = chapters.find((chapter) => !trim(chapter.content));
  return (empty ?? chapters.at(-1))?.index ?? 1;
}

function stageInfo(key) {
  const project = state.project;
  if (key === 'chapter') return { label: '正文', hint: '' };
  if (key === 'volume') {
    return {
      ...STAGE_META.volume,
      label: `第 ${project.artifacts.volume.volume} 卷卷纲`
    };
  }
  if (key === 'chapterPlan') {
    const { from, to } = project.artifacts.chapterPlan;
    return { ...STAGE_META.chapterPlan, label: `第 ${from}–${to} 章章纲` };
  }
  return STAGE_META[key] ?? { label: key, hint: '' };
}

function metaText() {
  const project = state.project;
  const settings = project.settings;
  const progress = project.progress ?? {};
  const bits = [
    `${settings.genre} · ${settings.audience} · ${settings.tone}`,
    `目标 ${Math.round(settings.targetWords / 10_000)} 万字 · ${settings.volumes} 卷 × ${settings.chaptersPerVolume} 章 · 每章约 ${settings.wordsPerChapter} 字`,
    `已写 ${progress.written ?? 0} / ${progress.total ?? 0} 章 · ${fmtNumber(progress.words ?? 0)} 字`
  ];
  if (state.config?.model) bits.push(`模型 ${state.config.model}`);
  return bits.join(' ｜ ');
}

function renderAll() {
  if (!state.project) return;
  renderChrome();
  renderMain();
}

function renderChrome() {
  const project = state.project;
  if (!project) return;
  $('novel-title').textContent = project.title;
  $('novel-meta').textContent = metaText();
  renderStepper();
  renderChapters();
}

function renderStepper() {
  const project = state.project;
  const done = {
    outline: Boolean(rawOf('outline')),
    characters: Boolean(rawOf('characters')),
    volume: Boolean(rawOf('volume')),
    chapterPlan: Boolean(rawOf('chapterPlan')),
    writing: (project.progress?.written ?? 0) > 0
  };
  $('novel-stepper').innerHTML = STAGE_ORDER.map((key, index) => {
    const active = state.stage === key;
    const mark = done[key] ? '✓' : String(index + 1);
    return `<button class="novel-step${active ? ' active' : ''}${done[key] ? ' done' : ''}"
      type="button" data-stage="${key}"${active ? ' aria-current="step"' : ''}>
      <span class="novel-step-dot">${mark}</span>
      <span>${escapeHtml(stageInfo(key).label)}</span>
    </button>`;
  }).join('');
}

function renderChapters() {
  const project = state.project;
  const root = $('novel-chapters');
  const started = Boolean(rawOf('chapterPlan'))
    || project.chapters.some((chapter) => trim(chapter.plan) || trim(chapter.content));
  if (!started) {
    root.innerHTML = '';
    return;
  }
  const written = project.progress?.written ?? 0;
  root.innerHTML = `<div class="novel-chapters-head">章节 · 已写 ${written} / ${project.chapters.length}</div>`
    + project.chapters.map((chapter) => {
      const status = CHAPTER_STATE[chapter.status] ?? CHAPTER_STATE.empty;
      const detail = trim(chapter.content)
        ? `${countWords(chapter.content)} 字`
        : (trim(chapter.plan) ? '有细纲' : '');
      return `<button class="novel-chapter${state.stage === 'writing' && chapter.index === state.activeChapter ? ' active' : ''}"
        type="button" data-chapter="${chapter.index}">
        <b>${chapterIndexLabel(chapter.index)}${chapter.title ? ` ${escapeHtml(chapter.title)}` : ''}</b>
        <small>${status.label}${detail ? ` · ${detail}` : ''}</small>
      </button>`;
    }).join('');
}

function renderMain() {
  const root = $('novel-main');
  if (!state.project) {
    root.innerHTML = '';
    return;
  }
  if (state.stage === 'writing') root.innerHTML = renderWriting();
  else root.innerHTML = renderArtifact(state.stage);
  updateWordCount();
}

// ------------------------------------------------------------------ artifacts

function prereqReason(node, chapter = null) {
  if (!state.config?.llmEnabled) return '服务端未配置 DEEPSEEK_API_KEY';
  if (node === 'outline') return '';
  if (node === 'characters') return rawOf('outline') ? '' : '先生成故事总纲';
  if (node === 'volume') {
    return rawOf('outline') && rawOf('characters') ? '' : '先生成故事总纲和人物设定';
  }
  if (node === 'chapterPlan') return rawOf('volume') ? '' : '先生成本卷卷纲';
  if (node === 'chapter') {
    const plan = trim(chapterAt(chapter)?.plan);
    return rawOf('chapterPlan') || plan ? '' : '先生成章纲，或手写本章细纲';
  }
  return '';
}

function staleWarning(key) {
  const stale = state.project.stale ?? {};
  if (key === 'characters' && stale.characters) return '故事总纲已更新，人物设定可能过期，建议重新生成。';
  if (key === 'volume' && stale.volume) return '上游设定已更新，本卷卷纲可能过期，建议重新生成。';
  if (key === 'chapterPlan' && stale.chapterPlan) return '上游设定已更新，章纲可能过期，建议重新生成。';
  if (key === 'writing' && stale.chapters) return '上游设定已更新，已写正文可能和前文不一致。';
  return '';
}

function renderArtifact(key) {
  const info = stageInfo(key);
  const artifact = state.project.artifacts[key];
  const raw = String(artifact.raw ?? '');
  const reason = prereqReason(key);
  const warning = staleWarning(key);
  const generateLabel = raw ? '重新生成' : `生成${info.label}`;

  return `<section class="card novel-stage">
    <div class="novel-stage-head">
      <div>
        <h2>${escapeHtml(info.label)}</h2>
        <p class="muted">${escapeHtml(info.hint)}</p>
      </div>
      <div class="novel-stage-actions">
        <button class="btn ghost sm" type="button" data-action="prompt" data-node="${key}">提示词</button>
        <button class="btn ghost sm" type="button" data-action="context" data-node="${key}">上下文</button>
        <button class="btn primary sm" type="button" data-action="generate" data-node="${key}"
          ${reason ? 'disabled' : ''} title="${escapeHtml(reason)}">${escapeHtml(generateLabel)}</button>
      </div>
    </div>
    ${reason && !raw ? `<p class="muted tiny">${escapeHtml(reason)}</p>` : ''}
    ${warning ? `<div class="novel-warning">${escapeHtml(warning)}</div>` : ''}
    ${raw
      ? `<div class="novel-preview">${renderMarkdown(raw)}</div>
        <details class="novel-artifact-edit">
          <summary>手动编辑 / 校对 Markdown</summary>
          <div>
            <textarea class="novel-textarea" id="artifact-${key}" rows="18" spellcheck="false">${escapeHtml(raw)}</textarea>
            <div class="novel-artifact-foot">
              <span>${raw.length} 字符 · 保存后，下游生成会使用新版</span>
              <button class="btn sm" type="button" data-action="save-artifact" data-key="${key}">保存${key === 'chapterPlan' ? '并同步章节' : ''}</button>
            </div>
          </div>
        </details>`
      : `<div class="novel-empty-artifact">还没有${escapeHtml(info.label)}。点右上角生成，生成后可以手动修改再继续。</div>`}
  </section>`;
}

// ------------------------------------------------------------------ writing

function renderWriting() {
  const project = state.project;
  const chapter = chapterAt(state.activeChapter) ?? project.chapters[0];
  if (!chapter) {
    return '<section class="card novel-stage"><div class="novel-prereq">还没有章节位置。</div></section>';
  }
  state.activeChapter = chapter.index;
  const info = CHAPTER_STATE[chapter.status] ?? CHAPTER_STATE.empty;
  const target = project.settings.wordsPerChapter;
  const reason = prereqReason('chapter', chapter.index);
  const warning = staleWarning('writing');
  const hasPlanRaw = Boolean(rawOf('chapterPlan'));
  const generateLabel = trim(chapter.content) ? '重新生成本章' : '生成本章';
  const index = chapter.index;
  const total = project.chapters.length;

  return `<section class="card novel-stage">
    <div class="novel-chapter-head">
      <div class="novel-chapter-title-row">
        <input id="chapter-title" class="novel-input" maxlength="200"
          value="${escapeHtml(chapter.title)}" placeholder="本章标题（可留空）">
      </div>
      <div class="novel-stage-actions">
        <button class="btn ghost sm" type="button" data-action="prompt" data-node="chapter">提示词</button>
        <button class="btn ghost sm" type="button" data-action="context" data-node="chapter" data-chapter="${index}">本章上下文</button>
        <button class="btn primary sm" type="button" data-action="generate-chapter"
          ${reason ? 'disabled' : ''} title="${escapeHtml(reason)}">${generateLabel}</button>
      </div>
    </div>
    <div class="novel-chapter-meta">
      <span>${chapterIndexLabel(index)} · 共 ${total} 章</span>
      <span id="chapter-status" class="novel-status-chip ${info.cls}">${info.label}</span>
      <span id="chapter-wordcount" class="novel-word-count"></span>
      ${reason ? `<span class="muted tiny">${escapeHtml(reason)}</span>` : ''}
    </div>
    ${warning ? `<div class="novel-warning">${escapeHtml(warning)}</div>` : ''}
    ${!hasPlanRaw ? '<div class="novel-warning">还没有章纲。可以先去「章纲」生成，也可以直接在下面手写本章细纲。</div>' : ''}
    <label class="field">
      <span>本章细纲</span>
      <textarea id="chapter-plan" class="novel-textarea novel-chapter-plan" rows="5"
        placeholder="这一章要发生什么、冲突是什么、结尾停在哪">${escapeHtml(chapter.plan)}</textarea>
    </label>
    <label class="field">
      <span>正文</span>
      <textarea id="chapter-content" class="novel-textarea novel-chapter-content"
        placeholder="点「生成本章」按细纲写，也可以自己写。修改会自动保存。">${escapeHtml(chapter.content)}</textarea>
    </label>
    <div class="novel-writing-foot">
      <div class="row">
        <button class="btn ghost sm" type="button" data-action="chapter-nav" data-delta="-1" ${index <= 1 ? 'disabled' : ''}>← 上一章</button>
        <button class="btn ghost sm" type="button" data-action="chapter-nav" data-delta="1" ${index >= total ? 'disabled' : ''}>下一章 →</button>
      </div>
      <div class="row">
        <span class="muted tiny">目标 ${target} 字 · 修改后约 1.5 秒自动保存</span>
        <button class="btn sm" type="button" data-action="save-chapter">保存</button>
        <button class="btn ghost sm" type="button" data-action="finalize-chapter" ${trim(chapter.content) ? '' : 'disabled'}>定稿</button>
      </div>
    </div>
  </section>`;
}

function updateWordCount() {
  const content = $('chapter-content');
  const out = $('chapter-wordcount');
  if (!content || !out || !state.project) return;
  const words = countWords(content.value);
  const target = state.project.settings.wordsPerChapter;
  out.textContent = `${words} / ${target} 字`;
  out.classList.toggle('over', words > target * 1.2);
}

/** Keep the chip in the editor in sync without replacing the textarea. */
function updateChapterStatus() {
  const chip = $('chapter-status');
  const chapter = chapterAt(state.activeChapter);
  if (!chip || !chapter) return;
  const info = CHAPTER_STATE[chapter.status] ?? CHAPTER_STATE.empty;
  chip.textContent = info.label;
  chip.className = `novel-status-chip ${info.cls}`.trim();
  const finalButton = document.querySelector('[data-action="finalize-chapter"]');
  if (finalButton) finalButton.disabled = !trim(chapter.content);
}

// ------------------------------------------------------------------ saving

function snapshotChapter() {
  const content = $('chapter-content');
  if (!content || !state.project) return null;
  return {
    id: state.project.id,
    index: state.activeChapter,
    version: state.version,
    body: {
      title: $('chapter-title')?.value ?? '',
      plan: $('chapter-plan')?.value ?? '',
      content: content.value
    }
  };
}

function queueSave({ status = '', silent = true } = {}) {
  const snap = snapshotChapter();
  if (!snap) return Promise.resolve(true);
  state.saveChain = state.saveChain.then(async () => {
    try {
      const body = { ...snap.body };
      if (status) body.status = status;
      const data = await api(`/api/novels/${snap.id}/chapters/${snap.index}`, {
        method: 'PATCH',
        body
      });
      if (!state.project || state.project.id !== data.project.id) return true;
      state.project = data.project;
      if (snap.index === state.activeChapter && snap.version === state.version) state.dirty = false;
      renderChrome();
      if (snap.index === state.activeChapter) updateChapterStatus();
      if (!silent) toast(status === 'final' ? '已定稿' : '已保存');
      return true;
    } catch (err) {
      toast(err.message, { type: 'error' });
      return false;
    }
  });
  return state.saveChain;
}

async function flushSave() {
  clearTimeout(state.saveTimer);
  state.saveTimer = null;
  if (state.dirty) {
    const ok = await queueSave({ silent: true });
    if (!ok) return false;
  }
  await state.saveChain;
  return flushArtifact();
}

function scheduleSave() {
  clearTimeout(state.saveTimer);
  state.saveTimer = setTimeout(() => {
    state.saveTimer = null;
    if (state.dirty) queueSave({ silent: true });
  }, 1500);
}

// Artifact textareas live behind a <details>; saving them on a debounce means
// switching stages or generating downstream never silently drops an edit.
function scheduleArtifactSave(textarea) {
  clearTimeout(state.artifactTimer);
  state.artifactTimer = setTimeout(() => {
    state.artifactTimer = null;
    saveArtifactText(textarea, { silent: true });
  }, 1500);
}

async function saveArtifactText(textarea, { silent = false } = {}) {
  if (!textarea || !document.contains(textarea) || !state.project) return true;
  const key = textarea.id.replace(/^artifact-/, '');
  if (!state.project.artifacts?.[key]) return true;
  if (textarea.value === state.project.artifacts[key].raw) return true;
  try {
    const data = await api(`/api/novels/${state.project.id}/artifacts/${key}`, {
      method: 'PATCH',
      body: { raw: textarea.value }
    });
    state.project = data.project;
    renderChrome();
    if (!silent) toast(stageInfo(key).label + '已保存');
    return true;
  } catch (err) {
    toast(err.message, { type: 'error' });
    return false;
  }
}

async function flushArtifact() {
  clearTimeout(state.artifactTimer);
  state.artifactTimer = null;
  const textarea = document.querySelector('#novel-main textarea[id^="artifact-"]');
  return textarea ? saveArtifactText(textarea, { silent: true }) : true;
}

// ------------------------------------------------------------------ generation

function setStatus(message, kind = '') {
  const el = $('novel-status');
  el.textContent = message;
  el.className = `novel-status${kind ? ` is-${kind}` : ''}`;
}

function beginBusy(label) {
  if (state.busy) return false;
  state.busy = true;
  const startedAt = Date.now();
  const tick = () => setStatus(`${label}… ${Math.round((Date.now() - startedAt) / 1000)} 秒`, 'busy');
  tick();
  state.timer = setInterval(tick, 1000);
  for (const button of document.querySelectorAll('[data-action="generate"], [data-action="generate-chapter"]')) {
    button.disabled = true;
  }
  return true;
}

function endBusy() {
  clearInterval(state.timer);
  state.timer = null;
  state.busy = false;
  setStatus('');
  for (const button of document.querySelectorAll('[data-action="generate"]')) {
    button.disabled = Boolean(prereqReason(button.dataset.node));
  }
  const chapterButton = document.querySelector('[data-action="generate-chapter"]');
  if (chapterButton) chapterButton.disabled = Boolean(prereqReason('chapter', state.activeChapter));
}

// The generate route holds the connection open with whitespace heartbeats, so
// headers are already flushed when the model fails. Such failures arrive as a
// normal 200 body of the form { error, status } instead of an HTTP error.
function unwrapGeneration(data) {
  if (data?.error) {
    const err = new Error(data.error);
    err.status = data.status;
    throw err;
  }
  return data;
}

async function generateNode(node) {
  const reason = prereqReason(node);
  if (reason) {
    toast(reason, { type: 'error' });
    return;
  }
  const label = `正在生成${stageInfo(node).label}`;
  if (!beginBusy(label)) return;
  try {
    const data = unwrapGeneration(await api(`/api/novels/${state.project.id}/generate`, {
      method: 'POST',
      body: { node }
    }));
    state.project = data.project;
    state.stage = node;
    renderAll();
    endBusy();
    toast(`${stageInfo(node).label}已生成 · ${fmtElapsed(data.elapsedMs)}`);
  } catch (err) {
    endBusy();
    setStatus(err.message, 'error');
    toast(err.message, { type: 'error' });
  }
}

async function generateChapter() {
  const index = state.activeChapter;
  // Save the textarea first: a plan typed a second ago is not in
  // state.project yet, and the gateway must see it before deciding.
  if (!(await flushSave())) return;
  const reason = prereqReason('chapter', index);
  if (reason) {
    toast(reason, { type: 'error' });
    return;
  }

  const chapter = chapterAt(index);
  if (trim(chapter?.content) && !window.confirm(`第 ${index} 章已有正文，重新生成会覆盖当前内容。确定继续？`)) return;

  const missing = (state.project.chapters ?? [])
    .filter((item) => item.index < index && !trim(item.content));
  if (missing.length && !window.confirm(
    `第 ${missing.map((item) => item.index).join('、')} 章还没有正文，生成第 ${index} 章会缺少前文。仍要继续？`
  )) return;

  if (!beginBusy(`正在写第 ${index} 章`)) return;
  try {
    const data = unwrapGeneration(await api(`/api/novels/${state.project.id}/generate`, {
      method: 'POST',
      body: { node: 'chapter', chapter: index }
    }));
    state.project = data.project;
    state.stage = 'writing';
    state.version = 0;
    state.dirty = false;
    renderAll();
    endBusy();
    const summarized = Number(data.summarized) || 0;
    toast(`第 ${index} 章已生成 · ${fmtElapsed(data.elapsedMs)}`
      + (summarized ? ` · 补 ${summarized} 章摘要` : ''));
  } catch (err) {
    endBusy();
    setStatus(err.message, 'error');
    toast(err.message, { type: 'error' });
  }
}

// ------------------------------------------------------------------ main events

async function onStageClick(event) {
  const button = event.target.closest('[data-stage]');
  if (!button || !state.project) return;
  if (!(await flushSave())) return;
  state.stage = button.dataset.stage;
  renderAll();
  $('novel-main').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function onChapterClick(event) {
  const button = event.target.closest('[data-chapter]');
  if (!button || !state.project) return;
  if (!(await flushSave())) return;
  state.activeChapter = Number(button.dataset.chapter);
  state.stage = 'writing';
  state.version = 0;
  state.dirty = false;
  renderAll();
  $('novel-main').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function onMainInput(event) {
  const target = event.target;
  if (target.id?.startsWith('artifact-')) {
    scheduleArtifactSave(target);
    return;
  }
  if (!['chapter-title', 'chapter-plan', 'chapter-content'].includes(target.id)) return;
  state.version += 1;
  state.dirty = true;
  if (target.id === 'chapter-content') updateWordCount();
  scheduleSave();
}

async function onMainClick(event) {
  const button = event.target.closest('[data-action]');
  if (!button || button.disabled || !state.project) return;
  const action = button.dataset.action;

  if (action === 'generate') {
    await generateNode(button.dataset.node);
    return;
  }
  if (action === 'generate-chapter') {
    await generateChapter();
    return;
  }
  if (action === 'prompt') {
    openPrompt(button.dataset.node);
    return;
  }
  if (action === 'context') {
    const chapter = button.dataset.chapter ? Number(button.dataset.chapter) : null;
    openContext(button.dataset.node, chapter);
    return;
  }
  if (action === 'save-artifact') {
    await saveArtifact(button.dataset.key);
    return;
  }
  if (action === 'save-chapter') {
    await queueSave({ silent: false });
    return;
  }
  if (action === 'finalize-chapter') {
    const ok = await queueSave({ status: 'final', silent: false });
    if (ok) renderMain();
    return;
  }
  if (action === 'chapter-nav') {
    if (!(await flushSave())) return;
    const delta = Number(button.dataset.delta) || 0;
    const next = state.activeChapter + delta;
    if (!chapterAt(next)) return;
    state.activeChapter = next;
    state.stage = 'writing';
    state.version = 0;
    state.dirty = false;
    renderAll();
    $('novel-main').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

async function saveArtifact(key) {
  clearTimeout(state.artifactTimer);
  state.artifactTimer = null;
  const textarea = $(`artifact-${key}`);
  const ok = await saveArtifactText(textarea, { silent: false });
  if (ok) renderAll();
}

// ------------------------------------------------------------------ prompt modal

async function openPrompt(node) {
  try {
    const info = await api(`/api/novels/${state.project.id}/prompts`);
    state.promptInfo = info;
    state.promptNode = node;
    $('novel-prompt-title').textContent = `${stageInfo(node).label}提示词`;
    $('novel-prompt-vars').textContent = (info.variables?.[node] ?? [])
      .map((name) => `{{${name}}}`)
      .join(' ');
    $('novel-prompt-text').value = info.overrides?.[node] || info.defaults?.[node] || '';
    $('novel-prompt-error').textContent = '';
    openModal('novel-prompt-dialog');
  } catch (err) {
    toast(err.message, { type: 'error' });
  }
}

function resetPrompt() {
  const node = state.promptNode;
  if (!node || !state.promptInfo) return;
  $('novel-prompt-text').value = state.promptInfo.defaults?.[node] || '';
  $('novel-prompt-error').textContent = '';
}

async function savePrompt() {
  const node = state.promptNode;
  if (!node || !state.project) return;
  const button = $('novel-prompt-save');
  button.disabled = true;
  $('novel-prompt-error').textContent = '';
  try {
    const info = await api(`/api/novels/${state.project.id}/prompts`, {
      method: 'PATCH',
      body: { node, template: $('novel-prompt-text').value }
    });
    state.promptInfo = info;
    closeModal('novel-prompt-dialog');
    toast('提示词已保存');
  } catch (err) {
    $('novel-prompt-error').textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

// ------------------------------------------------------------------ context modal

const ROLE_LABEL = { user: '提示词', assistant: '模型输出' };

async function openContext(node, chapter = null) {
  const params = new URLSearchParams({ node });
  if (chapter) params.set('chapter', String(chapter));
  $('novel-context-summary').textContent = '正在组装上下文…';
  $('novel-context-list').innerHTML = '';
  openModal('novel-context-dialog');
  try {
    const data = await api(`/api/novels/${state.project.id}/context?${params}`);
    // Only real chapter recaps count, not the one-line explanation above them.
    const summaryChapters = new Set(
      data.messages.filter((message) => message.summary && message.chapter)
        .map((message) => message.chapter)
    ).size;
    const windowText = node === 'chapter'
      ? ` · 最近 ${data.recentChapters ?? 10} 章全文`
        + (summaryChapters ? ` · 更早 ${summaryChapters} 章摘要` : '')
      : '';
    $('novel-context-summary').textContent =
      `共 ${data.messages.length} 条消息 · ${data.totalChars} 字 · 估算 ${data.estimatedTokens} tokens${windowText}`;
    $('novel-context-list').innerHTML = data.messages.map((message) => {
      const role = message.summary ? '前情摘要' : (ROLE_LABEL[message.role] ?? message.role);
      const roleClass = message.summary ? 'summary' : message.role;
      const chapterText = message.chapter ? ` · 第 ${message.chapter} 章` : '';
      const nodeText = message.node ? ` · ${stageInfo(message.node).label}` : '';
      return `<details class="novel-context-item"${message.current ? ' open' : ''}>
        <summary>
          <span class="novel-context-role ${roleClass}">${role}</span>
          <span>${escapeHtml(nodeText.replace(/^ · /, ''))}${chapterText}</span>
          <span class="muted tiny">${message.chars} 字${message.current ? ' · 本次请求' : ''}</span>
        </summary>
        <pre>${escapeHtml(message.content)}</pre>
      </details>`;
    }).join('');
  } catch (err) {
    $('novel-context-summary').textContent = err.message;
  }
}

// ------------------------------------------------------------------ create / settings

function formValue(name) {
  return String($('novel-create-form').elements.namedItem(name)?.value ?? '');
}

function fillForm(project) {
  const settings = project.settings;
  const values = {
    title: project.title,
    brief: settings.brief,
    genre: settings.genre,
    audience: settings.audience,
    tone: settings.tone,
    mainline: settings.mainline,
    protagonist: settings.protagonist,
    styleSample: settings.styleSample,
    hooks: (settings.hooks ?? []).join('，'),
    romance: settings.romance,
    hookDensity: settings.hookDensity,
    villainTiers: settings.villainTiers,
    targetWordsWan: Math.round((Number(settings.targetWords) || 0) / 10_000),
    volumes: settings.volumes,
    chaptersPerVolume: settings.chaptersPerVolume,
    wordsPerChapter: settings.wordsPerChapter,
    partsPerVolume: settings.partsPerVolume,
    maxCharacters: settings.maxCharacters,
    pov: settings.pov,
    titleStyle: settings.titleStyle,
    taboos: settings.taboos
  };
  for (const [name, value] of Object.entries(values)) {
    const field = $('novel-create-form').elements.namedItem(name);
    if (field) field.value = value ?? '';
  }
}

function updateVolumeHint() {
  const volumes = Math.max(1, Number(formValue('volumes')) || 1);
  const chapters = Math.max(1, Number(formValue('chaptersPerVolume')) || 1);
  const words = Math.max(500, Number(formValue('wordsPerChapter')) || 500);
  const targetWan = Math.max(1, Number(formValue('targetWordsWan')) || 0);
  const chaptersTotal = volumes * chapters;
  const plannedWan = (chaptersTotal * words) / 10_000;
  const mismatch = targetWan && Math.abs(plannedWan - targetWan) > Math.max(2, targetWan * 0.15);
  $('novel-volume-hint').textContent =
    `按当前设置：${chaptersTotal} 章 · 约 ${plannedWan.toFixed(0)} 万字`
    + (mismatch ? `（和总字数 ${targetWan} 万不一致，模型会按目标字数压缩或扩写）` : '');
}

function openCreate() {
  state.editingId = null;
  const form = $('novel-create-form');
  form.reset();
  form.elements.namedItem('title').value = '';
  $('novel-create-title').textContent = '新建小说';
  $('novel-create-submit').textContent = '创建并开始';
  $('novel-create-error').textContent = '';
  updateVolumeHint();
  openModal('novel-create-dialog');
  form.elements.namedItem('brief').focus();
}

function openSettings() {
  if (!state.project) return;
  state.editingId = state.project.id;
  const form = $('novel-create-form');
  form.reset();
  fillForm(state.project);
  $('novel-create-title').textContent = '小说设置';
  $('novel-create-submit').textContent = '保存设置';
  $('novel-create-error').textContent = '';
  updateVolumeHint();
  openModal('novel-create-dialog');
}

function collectSettings() {
  const number = (name) => Number(formValue(name)) || 0;
  const wan = Math.max(1, number('targetWordsWan'));
  return {
    brief: formValue('brief').trim(),
    genre: formValue('genre').trim(),
    audience: formValue('audience').trim(),
    tone: formValue('tone').trim(),
    mainline: formValue('mainline').trim(),
    protagonist: formValue('protagonist').trim(),
    styleSample: formValue('styleSample').trim(),
    hooks: formValue('hooks').trim(),
    romance: formValue('romance').trim(),
    hookDensity: number('hookDensity'),
    villainTiers: number('villainTiers'),
    targetWordsWan: wan,
    targetWords: Math.round(wan * 10_000),
    volumes: number('volumes'),
    chaptersPerVolume: number('chaptersPerVolume'),
    wordsPerChapter: number('wordsPerChapter'),
    partsPerVolume: number('partsPerVolume'),
    maxCharacters: number('maxCharacters'),
    pov: formValue('pov').trim(),
    titleStyle: formValue('titleStyle').trim(),
    taboos: formValue('taboos').trim()
  };
}

async function onSubmitCreate(event) {
  event.preventDefault();
  const form = event.target;
  const button = $('novel-create-submit');
  const title = formValue('title').trim();
  const settings = collectSettings();
  $('novel-create-error').textContent = '';

  if (!settings.brief) {
    $('novel-create-error').textContent = '请先写一句话创意';
    return;
  }

  if (state.editingId) {
    const nextCount = Math.max(1, settings.chaptersPerVolume);
    const lost = state.project.chapters.filter((chapter) => (
      chapter.index > nextCount && (trim(chapter.content) || trim(chapter.plan))
    )).length;
    if (lost && !window.confirm(
      `每卷章数改成 ${nextCount} 章会删除第 ${nextCount + 1} 章之后 ${lost} 个已有细纲或正文的章节，确定吗？`
    )) return;
  }

  button.disabled = true;
  try {
    if (state.editingId) {
      const data = await api(`/api/novels/${state.editingId}`, {
        method: 'PATCH',
        body: { title, settings }
      });
      state.project = data.project;
      state.activeChapter = Math.min(state.activeChapter, data.project.chapters.length);
      closeModal('novel-create-dialog');
      renderAll();
      toast('设置已保存');
    } else {
      const data = await api('/api/novels', {
        method: 'POST',
        body: { title, ...settings }
      });
      closeModal('novel-create-dialog');
      await loadProjects();
      await openProject(data.project.id, { replace: true });
      toast('已创建，先生成故事总纲');
    }
  } catch (err) {
    $('novel-create-error').textContent = err.message;
  } finally {
    button.disabled = false;
  }
}

// ------------------------------------------------------------------ export / delete

function exportProject() {
  if (!state.project) return;
  const anchor = document.createElement('a');
  anchor.href = `/api/novels/${state.project.id}/export`;
  anchor.download = '';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
}

async function deleteProject() {
  if (!state.project) return;
  if (!window.confirm(`删除《${state.project.title}》？所有设定和正文都会一起删除，不可恢复。`)) return;
  try {
    await api(`/api/novels/${state.project.id}`, { method: 'DELETE' });
    toast('已删除');
    await showList();
  } catch (err) {
    toast(err.message, { type: 'error' });
  }
}

// ------------------------------------------------------------------ markdown preview

function splitRow(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
}

function renderMarkdown(raw) {
  const lines = String(raw ?? '').replace(/\r/g, '').split('\n');
  const out = [];
  let i = 0;

  const inline = (text) => escapeHtml(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');

  const isTableLine = (text) => text.trim().startsWith('|');
  const isList = (text) => /^[-*+]\s+/.test(text.trim());
  const isOrdered = (text) => /^\d+[.、]\s+/.test(text.trim());
  const isHeading = (text) => /^#{1,6}\s+/.test(text.trim());
  const isQuote = (text) => /^>\s?/.test(text.trim());
  const isRule = (text) => /^([-*_])\1{2,}$/.test(text.trim());

  while (i < lines.length) {
    const line = lines[i];
    const text = line.trim();
    if (!text) {
      i += 1;
      continue;
    }

    if (text.startsWith('```')) {
      const buffer = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        buffer.push(lines[i]);
        i += 1;
      }
      i += 1;
      out.push(`<pre><code>${escapeHtml(buffer.join('\n'))}</code></pre>`);
      continue;
    }

    if (isTableLine(text) && i + 1 < lines.length
      && lines[i + 1].includes('-')
      && /^\|?[\s:|-]+\|?$/.test(lines[i + 1].trim())) {
      const head = splitRow(text);
      i += 2;
      const rows = [];
      while (i < lines.length && isTableLine(lines[i])) {
        rows.push(splitRow(lines[i]));
        i += 1;
      }
      out.push(`<div class="md-table-wrap"><table><thead><tr>${
        head.map((cell) => `<th>${inline(cell)}</th>`).join('')
      }</tr></thead><tbody>${
        rows.map((row) => `<tr>${row.map((cell) => `<td>${inline(cell)}</td>`).join('')}</tr>`).join('')
      }</tbody></table></div>`);
      continue;
    }

    const heading = text.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      const level = Math.min(6, heading[1].length + 2);
      out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
      i += 1;
      continue;
    }

    if (isRule(text)) {
      out.push('<hr>');
      i += 1;
      continue;
    }

    if (isQuote(text)) {
      const buffer = [];
      while (i < lines.length && isQuote(lines[i])) {
        buffer.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      out.push(`<blockquote>${buffer.map(inline).join('<br>')}</blockquote>`);
      continue;
    }

    if (isList(text)) {
      const items = [];
      while (i < lines.length && isList(lines[i])) {
        items.push(lines[i].trim().replace(/^[-*+]\s+/, ''));
        i += 1;
      }
      out.push(`<ul>${items.map((item) => `<li>${inline(item)}</li>`).join('')}</ul>`);
      continue;
    }

    if (isOrdered(text)) {
      const items = [];
      while (i < lines.length && isOrdered(lines[i])) {
        items.push(lines[i].trim().replace(/^\d+[.、]\s+/, ''));
        i += 1;
      }
      out.push(`<ol>${items.map((item) => `<li>${inline(item)}</li>`).join('')}</ol>`);
      continue;
    }

    const paragraph = [];
    while (i < lines.length) {
      const current = lines[i];
      const currentText = current.trim();
      if (!currentText || isTableLine(currentText) || isHeading(currentText) || isList(currentText)
        || isOrdered(currentText) || isQuote(currentText) || isRule(currentText)
        || currentText.startsWith('```')) break;
      paragraph.push(currentText);
      i += 1;
    }
    if (paragraph.length) out.push(`<p>${paragraph.map(inline).join('<br>')}</p>`);
    else i += 1;
  }

  return out.join('\n');
}

// ------------------------------------------------------------------ bindings

function setMenu(open) {
  $('app').classList.toggle('menu-open', open);
  $('novel-menu').setAttribute('aria-expanded', open ? 'true' : 'false');
}

function bind() {
  $('login-form').addEventListener('submit', onLogin);
  $('novel-logout').addEventListener('click', logout);

  // Below 720px the topbar nav collapses; this drawer is the only way back
  // to the workbench or the asset library from a phone.
  $('novel-menu').addEventListener('click', () => {
    setMenu(!$('app').classList.contains('menu-open'));
  });
  $('novel-nav').addEventListener('click', () => setMenu(false));
  document.addEventListener('click', (event) => {
    if (!$('app').classList.contains('menu-open')) return;
    if (event.target.closest('#novel-nav') || event.target.closest('#novel-menu')) return;
    setMenu(false);
  });
  $('novel-new').addEventListener('click', openCreate);
  $('novel-back').addEventListener('click', async () => {
    if (state.project && !(await flushSave())) return;
    await showList();
  });
  $('novel-settings').addEventListener('click', openSettings);
  $('novel-export').addEventListener('click', exportProject);
  $('novel-delete').addEventListener('click', deleteProject);

  $('novel-projects').addEventListener('click', (event) => {
    const button = event.target.closest('[data-open]');
    if (button) openProject(button.dataset.open);
  });

  $('novel-stepper').addEventListener('click', onStageClick);
  $('novel-chapters').addEventListener('click', onChapterClick);
  $('novel-main').addEventListener('click', onMainClick);
  $('novel-main').addEventListener('input', onMainInput);

  $('novel-create-form').addEventListener('submit', onSubmitCreate);
  $('novel-create-form').addEventListener('input', updateVolumeHint);
  $('novel-prompt-save').addEventListener('click', savePrompt);
  $('novel-prompt-reset').addEventListener('click', resetPrompt);

  for (const close of document.querySelectorAll('[data-close]')) {
    close.addEventListener('click', () => closeModal(close.dataset.close));
  }
  for (const modal of document.querySelectorAll('.modal')) {
    modal.addEventListener('mousedown', (event) => {
      if (event.target === modal) closeModal(modal.id);
    });
  }

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      const modal = topModal();
      if (modal) {
        closeModal(modal.id);
        return;
      }
      setMenu(false);
    }
    trapFocus(event);
  });

  window.addEventListener('popstate', async () => {
    setMenu(false);
    if (state.project && !(await flushSave())) return;
    const id = new URLSearchParams(window.location.search).get('id');
    if (id) await openProject(id, { replace: true });
    else await showList();
  });
}

(async () => {
  bind();
  try {
    const me = await api('/api/me', { allow401: true });
    if (me.authenticated) await startApp();
    else showLogin();
  } catch {
    showLogin();
  }
})();
