// Novel projects: a linear artifact chain (outline -> cast -> volume ->
// chapter plans -> prose) plus the replayed message log that makes
// "按照以上设定" behave like the chat window the prompts were tuned in.

import crypto from 'node:crypto';
import {
  DEFAULT_PROMPTS,
  PROMPT_NODES,
  PROMPT_VARIABLES,
  buildNovelMessages,
  buildSummaryMessages,
  countWords,
  parseChapterPlan
} from './novel-prompts.js';
import {
  activeVolume,
  alignPlanRows,
  hasChapterData,
  nextSegment,
  planSegmentSize,
  segmentAt,
  segmentForChapter,
  validSegmentFrom,
  volumeForChapter,
  volumeList,
  volumeOf
} from './novel-model.js';

export const NOVEL_STAGES = ['outline', 'characters', 'volume', 'chapterPlan', 'writing'];
export const ARTIFACT_NODES = ['outline', 'characters', 'volume', 'chapterPlan'];

// Only these two artifacts are persisted globally; volume outlines and chapter
// plans live inside `project.volumes` and are projected for the UI.
const STORED_ARTIFACT_NODES = ['outline', 'characters'];
const MAX_TOTAL_CHAPTERS = 20_000;

const bad = (status, message) => Object.assign(new Error(message), { status });
const trim = (value) => String(value ?? '').trim();

function text(value, max) {
  return trim(value).slice(0, max);
}

