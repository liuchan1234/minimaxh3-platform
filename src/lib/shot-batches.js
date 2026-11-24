import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { EXTENSIONS, extensionOf, looksLike, safeName } from './media.js';
import { loadUploadNames, resolveMediaReference } from './media-refs.js';
import { LIMITS, normalizeParams } from './workflow.js';

const INDEX_FILE = 'shot-batches.json';
const MAX_SEED = 2 ** 48 - 1;
const ID_RE = /^[0-9a-f-]{36}$/i;

export const BATCH_ACTIVE = new Set(['queued', 'running']);
export const BATCH_TERMINAL = new Set(['done', 'partial', 'failed', 'canceled', 'interrupted']);
export const SHOT_ACTIVE = new Set(['uploading', 'generating', 'downloading']);
/** Shots a retry may reset: anything that is not finished or in flight. */
export const SHOT_RETRYABLE = new Set(['pending', 'failed', 'interrupted', 'canceled']);

const bad = (status, message) => Object.assign(new Error(message), { status });
const nowMs = () => Date.now();

const clamp = (value, min, max, fallback) => {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
};

/** Blank / "random" / garbage means "draw a fresh seed"; otherwise keep it. */
export function resolveShotSeed(value, randomInt = crypto.randomInt) {
  if (value === undefined || value === null || value === '' || value === 'random') {
    return randomInt(0, MAX_SEED);
  }
  if (typeof value === 'string' && value.trim() === 'random') {
    return randomInt(0, MAX_SEED);
  }
  const number = Number(value);
  if (!Number.isFinite(number)) return randomInt(0, MAX_SEED);
  return Math.floor(clamp(number, 0, MAX_SEED, 0));
}

/**
 * Validate one batch submission. The HTTP layer and tests share this exact
 * definition of the accepted ranges; image ids are resolved (and staged) by
 * `ShotBatchStudio.submit` because that needs the asset library and disk.
 */
export function normalizeShotBatchRequest(body = {}, {
  maxShots = 12,
  maxImagesPerShot = LIMITS.images,
  maxPromptChars = 8000,
  randomInt = crypto.randomInt
} = {}) {
  const rawShots = Array.isArray(body.shots) ? body.shots : [];
  if (!rawShots.length) throw bad(400, '至少需要 1 条分镜');
  const limit = Math.max(1, Math.floor(Number(maxShots) || 12));
  if (rawShots.length > limit) throw bad(400, `分镜最多 ${limit} 条`);

  const promptLimit = Math.max(1000, Math.floor(Number(maxPromptChars) || 8000));
  const imageLimit = Math.max(0, Math.floor(Number(maxImagesPerShot) || LIMITS.images));

  const shots = rawShots.map((raw, index) => {
    if (!raw || typeof raw !== 'object') throw bad(400, `第 ${index + 1} 条分镜格式不正确`);
    const prompt = String(raw.prompt ?? '').trim();
    if (!prompt) throw bad(400, `第 ${index + 1} 条分镜的提示词不能为空`);
    if (prompt.length > promptLimit) {
      throw bad(400, `第 ${index + 1} 条分镜的提示词超过 ${promptLimit} 字符`);
    }

    const duration = Math.round(clamp(raw.duration, LIMITS.duration[0], LIMITS.duration[1], LIMITS.duration[1]));
    const seed = resolveShotSeed(raw.seed, randomInt);

    const rawImages = Array.isArray(raw.images) ? raw.images : [];
    const seen = new Set();
    const imageIds = [];
    for (const value of rawImages) {
      const id = String(value ?? '').trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      imageIds.push(id);
    }
    if (imageIds.length > imageLimit) throw bad(400, `每条分镜最多 ${imageLimit} 张参考图`);

    return { index: index + 1, prompt, duration, seed, imageIds };
  });

  const normalized = normalizeParams(body.params ?? {});
  const params = {
    aspect_ratio: normalized.aspect_ratio,
    megapixels: normalized.megapixels,
    steps: normalized.steps,
    sampler: normalized.sampler,
    scheduler: normalized.scheduler,
    lora1: normalized.lora1,
    lora2: normalized.lora2,
    tau: normalized.tau
  };

  const rawTitle = String(body.title ?? '').trim().slice(0, 80);
  const fallback = shots[0].prompt.replace(/\s+/g, ' ').slice(0, 40);
  return { title: rawTitle || fallback || '分镜批次', params, shots };
}

