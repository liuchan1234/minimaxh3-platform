import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { EXTENSIONS, extensionOf, looksLike, safeName } from './media.js';

const PROMPT_MAX = 4000;
const NEGATIVE_MAX = 1000;
const MAX_SEED = 2 ** 48;
const DEFAULT_WIDTH = 864;
const DEFAULT_HEIGHT = 1536;
const ACTIVE = new Set(['queued', 'running']);
const TERMINAL = new Set(['done', 'failed', 'canceled', 'interrupted']);

const bad = (status, message) => Object.assign(new Error(message), { status });

const clampNumber = (value, min, max, fallback) => {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
};

const clampInt = (value, min, max, fallback) => Math.floor(clampNumber(value, min, max, fallback));

/** Qwen's graph accepts multiples of 16 between 256 and 2048. */
const round16 = (value) => {
  const number = Math.round(clampNumber(value, 256, 2048, DEFAULT_WIDTH) / 16) * 16;
  return Math.min(2048, Math.max(256, number));
};

/** Turn a batch seed into one seed per image; blank means fresh random seeds. */
export function seedsForBatch(seed, count, randomInt = crypto.randomInt) {
  const size = clampInt(count, 1, 4, 1);
  const hasBase = seed !== null && seed !== undefined && seed !== '' && Number.isFinite(Number(seed));
  if (hasBase) {
    const base = Math.max(0, Math.floor(Number(seed))) % MAX_SEED;
    return Array.from({ length: size }, (_, index) => (base + index) % MAX_SEED);
  }
  const seeds = new Set();
  // A broken/stubbed RNG can return the same value forever; cap the retries and
  // fill the rest deterministically instead of spinning.
  for (let attempt = 0; attempt < size * 8 && seeds.size < size; attempt += 1) {
    // crypto.randomInt caps the exclusive max at 2**48 - 1.
    seeds.add(randomInt(0, MAX_SEED - 1));
  }
  if (seeds.size < size) {
    let candidate = seeds.size ? Math.max(...seeds) + 1 : 0;
    while (seeds.size < size) {
      seeds.add(candidate % MAX_SEED);
      candidate += 1;
    }
  }
  return [...seeds];
}

/**
 * Validate and normalize one workbench submission. Exported so the HTTP layer
 * and tests share exactly one definition of the accepted ranges.
 */
