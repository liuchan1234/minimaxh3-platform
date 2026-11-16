import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { buildEditPrompt, buildImagePrompt, extractImageOutputs } from './image-workflow.js';
import { RunPod } from './runpod.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Asset image generation against its own ComfyUI pod.
 *
 * Image generation and video generation are deliberately separated: the H3 pod
 * rents a 4090 for a 6–7 minute clip, while one Qwen image takes seconds. A
 * second pod keeps the small, frequent job off the expensive one, and either
 * pod can be stopped without stopping the other.
 */
export class ImageGen {
  constructor({ runpod, comfyFactory, template, editTemplate = null, config, store }) {
    this.runpod = runpod;
    this.comfyFactory = comfyFactory;
    this.template = template;
    // Qwen-Image-Edit graph used when a reference image is available. Optional:
    // deployments without it keep text-to-image only.
    this.editTemplate = editTemplate;
    this.config = config;
    this.store = store;
    // Idle bookkeeping for the auto-stop watcher. Not persisted: the pod's own
    // startedAt in the state file is the baseline after a restart.
    this.lastUsedAt = 0;
    this.idleTimer = null;
    this.stopping = false;
  }

  /** Mark the image pod as in use, resetting the idle clock. */
  touch() {
    this.lastUsedAt = Date.now();
  }

  get enabled() {
    return Boolean(this.template && (this.runpod || this.config.comfyUrlOverride));
  }

  /** Reference-image generation needs the edit graph and a working ComfyUI. */
  get editEnabled() {
    return Boolean(this.editTemplate && (this.runpod || this.config.comfyUrlOverride));
  }

  async currentPodId() {
    const saved = await this.store.readJson(this.config.stateFile ?? 'image-pod.json', {});
    return saved.podId || this.config.podId || '';
  }

  /** Comfy client for the image pod, renting/waking it when allowed. */
  async resolvedComfy() {
    if (this.config.comfyUrlOverride) {
      return { comfy: this.comfyFactory(this.config.comfyUrlOverride), podId: null, external: true };
    }
    if (!this.runpod) throw new Error('未配置生图 GPU（需要 IMAGE_POD_ID 或 IMAGE_COMFY_URL）');
    const podId = await this.runpod.ensureRunning(await this.currentPodId(), {
      // A rate-limited control API must not fail a job when ComfyUI is already up.
      probe: (id) => this.comfyFactory(RunPod.urlFor(id)).isReady()
    });
    return { comfy: this.comfyFactory(RunPod.urlFor(podId)), podId };
  }

  async waitReady(comfy, { shouldCancel = () => false } = {}) {
    const deadline = Date.now() + this.config.wakeTimeoutMs;
    let announced = false;
    while (Date.now() < deadline) {
      if (shouldCancel()) throw Object.assign(new Error('已取消'), { canceled: true });
      if (await comfy.isReady()) return;
      if (!announced) {
        console.log(`[image] 等待生图 ComfyUI 就绪：${comfy.baseUrl}`);
        announced = true;
      }
      await sleep(4000);
    }
    throw new Error('等待生图 GPU 启动超时，请检查生图 pod 日志');
  }

