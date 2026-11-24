// Library-level costume studio: pick a category, let the LLM invent a costume
// prompt, edit the character's existing still with Qwen-Image-Edit, and only
// save the preview after the user confirms it. Jobs are in memory; previews
// live in characters/.tmp and are cleared at boot like every other temp file.
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { buildEditPromptText } from './asset-images.js';
import { SIX_VIEWS } from './characters.js';
import {
  DEFAULT_VARIANT_ID,
  imagesForVariant,
  normalizeLibraryVariants,
  normalizeVariantLabel
} from './character-variants.js';
import { extractJson } from './drama-schema.js';
import { SHEET_SIZE, normalizeSizePair } from './image-sizes.js';

const bad = (status, message) => Object.assign(new Error(message), { status });

const PROMPT_MAX = 4000;
const DESCRIPTION_MAX = 600;
const PROMPT_TEXT_MAX = 1000;
const MAX_JOBS_PER_CHARACTER = 50;
const PREVIEW_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Library look jobs have no project style to inherit, so they only rule out
 * sheet defects. The server defaults to the undistilled model at cfg 3.5, which
 * makes this string effective; it goes inert only if a deployment opts into the
 * 4-step Lightning draft (cfg 1 skips ComfyUI's unconditional branch).
 */
export const LOOK_NEGATIVE =
  '文字，水印，签名，边框，多余肢体，畸形手指，低质量，模糊，换脸，不同角色';

/**
 * The LLM only writes costume/hair/makeup; identity and rendering style come
 * from the reference image and are restated by buildEditPromptText.
 */
export function buildLookPromptMessages({ character, category, extra = '', nonce = '' } = {}) {
  const name = String(character?.name ?? '').trim() || '角色';
  const description = String(character?.description ?? '').trim();
  const labels = (character?.variants ?? [])
    .map((variant) => String(variant.label ?? '').trim())
    .filter(Boolean)
    .join('、');
  const system = [
    '你是短剧剧组的服装设计师，只负责给一个已有角色设计一套新造型。',
    '只描写服装、发型、妆容、配饰、面料、颜色和整体气质。',
    '必须保持同一张脸、同一身份、同一画风和同一体型；不要改变五官、年龄、性别或姿势。',
    '不要改动背景、场景、光线方向；背景保持纯白，输出 2x3 六视图角色板（正面/四分之三/背面 × 头部/全身）。',
    '画面中不要出现文字、水印、签名、边框或其他人物。',
    '只输出 JSON：{"variantLabel":"造型短标签，4-12字","description":"造型简述，30-60字","prompt":"给绘图模型的换装描述，80-150字"}。'
  ].join('\n');
  const user = [
    `角色名：${name}`,
    description ? `角色设定：${description}` : '',
    labels ? `已有造型标签（不要重复）：${labels}` : '',
    `换装分类：${category?.label ?? ''}`,
    category?.hint ? `分类关键词：${category.hint}` : '',
    extra ? `用户补充：${extra}` : '',
    `随机编号：${nonce}`
  ].filter(Boolean).join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ];
}

/** Parse and clamp the LLM JSON; a blank/default label falls back to the category. */
export function parseLookPrompt(text, fallbackLabel = '') {
  let data;
  try {
    data = extractJson(text);
  } catch {
    throw bad(502, 'AI 返回格式异常，请重试');
  }
  if (!data || typeof data !== 'object') throw bad(502, 'AI 返回格式异常，请重试');
  const prompt = typeof data.prompt === 'string'
    ? data.prompt.replace(/\s+/g, ' ').trim().slice(0, PROMPT_TEXT_MAX)
    : '';
  if (!prompt) throw bad(502, 'AI 返回格式异常，请重试');
  const description = typeof data.description === 'string'
    ? data.description.replace(/\s+/g, ' ').trim().slice(0, DESCRIPTION_MAX)
    : '';
  let variantLabel = normalizeVariantLabel(data.variantLabel);
  if (!variantLabel) variantLabel = normalizeVariantLabel(fallbackLabel);
  if (!variantLabel) variantLabel = '换装造型';
  return { variantLabel, description, prompt };
}

function clampText(value, max) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

export class LookStudio {
  constructor({
    characters,
    imageGen,
    llm,
    categories,
    store,
    config = {},
    gate = null,
    now = () => Date.now()
  }) {
    this.characters = characters;
    this.imageGen = imageGen;
    this.llm = llm;
    this.categories = categories;
    this.store = store;
    this.config = config;
    this.gate = gate;
    this.now = now;
    this.jobs = new Map();
    this.queue = [];
    this.active = null;
    this.drainScheduled = false;
  }

