import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  BATCH_TERMINAL,
  ShotBatchStudio,
  normalizeShotBatchRequest,
  resolveShotSeed
} from '../src/lib/shot-batches.js';
import { Store } from '../src/lib/store.js';

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(32, 1)
]);

const baseConfig = {
  maxShots: 3,
  maxTotalRefs: 60,
  maxTotalRefBytes: 5 * 1024 * 1024,
  maxPromptChars: 8000,
  maxBatches: 5,
  ttlMs: 30 * 86400000
};

function fakeAssets({ enabled = true } = {}) {
  const items = new Map();
  return {
    enabled,
    items,
    addImage(id, buffer = PNG) {
      const item = { id, kind: 'image', key: `assets/${id}.png`, size: buffer.length, name: `${id}.png`, folder: '' };
      items.set(id, item);
      return item;
    },
    get(id) {
      return items.get(id) ?? null;
    },
    async buffer() {
      return PNG;
    }
  };
}

function fakeJobs({ depth = 0, maxQueue = 5 } = {}) {
  const api = {
    config: { maxQueue },
    depth,
    pumps: 0,
    created: [],
    cancelled: [],
    removed: [],
    byBatch: new Map()
  };
  api.queueDepth = () => api.depth;
  api.createShotBatch = async (opts) => {
    if (api.queueDepth() >= api.config.maxQueue + 1) {
      throw Object.assign(new Error('队列已满，等前面的任务跑完再提交'), { status: 429 });
    }
    const job = { id: `job-${api.created.length + 1}`, ...opts };
    api.created.push(opts);
    api.depth += 1;
    api.byBatch.set(opts.batchId, job);
    return job;
  };
  api.pump = () => { api.pumps += 1; };
  api.findByBatchId = (batchId) => api.byBatch.get(batchId) ?? null;
  api.cancel = async (id) => { api.cancelled.push(id); };
  api.remove = async (id) => { api.removed.push(id); };
  return api;
}

async function setup({ config = {}, jobs = null, assets = null } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-sb-'));
  const store = new Store(dir);
  await store.init();
  const fakeAssetsApi = assets ?? fakeAssets();
  const studio = new ShotBatchStudio({
    store,
    assets: fakeAssetsApi,
    config: { ...baseConfig, ...config }
  });
  const fakeJobsApi = jobs ?? fakeJobs();
  studio.bindJobs(fakeJobsApi);
  await studio.init();
  return {
    dir,
    store,
    studio,
    assets: fakeAssetsApi,
    jobs: fakeJobsApi,
    cleanup: () => fsp.rm(dir, { recursive: true, force: true })
  };
}

async function addUpload(store, id) {
  const file = store.path('uploads', `${id}.png`);
  await fsp.writeFile(file, PNG);
  return file;
}

function body(overrides = {}) {
  return {
    title: '',
    params: { aspect_ratio: '16:9', megapixels: 0.6, steps: 8 },
    shots: [{ prompt: '第一镜：雨夜街头', duration: 4, seed: 11, images: [] }],
    ...overrides
  };
}

/** Build a batch record without going through submit (no disk staging). */
function injectBatch(studio, { status = 'done', createdAt = Date.now(), shots = [], ...rest }) {
  const id = crypto.randomUUID();
  const batch = {
    id,
    title: rest.title ?? '测试批次',
    status,
    error: rest.error ?? null,
    createdAt,
    updatedAt: createdAt,
    startedAt: createdAt,
    finishedAt: BATCH_TERMINAL.has(status) ? createdAt : null,
    jobId: rest.jobId ?? null,
    params: {},
    shots: shots.map((shot, index) => ({
      id: crypto.randomUUID(),
      index: index + 1,
      prompt: shot.prompt ?? `第 ${index + 1} 镜`,
      duration: shot.duration ?? 4,
      seed: shot.seed ?? 1,
      refs: shot.refs ?? [],
      status: shot.status ?? 'done',
      error: shot.error ?? null,
      attempts: shot.attempts ?? 1,
      comfyPromptId: null,
      result: shot.result ?? null,
      fileMissing: false,
      startedAt: createdAt,
      finishedAt: createdAt
    }))
  };
  studio.batches.set(batch.id, batch);
  return batch;
}

// ------------------------------------------------------------------ normalize

