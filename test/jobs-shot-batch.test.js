import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { JobManager } from '../src/lib/jobs.js';
import { Store } from '../src/lib/store.js';

const config = {
  maxQueue: 5,
  maxTotalUploadBytes: 150 * 1024 ** 2,
  jobMaxRuntimeMs: 5_000,
  podWakeTimeoutMs: 5_000,
  comfyPollMs: 5,
  podId: 'pod-1',
  comfyUrlOverride: 'http://fake'
};

function makeJob(patch = {}) {
  return {
    id: crypto.randomUUID(),
    kind: 'shot-batch',
    batchId: crypto.randomUUID(),
    title: '批次',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    status: 'queued',
    prompt: '批次',
    params: {},
    media: { images: [], audios: [], video: null },
    progress: { completed: 0, total: 2 },
    comfyPromptId: null,
    result: null,
    error: null,
    ...patch
  };
}

async function setup({ jobs = [], runner = null } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-jobs-sb-'));
  const store = new Store(dir);
  await store.init();
  await store.writeJson('jobs.json', { jobs });
  const manager = new JobManager({
    store,
    runpod: null,
    comfyFactory: () => ({}),
    template: {},
    config,
    shotBatchRunner: runner
  });
  return { dir, store, manager, cleanup: () => fsp.rm(dir, { recursive: true, force: true }) };
}

test('createShotBatch 写入队列字段，deferPump 时不立即启动', async () => {
  const ctx = await setup();
  try {
    let pumps = 0;
    ctx.manager.pump = () => { pumps += 1; };
    const job = await ctx.manager.createShotBatch({
      batchId: 'batch-1',
      title: '雨夜五镜',
      total: 5,
      shotIds: ['s2', 's3'],
      deferPump: true
    });

    assert.equal(job.kind, 'shot-batch');
    assert.equal(job.batchId, 'batch-1');
    assert.equal(job.title, '雨夜五镜');
    assert.equal(job.status, 'queued');
    assert.deepEqual(job.progress, { completed: 0, total: 5 });
    assert.deepEqual(job.shotIds, ['s2', 's3']);
    assert.equal(pumps, 0);

    const stored = JSON.parse(await fsp.readFile(path.join(ctx.dir, 'jobs.json'), 'utf8'));
    assert.equal(stored.jobs[0].batchId, 'batch-1');

    const next = await ctx.manager.createShotBatch({ batchId: 'batch-2', title: 't', total: 1 });
    assert.equal(next.shotIds, undefined);
    assert.equal(pumps, 1);
  } finally {
    await ctx.cleanup();
  }
});

test('createShotBatch 队列满时返回 429', async () => {
  const ctx = await setup();
  try {
    ctx.manager.jobs = Array.from({ length: 6 }, (_, index) => (
      makeJob({ status: index === 0 ? 'generating' : 'queued' })
    ));
    ctx.manager.pump = () => {};
    await assert.rejects(
      ctx.manager.createShotBatch({ batchId: 'b', title: 't', total: 1 }),
      (err) => err.status === 429
    );
  } finally {
    await ctx.cleanup();
  }
});

test('runJob 把 shot-batch 分发给 ShotBatchRunner', async () => {
  const seen = [];
  const runner = { run: async (job, manager) => { seen.push({ job, manager }); return 'ran'; } };
  const ctx = await setup({ runner });
  try {
    const job = makeJob();
    const result = await ctx.manager.runJob(job);
    assert.equal(result, 'ran');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].job, job);
    assert.equal(seen[0].manager, ctx.manager);

    ctx.manager.shotBatchRunner = null;
    await assert.rejects(ctx.manager.runJob(makeJob()), /分镜执行器未配置/);
  } finally {
    await ctx.cleanup();
  }
});

test('init 把未完成的 shot-batch 任务标为 interrupted，且从不调用 runner', async () => {
  const queued = makeJob({ status: 'queued' });
  const generating = makeJob({ status: 'generating', comfyPromptId: 'p-1' });
  const recovered = makeJob({
    status: 'interrupted',
    comfyPromptId: 'p-2',
    finishedAt: Date.now(),
    batchId: crypto.randomUUID()
  });
  let runs = 0;
  const runner = { run: async () => { runs += 1; } };
  const ctx = await setup({ jobs: [queued, generating, recovered], runner });
  try {
    await ctx.manager.init();
    // Let any setImmediate-driven pump settle.
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(ctx.manager.get(queued.id).status, 'interrupted');
    assert.equal(ctx.manager.get(generating.id).status, 'interrupted');
    assert.match(ctx.manager.get(queued.id).error, /服务重启，分镜批次已中断/);
    assert.equal(ctx.manager.get(recovered.id).status, 'interrupted');
    assert.equal(ctx.manager.get(recovered.id).resume, undefined);
    assert.equal(runs, 0);
    assert.equal(ctx.manager.active, null);
  } finally {
    await ctx.cleanup();
  }
});

test('findByBatchId 找到批次对应的队列任务', async () => {
  const job = makeJob();
  const ctx = await setup({ jobs: [job] });
  try {
    await ctx.manager.init();
    assert.equal(ctx.manager.findByBatchId(job.batchId).id, job.id);
    assert.equal(ctx.manager.findByBatchId('nope'), null);
  } finally {
    await ctx.cleanup();
  }
});
