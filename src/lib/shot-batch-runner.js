import fsp from 'node:fs/promises';
import { BATCH_TERMINAL, SHOT_ACTIVE } from './shot-batches.js';

const nowMs = () => Date.now();
const TERMINAL_JOB = new Set(['done', 'failed', 'canceled', 'interrupted']);

/**
 * Runs one multi-shot batch on the shared H3 queue: wake the pod once, then
 * upload each shot's staged refs and generate its clip sequentially. A failed
 * shot never stops the rest; cancel and deadlines are checked between shots.
 */
export class ShotBatchRunner {
  constructor({ studio, ffmpeg = null, config = {}, now = nowMs }) {
    this.studio = studio;
    this.ffmpeg = ffmpeg;
    this.config = config;
    this.now = now;
  }

  /**
   * A retry resets the batch and creates a fresh queue job. The old job can
   * still be unwinding when that happens, so every mutation checks ownership:
   * only the batch's current `jobId` may write to it.
   */
  stale(batch, job) {
    return Boolean(batch && job) && batch.jobId !== job.id;
  }

  halted(batch, job) {
    return Boolean(job?.cancelRequested) || batch?.status === 'canceled' || this.stale(batch, job);
  }

  async run(job, jobManager) {
    let batch = null;
    try {
      batch = this.studio.get(job.batchId);
      if (!batch) throw new Error('分镜批次记录不存在');

      if (this.stale(batch, job)) {
        await jobManager.fail(job, '批次已由新的重试任务接管', 'canceled');
        return;
      }

      if (BATCH_TERMINAL.has(batch.status)) {
        await this.settleExisting(batch, job, jobManager);
        return;
      }
      if (batch.shots.every((shot) => shot.status === 'done')) {
        await this.finishBatch(batch, job, jobManager);
        return;
      }
      if (job.cancelRequested) {
        await this.cancelBatch(batch, job, jobManager);
        return;
      }

      let comfy = null;
      try {
        await jobManager.touch(job, {
          status: 'waking',
          startedAt: job.startedAt ?? this.now(),
          error: null
        });
        const resolved = await jobManager.resolvedComfy();
        comfy = resolved.comfy;
        jobManager.activeComfy = comfy;
        job.podId = resolved.podId;
        if (!(await comfy.isReady())) await jobManager.waitUntilReady(comfy, job);
      } catch (err) {
        if (this.halted(batch, job)) {
          await this.cancelBatch(batch, job, jobManager);
          return;
        }
        await this.failBatch(batch, job, jobManager, `唤醒 GPU 失败：${err.message}`);
        return;
      }

      if (this.halted(batch, job)) {
        await this.cancelBatch(batch, job, jobManager);
        return;
      }

      if (batch.status !== 'running') {
        batch.status = 'running';
        batch.startedAt = batch.startedAt ?? this.now();
        batch.error = null;
      }
      await this.studio.touch(batch);
      await jobManager.touch(job, {
        status: 'generating',
        progress: this.studio.progress(batch)
      });

      const batchDeadline = this.now() + Math.max(60_000, Number(this.config.maxRuntimeMs) || 4 * 60 * 60 * 1000);
      const wanted = Array.isArray(job.shotIds) && job.shotIds.length
        ? new Set(job.shotIds.map(String))
        : null;
      const targets = batch.shots.filter((shot) => (
        shot.status !== 'done' && (!wanted || wanted.has(shot.id))
      ));

      let consecutiveFailures = 0;
      const failureLimit = Math.max(1, Number(this.config.maxConsecutiveFailures) || 3);

      for (const shot of targets) {
        if (this.halted(batch, job)) {
          await this.cancelBatch(batch, job, jobManager);
          return;
        }
        if (this.now() > batchDeadline) {
          for (const rest of targets) {
            if (rest.status === 'done') continue;
            if (SHOT_ACTIVE.has(rest.status) || rest.status === 'pending' || rest.status === 'interrupted') {
              rest.status = 'failed';
              rest.error = '批次超时';
              rest.finishedAt = this.now();
            }
          }
          await this.studio.touch(batch);
          await this.finishBatch(batch, job, jobManager);
          return;
        }

        const ok = await this.runShot({ job, jobManager, comfy, batch, shot, batchDeadline });
        if (this.halted(batch, job)) {
          await this.cancelBatch(batch, job, jobManager);
          return;
        }
        if (ok) {
          consecutiveFailures = 0;
        } else {
          consecutiveFailures += 1;
          if (consecutiveFailures >= failureLimit) {
            for (const rest of targets) {
              if (rest.status === 'done' || rest.status === 'failed') continue;
              rest.status = 'canceled';
              rest.error = '批次因连续失败提前停止';
              rest.finishedAt = this.now();
            }
            await this.studio.touch(batch);
            break;
          }
        }
        await jobManager.touch(job, { progress: this.studio.progress(batch) });
      }

      await this.finishBatch(batch, job, jobManager);
    } catch (err) {
      console.error(`[shot-batch] 批次 ${job.batchId} 异常：${err.message}`);
      if (batch) {
        await this.failBatch(batch, job, jobManager, err.message ?? String(err)).catch(() => {});
      } else {
        await jobManager.fail(job, err.message ?? String(err)).catch(() => {});
      }
    }
  }