  /**
   * Generate one image and hand back a temp file path. The caller owns the file
   * (CharacterLibrary.addImageFromPath renames it into place).
   */
  async generate({
    prompt,
    negative = '',
    width,
    height,
    seed,
    steps,
    cfg,
    prefix = 'qwen/asset',
    references = [],
    shouldCancel = () => false
  } = {}) {
    this.touch();
    try {
      const refs = (Array.isArray(references) ? references : [])
        .filter((ref) => ref?.filePath)
        .slice(0, 3);
      if (refs.length && !this.editTemplate) {
        throw new Error('参考图生图未配置：缺少 IMAGE_EDIT_WORKFLOW_PATH 或编辑工作流读取失败');
      }

      const { comfy, podId } = await this.resolvedComfy();
      await this.waitReady(comfy, { shouldCancel });

      // ComfyUI's LoadImage reads from its input directory, so every reference
      // has to be uploaded before the graph is submitted.
      const uploaded = [];
      for (const [index, ref] of refs.entries()) {
        const name = ref.filename || `reference-${index + 1}.png`;
        const result = await comfy.upload(ref.filePath, name);
        uploaded.push(result.name);
      }

      // Callers may override per job; otherwise the deployment's sampling
      // knobs apply. Without this fallback a caller that only sends a prompt
      // would silently inherit the template's 4 steps / cfg 1, where ComfyUI
      // skips the unconditional branch and the negative prompt does nothing.
      // Edit jobs have their own knobs because their Lightning LoRA may be
      // enabled independently of the text-to-image one.
      const isEdit = refs.length > 0;
      const common = {
        prompt,
        negative,
        width,
        height,
        seed,
        steps: steps ?? (isEdit ? this.config.editSteps : undefined) ?? this.config.steps,
        cfg: cfg ?? (isEdit ? this.config.editCfg : undefined) ?? this.config.cfg,
        prefix,
        clipName: this.config.clipName || undefined,
        vaeName: this.config.vaeName || undefined
      };
      const built = uploaded.length
        ? buildEditPrompt(this.editTemplate, {
          ...common,
          referenceNames: uploaded,
          unetName: this.config.editUnetName || undefined,
          loraName: this.config.editLoraName === undefined
            ? undefined
            : this.config.editLoraName,
          loraStrength: this.config.editLoraStrength ?? this.config.loraStrength
        })
        : buildImagePrompt(this.template, {
          ...common,
          unetName: this.config.unetName || undefined,
          loraName: this.config.loraName === undefined ? undefined : this.config.loraName,
          loraStrength: this.config.loraStrength
        });

      const promptId = await comfy.submit(built.prompt, 'h3-platform-image');
      const deadline = Date.now() + this.config.runtimeMs;
      let output = null;
      while (Date.now() < deadline) {
        if (shouldCancel()) throw Object.assign(new Error('已取消'), { canceled: true });
        const history = await comfy.history(promptId);
        const entry = history?.[promptId];
        if (entry) {
          if (entry.status?.status_str === 'error') {
            const messages = (entry.status?.messages ?? [])
              .filter((message) => message[0] === 'execution_error')
              .map((message) => message[1]?.exception_message)
              .filter(Boolean);
            throw new Error(messages[0] ?? 'ComfyUI 生图失败');
          }
          const images = extractImageOutputs(entry);
          if (images.length) {
            output = images[0];
            break;
          }
          if (entry.status?.status_str === 'success') throw new Error('生图完成但没有图片输出');
        }
        await sleep(this.config.pollMs);
      }
      if (!output) throw new Error('生图超时，请检查生图 pod 队列');

      const res = await comfy.download(output);
      const buffer = Buffer.from(await res.arrayBuffer());
      const temp = this.store.path('characters', '.tmp', `${crypto.randomUUID()}.png`);
      await fsp.mkdir(path.dirname(temp), { recursive: true });
      await fsp.writeFile(temp, buffer);

      return { file: temp, bytes: buffer.length, params: built.params, promptId, podId };
    } finally {
      // Start the idle clock when the GPU is free again, not when it got busy.
      this.touch();
    }
  }

  /**
   * Stop the managed image pod after `idleStopMs` without work. Image pods bill
   * by the minute and asset batches arrive in bursts, so an idle one is pure
   * burn. Never touches an external ComfyUI and never stops mid-queue.
   */
  async stopIfIdle({ isBusy = () => false } = {}) {
    const idleMs = Number(this.config.idleStopMs ?? 0);
    if (!(idleMs > 0) || !this.runpod || this.config.comfyUrlOverride || this.stopping) return null;
    if (isBusy()) return null;

    const podId = await this.currentPodId();
    if (!podId) return null;

    const state = await this.store.readJson(this.config.stateFile ?? 'image-pod.json', {});
    const startedAt = state.podId === podId ? Number(state.startedAt) || 0 : 0;
    const since = Math.max(Number(this.lastUsedAt) || 0, startedAt);
    if (!since || Date.now() - since < idleMs) return null;

    const current = await this.status();
    if (!['running', 'starting'].includes(current.status)) return null;
    // Re-check: an image task may have been queued while status() was in flight.
    if (isBusy()) return null;

    this.stopping = true;
    try {
      await this.runpod.terminate(podId);
      await this.store.writeJson(this.config.stateFile ?? 'image-pod.json', {
        podId: '',
        stoppedAt: Date.now(),
        autoStoppedAt: Date.now(),
        updatedAt: Date.now()
      });
      this.lastUsedAt = 0;
      console.log(
        `[image] 生图 GPU 空闲 ${Math.round((Date.now() - since) / 60000)} 分钟，已自动停机释放 ${podId}`
      );
      return podId;
    } catch (err) {
      console.error(`[image] 自动停机失败：${err.message}`);
      return null;
    } finally {
      this.stopping = false;
    }
  }