test('normalizeShotBatchRequest 校验数量、提示词和参考图', () => {
  assert.throws(() => normalizeShotBatchRequest({ shots: [] }), (err) => err.status === 400);
  assert.throws(
    () => normalizeShotBatchRequest(body({ shots: Array.from({ length: 4 }, () => ({ prompt: 'x' })) }), { maxShots: 3 }),
    (err) => err.status === 400
  );
  assert.throws(
    () => normalizeShotBatchRequest(body({ shots: [{ prompt: 'a' }, { prompt: '  ' }] })),
    (err) => err.status === 400 && err.message.includes('第 2 条')
  );
  assert.throws(
    () => normalizeShotBatchRequest(body({ shots: [{ prompt: 'x'.repeat(10001) }] }), { maxPromptChars: 8000 }),
    (err) => err.status === 400
  );
  assert.throws(
    () => normalizeShotBatchRequest(body({ shots: [{ prompt: 'x', images: Array.from({ length: 10 }, (_, i) => `i${i}`) }] })),
    (err) => err.status === 400
  );
});

test('normalizeShotBatchRequest 夹取时长、处理种子、去重参考图和自动标题', () => {
  const random = () => 7;
  const out = normalizeShotBatchRequest(body({
    params: { duration: 3, aspect_ratio: '9:16' },
    shots: [
      { prompt: '  第一镜  ', duration: 99, seed: '', images: ['a', 'a', '', 'b'] },
      { prompt: '第二镜', duration: 1, seed: '123', images: [] },
      { prompt: '第三镜', duration: 'x', seed: 'random', images: [] }
    ]
  }), { randomInt: random });

  assert.equal(out.shots[0].prompt, '第一镜');
  assert.equal(out.shots[0].duration, 12);
  assert.equal(out.shots[0].seed, 7);
  assert.deepEqual(out.shots[0].imageIds, ['a', 'b']);
  assert.equal(out.shots[1].duration, 2);
  assert.equal(out.shots[1].seed, 123);
  assert.equal(out.shots[2].duration, 12);
  assert.equal(out.shots[2].seed, 7);
  assert.equal(out.title, '第一镜');
  // duration/seed belong to shots, never to the shared params.
  assert.equal(out.params.duration, undefined);
  assert.equal(out.params.seed, undefined);
  assert.match(out.params.aspect_ratio, /^9:16/);
});

test('resolveShotSeed 保留有效种子，其余随机', () => {
  const random = (min) => min + 5;
  assert.equal(resolveShotSeed('42', random), 42);
  assert.equal(resolveShotSeed(0, random), 0);
  assert.equal(resolveShotSeed('random', random), 5);
  assert.equal(resolveShotSeed('', random), 5);
  assert.equal(resolveShotSeed('abc', random), 5);
  assert.equal(resolveShotSeed(-3, random), 0);
});

// ------------------------------------------------------------------ submit

