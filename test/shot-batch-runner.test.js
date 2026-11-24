import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ShotBatchRunner } from '../src/lib/shot-batch-runner.js';
import { ShotBatchStudio } from '../src/lib/shot-batches.js';
import { Store } from '../src/lib/store.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 3]);

function fakeJobManager({ generateClip = null, resolveFails = false } = {}) {
  const calls = { touch: [], fail: [], uploads: [], clips: [], wake: 0, ready: 0 };
  const manager = {
    calls,
    activeComfy: null,
    async touch(job, patch = {}) {
      Object.assign(job, patch, { updatedAt: Date.now() });
      calls.touch.push(patch);
      return job;
    },
    async fail(job, message, status = 'failed') {
      calls.fail.push({ message, status });
      job.status = status;
      job.error = message;
      job.finishedAt = Date.now();
    },
    async resolvedComfy() {
      calls.wake += 1;
      if (resolveFails) throw new Error('GPU 启动失败');
      return { comfy: { isReady: async () => true, baseUrl: 'http://fake' }, podId: 'pod-1' };
    },
    async waitUntilReady() {
      calls.ready += 1;
    },
    async uploadEntry(comfy, entry, name) {
      calls.uploads.push({ entry, name });
      return { name };
    },
    generateClip: async (params) => {
      calls.clips.push(params);
      if (generateClip) return generateClip(params);
      return { buffer: Buffer.from('mp4-bytes'), output: { filename: 'clip.mp4' } };
    }
  };
  return manager;
}

async function setup({ shotCount = 3, config = {}, generateClip = null, resolveFails = false } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-sbr-'));
  const store = new Store(dir);
  await store.init();
  const studio = new ShotBatchStudio({ store, config: { maxShots: 12 } });
  await studio.init();

  const batch = {
    id: crypto.randomUUID(),
    title: '测试批次',
    status: 'queued',
    error: null,
    createdAt: 1,
    updatedAt: 1,
    startedAt: null,
    finishedAt: null,
    jobId: 'job-1',
    params: { aspect_ratio: '9:16', megapixels: 0.6, steps: 8, sampler: 'euler', scheduler: 'simple', lora1: 0.8, lora2: 0.35, tau: 1.3 },
    shots: []
  };
  for (let index = 0; index < shotCount; index += 1) {
    const shot = {
      id: crypto.randomUUID(),
      index: index + 1,
      prompt: `第 ${index + 1} 镜提示词`,
      duration: 4 + index,
      seed: 100 + index,
      refs: [{
        id: crypto.randomUUID(),
        source: 'upload',
        uploadId: `up-${index + 1}`,
        assetId: null,
        key: null,
        name: 'ref.png',
        size: PNG.length,
        ext: '.png',
        storedName: '1.png'
      }],
      status: 'pending',
      error: null,
      attempts: 0,
      comfyPromptId: null,
      result: null,
      fileMissing: false,
      startedAt: null,
      finishedAt: null
    };
    const refFile = studio.refPath(batch.id, shot.id, '1.png');
    await fsp.mkdir(path.dirname(refFile), { recursive: true });
    await fsp.writeFile(refFile, PNG);
    batch.shots.push(shot);
  }
  studio.batches.set(batch.id, batch);

  const runner = new ShotBatchRunner({ studio, config });
  return {
    dir,
    store,
    studio,
    batch,
    runner,
    jobManager: fakeJobManager({ generateClip, resolveFails }),
    cleanup: () => fsp.rm(dir, { recursive: true, force: true })
  };
}

const jobFor = (batch) => ({
  id: 'job-1',
  kind: 'shot-batch',
  batchId: batch.id,
  status: 'queued',
  cancelRequested: false
});