  /** Poll stopIfIdle once a minute. No-op when IMAGE_IDLE_STOP_MINUTES is 0. */
  startIdleWatcher({ isBusy = () => false, intervalMs = 60_000 } = {}) {
    if (!(Number(this.config.idleStopMs ?? 0) > 0)) return null;
    if (this.idleTimer) return this.idleTimer;
    const every = Math.max(15_000, Number(intervalMs) || 60_000);
    this.idleTimer = setInterval(() => {
      this.stopIfIdle({ isBusy }).catch((err) => console.error(`[image] 空闲检查失败：${err.message}`));
    }, every);
    if (typeof this.idleTimer.unref === 'function') this.idleTimer.unref();
    return this.idleTimer;
  }

  async status() {
    if (this.config.comfyUrlOverride) {
      let ready = false;
      try {
        ready = await this.comfyFactory(this.config.comfyUrlOverride).isReady();
      } catch {}
      return { mode: 'external', status: ready ? 'running' : 'unreachable', podId: null, url: this.config.comfyUrlOverride };
    }
    if (!this.runpod) return { mode: 'none', status: 'unconfigured', podId: null, url: null };

    const podId = await this.currentPodId();
    if (!podId) return { mode: 'managed', status: 'absent', podId: null, url: null };

    const saved = await this.store.readJson(this.config.stateFile ?? 'image-pod.json', {});
    const startedAt = saved.podId === podId ? saved.startedAt ?? null : null;
    let pod;
    let status = 'stopped';
    let warning = '';
    try {
      // The GPU popover polls this every 5s. RunPod rate-limits the control
      // API by the minute and the hour, so one status read is reused for a
      // minute; the live ComfyUI probe below still decides running vs starting.
      pod = await this.runpod.getPod(podId, { ttlMs: 60_000 });
    } catch (err) {
      if (err.status !== 429) throw err;
      // ComfyUI answers through the pod proxy, not the rate-limited REST API,
      // so a 429 says nothing about whether the pod is running.
      status = (await this.reachable(podId)) ? 'running' : 'limited';
      warning = err.message;
    }
    if (pod === null) return { mode: 'managed', status: 'deleted', podId, url: null };
    if (pod && pod.desiredStatus === 'RUNNING') {
      status = (await this.reachable(podId)) ? 'running' : 'starting';
    }
    const runningHours = status === 'running' && startedAt ? (Date.now() - startedAt) / 3_600_000 : 0;
    return {
      mode: 'managed',
      status,
      podId,
      url: RunPod.urlFor(podId),
      startedAt,
      runningHours: Number(runningHours.toFixed(2)),
      estimatedUsd: Number((runningHours * this.config.hourlyUsd).toFixed(2)),
      hourlyUsd: this.config.hourlyUsd,
      warning,
      idleStopMinutes: Number(this.config.idleStopMs ?? 0) > 0
        ? Math.round(Number(this.config.idleStopMs) / 60_000)
        : 0
    };
  }

  async reachable(podId, timeoutMs = 3000) {
    try {
      const res = await fetch(`${RunPod.urlFor(podId)}/system_stats`, { signal: AbortSignal.timeout(timeoutMs) });
      return res.ok;
    } catch {
      return false;
    }
  }
}