/**
 * Durable record store for multi-shot batches. It owns validation, reference
 * staging, persistence and lifecycle actions; the GPU loop lives in
 * `<shot-batch-runner.js>` (mirroring DramaManager / DramaRunner).
 *
 * The batch directory is self-contained: reference images are copied at submit
 * time and kept until the batch is deleted/pruned, so history survives the
 * 24h upload sweep, R2 asset deletion and restarts.
 */
export class ShotBatchStudio {
  constructor({ store, assets = null, config = {}, now = nowMs, randomInt = crypto.randomInt }) {
    this.store = store;
    this.assets = assets;
    this.config = config;
    this.now = now;
    this.randomInt = randomInt;
    this.batches = new Map();
    this.jobs = null;
  }

  bindJobs(jobs) {
    this.jobs = jobs;
  }

  get enabled() {
    return Boolean(this.jobs);
  }

  batchDir(batchId) {
    const id = String(batchId ?? '');
    if (!ID_RE.test(id)) return null;
    return this.store.path('shot-batches', id);
  }

  refsDir(batchId, shotId) {
    const dir = this.batchDir(batchId);
    if (!dir || !ID_RE.test(String(shotId ?? ''))) return null;
    return path.join(dir, 'refs', String(shotId));
  }

  clipPath(batchId, shotId) {
    const dir = this.batchDir(batchId);
    if (!dir || !ID_RE.test(String(shotId ?? ''))) return null;
    return path.join(dir, 'clips', `${shotId}.mp4`);
  }

  /** Absolute path of one staged reference; rejects traversal. */
  refPath(batchId, shotId, storedName) {
    const dir = this.refsDir(batchId, shotId);
    const name = String(storedName ?? '');
    if (!dir || !name || path.basename(name) !== name) return null;
    if (!EXTENSIONS.image.has(extensionOf(name))) return null;
    return path.join(dir, name);
  }

  get(id) {
    return this.batches.get(String(id ?? '')) ?? null;
  }

  progress(batch) {
    return {
      completed: batch.shots.filter((shot) => shot.status === 'done').length,
      total: batch.shots.length
    };
  }

  view(batch, { detail = false } = {}) {
    const progress = this.progress(batch);
    const shots = batch.shots.map((shot) => {
      const ready = shot.status === 'done' && !shot.fileMissing;
      const base = {
        id: shot.id,
        index: shot.index,
        status: shot.status,
        error: shot.error ?? null,
        duration: shot.duration,
        seed: shot.seed,
        imageCount: shot.refs?.length ?? 0,
        promptPreview: String(shot.prompt ?? '').replace(/\s+/g, ' ').slice(0, 120),
        attempts: shot.attempts ?? 0,
        startedAt: shot.startedAt ?? null,
        finishedAt: shot.finishedAt ?? null,
        fileMissing: Boolean(shot.fileMissing),
        result: shot.result
          ? {
            filename: shot.result.filename ?? '',
            size: shot.result.size ?? 0,
            duration: shot.result.duration ?? shot.duration,
            width: shot.result.width ?? 0,
            height: shot.result.height ?? 0,
            hasAudio: Boolean(shot.result.hasAudio),
            fileUrl: ready ? `/api/shot-batches/${batch.id}/shots/${shot.id}/file` : null,
            downloadUrl: ready ? `/api/shot-batches/${batch.id}/shots/${shot.id}/file?download=1` : null
          }
          : null
      };
      if (!detail) return base;
      return {
        ...base,
        prompt: shot.prompt,
        refs: (shot.refs ?? []).map((ref) => ({
          id: ref.id,
          source: ref.source,
          name: ref.name ?? '',
          size: ref.size ?? 0,
          ext: ref.ext,
          url: `/api/shot-batches/${batch.id}/shots/${shot.id}/refs/${ref.id}`
        }))
      };
    });

    return {
      id: batch.id,
      title: batch.title,
      status: batch.status,
      error: batch.error ?? null,
      createdAt: batch.createdAt,
      updatedAt: batch.updatedAt,
      startedAt: batch.startedAt ?? null,
      finishedAt: batch.finishedAt ?? null,
      jobId: batch.jobId ?? null,
      params: batch.params,
      progress,
      shots
    };
  }

  list({ limit = 30 } = {}) {
    const all = [...this.batches.values()].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    const max = Math.min(200, Math.max(1, Number(limit) || 30));
    return {
      enabled: this.enabled,
      active: all.filter((batch) => BATCH_ACTIVE.has(batch.status)).length,
      total: all.length,
      batches: all.slice(0, max).map((batch) => this.view(batch))
    };
  }