test('submit 落盘本地与 R2 参考图，持久化记录，回填 jobId 后 pump', async () => {
  const ctx = await setup();
  try {
    await addUpload(ctx.store, 'up-1');
    ctx.assets.addImage('asset-1');
    const batch = await ctx.studio.submit(body({
      shots: [{ prompt: '镜头一', duration: 5, seed: 3, images: ['up-1', 'asset-1', 'up-1'] }]
    }));

    assert.equal(batch.status, 'queued');
    assert.equal(batch.shots.length, 1);
    assert.equal(batch.shots[0].refs.length, 2);
    assert.match(batch.shots[0].refs[0].url, /\/refs\//);
    assert.equal(ctx.jobs.created.length, 1);
    assert.equal(ctx.jobs.created[0].deferPump, true);
    assert.equal(ctx.jobs.pumps, 1);
    assert.equal(ctx.jobs.created[0].batchId, batch.id);

    const stored = ctx.studio.get(batch.id);
    assert.equal(stored.jobId, 'job-1');

    const shotId = stored.shots[0].id;
    const dir = path.join(ctx.dir, 'shot-batches', batch.id, 'refs', shotId);
    const files = (await fsp.readdir(dir)).sort();
    assert.deepEqual(files, ['1.png', '2.png']);
    for (const file of files) {
      assert.deepEqual(await fsp.readFile(path.join(dir, file)), PNG);
    }

    const index = JSON.parse(await fsp.readFile(path.join(ctx.dir, 'shot-batches.json'), 'utf8'));
    assert.equal(index.batches[0].jobId, 'job-1');
    assert.equal(index.batches[0].shots[0].refs.length, 2);
  } finally {
    await ctx.cleanup();
  }
});

test('submit 队列满时返回 429 且不留下记录或目录', async () => {
  const jobs = fakeJobs({ depth: 6 });
  const ctx = await setup({ jobs });
  try {
    await assert.rejects(ctx.studio.submit(body()), (err) => err.status === 429);
    assert.equal(ctx.studio.list().total, 0);
    const entries = await fsp.readdir(path.join(ctx.dir, 'shot-batches'));
    assert.deepEqual(entries, ['.tmp']);
    assert.equal(await fsp.readdir(path.join(ctx.dir, 'uploads')).then((list) => list.length).catch(() => 0), 0);
  } finally {
    await ctx.cleanup();
  }
});

test('submit 暂存失败时清理批次目录且不写记录', async () => {
  const ctx = await setup();
  try {
    await assert.rejects(
      ctx.studio.submit(body({ shots: [{ prompt: 'x', images: ['missing-id'] }] })),
      (err) => err.status === 400
    );
    assert.equal(ctx.studio.list().total, 0);
    const entries = await fsp.readdir(path.join(ctx.dir, 'shot-batches'));
    assert.deepEqual(entries, ['.tmp']);
    assert.equal(ctx.jobs.created.length, 0);
  } finally {
    await ctx.cleanup();
  }
});

// ------------------------------------------------------------------ init

test('init 把 queued/running 批次标为 interrupted，且不自动跑', async () => {
  const ctx = await setup();
  try {
    const batch = await ctx.studio.submit(body());
    ctx.studio.batches.get(batch.id).status = 'running';
    ctx.studio.batches.get(batch.id).shots[0].status = 'generating';
    await ctx.studio.persist();
    const jobs = fakeJobs();
    const later = new ShotBatchStudio({
      store: ctx.store,
      assets: ctx.assets,
      config: baseConfig
    });
    later.bindJobs(jobs);
    await later.init();

    const restored = later.get(batch.id);
    assert.equal(restored.status, 'interrupted');
    assert.equal(restored.jobId, null);
    assert.equal(restored.shots[0].status, 'interrupted');
    assert.equal(jobs.created.length, 0);
    assert.equal(jobs.pumps, 0);
  } finally {
    await ctx.cleanup();
  }
});

test('init 发现 done 镜头缺文件时标 fileMissing 并把批次降为 partial', async () => {
  const ctx = await setup();
  try {
    const batch = injectBatch(ctx.studio, {
      status: 'done',
      shots: [{ status: 'done', result: { storedName: 'x.mp4' } }]
    });
    await ctx.studio.persist();
    const later = new ShotBatchStudio({ store: ctx.store, assets: ctx.assets, config: baseConfig });
    later.bindJobs(fakeJobs());
    await later.init();

    const restored = later.get(batch.id);
    assert.equal(restored.status, 'partial');
    assert.equal(restored.shots[0].fileMissing, true);
  } finally {
    await ctx.cleanup();
  }
});

// ------------------------------------------------------------------ cancel / remove

test('cancel 幂等，jobId 丢失时按 batchId 兜底找队列任务', async () => {
  const ctx = await setup();
  try {
    const batch = await ctx.studio.submit(body());
    const stored = ctx.studio.get(batch.id);
    const jobId = stored.jobId;
    stored.jobId = null;
    await ctx.studio.persist();

    const first = await ctx.studio.cancel(batch.id);
    assert.equal(first.status, 'canceled');
    assert.deepEqual(ctx.jobs.cancelled, [jobId]);
    assert.equal(ctx.studio.get(batch.id).shots[0].status, 'canceled');

    const second = await ctx.studio.cancel(batch.id);
    assert.equal(second.status, 'canceled');
    assert.deepEqual(ctx.jobs.cancelled, [jobId], '第二次取消不再调用取消');
  } finally {
    await ctx.cleanup();
  }
});

test('remove 拒绝活跃批次，终态时删记录和目录', async () => {
  const ctx = await setup();
  try {
    const batch = await ctx.studio.submit(body());
    await assert.rejects(ctx.studio.remove(batch.id), (err) => err.status === 409);

    await ctx.studio.cancel(batch.id);
    const file = path.join(ctx.dir, 'shot-batches', batch.id, 'refs', 'keep.txt');
    await fsp.writeFile(file, 'x').catch(() => {});
    await ctx.studio.remove(batch.id);

    assert.equal(ctx.studio.get(batch.id), null);
    await assert.rejects(fsp.access(path.join(ctx.dir, 'shot-batches', batch.id)), (err) => err.code === 'ENOENT');
    assert.deepEqual(ctx.jobs.removed, ['job-1']);
  } finally {
    await ctx.cleanup();
  }
});

// ------------------------------------------------------------------ retry

test('retry 只重置目标镜头，保留已完成镜头，reseed 换种子', async () => {
  const ctx = await setup();
  try {
    const batch = injectBatch(ctx.studio, {
      status: 'partial',
      shots: [
        { status: 'done', seed: 100, result: { storedName: 'a.mp4' } },
        { status: 'failed', seed: 200, error: '失败' }
      ]
    });
    ctx.studio.batches.get(batch.id).shots[1].refs = [];
    await ctx.studio.persist();

    const [first, second] = ctx.studio.get(batch.id).shots;
    const view = await ctx.studio.retry(batch.id, { shotIds: [second.id], reseed: true });

    assert.equal(view.status, 'queued');
    assert.equal(first.status, 'done');
    assert.equal(second.status, 'pending');
    assert.equal(second.error, null);
    assert.notEqual(second.seed, 200);
    assert.equal(ctx.jobs.created[0].shotIds.length, 1);
    assert.equal(ctx.jobs.created[0].shotIds[0], second.id);
    assert.equal(ctx.jobs.pumps, 1);
    assert.equal(ctx.studio.get(batch.id).jobId, 'job-1');
  } finally {
    await ctx.cleanup();
  }
});

test('retry 在参考图缺失或队列满时拒绝且不改动批次', async () => {
  const ctx = await setup();
  try {
    const batch = injectBatch(ctx.studio, {
      status: 'failed',
      shots: [{ status: 'failed', refs: [{ id: 'r1', storedName: '1.png' }] }]
    });
    await ctx.studio.persist();
    const shot = ctx.studio.get(batch.id).shots[0];

    await assert.rejects(
      ctx.studio.retry(batch.id, { shotIds: [shot.id] }),
      (err) => err.status === 409 && err.message.includes('参考图文件缺失')
    );
    assert.equal(ctx.studio.get(batch.id).status, 'failed');

    const dir = path.join(ctx.dir, 'shot-batches', batch.id, 'refs', shot.id);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, '1.png'), PNG);

    ctx.jobs.depth = 6;
    await assert.rejects(
      ctx.studio.retry(batch.id, { shotIds: [shot.id] }),
      (err) => err.status === 429
    );
    assert.equal(ctx.studio.get(batch.id).status, 'failed');
    assert.equal(ctx.studio.get(batch.id).shots[0].status, 'failed');
  } finally {
    await ctx.cleanup();
  }
});