  async runShot({ job, jobManager, comfy, batch, shot, batchDeadline }) {
    shot.status = 'uploading';
    shot.error = null;
    shot.result = null;
    shot.comfyPromptId = null;
    shot.attempts = (shot.attempts ?? 0) + 1;
    shot.startedAt = this.now();
    shot.finishedAt = null;
    shot.fileMissing = false;
    await this.studio.touch(batch);

    try {
      const images = [];
      for (const [index, ref] of shot.refs.entries()) {
        const filePath = this.studio.refPath(batch.id, shot.id, ref.storedName);
        if (!filePath) throw new Error(`参考图路径不合法：${ref.name || ref.storedName}`);
        try {
          await fsp.access(filePath);
        } catch {
          throw new Error(`参考图文件丢失：${ref.name || ref.storedName}`);
        }
        const name = `sb_${batch.id.slice(0, 8)}_${shot.id.slice(0, 8)}_i${index}${ref.ext}`;
        images.push(await jobManager.uploadEntry(comfy, { filePath }, name));
      }

      if (this.halted(batch, job)) {
        await this.cancelBatch(batch, job, jobManager);
        return false;
      }

      const generated = await jobManager.generateClip({
        comfy,
        jobId: shot.id,
        prompt: shot.prompt,
        images,
        audios: [],
        video: null,
        params: { ...batch.params, duration: shot.duration, seed: shot.seed },
        deadline: Math.min(
          batchDeadline,
          this.now() + Math.max(60_000, Number(this.config.shotMaxRuntimeMs) || 20 * 60 * 1000)
        ),
        shouldCancel: () => this.halted(batch, job),
        onStatus: async (status, patch = {}) => {
          shot.status = status;
          if (patch.comfyPromptId) shot.comfyPromptId = patch.comfyPromptId;
          await this.studio.touch(batch);
        }
      });

      // The GPU may have finished just as the user hit cancel: drop the bytes.
      if (this.halted(batch, job)) {
        await this.cancelBatch(batch, job, jobManager);
        return false;
      }

      await this.studio.writeClip(batch, shot, generated.buffer);
      const result = {
        storedName: `${shot.id}.mp4`,
        filename: generated.output?.filename ?? '',
        size: generated.buffer.length,
        duration: shot.duration,
        width: 0,
        height: 0,
        hasAudio: false
      };
      const probe = await this.probe(this.studio.clipPath(batch.id, shot.id));
      if (probe) {
        result.duration = probe.duration || result.duration;
        result.width = probe.width;
        result.height = probe.height;
        result.hasAudio = probe.hasAudio;
      }

      shot.result = result;
      shot.status = 'done';
      shot.error = null;
      shot.finishedAt = this.now();
      await this.studio.touch(batch);
      return true;
    } catch (err) {
      if (err?.canceled || this.halted(batch, job)) {
        await this.cancelBatch(batch, job, jobManager);
        return false;
      }
      shot.status = 'failed';
      shot.error = String(err.message ?? err).slice(0, 500) || '生成失败';
      shot.finishedAt = this.now();
      await this.studio.touch(batch);
      return false;
    }
  }