  async init() {
    await fsp.mkdir(this.store.path('shot-batches'), { recursive: true });
    await fsp.rm(this.store.path('shot-batches', '.tmp'), { recursive: true, force: true });
    await fsp.mkdir(this.store.path('shot-batches', '.tmp'), { recursive: true });

    const data = await this.store.readJson(INDEX_FILE, { version: 1, batches: [] });
    const saved = Array.isArray(data?.batches) ? data.batches : [];
    let changed = !data?.version;

    for (const raw of saved) {
      const batch = this.restore(raw);
      if (!batch) {
        changed = true;
        continue;
      }
      if (BATCH_ACTIVE.has(batch.status)) {
        batch.status = 'interrupted';
        batch.error = '服务重启，生成已中断，可重试未完成镜头';
        batch.finishedAt = this.now();
        batch.jobId = null;
        for (const shot of batch.shots) {
          if (shot.status !== 'done') {
            shot.status = 'interrupted';
            shot.error = shot.error ?? '服务重启，已中断';
          }
        }
        changed = true;
      }
      // A terminal batch must not keep a shot in a live state after a crash.
      for (const shot of batch.shots) {
        if (SHOT_ACTIVE.has(shot.status)) {
          shot.status = 'interrupted';
          shot.error = shot.error ?? '服务重启，已中断';
          changed = true;
        }
      }
      if (batch.status === 'done' || batch.status === 'partial') {
        let missing = false;
        for (const shot of batch.shots) {
          if (shot.status !== 'done') continue;
          const file = this.clipPath(batch.id, shot.id);
          try {
            await fsp.access(file);
            shot.fileMissing = false;
          } catch {
            shot.fileMissing = true;
            missing = true;
            changed = true;
          }
        }
        if (missing && batch.status === 'done') {
          batch.status = 'partial';
          batch.error = batch.error ?? '部分成片文件已丢失';
          changed = true;
        }
      }
      this.batches.set(batch.id, batch);
    }

    const pruned = await this.prune({ persist: false });
    if (changed || pruned || !saved.length) await this.persist();
  }

  restore(raw) {
    if (!raw?.id || !ID_RE.test(String(raw.id))) return null;
    const status = BATCH_ACTIVE.has(raw.status) || BATCH_TERMINAL.has(raw.status)
      ? raw.status
      : 'interrupted';
    const shots = Array.isArray(raw.shots)
      ? raw.shots.filter((shot) => shot?.id && ID_RE.test(String(shot.id))).map((shot, index) => ({
        id: String(shot.id),
        index: Number(shot.index) || index + 1,
        prompt: String(shot.prompt ?? ''),
        duration: Number(shot.duration) || LIMITS.duration[1],
        seed: Number(shot.seed) || 0,
        refs: Array.isArray(shot.refs)
          ? shot.refs
            .filter((ref) => ref && typeof ref.storedName === 'string' && path.basename(ref.storedName) === ref.storedName)
            .map((ref, refIndex) => ({
              id: String(ref.id ?? `${shot.id}-r${refIndex + 1}`),
              source: ref.source === 'asset' ? 'asset' : 'upload',
              uploadId: ref.uploadId ? String(ref.uploadId) : null,
              assetId: ref.assetId ? String(ref.assetId) : null,
              key: ref.key ? String(ref.key) : null,
              name: String(ref.name ?? ''),
              size: Number(ref.size) || 0,
              ext: EXTENSIONS.image.has(extensionOf(ref.storedName)) ? extensionOf(ref.storedName) : '.png',
              storedName: ref.storedName
            }))
          : [],
        status: BATCH_TERMINAL.has(shot.status) || SHOT_ACTIVE.has(shot.status) || shot.status === 'pending'
          ? shot.status
          : 'pending',
        error: shot.error ? String(shot.error) : null,
        attempts: Number(shot.attempts) || 0,
        comfyPromptId: shot.comfyPromptId ?? null,
        result: shot.result && typeof shot.result === 'object' ? shot.result : null,
        fileMissing: Boolean(shot.fileMissing),
        startedAt: shot.startedAt ?? null,
        finishedAt: shot.finishedAt ?? null
      }))
      : [];

    return {
      id: String(raw.id),
      title: String(raw.title ?? '') || '分镜批次',
      status,
      error: raw.error ? String(raw.error) : null,
      createdAt: Number(raw.createdAt) || this.now(),
      updatedAt: Number(raw.updatedAt) || this.now(),
      startedAt: raw.startedAt ?? null,
      finishedAt: raw.finishedAt ?? null,
      jobId: raw.jobId ? String(raw.jobId) : null,
      params: raw.params && typeof raw.params === 'object' ? raw.params : normalizeParams({}),
      shots
    };
  }