test('3 镜顺序生成：只唤醒一次，逐镜参数、参考图和落片正确', async () => {
  const ctx = await setup();
  try {
    const job = jobFor(ctx.batch);
    await ctx.runner.run(job, ctx.jobManager);

    assert.equal(ctx.jobManager.calls.wake, 1);
    assert.equal(ctx.jobManager.calls.clips.length, 3);
    const clips = ctx.jobManager.calls.clips;
    assert.deepEqual(clips.map((call) => call.params.duration), [4, 5, 6]);
    assert.deepEqual(clips.map((call) => call.params.seed), [100, 101, 102]);
    assert.equal(clips[0].params.steps, 8);
    assert.equal(clips[0].prompt, '第 1 镜提示词');
    assert.equal(clips[0].jobId, ctx.batch.shots[0].id);
    assert.equal(clips[0].images.length, 1);
    assert.match(clips[0].images[0].name, /^sb_[0-9a-f]{8}_[0-9a-f]{8}_i0\.png$/);
    assert.equal(ctx.jobManager.calls.uploads.length, 3);

    assert.deepEqual(ctx.batch.shots.map((shot) => shot.status), ['done', 'done', 'done']);
    assert.equal(ctx.batch.status, 'done');
    assert.equal(job.status, 'done');
    for (const shot of ctx.batch.shots) {
      await fsp.access(ctx.studio.clipPath(ctx.batch.id, shot.id));
      assert.equal(shot.result.size, Buffer.from('mp4-bytes').length);
    }
    assert.deepEqual(job.progress, { completed: 3, total: 3 });
  } finally {
    await ctx.cleanup();
  }
});

test('单镜失败不影响后续镜头，批次为部分完成', async () => {
  let count = 0;
  const ctx = await setup({
    generateClip: async () => {
      count += 1;
      if (count === 2) throw new Error('显存不足');
      return { buffer: Buffer.from('mp4-bytes'), output: { filename: 'clip.mp4' } };
    }
  });
  try {
    const job = jobFor(ctx.batch);
    await ctx.runner.run(job, ctx.jobManager);

    assert.deepEqual(ctx.batch.shots.map((shot) => shot.status), ['done', 'failed', 'done']);
    assert.equal(ctx.batch.shots[1].error, '显存不足');
    assert.equal(ctx.batch.status, 'partial');
    assert.equal(ctx.batch.error, '2/3 镜完成');
    assert.equal(job.status, 'failed');
    assert.equal(job.progress.completed, 2);
  } finally {
    await ctx.cleanup();
  }
});

test('镜内取消会打断循环、丢弃成片并标记取消', async () => {
  const ctx = await setup();
  try {
    const job = jobFor(ctx.batch);
    ctx.jobManager.generateClip = async () => {
      job.cancelRequested = true;
      return { buffer: Buffer.from('mp4-bytes'), output: { filename: 'clip.mp4' } };
    };
    await ctx.runner.run(job, ctx.jobManager);

    assert.equal(ctx.batch.status, 'canceled');
    assert.deepEqual(ctx.batch.shots.map((shot) => shot.status), ['canceled', 'canceled', 'canceled']);
    assert.equal(job.status, 'canceled');
    await assert.rejects(
      fsp.access(ctx.studio.clipPath(ctx.batch.id, ctx.batch.shots[0].id)),
      (err) => err.code === 'ENOENT'
    );
  } finally {
    await ctx.cleanup();
  }
});

test('唤醒 GPU 失败时批次失败，镜头保持可重试', async () => {
  const ctx = await setup({ resolveFails: true });
  try {
    const job = jobFor(ctx.batch);
    await ctx.runner.run(job, ctx.jobManager);

    assert.equal(ctx.batch.status, 'failed');
    assert.match(ctx.batch.error, /唤醒 GPU 失败/);
    assert.deepEqual(ctx.batch.shots.map((shot) => shot.status), ['pending', 'pending', 'pending']);
    assert.equal(job.status, 'failed');
  } finally {
    await ctx.cleanup();
  }
});

test('批次超时会跳过剩余镜头并收尾', async () => {
  let clock = 1_000_000;
  const now = () => clock;
  const ctx = await setup({
    config: { maxRuntimeMs: 60_000 },
    generateClip: async () => {
      clock += 120_000;
      return { buffer: Buffer.from('mp4-bytes'), output: { filename: 'clip.mp4' } };
    }
  });
  try {
    const runner = new ShotBatchRunner({ studio: ctx.studio, config: { maxRuntimeMs: 60_000 }, now });
    const job = jobFor(ctx.batch);
    await runner.run(job, ctx.jobManager);

    assert.deepEqual(ctx.batch.shots.map((shot) => shot.status), ['done', 'failed', 'failed']);
    assert.equal(ctx.batch.shots[1].error, '批次超时');
    assert.equal(ctx.batch.status, 'partial');
    assert.equal(ctx.jobManager.calls.clips.length, 1);
  } finally {
    await ctx.cleanup();
  }
});