  async probe(file) {
    if (!this.ffmpeg || !file) return null;
    try {
      return await this.ffmpeg.probe(file);
    } catch (err) {
      console.error(`[shot-batch] 探测成片失败：${err.message}`);
      return null;
    }
  }

  /** Batch was already finished before this job ran (e.g. a stale queue slot). */
  async settleExisting(batch, job, jobManager) {
    if (TERMINAL_JOB.has(job.status)) return;
    if (batch.status === 'done') {
      await jobManager.touch(job, {
        status: 'done',
        error: null,
        progress: this.studio.progress(batch),
        finishedAt: batch.finishedAt ?? this.now()
      });
      return;
    }
    await jobManager.fail(
      job,
      batch.error ?? '分镜批次已结束',
      batch.status === 'canceled' ? 'canceled' : 'failed'
    );
  }

  async cancelBatch(batch, job, jobManager) {
    if (this.stale(batch, job)) {
      if (job && jobManager && !TERMINAL_JOB.has(job.status)) {
        await jobManager.fail(job, '批次已由新的重试任务接管', 'canceled');
      }
      return;
    }
    if (batch.status !== 'canceled') {
      const stamp = this.now();
      batch.status = 'canceled';
      batch.error = null;
      batch.finishedAt = stamp;
      for (const shot of batch.shots) {
        if (shot.status === 'done') continue;
        shot.status = 'canceled';
        shot.finishedAt = shot.finishedAt ?? stamp;
      }
      await this.studio.touch(batch);
    }
    if (job && jobManager && !TERMINAL_JOB.has(job.status)) {
      await jobManager.fail(job, '已取消', 'canceled');
    }
  }

  async failBatch(batch, job, jobManager, message) {
    if (this.stale(batch, job)) {
      await jobManager.fail(job, '批次已由新的重试任务接管', 'canceled');
      return;
    }
    const stamp = this.now();
    batch.status = 'failed';
    batch.error = String(message ?? '生成失败').slice(0, 500);
    batch.finishedAt = stamp;
    for (const shot of batch.shots) {
      if (shot.status === 'done') continue;
      if (SHOT_ACTIVE.has(shot.status)) {
        shot.status = 'failed';
        shot.error = batch.error;
        shot.finishedAt = stamp;
      }
      // Pending/interrupted shots stay retryable.
    }
    await this.studio.touch(batch);
    await jobManager.fail(job, batch.error);
  }

  async finishBatch(batch, job, jobManager) {
    if (this.stale(batch, job)) {
      await jobManager.fail(job, '批次已由新的重试任务接管', 'canceled');
      return;
    }
    const total = batch.shots.length;
    const done = batch.shots.filter((shot) => shot.status === 'done').length;
    const status = done === total ? 'done' : done > 0 ? 'partial' : 'failed';
    const stamp = this.now();
    batch.status = status;
    batch.error = status === 'done' ? null : `${done}/${total} 镜完成`;
    batch.finishedAt = stamp;
    await this.studio.touch(batch);

    if (status === 'done') {
      await jobManager.touch(job, {
        status: 'done',
        error: null,
        progress: this.studio.progress(batch),
        finishedAt: stamp
      });
    } else {
      await jobManager.fail(job, batch.error);
    }
  }
}