  persist() {
    const batches = [...this.batches.values()]
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
      .map((batch) => ({
        id: batch.id,
        title: batch.title,
        status: batch.status,
        error: batch.error,
        createdAt: batch.createdAt,
        updatedAt: batch.updatedAt,
        startedAt: batch.startedAt,
        finishedAt: batch.finishedAt,
        jobId: batch.jobId,
        params: batch.params,
        shots: batch.shots.map((shot) => ({
          id: shot.id,
          index: shot.index,
          prompt: shot.prompt,
          duration: shot.duration,
          seed: shot.seed,
          refs: shot.refs,
          status: shot.status,
          error: shot.error,
          attempts: shot.attempts,
          comfyPromptId: shot.comfyPromptId ?? null,
          result: shot.result,
          fileMissing: shot.fileMissing,
          startedAt: shot.startedAt,
          finishedAt: shot.finishedAt
        }))
      }));
    return this.store.writeJson(INDEX_FILE, { version: 1, batches });
  }

  async touch(batch) {
    batch.updatedAt = this.now();
    return this.persist();
  }

  async submit(body = {}) {
    const jobs = this.jobs;
    if (!jobs) throw bad(503, '分镜执行器未就绪');

    const request = normalizeShotBatchRequest(body, {
      maxShots: this.config.maxShots,
      maxImagesPerShot: LIMITS.images,
      maxPromptChars: this.config.maxPromptChars,
      randomInt: this.randomInt
    });

    // Fail fast before any expensive staging; submit() below re-checks atomically.
    if (jobs.queueDepth() >= (jobs.config?.maxQueue ?? 5) + 1) {
      throw bad(429, '队列已满，等前面的任务跑完再提交');
    }

    const batchId = crypto.randomUUID();
    const createdAt = this.now();
    const batch = {
      id: batchId,
      title: request.title,
      status: 'queued',
      error: null,
      createdAt,
      updatedAt: createdAt,
      startedAt: null,
      finishedAt: null,
      jobId: null,
      params: request.params,
      shots: request.shots.map((shot) => ({
        id: crypto.randomUUID(),
        index: shot.index,
        prompt: shot.prompt,
        duration: shot.duration,
        seed: shot.seed,
        refs: [],
        status: 'pending',
        error: null,
        attempts: 0,
        comfyPromptId: null,
        result: null,
        fileMissing: false,
        startedAt: null,
        finishedAt: null
      }))
    };

    try {
      await this.stageReferences(batch, request.shots);
    } catch (err) {
      await this.clearBatchDir(batchId);
      throw err;
    }

    this.batches.set(batch.id, batch);
    await this.persist();

    try {
      const job = await jobs.createShotBatch({
        batchId: batch.id,
        title: batch.title,
        total: batch.shots.length,
        deferPump: true
      });
      batch.jobId = job.id;
      batch.updatedAt = this.now();
      await this.persist();
      jobs.pump();
    } catch (err) {
      this.batches.delete(batch.id);
      await this.persist().catch(() => {});
      await this.clearBatchDir(batch.id);
      throw err;
    }

    return this.view(batch, { detail: true });
  }

  async stageReferences(batch, requestShots) {
    const uploads = await loadUploadNames(this.store);
    const maxRefs = Math.max(1, Number(this.config.maxTotalRefs) || 60);
    const maxBytes = Math.max(1, Number(this.config.maxTotalRefBytes) || 300 * 1024 * 1024);
    let totalRefs = 0;
    let totalBytes = 0;

    for (const [shotIndex, requestShot] of requestShots.entries()) {
      const shot = batch.shots[shotIndex];
      const dir = this.refsDir(batch.id, shot.id);
      await fsp.mkdir(dir, { recursive: true });

      for (const [refIndex, id] of requestShot.imageIds.entries()) {
        const resolved = await resolveMediaReference(id, 'image', {
          assets: this.assets,
          store: this.store,
          uploads
        });
        totalRefs += 1;
        totalBytes += Number(resolved.size) || 0;
        if (totalRefs > maxRefs) throw bad(413, `整批参考图最多 ${maxRefs} 张`);
        if (totalBytes > maxBytes) {
          throw bad(413, `参考图合计超过 ${Math.round(maxBytes / 1024 / 1024)} MB`);
        }

        const ref = await this.stageOne(batch.id, shot.id, dir, refIndex + 1, resolved);
        shot.refs.push(ref);
      }
    }
  }