export function normalizeImageRequest(body = {}, { config = {}, editEnabled = true } = {}) {
  const maxBatch = Math.max(1, Number(config.maxBatch) || 4);
  const maxReferences = Math.max(0, Number(config.maxReferences ?? 3));
  const prompt = String(body.prompt ?? '').trim().slice(0, PROMPT_MAX);
  if (!prompt) throw bad(400, '提示词不能为空');
  const negative = String(body.negative ?? '').trim().slice(0, NEGATIVE_MAX);

  const rawRefs = Array.isArray(body.references) ? body.references : [];
  if (rawRefs.length > maxReferences) throw bad(400, `参考图最多 ${maxReferences} 张`);
  const references = [];
  const seen = new Set();
  for (const raw of rawRefs) {
    if (!raw || typeof raw !== 'object') continue;
    const assetId = String(raw.assetId ?? '').trim();
    if (assetId) {
      const key = `asset:${assetId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      references.push({
        source: 'asset',
        assetId,
        name: String(raw.name ?? '').slice(0, 120)
      });
      continue;
    }
    const storedName = String(raw.storedName ?? '').trim();
    const uploadId = String(raw.uploadId ?? '').trim();
    if (!storedName || path.basename(storedName) !== storedName) {
      throw bad(400, '参考图参数不正确');
    }
    if (!EXTENSIONS.image.has(extensionOf(storedName))) throw bad(400, '参考图格式不支持');
    const key = `upload:${storedName}`;
    if (seen.has(key)) continue;
    seen.add(key);
    references.push({
      source: 'upload',
      uploadId,
      storedName,
      name: String(raw.name ?? '').slice(0, 120),
      previewUrl: String(raw.previewUrl ?? '')
    });
  }
  if (references.length > maxReferences) throw bad(400, `参考图最多 ${maxReferences} 张`);
  if (references.length && !editEnabled) {
    throw bad(503, '参考图生图未配置：缺少 IMAGE_EDIT_WORKFLOW_PATH 或编辑工作流读取失败');
  }

  const useEditDefaults = references.length > 0;
  const width = round16(body.width ?? DEFAULT_WIDTH);
  const height = round16(body.height ?? DEFAULT_HEIGHT);
  const steps = clampInt(
    body.steps,
    1,
    80,
    useEditDefaults ? config.editSteps ?? 30 : config.steps ?? 30
  );
  const cfg = clampNumber(
    body.cfg,
    0,
    20,
    useEditDefaults ? config.editCfg ?? 3.5 : config.cfg ?? 3.5
  );
  const count = clampInt(body.count, 1, maxBatch, 1);
  const seed = body.seed === null || body.seed === undefined || body.seed === ''
    ? null
    : Math.floor(clampNumber(body.seed, 0, MAX_SEED - 1, 0));

  return {
    prompt,
    negative,
    width,
    height,
    steps,
    cfg,
    count,
    seed,
    references,
    mode: useEditDefaults ? 'reference' : 'text'
  };
}

/**
 * The standalone image workbench. It owns an in-memory FIFO queue, persists
 * finished images to DATA_DIR/gallery, and submits through the same ImageGate
 * as the drama asset runner and the look studio.
 */
export class ImageStudio {
  constructor({ imageGen, assets = null, store, config = {}, gate = null, now = () => Date.now() }) {
    this.imageGen = imageGen;
    this.assets = assets;
    this.store = store;
    this.config = config;
    this.gate = gate;
    this.now = now;
    this.jobs = new Map();
    this.queue = [];
    this.active = null;
    this.drainScheduled = false;
    this.batchRefs = new Map();
    this.indexFile = 'gallery.json';
  }

  get enabled() {
    return Boolean(this.imageGen?.enabled);
  }

  get editEnabled() {
    return Boolean(this.imageGen?.editEnabled);
  }

  get busy() {
    return Boolean(this.active) || this.queue.length > 0;
  }

  get(id) {
    return this.jobs.get(String(id ?? '')) ?? null;
  }

  view(job) {
    const ready = job.status === 'done' && !job.fileMissing;
    return {
      id: job.id,
      batchId: job.batchId,
      batchIndex: job.batchIndex,
      batchSize: job.batchSize,
      prompt: job.prompt,
      negative: job.negative,
      width: job.width,
      height: job.height,
      steps: job.steps,
      cfg: job.cfg,
      seed: job.seed,
      mode: job.mode,
      references: (job.references ?? []).map((ref) => ({
        source: ref.source,
        assetId: ref.assetId ?? null,
        uploadId: ref.uploadId ?? null,
        name: ref.name ?? '',
        previewUrl: ref.previewUrl ?? ''
      })),
      status: job.status,
      progress: job.progress,
      error: job.error ?? '',
      fileUrl: ready ? `/api/images/jobs/${job.id}/file` : null,
      downloadUrl: ready ? `/api/images/jobs/${job.id}/file?download=1` : null,
      bytes: job.bytes ?? 0,
      params: job.params ?? null,
      createdAt: job.createdAt,
      startedAt: job.startedAt ?? null,
      finishedAt: job.finishedAt ?? null,
      savedAssetId: job.savedAssetId ?? null,
      savedFolder: job.savedFolder ?? '',
      savedAt: job.savedAt ?? null,
      fileMissing: Boolean(job.fileMissing)
    };
  }

  list({ limit = 100, status = '' } = {}) {
    const wanted = new Set(
      String(status ?? '').split(',').map((item) => item.trim()).filter(Boolean)
    );
    const jobs = [...this.jobs.values()]
      .filter((job) => !wanted.size || wanted.has(job.status))
      .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    return {
      enabled: this.enabled,
      editEnabled: this.editEnabled,
      active: [...this.jobs.values()].filter((job) => ACTIVE.has(job.status)).length,
      total: jobs.length,
      jobs: jobs.slice(0, Math.min(200, Math.max(1, Number(limit) || 100))).map((job) => this.view(job))
    };
  }

  async init() {
    await fsp.rm(this.store.path('gallery', '.tmp'), { recursive: true, force: true });
    await fsp.mkdir(this.store.path('gallery', '.tmp'), { recursive: true });
    const data = await this.store.readJson(this.indexFile, { version: 1, jobs: [] });
    const saved = Array.isArray(data?.jobs) ? data.jobs : [];
    let changed = false;
    for (const raw of saved) {
      if (!raw?.id) continue;
      const job = this.restore(raw);
      if (ACTIVE.has(job.status)) {
        job.status = 'interrupted';
        job.error = '服务重启，生成已中断，请重新提交';
        job.finishedAt = this.now();
        job.cancelRequested = false;
        changed = true;
      }
      if (job.status === 'done') {
        try {
          await fsp.access(this.filePath(job));
          job.fileMissing = false;
        } catch {
          job.fileMissing = true;
          changed = true;
        }
      }
      this.jobs.set(job.id, job);
    }
    const pruned = await this.prune({ persist: false });
    if (changed || pruned || !data?.version) await this.persist();
  }

  restore(raw) {
    return {
      id: String(raw.id),
      batchId: String(raw.batchId ?? raw.id),
      batchIndex: Number(raw.batchIndex) || 1,
      batchSize: Number(raw.batchSize) || 1,
      prompt: String(raw.prompt ?? ''),
      negative: String(raw.negative ?? ''),
      width: Number(raw.width) || DEFAULT_WIDTH,
      height: Number(raw.height) || DEFAULT_HEIGHT,
      steps: Number(raw.steps) || 30,
      cfg: Number(raw.cfg) || 3.5,
      seed: Number(raw.seed) || 0,
      mode: raw.mode === 'reference' ? 'reference' : 'text',
      references: Array.isArray(raw.references)
        ? raw.references.filter((ref) => ref && (ref.assetId || ref.storedName)).map((ref) => ({
          source: ref.assetId ? 'asset' : 'upload',
          assetId: ref.assetId ? String(ref.assetId) : undefined,
          uploadId: ref.uploadId ? String(ref.uploadId) : undefined,
          storedName: ref.storedName ? String(ref.storedName) : undefined,
          name: String(ref.name ?? ''),
          previewUrl: String(ref.previewUrl ?? '')
        }))
        : [],
      status: TERMINAL.has(raw.status) || ACTIVE.has(raw.status) ? raw.status : 'interrupted',
      progress: Number(raw.progress) || 0,
      cancelRequested: false,
      error: String(raw.error ?? ''),
      fileName: path.basename(String(raw.fileName ?? `${raw.id}.png`)),
      bytes: Number(raw.bytes) || 0,
      params: raw.params ?? null,
      createdAt: Number(raw.createdAt) || this.now(),
      startedAt: raw.startedAt ?? null,
      finishedAt: raw.finishedAt ?? null,
      savedAssetId: raw.savedAssetId ?? null,
      savedFolder: String(raw.savedFolder ?? ''),
      savedAt: raw.savedAt ?? null,
      fileMissing: Boolean(raw.fileMissing)
    };
  }

  persist() {
    const jobs = [...this.jobs.values()]
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
      .map((job) => ({
        id: job.id,
        batchId: job.batchId,
        batchIndex: job.batchIndex,
        batchSize: job.batchSize,
        prompt: job.prompt,
        negative: job.negative,
        width: job.width,
        height: job.height,
        steps: job.steps,
        cfg: job.cfg,
        seed: job.seed,
        mode: job.mode,
        references: job.references,
        status: job.status,
        progress: job.progress,
        error: job.error,
        fileName: job.fileName,
        bytes: job.bytes,
        params: job.params,
        createdAt: job.createdAt,
        startedAt: job.startedAt,
        finishedAt: job.finishedAt,
        savedAssetId: job.savedAssetId,
        savedFolder: job.savedFolder,
        savedAt: job.savedAt,
        fileMissing: job.fileMissing
      }));
    return this.store.writeJson(this.indexFile, { version: 1, jobs });
  }

  filePath(job) {
    const name = String(job?.fileName ?? '');
    if (!name || path.basename(name) !== name) return null;
    return this.store.path('gallery', name);
  }

  /** Cheap descriptor checks; the actual bytes are staged when the job starts. */
  async validateReferences(references) {
    for (const ref of references) {
      if (ref.source === 'asset') {
        if (!this.assets?.enabled) throw bad(400, '参考图所在资产库未启用');
        const item = this.assets.get(ref.assetId);
        if (!item || item.kind !== 'image') throw bad(400, '参考图不存在或已删除');
        continue;
      }
      try {
        await fsp.access(this.store.path('uploads', ref.storedName));
      } catch {
        throw bad(400, '参考图已过期，请重新上传');
      }
    }
  }

  async submit(body = {}) {
    if (!this.enabled) throw bad(503, '生图未配置：缺少图片工作流或生图 GPU');
    const request = normalizeImageRequest(body, {
      config: this.config,
      editEnabled: this.editEnabled
    });
    const queued = this.queue.length + (this.active ? 1 : 0);
    const maxQueued = Math.max(1, Number(this.config.maxQueued) || 40);
    if (queued + request.count > maxQueued) throw bad(429, '生图队列已满，请等当前任务完成');
    await this.validateReferences(request.references);

    const batchId = crypto.randomUUID();
    const seeds = seedsForBatch(request.seed, request.count);
    const createdAt = this.now();
    const jobs = seeds.map((seed, index) => ({
      id: crypto.randomUUID(),
      batchId,
      batchIndex: index + 1,
      batchSize: seeds.length,
      prompt: request.prompt,
      negative: request.negative,
      width: request.width,
      height: request.height,
      steps: request.steps,
      cfg: request.cfg,
      seed,
      mode: request.mode,
      references: request.references,
      status: 'queued',
      progress: 0,
      cancelRequested: false,
      error: '',
      fileName: '',
      bytes: 0,
      params: null,
      createdAt: createdAt + index,
      startedAt: null,
      finishedAt: null,
      savedAssetId: null,
      savedFolder: '',
      savedAt: null,
      fileMissing: false
    }));
    for (const job of jobs) {
      job.fileName = `${job.id}.png`;
      this.jobs.set(job.id, job);
      this.queue.push(job.id);
    }
    await this.persist();
    this.schedule();
    return { batchId, jobs: jobs.map((job) => this.view(job)) };
  }

  schedule() {
    if (this.drainScheduled || this.active || !this.queue.length) return;
    this.drainScheduled = true;
    setImmediate(() => {
      this.drainScheduled = false;
      this.drain().catch((err) => console.error(`[image-studio] 队列异常：${err.message}`));
    });
  }

  async drain() {
    if (this.active) return;
    while (this.queue.length) {
      while (this.queue.length && !this.jobs.get(this.queue[0])) this.queue.shift();
      const id = this.queue.shift();
      if (!id) break;
      const job = this.jobs.get(id);
      if (!job || job.status !== 'queued') continue;
      this.active = job;
      try {
        await this.runTask(job);
      } catch (err) {
        // runTask records its own failures; this only catches bookkeeping.
        console.error(`[image-studio] ${err.message}`);
      } finally {
        this.active = null;
        await this.cleanupBatch(job.batchId).catch(() => {});
      }
    }
  }

  async stageReferences(job) {
    if (!job.references?.length) return [];
    const cached = this.batchRefs.get(job.batchId);
    if (cached) return cached;
    const promise = (async () => {
      const dir = this.store.path('gallery', '.tmp', job.batchId);
      await fsp.mkdir(dir, { recursive: true });
      const staged = [];
      for (const [index, ref] of job.references.entries()) {
        if (ref.source === 'asset') {
          if (!this.assets?.enabled) throw new Error('参考图所在资产库未启用');
          const item = this.assets.get(ref.assetId);
          if (!item || item.kind !== 'image') throw new Error('参考图不存在或已删除');
          if (Number(item.size) > this.config.maxReferenceBytes) throw new Error('参考图超过 20 MB');
          const buffer = await this.assets.buffer(item.key);
          if (!buffer?.length) throw new Error('参考图内容为空');
          if (!looksLike('image', buffer.subarray(0, 16))) throw new Error('参考图内容与格式不符');
          const ext = EXTENSIONS.image.has(extensionOf(item.key)) ? extensionOf(item.key) : '.png';
          const filePath = path.join(dir, `ref-${index + 1}${ext}`);
          await fsp.writeFile(filePath, buffer);
          staged.push({ filePath, filename: `ref-${index + 1}${ext}` });
          continue;
        }
        const src = this.store.path('uploads', ref.storedName);
        try {
          await fsp.access(src);
        } catch {
          throw new Error('参考图已过期，请重新上传');
        }
        const ext = extensionOf(ref.storedName) || '.png';
        const filePath = path.join(dir, `ref-${index + 1}${ext}`);
        await fsp.copyFile(src, filePath);
        staged.push({ filePath, filename: `ref-${index + 1}${ext}` });
      }
      return staged;
    })();
    this.batchRefs.set(job.batchId, promise);
    try {
      return await promise;
    } catch (err) {
      this.batchRefs.delete(job.batchId);
      throw err;
    }
  }

  async cleanupBatch(batchId) {
    const pending = [...this.jobs.values()].some(
      (job) => job.batchId === batchId && ACTIVE.has(job.status)
    );
    if (pending) return;
    this.batchRefs.delete(batchId);
    await fsp.rm(this.store.path('gallery', '.tmp', batchId), { recursive: true, force: true });
  }

  async runTask(job) {
    job.status = 'running';
    job.startedAt = this.now();
    job.progress = 10;
    await this.persist();

    let generated = null;
    try {
      const references = await this.stageReferences(job);
      job.progress = 20;
      if (job.cancelRequested) throw Object.assign(new Error('已取消'), { canceled: true });
      await this.persist();

      const task = () => this.imageGen.generate({
        prompt: job.prompt,
        negative: job.negative,
        width: job.width,
        height: job.height,
        seed: job.seed,
        steps: job.steps,
        cfg: job.cfg,
        prefix: `qwen/gallery_${job.id.slice(0, 8)}`,
        references,
        shouldCancel: () => job.cancelRequested
      });
      generated = this.gate ? await this.gate.run(task) : await task();
      job.progress = 85;
      if (job.cancelRequested) throw Object.assign(new Error('已取消'), { canceled: true });

      const target = this.filePath(job);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      try {
        await fsp.rename(generated.file, target);
      } catch (err) {
        if (err.code !== 'EXDEV') throw err;
        await fsp.copyFile(generated.file, target);
        await fsp.rm(generated.file, { force: true });
      }
      const generatedParams = generated.params ?? null;
      generated = null;
      job.bytes = (await fsp.stat(target)).size;
      job.params = generatedParams;
      job.progress = 100;
      job.status = 'done';
      job.error = '';
      job.finishedAt = this.now();
      job.fileMissing = false;
      await this.persist();
    } catch (err) {
      if (generated?.file) await fsp.rm(generated.file, { force: true }).catch(() => {});
      const canceled = Boolean(err.canceled) || job.cancelRequested;
      job.status = canceled ? 'canceled' : 'failed';
      job.error = canceled ? '' : (err.message || '生成失败');
      job.progress = canceled ? 0 : job.progress;
      job.finishedAt = this.now();
      await this.persist();
    }
  }

  async cancel(id) {
    const job = this.get(id);
    if (!job) throw bad(404, '任务不存在');
    if (job.status === 'queued') {
      this.queue = this.queue.filter((item) => item !== job.id);
      job.status = 'canceled';
      job.progress = 0;
      job.finishedAt = this.now();
      await this.persist();
      await this.cleanupBatch(job.batchId).catch(() => {});
      return this.view(job);
    }
    if (job.status === 'running') {
      job.cancelRequested = true;
      await this.persist();
      return this.view(job);
    }
    throw bad(409, '任务已经结束，不能取消');
  }

  async remove(id) {
    const job = this.get(id);
    if (!job) throw bad(404, '任务不存在');
    if (job.status === 'running') throw bad(409, '任务生成中，先取消再删除');
    if (job.status === 'queued') {
      this.queue = this.queue.filter((item) => item !== job.id);
      await this.cleanupBatch(job.batchId).catch(() => {});
    }
    const file = this.filePath(job);
    if (file) await fsp.rm(file, { force: true });
    this.jobs.delete(job.id);
    await this.persist();
    return { ok: true };
  }

  async save(id, { folder = '', name = '' } = {}) {
    const job = this.get(id);
    if (!job) throw bad(404, '任务不存在');
    if (job.status !== 'done' || job.fileMissing) throw bad(409, '这张图还没有生成好');
    if (!this.assets?.enabled) throw bad(400, '没有配置 R2，无法存入资产库');
    if (job.savedAssetId) {
      const existing = this.assets.get(job.savedAssetId);
      if (existing) {
        return { job: this.view(job), asset: await this.assets.publicView(existing) };
      }
    }
    const file = this.filePath(job);
    let buffer;
    try {
      buffer = await fsp.readFile(file);
    } catch {
      job.fileMissing = true;
      await this.persist();
      throw bad(409, '图片文件已丢失');
    }
    const base = safeName(String(name ?? '').trim() || job.prompt.slice(0, 40) || '生图');
    const fileName = extensionOf(base) ? base : `${base}.png`;
    const asset = await this.assets.upload({
      kind: 'image',
      name: fileName,
      buffer,
      folder
    });
    job.savedAssetId = asset.id;
    job.savedFolder = asset.folder ?? '';
    job.savedAt = this.now();
    await this.persist();
    return { job: this.view(job), asset };
  }

  async prune({ persist = true } = {}) {
    const terminal = [...this.jobs.values()]
      .filter((job) => TERMINAL.has(job.status))
      .sort((a, b) => (a.finishedAt ?? a.createdAt ?? 0) - (b.finishedAt ?? b.createdAt ?? 0));
    const ttl = Math.max(0, Number(this.config.galleryTtlMs) || 0);
    const max = Math.max(1, Number(this.config.galleryMaxJobs) || 300);
    const now = this.now();
    const doomed = new Set();
    if (ttl > 0) {
      for (const job of terminal) {
        if (now - (job.finishedAt ?? job.createdAt ?? 0) > ttl) doomed.add(job);
      }
    }
    const survivors = terminal.filter((job) => !doomed.has(job));
    for (const job of survivors.slice(0, Math.max(0, survivors.length - max))) doomed.add(job);
    for (const job of doomed) {
      const file = this.filePath(job);
      if (file) await fsp.rm(file, { force: true }).catch(() => {});
      this.jobs.delete(job.id);
    }
    if (doomed.size && persist) await this.persist();
    return doomed.size;
  }
}
