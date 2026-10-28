import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { buildPrompt, extractVideoOutputs, LIMITS } from './workflow.js';

const TERMINAL = new Set(['done', 'failed', 'canceled', 'interrupted']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class JobManager {
  constructor({ store, runpod, comfyFactory, template, config, assets = null, dramaRunner = null }) {
    this.store = store;
    this.runpod = runpod;
    this.comfyFactory = comfyFactory;
    this.template = template;
    this.config = config;
    this.assets = assets;
    this.dramaRunner = dramaRunner;
    this.jobs = [];
    this.active = null;
    this.persistChain = Promise.resolve();
  }

  async init() {
    const data = await this.store.readJson('jobs.json', { jobs: [] });
    this.jobs = Array.isArray(data.jobs) ? data.jobs : [];
    let changed = false;
    for (const job of this.jobs) {
      if (!TERMINAL.has(job.status)) {
        job.status = 'interrupted';
        job.error = '服务重启，任务已中断';
        job.finishedAt = Date.now();
        changed = true;
      }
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

  /** One queue slot for a whole episode. Prompt/media limits do not apply. */
  async createDrama({ projectId, title, total, mode = 'full' }) {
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
    this.jobs.unshift(job);
    await this.persist();
    this.pump();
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

  async resolvedComfy() {
    if (this.config.comfyUrlOverride) {
      return { comfy: this.comfyFactory(this.config.comfyUrlOverride), podId: this.config.podId };
    }
    if (!this.runpod) throw new Error('未配置 RunPod 控制面，也没有 COMFY_URL');
    // The id can change when the platform rents a fresh pod, so read it live.
    let podId = await (this.config.getPodId?.() ?? this.config.podId);
    podId = await this.runpod.ensureRunning(podId);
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
    return this.runClipJob(job);
  }

  async runClipJob(job) {
    const deadline = Date.now() + this.config.jobMaxRuntimeMs + this.config.podWakeTimeoutMs;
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
    const { output, buffer } = generated;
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

  async pollGeneration(comfy, promptId, deadline, shouldCancel = () => false) {
    while (Date.now() < deadline) {
      if (shouldCancel()) return null;

      const history = await comfy.history(promptId);
      const entry = history?.[promptId];
      if (entry) {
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
          throw new Error('任务完成但没有找到视频输出');
        }
      }
      await sleep(this.config.comfyPollMs);
    }
    return null;
  }
}