  async stageOne(batchId, shotId, dir, position, resolved) {
    const id = crypto.randomUUID();
    if (resolved.assetId) {
      if (!this.assets?.enabled) throw bad(400, '参考图所在资产库未启用');
      const ext = EXTENSIONS.image.has(extensionOf(resolved.key)) ? extensionOf(resolved.key) : '.png';
      let buffer;
      try {
        buffer = await this.assets.buffer(resolved.key);
      } catch (err) {
        throw bad(400, `读取参考图失败：${err.message}`);
      }
      if (!buffer?.length) throw bad(400, '参考图内容为空');
      if (!looksLike('image', buffer.subarray(0, 16))) throw bad(400, '参考图内容与格式不符');
      const storedName = `${position}${ext}`;
      const target = this.refPath(batchId, shotId, storedName);
      const tmp = `${target}.part`;
      await fsp.writeFile(tmp, buffer);
      await fsp.rename(tmp, target).catch(async (err) => {
        if (err.code !== 'EXDEV') throw err;
        await fsp.copyFile(tmp, target);
        await fsp.rm(tmp, { force: true });
      });
      return {
        id,
        source: 'asset',
        assetId: resolved.assetId,
        key: resolved.key,
        uploadId: null,
        name: safeName(resolved.name ?? 'ref') || 'ref',
        size: buffer.length,
        ext,
        storedName
      };
    }

    const ext = extensionOf(resolved.storedName) || '.png';
    if (!EXTENSIONS.image.has(ext)) throw bad(400, '参考图格式不支持');
    const source = this.store.path('uploads', resolved.storedName);
    try {
      await fsp.access(source);
    } catch {
      throw bad(400, '上传文件不存在或已过期');
    }
    const stat = await fsp.stat(source);
    if (!stat.isFile()) throw bad(400, '参考图不是文件');
    const storedName = `${position}${ext}`;
    const target = this.refPath(batchId, shotId, storedName);
    const tmp = `${target}.part`;
    await fsp.copyFile(source, tmp);
    await fsp.rename(tmp, target);
    return {
      id,
      source: 'upload',
      assetId: null,
      key: null,
      uploadId: resolved.uploadId,
      name: safeName(resolved.originalName ?? resolved.storedName) || 'ref',
      size: stat.size,
      ext,
      storedName
    };
  }

  async writeClip(batch, shot, buffer) {
    const target = this.clipPath(batch.id, shot.id);
    await fsp.mkdir(path.dirname(target), { recursive: true });
    const tmp = `${target}.part`;
    await fsp.writeFile(tmp, buffer);
    try {
      await fsp.rename(tmp, target);
    } catch (err) {
      if (err.code !== 'EXDEV') throw err;
      await fsp.copyFile(tmp, target);
      await fsp.rm(tmp, { force: true });
    }
    return target;
  }

  async clearBatchDir(batchId) {
    const dir = this.batchDir(batchId);
    if (!dir) return;
    await fsp.rm(dir, { recursive: true, force: true });
  }

  async cancel(id) {
    const batch = this.get(id);
    if (!batch) throw bad(404, '分镜批次不存在');
    if (BATCH_TERMINAL.has(batch.status)) return this.view(batch, { detail: true });

    batch.status = 'canceled';
    batch.error = null;
    batch.finishedAt = this.now();
    batch.updatedAt = batch.finishedAt;
    for (const shot of batch.shots) {
      if (shot.status === 'done') continue;
      shot.status = 'canceled';
      shot.finishedAt = shot.finishedAt ?? batch.finishedAt;
    }
    await this.persist();

    const jobs = this.jobs;
    if (jobs) {
      const jobId = batch.jobId ?? jobs.findByBatchId?.(batch.id)?.id ?? null;
      if (jobId) {
        try {
          await jobs.cancel(jobId);
        } catch (err) {
          console.error(`[shot-batch] 取消失败 ${batch.id}: ${err.message}`);
        }
      }
    }
    return this.view(batch, { detail: true });
  }

