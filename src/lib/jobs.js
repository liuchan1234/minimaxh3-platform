import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { buildPrompt, extractVideoOutputs, LIMITS } from './workflow.js';

const TERMINAL = new Set(['done', 'failed', 'canceled', 'interrupted']);
/** How far back to look for interrupted jobs that ComfyUI may still hold. */
const RECOVER_WINDOW_MS = 24 * 60 * 60 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class JobManager {
  constructor({ store, runpod, comfyFactory, template, config, assets = null, dramaRunner = null, shotBatchRunner = null }) {
    this.store = store;
    this.runpod = runpod;
    this.comfyFactory = comfyFactory;
    this.template = template;
    this.config = config;
    this.assets = assets;
    this.dramaRunner = dramaRunner;
    this.shotBatchRunner = shotBatchRunner;
    this.jobs = [];
    this.active = null;
    this.persistChain = Promise.resolve();
  }

  async init() {
    const data = await this.store.readJson('jobs.json', { jobs: [] });
    this.jobs = Array.isArray(data.jobs) ? data.jobs : [];
    let changed = false;
    for (const job of this.jobs) {
      if (TERMINAL.has(job.status)) {
        // Older interrupts (from before resume existed, or a crash during
        // resume) get one more chance while ComfyUI may still have the clip.
        // recoverAttempted keeps a boot loop from retrying them forever.
        const recent = Date.now() - (job.finishedAt ?? 0) < RECOVER_WINDOW_MS;
        if (
          job.status === 'interrupted' &&
          job.kind !== 'drama' &&
          job.kind !== 'shot-batch' &&
          job.comfyPromptId &&
          !job.recoverAttempted &&
          recent
        ) {
          job.recoverAttempted = true;
          job.resume = true;
          job.status = 'queued';
          job.error = null;
          job.finishedAt = null;
          job.updatedAt = Date.now();
          changed = true;
        }
        continue;
      }

      // Multi-shot batches never auto-run after a restart: the user decides in
      // the record list, so a Railway restart cannot wake a GPU on its own.
      if (job.kind === 'shot-batch') {
        job.status = 'interrupted';
        job.error = '服务重启，分镜批次已中断（可在记录里重试）';
        job.finishedAt = Date.now();
        job.updatedAt = Date.now();
        changed = true;
        continue;
      }

      // Never-started jobs stay in the queue: the pump will run them as usual.
      if (job.status === 'queued') continue;

      if (job.kind === 'drama') {
        // Drama projects are reconciled to `paused` by DramaManager.init; the
        // aggregate job record cannot resume on its own.
        job.status = 'interrupted';
        job.error = '服务重启，短剧任务已中断（可在项目里继续）';
        job.finishedAt = Date.now();
        changed = true;
        continue;
      }

      // A clip was in flight when the process restarted. Re-queue it with a
      // resume flag so the pump picks it up and reattaches to ComfyUI instead
      // of throwing the GPU work away.
      job.resume = true;
      job.status = 'queued';
      job.error = null;
      job.finishedAt = null;
      job.updatedAt = Date.now();
      changed = true;
    }
    if (changed) await this.persist();
    this.pump();
  }

  persist() {
    const payload = {
      jobs: this.jobs
        .slice(0, 200)
        .map((job) => ({ ...job, cancelRequested: false }))
    };
    this.persistChain = this.persistChain.catch(() => {}).then(() => this.store.writeJson('jobs.json', payload));
    return this.persistChain;
  }

  touch(job, patch = {}) {
    Object.assign(job, patch, { updatedAt: Date.now() });
    return this.persist();
  }

  list(limit = 50) {
    return this.jobs
      .slice(0, limit)
      .map((job) => this.publicView(job));
  }

  get(id) {
    return this.jobs.find((job) => job.id === id) ?? null;
  }

  publicView(job) {
    return {
      id: job.id,
      kind: job.kind ?? 'single',
      projectId: job.projectId ?? null,
      batchId: job.batchId ?? null,
      title: job.title ?? null,
      progress: job.progress ?? null,
      status: job.status,
      error: job.error ?? null,
      createdAt: job.createdAt,
      startedAt: job.startedAt ?? null,
      finishedAt: job.finishedAt ?? null,
      duration: job.params?.duration,
      megapixels: job.params?.megapixels,
      images: job.media?.images?.length ?? 0,
      audios: job.media?.audios?.length ?? 0,
      video: job.media?.video ? 1 : 0,
      seed: job.params?.seed,
      comfyPromptId: job.comfyPromptId ?? null,
      result: job.result ?? null
    };
  }

  /** Keep result redirects pointing at the object after it moved folders. */
  async relocateResults(entries) {
    if (!entries?.length) return;
    let changed = false;
    for (const { assetId, key } of entries) {
      const job = this.jobs.find((item) => item.result?.assetId === assetId);
      if (job?.result) {
        job.result.r2Key = key;
        changed = true;
      }
    }
    if (changed) await this.persist();
  }

  queueDepth() {
    return this.jobs.filter((job) => ['queued', 'waking', 'uploading', 'submitting', 'generating', 'downloading'].includes(job.status)).length;
  }

  async create({ prompt, params, media }) {
    if (!prompt || !String(prompt).trim()) throw Object.assign(new Error('提示词不能为空'), { status: 400 });
    if (this.queueDepth() >= this.config.maxQueue + 1) {
      throw Object.assign(new Error('队列已满，等前面的任务跑完再提交'), { status: 429 });
    }
    if ((media.images?.length ?? 0) > LIMITS.images) throw Object.assign(new Error(`参考图最多 ${LIMITS.images} 张`), { status: 400 });
    if ((media.audios?.length ?? 0) > LIMITS.audios) throw Object.assign(new Error(`参考音频最多 ${LIMITS.audios} 个`), { status: 400 });
    if ((media.videos?.length ?? 0) > LIMITS.videos) throw Object.assign(new Error('参考视频最多 1 个'), { status: 400 });

    const all = [...(media.images ?? []), ...(media.audios ?? []), ...(media.videos ?? [])];
    const totalBytes = all.reduce((sum, entry) => sum + (entry.size ?? 0), 0);
    if (this.config.maxTotalUploadBytes && totalBytes > this.config.maxTotalUploadBytes) {
      throw Object.assign(new Error(`素材合计超过 ${Math.round(this.config.maxTotalUploadBytes / 1024 / 1024)} MB`), { status: 413 });
    }

    for (const entry of all) {
      if (entry.key) continue; // R2 assets are verified when they are committed
      const file = this.store.path('uploads', entry.storedName);
      await fsp.access(file).catch(() => {
        throw Object.assign(new Error(`上传文件已过期：${entry.originalName}`), { status: 400 });
      });
    }

    const now = Date.now();
    const job = {
      id: crypto.randomUUID(),
      kind: 'single',
      createdAt: now,
      updatedAt: now,
      status: 'queued',
      prompt: String(prompt),
      params: params ?? {},
      media: {
        images: media.images ?? [],
        audios: media.audios ?? [],
        video: (media.videos ?? [])[0] ?? null
      },
      comfyPromptId: null,
      result: null,
      error: null
    };
    this.jobs.unshift(job);
    await this.persist();
    this.pump();
    return job;
  }

  /**
   * One queue slot for a whole episode. Prompt/media limits do not apply.
   * `shotId` narrows a manual job to one shot; `assemble: false` keeps the
   * runner from composing the final video on its own.
   */
  async createDrama({ projectId, title, total, mode = 'full', shotId = null, assemble = true }) {
    if (this.queueDepth() >= this.config.maxQueue + 1) {
      throw Object.assign(new Error('队列已满，等前面的任务跑完再提交'), { status: 429 });
    }
    const now = Date.now();
    const job = {
      id: crypto.randomUUID(),
      kind: 'drama',
      projectId,
      title: String(title ?? '短剧'),
      mode,
      createdAt: now,
      updatedAt: now,
      status: 'queued',
      prompt: String(title ?? '短剧'),
      params: {},
      media: { images: [], audios: [], video: null },
      progress: { completed: 0, total: Number(total) || 0 },
      comfyPromptId: null,
      result: null,
      error: null
    };
    if (shotId) job.shotId = shotId;
    if (assemble === false) job.assemble = false;
    this.jobs.unshift(job);
    await this.persist();
    this.pump();
    return job;
  }

  /**
   * One queue slot for a whole multi-shot batch. The runner walks the batch's
   * shots sequentially; `shotIds` narrows a retry job to the reset shots.
   * `deferPump` lets the caller persist the job id first (see ShotBatchStudio).
   */
  async createShotBatch({ batchId, title, total, shotIds = null, deferPump = false }) {
    if (this.queueDepth() >= this.config.maxQueue + 1) {
      throw Object.assign(new Error('队列已满，等前面的任务跑完再提交'), { status: 429 });
    }
    const now = Date.now();
    const job = {
      id: crypto.randomUUID(),
      kind: 'shot-batch',
      batchId,
      title: String(title ?? '分镜批次').slice(0, 80),
      createdAt: now,
      updatedAt: now,
      status: 'queued',
      prompt: String(title ?? '分镜批次'),
      params: {},
      media: { images: [], audios: [], video: null },
      progress: { completed: 0, total: Number(total) || 0 },
      comfyPromptId: null,
      result: null,
      error: null
    };
    if (Array.isArray(shotIds) && shotIds.length) job.shotIds = shotIds.map(String);
    this.jobs.unshift(job);
    await this.persist();
    if (!deferPump) this.pump();
    return job;
  }

  /** The queue record for a batch, used when `batch.jobId` was not persisted. */
  findByBatchId(batchId) {
    return this.jobs.find((job) => job.kind === 'shot-batch' && job.batchId === batchId) ?? null;
  }

  /** Drop a finished task record and its local result file. R2 copies stay. */
  async remove(id) {
    const index = this.jobs.findIndex((job) => job.id === id);
    if (index < 0) throw Object.assign(new Error('任务不存在'), { status: 404 });
    const job = this.jobs[index];
    if (!TERMINAL.has(job.status) || this.active === job) {
      throw Object.assign(new Error('任务还在运行，请先取消'), { status: 409 });
    }
    this.jobs.splice(index, 1);
    await this.persist();
    if (job.result?.storedName) {
      const file = this.store.path('results', path.basename(job.result.storedName));
      await fsp.rm(file, { force: true }).catch((err) => {
        console.error(`[jobs] 删除本机成片失败 ${job.id}: ${err.message}`);
      });
    }
    return job;
  }

  async cancel(id) {
    const job = this.get(id);
    if (!job) throw Object.assign(new Error('任务不存在'), { status: 404 });
    if (TERMINAL.has(job.status)) return job;
    job.cancelRequested = true;
    if (job.status === 'generating' || job.status === 'downloading') {
      try {
        await this.activeComfy?.interrupt();
      } catch (err) {
        console.error('[jobs] interrupt 失败', err.message);
      }
    } else if (job.status === 'queued') {
      job.status = 'canceled';
      job.finishedAt = Date.now();
      await this.persist();
    }
    return job;
  }

  pump() {
    if (this.active) return;
    const next = this.jobs.find((job) => job.status === 'queued');
    if (!next) return;
    this.active = next;
    this.runJob(next)
      .catch(async (err) => {
        if (next.cancelRequested) {
          await this.fail(next, '已取消', 'canceled');
          return;
        }
        console.error('[jobs] 未捕获错误', err);
        await this.fail(next, err.message ?? String(err));
      })
      .finally(() => {
        this.active = null;
        this.activeComfy = null;
        setImmediate(() => this.pump());
      });
  }

  async fail(job, message, status = 'failed') {
    if (TERMINAL.has(job.status)) return;
    job.status = status;
    job.error = String(message).slice(0, 1000);
    job.finishedAt = Date.now();
    await this.persist();
  }

  async resolvedComfy({ allowCreate = true } = {}) {
    if (this.config.comfyUrlOverride) {
      return { comfy: this.comfyFactory(this.config.comfyUrlOverride), podId: this.config.podId };
    }
    if (!this.runpod) throw new Error('未配置 RunPod 控制面，也没有 COMFY_URL');
    // The id can change when the platform rents a fresh pod, so read it live.
    let podId = await (this.config.getPodId?.() ?? this.config.podId);
    if (!allowCreate) {
      // Resume must never rent a GPU on its own: only talk to a pod that is
      // already running, otherwise the old work is unrecoverable anyway.
      const pod = podId ? await this.runpod.getPod(podId).catch(() => null) : null;
      if (!pod || pod.desiredStatus !== 'RUNNING') {
        throw Object.assign(new Error('GPU 已停止'), { gpuGone: true });
      }
      return { comfy: this.comfyFactory(`https://${podId}-8188.proxy.runpod.net`), podId };
    }
    podId = await this.runpod.ensureRunning(podId, {
      // If RunPod's control API is rate-limited but ComfyUI already answers,
      // the pod is running and the clip can proceed.
      probe: (id) => this.comfyFactory(`https://${id}-8188.proxy.runpod.net`).isReady()
    });
    return { comfy: this.comfyFactory(`https://${podId}-8188.proxy.runpod.net`), podId };
  }

  async waitUntilReady(comfy, job) {
    const deadline = Date.now() + this.config.podWakeTimeoutMs;
    let announced = false;
    while (Date.now() < deadline) {
      if (job.cancelRequested) throw new Error('已取消');
      if (await comfy.isReady()) return;
      if (!announced) {
        console.log(`[jobs] 等待 ComfyUI 就绪：${comfy.baseUrl}`);
        announced = true;
      }
      await sleep(5000);
    }
    throw new Error('等待 GPU 启动超时（20 分钟），请检查 pod 日志');
  }

  async runJob(job) {
    if (job.kind === 'drama') {
      if (!this.dramaRunner) throw new Error('短剧执行器未配置');
      return this.dramaRunner.run(job, this);
    }
    if (job.kind === 'shot-batch') {
      if (!this.shotBatchRunner) throw new Error('分镜执行器未配置');
      return this.shotBatchRunner.run(job, this);
    }
    return this.runClipJob(job);
  }

  async runClipJob(job) {
    const deadline = Date.now() + this.config.jobMaxRuntimeMs + this.config.podWakeTimeoutMs;
    if (job.resume) {
      delete job.resume;
      return this.resumeClipJob(job, deadline);
    }
    await this.touch(job, { status: 'waking', startedAt: Date.now() });

    const { comfy, podId } = await this.resolvedComfy();
    this.activeComfy = comfy;
    job.podId = podId;

    if (!(await comfy.isReady())) {
      await this.waitUntilReady(comfy, job);
    }
    if (job.cancelRequested) return this.fail(job, '已取消');

    await this.touch(job, { status: 'uploading' });
    const uploaded = { images: [], audios: [], video: null };
    const prefix = job.id.slice(0, 8);

    for (const [i, entry] of job.media.images.entries()) {
      uploaded.images.push(await this.uploadEntry(comfy, entry, `h3_${prefix}_i${i}${this.entryExt(entry)}`));
    }
    for (const [i, entry] of job.media.audios.entries()) {
      uploaded.audios.push(await this.uploadEntry(comfy, entry, `h3_${prefix}_a${i}${this.entryExt(entry)}`));
    }
    if (job.media.video) {
      uploaded.video = await this.uploadEntry(comfy, job.media.video, `h3_${prefix}_v0${this.entryExt(job.media.video)}`);
    }

    if (job.cancelRequested) return this.fail(job, '已取消', 'canceled');

    const generated = await this.generateClip({
      comfy,
      jobId: job.id,
      prompt: job.prompt,
      images: uploaded.images,
      audios: uploaded.audios,
      video: uploaded.video,
      params: job.params,
      deadline,
      shouldCancel: () => job.cancelRequested,
      onStatus: (status, patch = {}) => this.touch(job, { status, ...patch })
    });
    job.params = generated.params;
    await this.finishClipJob(job, generated.output, generated.buffer);
  }

  /** Persist the bytes and mark the job done. Shared by fresh runs and resumes. */
  async finishClipJob(job, output, buffer) {
    const storedName = `${job.id}.mp4`;
    await fsp.writeFile(this.store.path('results', storedName), buffer);

    let archived = null;
    if (this.assets?.enabled) {
      try {
        archived = await this.assets.saveResult({ jobId: job.id, buffer, filename: output.filename });
      } catch (err) {
        console.error('[jobs] 成片存入 R2 失败（本地副本保留）', err.message);
      }
    }

    await this.touch(job, {
      status: 'done',
      error: null,
      finishedAt: Date.now(),
      result: {
        filename: output.filename,
        size: buffer.length,
        storedName,
        r2Key: archived?.key ?? null,
        assetId: archived?.id ?? null
      }
    });
    console.log(`[jobs] 完成 ${job.id} -> ${output.filename} (${buffer.length} bytes)`);
  }

  /**
   * Pick a clip back up after the process restarted mid-flight. Prefers the
   * prompt id we saved; falls back to matching ComfyUI's history/queue by the
   * job's filename prefix, which also covers a crash between submit and save.
   */
  async resumeClipJob(job, deadline) {
    await this.touch(job, { status: 'generating', error: null, finishedAt: null, startedAt: job.startedAt ?? Date.now() });

    let comfy;
    try {
      ({ comfy } = await this.resolvedComfy({ allowCreate: false }));
    } catch (err) {
      console.log(`[jobs] ${job.id} 无法续跑：${err.message}`);
      return this.fail(job, '服务重启后 GPU 已停止，任务未能续跑，请重新提交', 'interrupted');
    }
    this.activeComfy = comfy;

    if (!(await comfy.isReady())) {
      try {
        await this.waitUntilReady(comfy, job);
      } catch (err) {
        return this.fail(job, `服务重启后 GPU 未就绪，任务未能续跑：${err.message}`, 'interrupted');
      }
    }

    let promptId = job.comfyPromptId ?? null;
    if (!promptId) {
      const found = await this.findPromptByPrefix(comfy, job.id.slice(0, 8));
      if (found) {
        promptId = found;
        await this.touch(job, { comfyPromptId: promptId });
      }
    }

    if (!promptId) {
      // Nothing ever reached ComfyUI; run it again from the top. Uploads are
      // idempotent (overwrite=true), so this is safe.
      console.log(`[jobs] ${job.id} 没有找到 ComfyUI 记录，重新执行`);
      await this.touch(job, { status: 'queued' });
      return this.runClipJob(job);
    }

    console.log(`[jobs] 续跑 ${job.id}，ComfyUI prompt ${promptId}`);
    let output;
    try {
      output = await this.pollGeneration(comfy, promptId, deadline, () => job.cancelRequested, { detectMissing: true });
    } catch (err) {
      if (err?.missingPrompt) {
        return this.fail(job, 'ComfyUI 里已经找不到这个任务（pod 可能被重建过），进度无法恢复，请重新提交', 'interrupted');
      }
      throw err;
    }
    if (!output) {
      if (job.cancelRequested) return this.fail(job, '已取消', 'canceled');
      throw new Error('等待已提交任务超时，请到 pod 的 ComfyUI 里查看');
    }

    await this.touch(job, { status: 'downloading' });
    const res = await comfy.download(output);
    const buffer = Buffer.from(await res.arrayBuffer());
    await this.finishClipJob(job, output, buffer);
  }

  /** Find a prompt by our `H3_<jobId8>_` output prefix, in the queue first. */
  async findPromptByPrefix(comfy, prefix) {
    const marker = `H3_${prefix}_`;
    const matches = (graph) => graph?.['364']?.inputs?.filename_prefix === marker;
    try {
      const queue = await comfy.queue();
      for (const entry of [...(queue?.queue_running ?? []), ...(queue?.queue_pending ?? [])]) {
        if (matches(entry?.[2])) return entry[1];
      }
    } catch (err) {
      console.log('[jobs] 查询 ComfyUI 队列失败', err.message);
    }
    try {
      const history = await comfy.historyRecent(200);
      for (const [promptId, entry] of Object.entries(history ?? {})) {
        if (matches(entry?.prompt?.[2])) return promptId;
      }
    } catch (err) {
      console.log('[jobs] 查询 ComfyUI 历史失败', err.message);
    }
    return null;
  }

  /** True/false when ComfyUI can tell us; true (assume alive) when it cannot. */
  async promptQueued(comfy, promptId) {
    try {
      const queue = await comfy.queue();
      return [...(queue?.queue_running ?? []), ...(queue?.queue_pending ?? [])].some((entry) => entry?.[1] === promptId);
    } catch {
      return true;
    }
  }

  entryExt(entry) {
    const source = entry?.filePath ?? entry?.key ?? entry?.storedName ?? '';
    return path.extname(source).toLowerCase() || '.bin';
  }

  /** Resolve one media entry to a ComfyUI-visible filename. */
  async uploadEntry(comfy, entry, name) {
    if (entry?.filePath) {
      const result = await comfy.upload(entry.filePath, name);
      return result.name;
    }
    if (entry?.key) {
      const buffer = await this.assets.buffer(entry.key);
      const result = await comfy.uploadBlob(new Blob([buffer]), name);
      return result.name;
    }
    const result = await comfy.upload(this.store.path('uploads', entry.storedName), name);
    return result.name;
  }

  /**
   * Submit one clip and wait for its bytes. Shared by single-shot jobs and the
   * drama runner, so both paths use identical graph/polling/cancel behaviour.
   */
  async generateClip({
    comfy,
    jobId,
    prompt,
    images = [],
    audios = [],
    video = null,
    params = {},
    deadline,
    shouldCancel = () => false,
    onStatus = async () => {}
  }) {
    const built = buildPrompt(this.template, { prompt, images, audios, video, params, jobId });
    await onStatus('submitting');
    const promptId = await comfy.submit(built.prompt);
    await onStatus('generating', { comfyPromptId: promptId });

    const output = await this.pollGeneration(comfy, promptId, deadline, shouldCancel);
    if (!output) {
      if (shouldCancel()) throw Object.assign(new Error('已取消'), { canceled: true });
      throw new Error('生成超时，请检查 ComfyUI 队列');
    }

    await onStatus('downloading');
    const res = await comfy.download(output);
    const buffer = Buffer.from(await res.arrayBuffer());
    return { promptId, output, buffer, params: built.params };
  }

  async pollGeneration(comfy, promptId, deadline, shouldCancel = () => false, { detectMissing = false } = {}) {
    let missing = 0;
    while (Date.now() < deadline) {
      if (shouldCancel()) return null;

      const history = await comfy.history(promptId);
      const entry = history?.[promptId];
      if (entry) {
        missing = 0;
        const statusStr = entry.status?.status_str;
        if (statusStr === 'error') {
          const messages = (entry.status?.messages ?? [])
            .filter((m) => m[0] === 'execution_error')
            .map((m) => m[1]?.exception_message)
            .filter(Boolean);
          throw new Error(messages[0] ?? 'ComfyUI 执行失败');
        }
        const outputs = extractVideoOutputs(entry);
        if (outputs.length) return outputs[0];
        if (statusStr === 'success') {
          throw new Error('任务完成但没有找到视频输出（ComfyUI 可能忽略了输出节点，请查看 pod 的 gpu-boot.log）');
        }
      } else if (detectMissing && !(await this.promptQueued(comfy, promptId))) {
        // Two polls in a row where it is neither finished nor queued: the pod
        // lost the prompt (most likely it was recreated), so stop waiting.
        missing += 1;
        if (missing >= 2) throw Object.assign(new Error('ComfyUI 中已找不到该任务'), { missingPrompt: true });
      } else {
        missing = 0;
      }
      await sleep(this.config.comfyPollMs);
    }
    return null;
  }
}