  get enabled() {
    return Boolean(this.characters && this.imageGen?.editEnabled);
  }

  get llmEnabled() {
    return Boolean(this.llm?.enabled);
  }

  get imagesPerCharacter() {
    return Number(this.config.imagesPerCharacter ?? this.characters?.imagesPerCharacter ?? 6);
  }

  /** A look job is holding the GPU (queued or running). */
  get busy() {
    return Boolean(this.active || this.queue.some((id) => this.jobs.get(id)?.status === 'queued'));
  }

  list(characterId) {
    return [...this.jobs.values()]
      .filter((job) => !characterId || job.characterId === characterId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((job) => this.view(job));
  }

  find(characterId, jobId) {
    const job = this.jobs.get(String(jobId ?? ''));
    if (!job || job.characterId !== characterId) return null;
    return job;
  }

  view(job) {
    const preview = job.previewFile && job.status === 'done'
      ? `/api/characters/${job.characterId}/look-jobs/${job.id}/preview`
      : '';
    return {
      id: job.id,
      characterId: job.characterId,
      characterName: job.characterName,
      categoryId: job.categoryId,
      categoryLabel: job.categoryLabel,
      prompt: job.prompt,
      promptFinal: job.promptFinal ?? '',
      variantLabel: job.variantLabel,
      description: job.description,
      referenceImageId: job.referenceImageId,
      referenceUrl: job.referenceStoredName
        ? `/api/characters/${job.characterId}/images/${encodeURIComponent(job.referenceStoredName)}`
        : '',
      width: job.width ?? SHEET_SIZE.width,
      height: job.height ?? SHEET_SIZE.height,
      status: job.status,
      progress: job.progress ?? 0,
      previewUrl: preview,
      error: job.error ?? '',
      savedImageId: job.savedImageId ?? '',
      savedVariantId: job.savedVariantId ?? '',
      savedVariantLabel: job.savedVariantLabel ?? '',
      createdAt: job.createdAt,
      updatedAt: job.updatedAt
    };
  }

  /** Pick the client's image, or the best default (sheet first) from the record. */
  resolveReference(character, requestedId = '') {
    const images = Array.isArray(character.images) ? character.images : [];
    const wanted = String(requestedId ?? '').trim();
    if (wanted) {
      const image = images.find((item) => item.id === wanted);
      if (!image) throw bad(400, '参考图不属于该角色');
      return image;
    }
    const variants = normalizeLibraryVariants(character);
    const defaultImages = imagesForVariant(images, variants[0]?.id ?? DEFAULT_VARIANT_ID);
    const lastSheet = [...defaultImages].reverse().find((image) => image.view === 'sheet');
    if (lastSheet) return lastSheet;
    if (defaultImages.length) return defaultImages[defaultImages.length - 1];
    const anySheet = [...images].reverse().find((image) => image.view === 'sheet');
    if (anySheet) return anySheet;
    return images[images.length - 1] ?? null;
  }

  async prompt(characterId, { categoryId, extra = '' } = {}) {
    if (!this.llmEnabled) throw bad(503, '服务端未配置 DEEPSEEK_API_KEY，无法随机生成提示词');
    const character = this.characterFor(characterId);
    const category = this.categoryFor(categoryId);
    const messages = buildLookPromptMessages({
      character,
      category,
      extra: clampText(extra, 300),
      nonce: crypto.randomUUID()
    });
    const { content } = await this.llm.complete({
      messages,
      temperature: 1.15,
      maxTokens: 700,
      timeoutMs: 45_000
    });
    return parseLookPrompt(content, category.label);
  }

  characterFor(characterId) {
    const character = this.characters.get(String(characterId ?? ''));
    if (!character) throw bad(404, '资产不存在');
    if ((character.kind ?? 'character') !== 'character') throw bad(400, '只有角色可以换装');
    return character;
  }

  categoryFor(categoryId) {
    const category = this.categories.get(categoryId);
    if (!category) throw bad(400, '换装分类不存在');
    return category;
  }

  start(characterId, {
    categoryId,
    prompt,
    variantLabel,
    description,
    referenceImageId,
    width,
    height
  } = {}) {
    if (!this.enabled) throw bad(503, '参考图生图未配置：需要 IMAGE_EDIT_WORKFLOW_PATH 和生图服务');
    const character = this.characterFor(characterId);
    const category = this.categoryFor(categoryId);
    const cleanPrompt = clampText(prompt, PROMPT_MAX);
    if (!cleanPrompt) throw bad(400, '生成提示词不能为空');
    const reference = this.resolveReference(character, referenceImageId);
    if (!reference) throw bad(400, '该角色还没有图片，请先上传定妆图');
    const size = normalizeSizePair(width, height, { fallback: SHEET_SIZE });

    this.prune(character.id);
    const at = this.now();
    const job = {
      id: crypto.randomUUID(),
      characterId: character.id,
      characterName: character.name,
      categoryId: category.id,
      categoryLabel: category.label,
      prompt: cleanPrompt,
      variantLabel: normalizeVariantLabel(variantLabel) || normalizeVariantLabel(category.label) || '换装造型',
      description: clampText(description, DESCRIPTION_MAX),
      referenceImageId: reference.id,
      referenceStoredName: reference.storedName,
      width: size.width,
      height: size.height,
      status: 'queued',
      progress: 0,
      cancelRequested: false,
      createdAt: at,
      updatedAt: at
    };
    this.jobs.set(job.id, job);
    this.queue.push(job.id);
    this.schedule();
    return this.view(job);
  }

  schedule() {
    if (this.drainScheduled) return;
    this.drainScheduled = true;
    setImmediate(() => {
      this.drainScheduled = false;
      this.drain().catch((err) => console.error(`[look] 队列失败：${err.message}`));
    });
  }

  async drain() {
    if (this.active) return;
    while (this.queue.length) {
      const job = this.jobs.get(this.queue.shift());
      if (!job || job.status !== 'queued') continue;
      this.active = job;
      try {
        await this.runTask(job);
      } catch (err) {
        job.status = job.cancelRequested || err.canceled ? 'cancelled' : 'failed';
        job.error = err.message;
        job.updatedAt = this.now();
        if (job.previewFile) {
          await fsp.rm(job.previewFile, { force: true }).catch(() => {});
          job.previewFile = null;
        }
        if (job.status === 'failed') console.error(`[look] 换装生成失败：${err.message}`);
      } finally {
        this.active = null;
      }
    }
  }

  async runTask(job) {
    job.status = 'running';
    job.startedAt = this.now();
    job.updatedAt = job.startedAt;
    job.progress = 10;
    const character = this.characters.get(job.characterId);
    if (!character) throw bad(404, '资产不存在');
    const filePath = this.characters.filePath(job.characterId, job.referenceStoredName);
    const subject = {
      kind: 'character',
      name: character.name,
      description: character.description ?? '',
      sheet: true,
      sheetLayout: '2x3',
      sheetViews: SIX_VIEWS,
      variantLabel: job.categoryLabel
    };
    job.promptFinal = buildEditPromptText(subject, { base: job.prompt });
    job.progress = 25;
    job.updatedAt = this.now();

    const generate = () => this.imageGen.generate({
      prompt: job.promptFinal,
      negative: LOOK_NEGATIVE,
      width: job.width ?? SHEET_SIZE.width,
      height: job.height ?? SHEET_SIZE.height,
      seed: undefined,
      prefix: `qwen/look_${job.characterId.slice(0, 8)}`,
      references: [{
        filePath,
        filename: `look-ref-${job.referenceImageId}${path.extname(filePath) || '.png'}`
      }],
      shouldCancel: () => job.cancelRequested
    });
    const result = this.gate ? await this.gate.run(generate) : await generate();

    if (job.cancelRequested) {
      await fsp.rm(result.file, { force: true }).catch(() => {});
      job.status = 'cancelled';
      job.updatedAt = this.now();
      return;
    }
    job.previewFile = result.file;
    job.previewBytes = result.bytes;
    job.progress = 100;
    job.status = 'done';
    job.finishedAt = this.now();
    job.updatedAt = job.finishedAt;
  }

  /** Absolute preview path, or null when the job is not a live preview of :id. */
  previewPath(characterId, jobId) {
    const job = this.find(characterId, jobId);
    if (!job || job.status !== 'done' || !job.previewFile) return null;
    const tmpDir = this.store.path('characters', '.tmp');
    const file = path.resolve(job.previewFile);
    if (path.dirname(file) !== path.resolve(tmpDir)) return null;
    if (!path.basename(file) || path.basename(file) !== path.basename(job.previewFile)) return null;
    return file;
  }

  async cancel(characterId, jobId) {
    const job = this.find(characterId, jobId);
    if (!job) throw bad(404, '任务不存在');
    if (job.status === 'queued') {
      job.cancelRequested = true;
      job.status = 'cancelled';
      job.updatedAt = this.now();
      this.queue = this.queue.filter((id) => id !== job.id);
      return this.view(job);
    }
    if (job.status === 'running') {
      job.cancelRequested = true;
      job.updatedAt = this.now();
      return this.view(job);
    }
    if (job.status === 'saved') throw bad(409, '图片已保存，不能取消');
    return this.discard(characterId, jobId);
  }

  async discard(characterId, jobId) {
    const job = this.find(characterId, jobId);
    if (!job) throw bad(404, '任务不存在');
    if (job.status === 'saved') throw bad(409, '图片已保存，不能丢弃');
    if (job.status === 'running') {
      job.cancelRequested = true;
      return this.view(job);
    }
    if (job.previewFile) {
      await fsp.rm(job.previewFile, { force: true }).catch(() => {});
      job.previewFile = null;
    }
    job.status = 'cancelled';
    job.updatedAt = this.now();
    return this.view(job);
  }

  async save(characterId, jobId, { variantLabel, description } = {}) {
    const job = this.find(characterId, jobId);
    if (!job) throw bad(404, '任务不存在');
    if (job.status !== 'done' || !job.previewFile) throw bad(400, '还没有可保存的预览');
    const character = this.characterFor(characterId);
    let label = normalizeVariantLabel(variantLabel);
    if (!label) label = normalizeVariantLabel(job.variantLabel);
    if (!label) label = normalizeVariantLabel(job.categoryLabel);
    if (!label) throw bad(400, '造型标签不能为空');

    const variants = normalizeLibraryVariants(character);
    const existing = variants.find(
      (variant) => normalizeVariantLabel(variant.label) === label
    );
    if (existing && imagesForVariant(character.images, existing.id).length >= this.imagesPerCharacter) {
      throw bad(409, `每个造型最多 ${this.imagesPerCharacter} 张图`);
    }

    const copy = this.store.path('characters', '.tmp', `save-${crypto.randomUUID()}.png`);
    await fsp.copyFile(job.previewFile, copy);
    let variant = null;
    let image = null;
    try {
      variant = await this.characters.ensureVariant(characterId, {
        label,
        description: clampText(description, DESCRIPTION_MAX) || job.description,
        imagePrompt: job.prompt.slice(0, PROMPT_TEXT_MAX),
        sheetLayout: '2x3',
        sheetViews: SIX_VIEWS
      });
      image = await this.characters.addImageFromPath(
        characterId,
        copy,
        `${character.name}-${label}.png`,
        { view: 'sheet', variantId: variant.id }
      );
    } catch (err) {
      await fsp.rm(copy, { force: true }).catch(() => {});
      // Do not leave a brand-new empty look behind when the image could not land.
      if (variant && !existing) {
        const remaining = normalizeLibraryVariants(character)
          .filter((item) => item.id !== variant.id);
        await this.characters.update(characterId, { variants: remaining }).catch(() => {});
      }
      throw err;
    }

    await fsp.rm(job.previewFile, { force: true }).catch(() => {});
    job.previewFile = null;
    job.status = 'saved';
    job.savedImageId = image.id;
    job.savedVariantId = variant.id;
    job.savedVariantLabel = variant.label;
    job.updatedAt = this.now();
    return this.view(job);
  }

  /** Drop expired previews and cap the per-character history. */
  prune(characterId) {
    const at = this.now();
    const jobs = [...this.jobs.values()]
      .filter((job) => job.characterId === characterId)
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const job of jobs) {
      if (job.previewFile && at - (job.finishedAt ?? job.createdAt) > PREVIEW_TTL_MS) {
        fsp.rm(job.previewFile, { force: true }).catch(() => {});
        job.previewFile = null;
      }
    }
    const removable = jobs.filter((job) => ['failed', 'cancelled', 'saved'].includes(job.status));
    while (jobs.length - removable.length > MAX_JOBS_PER_CHARACTER && removable.length) {
      const job = removable.shift();
      if (job.previewFile) fsp.rm(job.previewFile, { force: true }).catch(() => {});
      this.jobs.delete(job.id);
      jobs.splice(jobs.indexOf(job), 1);
    }
    if (jobs.length > MAX_JOBS_PER_CHARACTER) {
      for (const job of jobs.slice(0, jobs.length - MAX_JOBS_PER_CHARACTER)) {
        if (job.previewFile) fsp.rm(job.previewFile, { force: true }).catch(() => {});
        this.jobs.delete(job.id);
      }
    }
  }
}