  async remove(id) {
    const batch = this.get(id);
    if (!batch) throw bad(404, '分镜批次不存在');
    if (BATCH_ACTIVE.has(batch.status)) throw bad(409, '批次还在运行，请先取消');

    const jobs = this.jobs;
    if (jobs && batch.jobId) {
      try {
        await jobs.remove(batch.jobId);
      } catch (err) {
        if (err.status !== 404 && err.status !== 409) {
          console.error(`[shot-batch] 删除队列记录失败 ${batch.jobId}: ${err.message}`);
        }
      }
    }
    this.batches.delete(batch.id);
    await this.persist();
    await this.clearBatchDir(batch.id);
  }

  async retry(id, { shotIds = null, reseed = false } = {}) {
    const jobs = this.jobs;
    if (!jobs) throw bad(503, '分镜执行器未就绪');

    const batch = this.get(id);
    if (!batch) throw bad(404, '分镜批次不存在');
    if (BATCH_ACTIVE.has(batch.status)) throw bad(409, '批次还在运行，不能重试');

    const wanted = Array.isArray(shotIds) && shotIds.length
      ? new Set(shotIds.map(String))
      : null;
    const targets = batch.shots.filter((shot) => (
      (!wanted || wanted.has(shot.id)) && SHOT_RETRYABLE.has(shot.status)
    ));
    if (!targets.length) throw bad(409, '没有可以重试的镜头');
    if (jobs.queueDepth() >= (jobs.config?.maxQueue ?? 5) + 1) {
      throw bad(429, '队列已满，等前面的任务跑完再提交');
    }

    for (const shot of targets) {
      for (const ref of shot.refs) {
        const file = this.refPath(batch.id, shot.id, ref.storedName);
        try {
          await fsp.access(file);
        } catch {
          throw bad(409, '参考图文件缺失，请新建批次');
        }
      }
    }

    const snapshot = structuredClone(batch);
    for (const shot of targets) {
      shot.status = 'pending';
      shot.error = null;
      shot.result = null;
      shot.comfyPromptId = null;
      shot.attempts = 0;
      shot.fileMissing = false;
      shot.startedAt = null;
      shot.finishedAt = null;
      if (reseed) shot.seed = this.randomInt(0, MAX_SEED);
    }
    batch.status = 'queued';
    batch.error = null;
    batch.startedAt = null;
    batch.finishedAt = null;
    batch.jobId = null;
    batch.updatedAt = this.now();
    await this.persist();

    try {
      const job = await jobs.createShotBatch({
        batchId: batch.id,
        title: batch.title,
        total: batch.shots.length,
        shotIds: targets.map((shot) => shot.id),
        deferPump: true
      });
      batch.jobId = job.id;
      batch.updatedAt = this.now();
      await this.persist();
      jobs.pump();
    } catch (err) {
      this.batches.set(batch.id, snapshot);
      await this.persist().catch(() => {});
      throw err;
    }

    return this.view(batch, { detail: true });
  }

  async prune({ persist = true } = {}) {
    const max = Math.max(1, Number(this.config.maxBatches) || 30);
    const ttl = Math.max(0, Number(this.config.ttlMs) || 0);
    const now = this.now();
    const all = [...this.batches.values()].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    const doomed = new Set();
    let kept = 0;

    for (const batch of all) {
      const terminal = BATCH_TERMINAL.has(batch.status);
      if (!terminal) {
        kept += 1;
        continue;
      }
      const stamp = batch.finishedAt ?? batch.createdAt ?? 0;
      const expired = ttl > 0 && now - stamp > ttl;
      if (expired || kept >= max) {
        doomed.add(batch);
        continue;
      }
      kept += 1;
    }

    for (const batch of doomed) {
      this.batches.delete(batch.id);
      await this.clearBatchDir(batch.id);
    }

    let orphans = 0;
    try {
      const entries = await fsp.readdir(this.store.path('shot-batches'), { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name === '.tmp') continue;
        if (this.batches.has(entry.name)) continue;
        await fsp.rm(this.store.path('shot-batches', entry.name), { recursive: true, force: true });
        orphans += 1;
      }
    } catch (err) {
      if (err.code !== 'ENOENT') console.error(`[shot-batch] 清理孤儿目录失败：${err.message}`);
    }

    if ((doomed.size || orphans) && persist) await this.persist();
    return doomed.size + orphans;
  }
}