test('连续失败达到阈值后熔断，剩余镜头标记取消', async () => {
  const ctx = await setup({
    shotCount: 4,
    config: { maxConsecutiveFailures: 2 },
    generateClip: async () => {
      throw new Error('ComfyUI 500');
    }
  });
  try {
    const job = jobFor(ctx.batch);
    await ctx.runner.run(job, ctx.jobManager);

    assert.equal(ctx.jobManager.calls.clips.length, 2);
    assert.deepEqual(
      ctx.batch.shots.map((shot) => shot.status),
      ['failed', 'failed', 'canceled', 'canceled']
    );
    assert.equal(ctx.batch.shots[2].error, '批次因连续失败提前停止');
    assert.equal(ctx.batch.status, 'failed');
  } finally {
    await ctx.cleanup();
  }
});

test('全部镜头已完成时不唤醒 GPU', async () => {
  const ctx = await setup();
  try {
    for (const shot of ctx.batch.shots) {
      shot.status = 'done';
      shot.result = { storedName: `${shot.id}.mp4`, size: 10 };
    }
    const job = jobFor(ctx.batch);
    await ctx.runner.run(job, ctx.jobManager);

    assert.equal(ctx.jobManager.calls.wake, 0);
    assert.equal(ctx.batch.status, 'done');
    assert.equal(job.status, 'done');
  } finally {
    await ctx.cleanup();
  }
});

test('批次已取消时只映射 job 状态，不唤醒 GPU', async () => {
  const ctx = await setup();
  try {
    ctx.batch.status = 'canceled';
    ctx.batch.error = null;
    const job = jobFor(ctx.batch);
    await ctx.runner.run(job, ctx.jobManager);

    assert.equal(ctx.jobManager.calls.wake, 0);
    assert.equal(job.status, 'canceled');
  } finally {
    await ctx.cleanup();
  }
});

test('重试接管后，旧的队列槽位不再改写批次', async () => {
  const ctx = await setup();
  try {
    // The cancelled batch was retried: a new job now owns it, but the old
    // runner is still unwinding and must not cancel the fresh state.
    ctx.batch.jobId = 'job-2';
    ctx.batch.status = 'canceled';
    for (const shot of ctx.batch.shots) shot.status = 'canceled';
    const staleJob = jobFor(ctx.batch);
    await ctx.runner.run(staleJob, ctx.jobManager);

    assert.equal(ctx.jobManager.calls.wake, 0);
    assert.equal(staleJob.status, 'canceled');
    assert.equal(ctx.jobManager.calls.fail[0]?.message, '批次已由新的重试任务接管');
    assert.equal(ctx.batch.jobId, 'job-2');
    assert.equal(ctx.batch.status, 'canceled');
    assert.deepEqual(ctx.batch.shots.map((shot) => shot.status), ['canceled', 'canceled', 'canceled']);
  } finally {
    await ctx.cleanup();
  }
});

test('旧执行器收尾时发现批次已被重试重置，不会覆盖新状态', async () => {
  const ctx = await setup();
  try {
    // Simulate the race: the old runner has already stopped, the batch was
    // reset by retry and now belongs to a new job; cancelling again is a no-op
    // for the batch but still settles the stale job.
    ctx.batch.jobId = 'job-2';
    ctx.batch.status = 'queued';
    const staleJob = jobFor(ctx.batch);
    staleJob.cancelRequested = true;
    await ctx.runner.cancelBatch(ctx.batch, staleJob, ctx.jobManager);

    assert.equal(staleJob.status, 'canceled');
    assert.equal(ctx.batch.status, 'queued');
    assert.equal(ctx.batch.jobId, 'job-2');
  } finally {
    await ctx.cleanup();
  }
});