function clampInt(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function normalizeHooks(value) {
  const list = Array.isArray(value)
    ? value
    : String(value ?? '').split(/[,，、;；\s]+/);
  const hooks = [...new Set(list.map((item) => trim(item)).filter(Boolean))].slice(0, 12);
  return hooks.length ? hooks : ['打脸', '身份反转', '职场反杀'];
}

export function normalizeNovelSettings(input = {}) {
  const words = input.targetWords !== undefined
    ? Number(input.targetWords)
    : Number(input.targetWordsWan) * 10_000;
  return {
    brief: text(input.brief, 4000),
    genre: text(input.genre, 40) || '职场',
    audience: text(input.audience, 40) || '女频',
    tone: text(input.tone, 80) || '轻松幽默',
    styleSample: text(input.styleSample, 8000),
    reference: text(input.reference, 500),
    protagonist: text(input.protagonist, 2000),
    mainline: text(input.mainline, 80) || '逆袭',
    hooks: normalizeHooks(input.hooks),
    hookDensity: clampInt(input.hookDensity, 0, 5, 2),
    romance: text(input.romance, 40) || '20%',
    villainTiers: clampInt(input.villainTiers, 1, 6, 3),
    taboos: text(input.taboos, 2000),
    pov: text(input.pov, 40) || '第三人称',
    titleStyle: text(input.titleStyle, 40) || '悬念式',
    targetWords: clampInt(words, 10_000, 5_000_000, 800_000),
    volumes: clampInt(input.volumes, 1, 30, 8),
    chaptersPerVolume: clampInt(input.chaptersPerVolume, 1, 200, 50),
    planSegmentSize: clampInt(input.planSegmentSize, 5, 100, 20),
    partsPerVolume: clampInt(input.partsPerVolume, 1, 5, 2),
    wordsPerChapter: clampInt(input.wordsPerChapter, 500, 20_000, 3000),
    maxCharacters: clampInt(input.maxCharacters, 1, 60, 12)
  };
}

const emptyChapter = (index) => ({
  index,
  title: '',
  plan: '',
  planSource: '',
  content: '',
  status: 'empty',
  updatedAt: 0,
  // Long-range memory: a compact recap shown instead of the full prose once
  // the chapter falls outside the recent window.
  summary: '',
  summaryAt: 0
});

// A single generation backfills at most this many summaries, so opening a
// long-running project never turns one click into a half-hour request.
const SUMMARY_BACKFILL_LIMIT = 24;

function resizeChapters(project) {
  const volumes = Array.isArray(project.volumes) ? project.volumes : [];
  const last = volumes.at(-1);
  let target = 0;
  if (last) target = Math.max(target, Number(last.endChapter) || 0);
  for (const volume of volumes) {
    for (const segment of volume.segments ?? []) {
      target = Math.max(target, Number(segment.to) || 0);
    }
  }
  for (const chapter of project.chapters ?? []) {
    if (hasChapterData(chapter)) target = Math.max(target, Number(chapter.index) || 0);
  }
  // No volumes yet (fresh or un-migrated project): fall back to one volume.
  if (!volumes.length) {
    target = Math.max(target, Number(project.settings?.chaptersPerVolume) || 50);
  }
  target = Math.max(1, Math.min(MAX_TOTAL_CHAPTERS, target));

  const existing = new Map((project.chapters ?? []).map((chapter) => [chapter.index, chapter]));
  project.chapters = Array.from({ length: target }, (_, position) => {
    const index = position + 1;
    const found = existing.get(index);
    return found ? { ...emptyChapter(index), ...found, index } : emptyChapter(index);
  });
}

export function novelStageOf(project) {
  if (!trim(project.artifacts?.outline?.raw)) return 'outline';
  if (!trim(project.artifacts?.characters?.raw)) return 'characters';
  const volume = activeVolume(project);
  if (!volume || !trim(volume.outline?.raw)) return 'volume';
  if (!(volume.segments ?? []).some((segment) => trim(segment.raw))) return 'chapterPlan';
  return 'writing';
}

function progressOf(project) {
  const chapters = project.chapters ?? [];
  const written = chapters.filter((chapter) => trim(chapter.content));
  return {
    written: written.length,
    total: chapters.length,
    words: written.reduce((sum, chapter) => sum + countWords(chapter.content), 0)
  };
}

function staleOf(project) {
  const at = (key) => Number(project.artifacts?.[key]?.updatedAt) || 0;
  const newer = (upstream, target) => target > 0 && upstream > target;
  const outline = at('outline');
  const characters = at('characters');
  const volume = activeVolume(project);
  const volumeAt = Number(volume?.outline?.updatedAt) || 0;
  const segments = volume?.segments ?? [];
  const volumeUpstream = Math.max(outline, characters, volumeAt);

  const chapters = (project.chapters ?? []).some((chapter) => {
    if (!trim(chapter.content)) return false;
    if (!volume || chapter.index < volume.startChapter || chapter.index > volume.endChapter) return false;
    const segment = segmentForChapter(volume, chapter.index);
    const upstream = Math.max(outline, characters, volumeAt, Number(segment?.updatedAt) || 0);
    return newer(upstream, Number(chapter.updatedAt) || 0);
  });

  return {
    characters: newer(outline, characters),
    volume: newer(Math.max(outline, characters), volumeAt),
    chapterPlan: segments.some((segment) => (
      newer(volumeUpstream, Number(segment.updatedAt) || 0)
    )),
    chapters
  };
}

/** First readable segment of a volume: first existing, else the next pending. */
function defaultSegmentFrom(volume, size) {
  if (!volume) return 1;
  return (volume.segments ?? [])[0]?.from
    ?? nextSegment(volume, size)?.from
    ?? volume.startChapter;
}

/** Repair volume ranges and segment order in place (idempotent). */
function normalizeVolumes(project) {
  const list = Array.isArray(project.volumes) ? project.volumes : [];
  const size = planSegmentSize(project.settings);
  const chaptersPerVolume = Math.max(1, Number(project.settings?.chaptersPerVolume) || 50);
  let cursor = 1;

  project.volumes = list.map((volume, position) => {
    const startChapter = cursor;
    const storedEnd = Math.round(Number(volume?.endChapter) || 0);
    const endChapter = Math.max(
      startChapter,
      storedEnd >= startChapter ? storedEnd : startChapter + chaptersPerVolume - 1
    );
    cursor = endChapter + 1;

    const outline = volume?.outline ?? {};
    const segments = [];
    let nextFrom = startChapter;
    const source = Array.isArray(volume?.segments) ? volume.segments : [];
    for (const segment of source) {
      let from = Math.max(startChapter, Math.round(Number(segment?.from) || nextFrom));
      let to = Math.min(
        endChapter,
        Math.round(Number(segment?.to) || (from + size - 1))
      );
      if (from < nextFrom) from = nextFrom;
      if (to < from) continue;
      segments.push({
        from,
        to,
        raw: String(segment?.raw ?? ''),
        updatedAt: Number(segment?.updatedAt) || 0
      });
      nextFrom = to + 1;
      if (nextFrom > endChapter) break;
    }
    segments.sort((a, b) => a.from - b.from);

    return {
      number: position + 1,
      startChapter,
      endChapter,
      outline: {
        raw: String(outline.raw ?? ''),
        updatedAt: Number(outline.updatedAt) || 0
      },
      segments,
      createdAt: Number(volume?.createdAt) || 0
    };
  });

  if (!project.volumes.length) {
    project.volumes = [{
      number: 1,
      startChapter: 1,
      endChapter: chaptersPerVolume,
      outline: { raw: '', updatedAt: 0 },
      segments: [],
      createdAt: 0
    }];
  }

  const selected = Math.round(Number(project.currentVolume) || 1);
  project.currentVolume = Math.min(project.volumes.length, Math.max(1, selected));
  const volume = project.volumes[project.currentVolume - 1];
  if (!validSegmentFrom(volume, project.currentSegmentFrom, size)) {
    project.currentSegmentFrom = defaultSegmentFrom(volume, size);
  } else {
    project.currentSegmentFrom = Math.round(Number(project.currentSegmentFrom));
  }
}

/** Read-only projection of the active volume/segment for the existing UI. */
function deriveArtifacts(project) {
  const volume = activeVolume(project);
  const size = planSegmentSize(project.settings);
  let segment = volume ? segmentAt(volume, project.currentSegmentFrom) : null;
  if (!segment && volume) segment = nextSegment(volume, size);

  return {
    ...project.artifacts,
    volume: {
      raw: volume?.outline?.raw ?? '',
      volume: volume?.number ?? 1,
      updatedAt: Number(volume?.outline?.updatedAt) || 0
    },
    chapterPlan: {
      raw: segment?.raw ?? '',
      from: segment?.from ?? volume?.startChapter ?? 1,
      to: segment?.to ?? volume?.startChapter ?? 1,
      updatedAt: Number(segment?.updatedAt) || 0
    }
  };
}

export class NovelManager {
  constructor({ store, llm, config = {} }) {
    this.store = store;
    this.llm = llm;
    this.config = {
      model: 'deepseek-v4-pro',
      temperature: 1.1,
      outlineTemperature: 0.8,
      // deepseek-v4-pro is a reasoning model: reasoning and answer share
      // max_tokens, and the default effort (`high`) can burn a small budget
      // before any prose is emitted. 16K leaves room for a full outline.
      maxTokens: 16_384,
      chapterMaxTokens: 24_576,
      reasoningEffort: 'low',
      timeoutMs: 300_000,
      // Long-range memory: keep this many previous chapters verbatim and
      // compact everything older into per-chapter summaries.
      recentChapters: 10,
      summaryMaxTokens: 800,
      summaryTemperature: 0.3,
      summaryConcurrency: 3,
      ...config
    };
    this.config.recentChapters = clampInt(this.config.recentChapters, 1, 100, 10);
    this.config.summaryMaxTokens = clampInt(this.config.summaryMaxTokens, 128, 8192, 800);
    this.config.summaryConcurrency = clampInt(this.config.summaryConcurrency, 1, 8, 3);
    this.config.summaryTemperature = Number.isFinite(Number(this.config.summaryTemperature))
      ? Number(this.config.summaryTemperature)
      : 0.3;
    this.projects = [];
  }

  async init() {
    const data = await this.store.readJson('novels.json', { projects: [] });
    this.projects = Array.isArray(data?.projects) ? data.projects : [];
    for (const project of this.projects) this.migrate(project);
  }

  migrate(project) {
    project.settings = normalizeNovelSettings(project.settings ?? {});
    project.artifacts ??= {};
    for (const key of ARTIFACT_NODES) {
      project.artifacts[key] ??= { raw: '', updatedAt: 0 };
      project.artifacts[key].raw = String(project.artifacts[key].raw ?? '');
      project.artifacts[key].updatedAt = Number(project.artifacts[key].updatedAt) || 0;
    }
    project.artifacts.volume.volume = Math.max(1, Number(project.artifacts.volume.volume) || 1);
    project.artifacts.chapterPlan.from = Math.max(1, Number(project.artifacts.chapterPlan.from) || 1);
    project.artifacts.chapterPlan.to = Math.max(
      project.artifacts.chapterPlan.from,
      Number(project.artifacts.chapterPlan.to) || Math.min(20, project.settings.chaptersPerVolume)
    );
    project.promptOverrides = project.promptOverrides && typeof project.promptOverrides === 'object'
      ? project.promptOverrides
      : {};
    project.usage ??= { calls: 0, promptTokens: 0, completionTokens: 0 };
    project.chapters = Array.isArray(project.chapters) ? project.chapters : [];

    // Normalize chapters before building volumes: resizeChapters relies on the
    // normalized fields to tell whether a slot holds anything worth keeping.
    for (const chapter of project.chapters) {
      chapter.title = String(chapter.title ?? '');
      chapter.plan = String(chapter.plan ?? '');
      chapter.planSource = chapter.planSource ?? '';
      chapter.content = String(chapter.content ?? '');
      chapter.status = chapter.status ?? (trim(chapter.content) ? 'draft' : 'empty');
      chapter.updatedAt = Number(chapter.updatedAt) || 0;
      chapter.summary = String(chapter.summary ?? '');
      chapter.summaryAt = Number(chapter.summaryAt) || 0;
    }

    if (!Array.isArray(project.volumes) || !project.volumes.length) {
      const legacyOutline = project.artifacts.volume;
      const legacyPlan = project.artifacts.chapterPlan;
      const planTo = Math.max(legacyPlan.from, legacyPlan.to);
      const endChapter = Math.max(
        1,
        project.settings.chaptersPerVolume,
        project.chapters.length,
        planTo
      );
      const segments = trim(legacyPlan.raw)
        ? [{
            from: legacyPlan.from,
            to: Math.min(planTo, endChapter),
            raw: String(legacyPlan.raw),
            updatedAt: Number(legacyPlan.updatedAt) || 0
          }]
        : [];
      project.volumes = [{
        number: 1,
        startChapter: 1,
        endChapter,
        outline: {
          raw: String(legacyOutline.raw ?? ''),
          updatedAt: Number(legacyOutline.updatedAt) || 0
        },
        segments,
        createdAt: Number(project.createdAt) || 0
      }];
      project.currentVolume = 1;
      project.currentSegmentFrom = segments[0]?.from ?? 1;
    }

    // Volumes own volume outlines and chapter plans from here on; stale legacy
    // copies would only invite reads from the wrong place.
    delete project.artifacts.volume;
    delete project.artifacts.chapterPlan;
    normalizeVolumes(project);
    resizeChapters(project);
  }

  persist() {
    return this.store.writeJson('novels.json', { version: 2, projects: this.projects });
  }

  get(id) {
    return this.projects.find((project) => project.id === id) ?? null;
  }

  require(id) {
    const project = this.get(id);
    if (!project) throw bad(404, '小说项目不存在');
    return project;
  }

  publicProject(project) {
    const progress = progressOf(project);
    return {
      ...project,
      artifacts: deriveArtifacts(project),
      stage: novelStageOf(project),
      progress,
      stale: staleOf(project),
      wordCount: progress.words
    };
  }

  summary(project) {
    const progress = progressOf(project);
    return {
      id: project.id,
      title: project.title,
      brief: trim(project.settings.brief).slice(0, 160),
      genre: project.settings.genre,
      audience: project.settings.audience,
      tone: project.settings.tone,
      stage: novelStageOf(project),
      progress,
      wordCount: progress.words,
      targetWords: project.settings.targetWords,
      volumes: project.settings.volumes,
      volumeCount: project.volumes?.length ?? 1,
      currentVolume: project.currentVolume ?? 1,
      chaptersPerVolume: project.settings.chaptersPerVolume,
      targetChapters: project.settings.volumes * project.settings.chaptersPerVolume,
      wordsPerChapter: project.settings.wordsPerChapter,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt
    };
  }

  list() {
    return [...this.projects]
      .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
      .map((project) => this.summary(project));
  }

  publicConfig() {
    return {
      model: this.config.model,
      llmEnabled: Boolean(this.llm?.enabled),
      temperature: this.config.temperature,
      chapterMaxTokens: this.config.chapterMaxTokens,
      recentChapters: this.config.recentChapters
    };
  }

  async create(input = {}) {
    const settings = normalizeNovelSettings(input);
    const fallbackTitle = text(settings.brief, 20).replace(/\s+/g, ' ') || '未命名小说';
    const now = Date.now();
    const project = {
      id: crypto.randomBytes(8).toString('hex'),
      title: text(input.title, 100) || fallbackTitle,
      createdAt: now,
      updatedAt: now,
      settings,
      artifacts: {
        outline: { raw: '', updatedAt: 0 },
        characters: { raw: '', updatedAt: 0 }
      },
      volumes: [{
        number: 1,
        startChapter: 1,
        endChapter: settings.chaptersPerVolume,
        outline: { raw: '', updatedAt: 0 },
        segments: [],
        createdAt: now
      }],
      currentVolume: 1,
      currentSegmentFrom: 1,
      chapters: [],
      promptOverrides: {},
      usage: { calls: 0, promptTokens: 0, completionTokens: 0 },
      lastError: ''
    };
    resizeChapters(project);
    this.projects.unshift(project);
    await this.persist();
    return this.publicProject(project);
  }

  async update(id, patch = {}) {
    const project = this.require(id);
    if (patch.title !== undefined) project.title = text(patch.title, 100) || project.title;

    const wantedVolume = patch.currentVolume !== undefined && patch.currentVolume !== null
      ? Math.round(Number(patch.currentVolume))
      : null;
    if (wantedVolume !== null && !volumeOf(project, wantedVolume)) {
      throw bad(400, '卷不存在');
    }
    const wantedFrom = patch.currentSegmentFrom !== undefined && patch.currentSegmentFrom !== null
      ? Math.round(Number(patch.currentSegmentFrom))
      : null;

    const source = patch.settings ?? patch;
    project.settings = normalizeNovelSettings({ ...project.settings, ...source });

    // A settings change only resizes the latest volume. Earlier ranges are
    // frozen so changing chaptersPerVolume never renumbers written chapters.
    const last = project.volumes?.at(-1);
    if (last) {
      const nominal = last.startChapter + project.settings.chaptersPerVolume - 1;
      let covered = last.startChapter;
      for (const segment of last.segments ?? []) {
        covered = Math.max(covered, Number(segment.to) || 0);
      }
      for (const chapter of project.chapters ?? []) {
        if (chapter.index < last.startChapter || !hasChapterData(chapter)) continue;
        covered = Math.max(covered, chapter.index);
      }
      last.endChapter = Math.max(nominal, covered);
    }

    if (wantedVolume !== null) project.currentVolume = wantedVolume;
    else if (!volumeOf(project, project.currentVolume)) project.currentVolume = 1;

    const size = planSegmentSize(project.settings);
    const volume = activeVolume(project);
    if (wantedFrom !== null) {
      if (!validSegmentFrom(volume, wantedFrom, size)) throw bad(400, '章纲分段无效');
      project.currentSegmentFrom = wantedFrom;
    } else if (wantedVolume !== null || !validSegmentFrom(volume, project.currentSegmentFrom, size)) {
      project.currentSegmentFrom = defaultSegmentFrom(volume, size);
    }

    resizeChapters(project);
    project.updatedAt = Date.now();
    await this.persist();
    return this.publicProject(project);
  }

  async createVolume(id) {
    const project = this.require(id);
    const volumes = project.volumes ?? [];
    if (volumes.length >= project.settings.volumes) {
      throw bad(409, `已达到设置的卷数上限（${project.settings.volumes} 卷）`);
    }
    const last = volumes.at(-1);
    if (!last || !trim(last.outline?.raw)) {
      throw bad(409, '先生成当前卷卷纲再创建下一卷');
    }
    const startChapter = last.endChapter + 1;
    const volume = {
      number: last.number + 1,
      startChapter,
      endChapter: startChapter + project.settings.chaptersPerVolume - 1,
      outline: { raw: '', updatedAt: 0 },
      segments: [],
      createdAt: Date.now()
    };
    project.volumes.push(volume);
    project.currentVolume = volume.number;
    project.currentSegmentFrom = startChapter;
    resizeChapters(project);
    project.updatedAt = Date.now();
    await this.persist();
    return this.publicProject(project);
  }

  async remove(id) {
    const index = this.projects.findIndex((project) => project.id === id);
    if (index < 0) throw bad(404, '小说项目不存在');
    this.projects.splice(index, 1);
    await this.persist();
  }

  ensureSegment(volume, candidate) {
    const existing = segmentAt(volume, candidate.from);
    if (existing) return existing;
    const segment = {
      from: candidate.from,
      to: candidate.to,
      raw: '',
      updatedAt: 0
    };
    volume.segments = [...(volume.segments ?? []), segment].sort((a, b) => a.from - b.from);
    return segment;
  }

  async saveArtifact(id, key, raw, { volume = null, from = null } = {}) {
    const project = this.require(id);
    if (!ARTIFACT_NODES.includes(key)) throw bad(400, '未知节点');
    const value = String(raw ?? '');
    if (value.length > 500_000) throw bad(413, '内容过长');
    const size = planSegmentSize(project.settings);

    if (key === 'volume') {
      const target = volumeOf(project, volume ?? project.currentVolume);
      if (!target) throw bad(404, '卷不存在');
      target.outline.raw = value;
      target.outline.updatedAt = trim(value) ? Date.now() : 0;
      project.currentVolume = target.number;
      if (!validSegmentFrom(target, project.currentSegmentFrom, size)) {
        project.currentSegmentFrom = defaultSegmentFrom(target, size);
      }
    } else if (key === 'chapterPlan') {
      const target = volumeOf(project, volume ?? project.currentVolume);
      if (!target) throw bad(404, '卷不存在');
      let segment = null;
      if (from !== null && from !== undefined && from !== '') {
        const start = Math.round(Number(from));
        if (!Number.isFinite(start)) throw bad(400, '章纲分段无效');
        segment = segmentAt(target, start);
        if (!segment) {
          const next = nextSegment(target, size);
          if (!next || next.from !== start) throw bad(400, '章纲分段必须按顺序创建');
          segment = this.ensureSegment(target, next);
        }
      } else {
        const selected = Math.round(Number(project.currentSegmentFrom) || 0);
        segment = segmentAt(target, selected);
        if (!segment) {
          const next = nextSegment(target, size);
          if (next && next.from === selected) segment = this.ensureSegment(target, next);
          else segment = target.segments?.at(-1) ?? (next ? this.ensureSegment(target, next) : null);
        }
      }
      if (!segment) throw bad(409, '本卷章纲已全部分段生成');
      segment.raw = value;
      segment.updatedAt = trim(value) ? Date.now() : 0;
      project.currentVolume = target.number;
      project.currentSegmentFrom = segment.from;
      this.syncChapters(project, target, segment);
    } else {
      project.artifacts[key].raw = value;
      project.artifacts[key].updatedAt = trim(value) ? Date.now() : 0;
    }
    project.updatedAt = Date.now();
    await this.persist();
    return this.publicProject(project);
  }

  syncChapters(project, volume, segment) {
    if (!volume || !segment) return;
    const rows = new Map(
      alignPlanRows(parseChapterPlan(segment.raw), segment.from, segment.to)
        .map((row) => [row.index, row])
    );
    for (const chapter of project.chapters ?? []) {
      if (chapter.index < segment.from || chapter.index > segment.to) continue;
      const row = rows.get(chapter.index);
      if (!row) continue;
      if (!chapter.title && row.title) chapter.title = row.title;
      if ((!chapter.plan || chapter.planSource !== 'manual') && row.detail) {
        chapter.plan = row.detail;
        chapter.planSource = 'auto';
      }
    }
  }

  promptInfo(id) {
    const project = this.require(id);
    return {
      defaults: DEFAULT_PROMPTS,
      overrides: project.promptOverrides ?? {},
      variables: PROMPT_VARIABLES,
      model: this.config.model
    };
  }

  async savePrompt(id, node, template) {
    const project = this.require(id);
    if (!PROMPT_NODES.includes(node)) throw bad(400, '未知节点');
    const value = text(template, 20_000);
    if (value) project.promptOverrides[node] = value;
    else delete project.promptOverrides[node];
    project.updatedAt = Date.now();
    await this.persist();
    return this.promptInfo(id);
  }

  async saveChapter(id, index, patch = {}) {
    const project = this.require(id);
    const chapter = (project.chapters ?? []).find((item) => item.index === Number(index));
    if (!chapter) throw bad(404, '章节不存在');

    if (patch.title !== undefined) chapter.title = text(patch.title, 200);
    if (patch.plan !== undefined) {
      const plan = text(patch.plan, 20_000);
      if (plan !== chapter.plan) {
        chapter.plan = plan;
        chapter.planSource = 'manual';
      }
    }
    let contentChanged = false;
    if (patch.content !== undefined) {
      const content = String(patch.content ?? '');
      if (content.length > 200_000) throw bad(413, '章节内容过长');
      contentChanged = content !== chapter.content;
      chapter.content = content;
    }
    if (contentChanged) {
      chapter.summary = '';
      chapter.summaryAt = 0;
    }
    chapter.updatedAt = Date.now();
    if (patch.status === 'final' && trim(chapter.content)) chapter.status = 'final';
    else if (patch.status === 'draft') chapter.status = 'draft';
    else if (contentChanged && chapter.status === 'final') chapter.status = 'draft';
    else if (!trim(chapter.content)) chapter.status = 'empty';
    else if (chapter.status !== 'final') chapter.status = 'draft';

    project.updatedAt = Date.now();
    await this.persist();
    return this.publicProject(project);
  }

  /**
   * Fill in summaries for written chapters older than the recent window.
   * A failed summary never fails the chapter generation: it stays empty,
   * gets logged, and is retried on the next run while the message builder
   * falls back to the chapter plan.
   */
  async ensureSummaries(project, targetIndex) {
    const written = (project.chapters ?? [])
      .filter((item) => item.index < targetIndex && trim(item.content))
      .sort((a, b) => a.index - b.index);
    const older = written.slice(
      0,
      Math.max(0, written.length - this.config.recentChapters)
    );
    const missing = older.filter((item) => !trim(item.summary));
    if (!missing.length) return { summarized: 0, failed: 0 };

    // Newest first: chapters nearest the window matter most. The per-run
    // limit keeps a long backlog from turning one click into a huge request.
    const jobs = missing.slice(-SUMMARY_BACKFILL_LIMIT).map((chapter) => ({
      chapter,
      contentSnapshot: chapter.content
    }));
    const results = new Array(jobs.length);
    let cursor = 0;

    const worker = async () => {
      for (;;) {
        const position = cursor;
        cursor += 1;
        if (position >= jobs.length) return;
        const { chapter, contentSnapshot } = jobs[position];
        try {
          const result = await this.llm.complete({
            messages: buildSummaryMessages(chapter),
            json: false,
            stream: false,
            // Short, non-streaming recap: no thinking budget, low temperature.
            reasoningEffort: 'none',
            temperature: this.config.summaryTemperature,
            maxTokens: this.config.summaryMaxTokens,
            timeoutMs: this.config.timeoutMs
          });
          results[position] = {
            summary: trim(result?.content),
            usage: result?.usage ?? {},
            contentSnapshot
          };
        } catch (err) {
          results[position] = { error: err };
        }
      }
    };

    await Promise.all(Array.from(
      { length: Math.min(this.config.summaryConcurrency, jobs.length) },
      worker
    ));

    let summarized = 0;
    let failed = 0;
    let dirty = false;
    for (let position = 0; position < jobs.length; position += 1) {
      const { chapter } = jobs[position];
      const result = results[position];
      if (!result || result.error || !result.summary) {
        failed += 1;
        const reason = result?.error?.message ?? '模型没有返回摘要';
        console.error(`[novel] ${project.id.slice(0, 8)} summary ch.${chapter.index} failed: ${reason}`);
        continue;
      }
      // The chapter was edited while the call was in flight; keep the old
      // (now missing) summary and retry with the new text next time.
      if (chapter.content !== result.contentSnapshot) {
        failed += 1;
        continue;
      }
      chapter.summary = result.summary;
      chapter.summaryAt = Date.now();
      project.usage = {
        calls: (Number(project.usage?.calls) || 0) + 1,
        promptTokens: (Number(project.usage?.promptTokens) || 0) + (Number(result.usage.prompt_tokens) || 0),
        completionTokens: (Number(project.usage?.completionTokens) || 0) + (Number(result.usage.completion_tokens) || 0)
      };
      summarized += 1;
      dirty = true;
    }

    if (dirty) {
      project.updatedAt = Date.now();
      await this.persist();
    }
    console.log(`[novel] ${project.id.slice(0, 8)} summaries=${summarized}${failed ? ` failed=${failed}` : ''}`);
    return { summarized, failed };
  }

  async generate(id, { node, chapter = null, volume = null, from = null } = {}) {
    const project = this.require(id);
    if (!PROMPT_NODES.includes(node)) throw bad(400, '未知节点');
    const size = planSegmentSize(project.settings);

    if (node === 'characters' && !trim(project.artifacts.outline.raw)) {
      throw bad(409, '先生成故事总纲');
    }
    if (node === 'volume' && (!trim(project.artifacts.outline.raw) || !trim(project.artifacts.characters.raw))) {
      throw bad(409, '先生成故事总纲和人物设定');
    }

    let chapterIndex = null;
    let targetChapter = null;
    let targetVolume = null;
    let targetSegment = null;

    if (node === 'volume') {
      targetVolume = volumeOf(project, volume ?? project.currentVolume);
      if (!targetVolume) throw bad(404, '卷不存在');
      if (targetVolume.number > 1) {
        const previous = volumeOf(project, targetVolume.number - 1);
        if (!previous || !trim(previous.outline.raw)) {
          throw bad(409, '先生成上一卷卷纲，作为本卷交接');
        }
      }
    }

    if (node === 'chapterPlan') {
      targetVolume = volumeOf(project, volume ?? project.currentVolume);
      if (!targetVolume) throw bad(404, '卷不存在');
      if (!trim(targetVolume.outline.raw)) throw bad(409, '先生成本卷卷纲');

      if (from !== null && from !== undefined && from !== '') {
        const start = Math.round(Number(from));
        if (!Number.isFinite(start)) throw bad(400, '章纲分段无效');
        targetSegment = segmentAt(targetVolume, start);
        if (!targetSegment) {
          const next = nextSegment(targetVolume, size);
          if (!next || next.from !== start) throw bad(400, '章纲分段必须按顺序创建');
          targetSegment = next;
        }
      } else {
        targetSegment = nextSegment(targetVolume, size);
        if (!targetSegment) {
          throw bad(409, '本卷章纲已全部分段生成，请选择分段重新生成');
        }
      }
    }

    if (node === 'chapter') {
      chapterIndex = clampInt(chapter, 1, Math.max(1, project.chapters.length), 0);
      if (!chapterIndex) throw bad(400, '章节号无效');
      targetChapter = project.chapters.find((item) => item.index === chapterIndex) ?? null;
      if (!targetChapter) throw bad(400, '章节号无效');
      targetVolume = volumeForChapter(project, chapterIndex);
      if (!targetVolume) throw bad(400, '章节不属于任何卷');
      targetSegment = segmentForChapter(targetVolume, chapterIndex);
      if (!trim(targetSegment?.raw) && !trim(targetChapter.plan)) {
        throw bad(409, '先生成本章所在分段的章纲，或手写本章细纲');
      }
    }

    const startedAt = Date.now();
    let summarized = 0;
    if (node === 'chapter') {
      try {
        summarized = (await this.ensureSummaries(project, chapterIndex)).summarized;
      } catch (err) {
        // Long-range memory is an optimization; never block the chapter.
        console.error(`[novel] ${project.id.slice(0, 8)} summary backfill failed: ${err.message}`);
      }
    }

    const messages = buildNovelMessages(project, node, {
      chapter: chapterIndex,
      recentChapters: this.config.recentChapters,
      volume: targetVolume?.number ?? null,
      from: targetSegment?.from ?? null,
      to: targetSegment?.to ?? null
    });
    const isChapter = node === 'chapter';
    const result = await this.llm.complete({
      messages,
      json: false,
      // A long chapter can stay silent for minutes before its first byte;
      // stream it so idle-timeout proxies (and DeepSeek's gateway) do not
      // drop the connection mid-generation.
      stream: true,
      reasoningEffort: this.config.reasoningEffort,
      temperature: isChapter ? this.config.temperature : this.config.outlineTemperature,
      maxTokens: isChapter ? this.config.chapterMaxTokens : this.config.maxTokens,
      timeoutMs: this.config.timeoutMs
    });
    const content = trim(result.content);
    if (!content) throw bad(502, '模型没有返回内容');

    const now = Date.now();
    if (isChapter) {
      // The user may have saved the chapter while the model was running, which
      // rebuilds the slot objects; re-resolve by index before writing.
      const live = project.chapters.find((item) => item.index === chapterIndex) ?? targetChapter;
      live.content = content;
      live.status = 'draft';
      live.updatedAt = now;
      live.summary = '';
      live.summaryAt = 0;
      project.currentVolume = targetVolume.number;
      project.currentSegmentFrom = targetSegment?.from ?? defaultSegmentFrom(targetVolume, size);
    } else if (node === 'volume') {
      targetVolume.outline.raw = content;
      targetVolume.outline.updatedAt = now;
      project.currentVolume = targetVolume.number;
      if (!validSegmentFrom(targetVolume, project.currentSegmentFrom, size)) {
        project.currentSegmentFrom = defaultSegmentFrom(targetVolume, size);
      }
    } else if (node === 'chapterPlan') {
      const segment = this.ensureSegment(targetVolume, targetSegment);
      segment.raw = content;
      segment.updatedAt = now;
      project.currentVolume = targetVolume.number;
      project.currentSegmentFrom = segment.from;
      this.syncChapters(project, targetVolume, segment);
    } else {
      project.artifacts[node].raw = content;
      project.artifacts[node].updatedAt = now;
    }

    const usage = result.usage ?? {};
    project.usage = {
      calls: (Number(project.usage?.calls) || 0) + 1,
      promptTokens: (Number(project.usage?.promptTokens) || 0) + (Number(usage.prompt_tokens) || 0),
      completionTokens: (Number(project.usage?.completionTokens) || 0) + (Number(usage.completion_tokens) || 0)
    };
    project.lastError = '';
    project.updatedAt = now;
    await this.persist();
    return {
      project: this.publicProject(project),
      usage,
      summarized,
      elapsedMs: Date.now() - startedAt
    };
  }

  context(id, { node = 'chapter', chapter = null, volume = null, from = null } = {}) {
    const project = this.require(id);
    if (!PROMPT_NODES.includes(node)) throw bad(400, '未知节点');
    const messages = buildNovelMessages(project, node, {
      chapter,
      recentChapters: this.config.recentChapters,
      volume: volume ?? null,
      from: from ?? null
    });
    const totalChars = messages.reduce((sum, message) => sum + message.content.length, 0);
    return {
      messages: messages.map((message, index) => ({
        role: message.role,
        node: message.node ?? '',
        chapter: message.chapter ?? null,
        volume: message.volume ?? null,
        from: message.from ?? null,
        to: message.to ?? null,
        summary: message.summary === true,
        chars: message.content.length,
        current: index === messages.length - 1,
        content: message.content
      })),
      totalChars,
      estimatedTokens: Math.ceil(totalChars / 1.6),
      recentChapters: this.config.recentChapters
    };
  }

  exportProject(id) {
    const project = this.require(id);
    const parts = [`# ${project.title}`];
    if (trim(project.settings.brief)) {
      parts.push(`> ${project.settings.brief.replace(/\r?\n/g, '\n> ')}`);
    }
    const section = (title, raw) => {
      if (trim(raw)) parts.push(`## ${title}\n\n${trim(raw)}`);
    };
    section('故事大纲', project.artifacts.outline.raw);
    section('人物设定', project.artifacts.characters.raw);
    for (const volume of volumeList(project)) {
      section(`第${volume.number}卷卷纲`, volume.outline?.raw);
      for (const segment of volume.segments ?? []) {
        section(`第${volume.number}卷 第${segment.from}–${segment.to}章章纲`, segment.raw);
      }
    }

    const written = (project.chapters ?? [])
      .filter((chapter) => trim(chapter.content))
      .sort((a, b) => a.index - b.index);
    if (written.length) {
      parts.push('## 正文');
      for (const chapter of written) {
        parts.push(`### 第${chapter.index}章 ${chapter.title || ''}\n\n${trim(chapter.content)}`);
      }
    }
    const filename = `${String(project.title).replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'novel'}.md`;
    return { filename, markdown: `${parts.join('\n\n')}\n` };
  }
}