// ------------------------------------------------------------------ prune

test('prune 按数量保留最新终态批次、不碰活跃批次、清理孤儿目录', async () => {
  const ctx = await setup({ config: { maxBatches: 2 } });
  try {
    const now = Date.now();
    const old = injectBatch(ctx.studio, { status: 'done', createdAt: now - 4000 });
    const mid = injectBatch(ctx.studio, { status: 'done', createdAt: now - 3000 });
    const fresh = injectBatch(ctx.studio, { status: 'done', createdAt: now - 2000 });
    const active = injectBatch(ctx.studio, { status: 'running', createdAt: now - 5000 });
    const orphan = path.join(ctx.dir, 'shot-batches', crypto.randomUUID());
    await fsp.mkdir(orphan, { recursive: true });
    await ctx.studio.persist();

    await ctx.studio.prune();

    assert.equal(ctx.studio.get(old.id), null);
    assert.ok(ctx.studio.get(mid.id));
    assert.ok(ctx.studio.get(fresh.id));
    assert.ok(ctx.studio.get(active.id), '活跃批次永远保留');
    await assert.rejects(fsp.access(orphan), (err) => err.code === 'ENOENT');
  } finally {
    await ctx.cleanup();
  }
});

test('prune 删除超过 TTL 的终态批次', async () => {
  const ctx = await setup({ config: { ttlMs: 60_000 } });
  try {
    const old = injectBatch(ctx.studio, { status: 'done', createdAt: Date.now() - 120_000 });
    const fresh = injectBatch(ctx.studio, { status: 'done', createdAt: Date.now() });
    await ctx.studio.persist();

    await ctx.studio.prune();

    assert.equal(ctx.studio.get(old.id), null);
    assert.ok(ctx.studio.get(fresh.id));
  } finally {
    await ctx.cleanup();
  }
});

test('路径方法拒绝穿越与非预期文件名', async () => {
  const ctx = await setup();
  try {
    const batchId = crypto.randomUUID();
    const shotId = crypto.randomUUID();
    assert.equal(ctx.studio.refPath(batchId, shotId, '../x.png'), null);
    assert.equal(ctx.studio.refPath(batchId, shotId, 'x.mp4'), null);
    assert.equal(ctx.studio.clipPath('../../etc', shotId), null);
    assert.equal(ctx.studio.refsDir('nope', shotId), null);
    assert.ok(ctx.studio.clipPath(batchId, shotId).endsWith(`${shotId}.mp4`));
  } finally {
    await ctx.cleanup();
  }
});
