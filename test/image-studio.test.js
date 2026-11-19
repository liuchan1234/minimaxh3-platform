import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ImageStudio,
  normalizeImageRequest,
  seedsForBatch
} from '../src/lib/image-studio.js';
import { Store } from '../src/lib/store.js';

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(32, 1)
]);

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const baseConfig = {
  maxBatch: 4,
  maxReferences: 3,
  maxQueued: 40,
  galleryMaxJobs: 300,
  galleryTtlMs: 30 * 86400000,
  maxReferenceBytes: 20 * 1024 * 1024,
  steps: 30,
  cfg: 3.5,
  editSteps: 30,
  editCfg: 3.5
};

function fakeImageGen(store, { enabled = true, editEnabled = true, generate = null } = {}) {
  const calls = [];
  return {
    calls,
    enabled,
    editEnabled,
    generate: generate ?? (async (params) => {
      calls.push(params);
      const file = store.path('characters', '.tmp', `${crypto.randomUUID()}.png`);
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, PNG);
      return { file, bytes: PNG.length, params };
    })
  };
}

function fakeAssets({ enabled = true } = {}) {
  const items = new Map();
  const uploads = [];
  return {
    enabled,
    items,
    uploads,
    addImage(id, buffer = PNG, extra = {}) {
      items.set(id, { id, kind: 'image', key: `assets/${id}.png`, size: buffer.length, name: `${id}.png`, folder: '', ...extra });
      return items.get(id);
    },
    get(id) {
      return items.get(id) ?? null;
    },
    async buffer(key) {
      const id = key.split('/').pop()?.replace(/\.png$/, '');
      const item = items.get(id);
      if (!item) throw new Error('missing');
      return PNG;
    },
    async publicView(item) {
      return { id: item.id, kind: item.kind, name: item.name, folder: item.folder, size: item.size, url: `https://r2/${item.key}` };
    },
    async upload({ kind, name, buffer, folder }) {
      const item = {
        id: `saved-${uploads.length + 1}`,
        kind,
        name,
        size: buffer.length,
        folder,
        key: `assets/saved-${uploads.length + 1}.png`
      };
      uploads.push({ kind, name, buffer, folder });
      items.set(item.id, item);
      return this.publicView(item);
    }
  };
}

async function setup({ config = {}, enabled = true, editEnabled = true, generate = null, gate = null } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-images-'));
  const store = new Store(dir);
  await store.init();
  const imageGen = fakeImageGen(store, { enabled, editEnabled, generate });
  const assets = fakeAssets();
  const studio = new ImageStudio({
    imageGen,
    assets,
    store,
    config: { ...baseConfig, ...config },
    gate
  });
  await studio.init();
  return {
    dir,
    store,
    imageGen,
    assets,
    studio,
    cleanup: () => fsp.rm(dir, { recursive: true, force: true })
  };
}

async function waitJob(studio, predicate, timeout = 5000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const job = [...studio.jobs.values()].find(predicate);
    if (job) return job;
    await wait(5);
  }
  throw new Error('等待任务超时');
}

async function waitTerminal(studio, id, timeout = 5000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const job = studio.get(id);
    // `busy` clears only after runTask's final persist, so this also makes the
    // assertions on gallery.json deterministic.
    if (job && !['queued', 'running'].includes(job.status) && !studio.busy) return job;
    await wait(5);
  }
  throw new Error('任务没有结束');
}

test('seedsForBatch 使用连续种子，空种子随机且不重复', () => {
  assert.deepEqual(seedsForBatch(100, 3), [100, 101, 102]);
  assert.deepEqual(seedsForBatch(2 ** 48 - 1, 3), [2 ** 48 - 1, 0, 1]);
  // A constant RNG must not spin: retries are capped and the gap is filled.
  assert.deepEqual(seedsForBatch(null, 4, () => 7), [7, 8, 9, 10]);
});

test('normalizeImageRequest 夹取尺寸、步数和 cfg', () => {
  const request = normalizeImageRequest({
    prompt: '  猫  ',
    width: 1000,
    height: 3000,
    steps: 999,
    cfg: -2,
    count: 9
  });
  assert.equal(request.prompt, '猫');
  assert.equal(request.width, 1008);
  assert.equal(request.height, 2048);
  assert.equal(request.steps, 80);
  assert.equal(request.cfg, 0);
  assert.equal(request.count, 4);
  assert.equal(request.mode, 'text');

  assert.throws(() => normalizeImageRequest({ prompt: '   ' }), (err) => err.status === 400);
  assert.throws(
    () => normalizeImageRequest({ prompt: 'x', references: [{ assetId: 'a' }] }, { editEnabled: false }),
    (err) => err.status === 503
  );
  assert.throws(
    () => normalizeImageRequest({ prompt: 'x', references: [{ storedName: '../x.png' }] }),
    (err) => err.status === 400
  );
});

test('文生图提交后排队执行，成品落入 gallery 并持久化', async () => {
  const { studio, store, imageGen, cleanup } = await setup();
  try {
    const { batchId, jobs } = await studio.submit({ prompt: '雨夜街角', count: 1, seed: 42, width: 864, height: 1536 });
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].batchId, batchId);
    assert.equal(jobs[0].status, 'queued');

    const job = await waitTerminal(studio, jobs[0].id);
    assert.equal(job.status, 'done');
    assert.equal(job.seed, 42);
    assert.equal(job.bytes, PNG.length);
    assert.equal(imageGen.calls.length, 1);
    assert.equal(imageGen.calls[0].prompt, '雨夜街角');
    assert.equal(imageGen.calls[0].negative, '');

    const file = studio.filePath(job);
    assert.equal(path.dirname(file), store.path('gallery'));
    assert.deepEqual(await fsp.readFile(file), PNG);

    const saved = await store.readJson('gallery.json', null);
    assert.equal(saved.jobs.length, 1);
    assert.equal(saved.jobs[0].status, 'done');
    assert.equal(saved.jobs[0].prompt, '雨夜街角');
  } finally {
    await cleanup();
  }
});

test('批量生成按连续种子逐张执行，关闭时没有 gate 也能完成', async () => {
  const { studio, cleanup } = await setup();
  try {
    const { jobs } = await studio.submit({ prompt: '四个表情', count: 4, seed: 500 });
    assert.deepEqual(jobs.map((job) => job.seed), [500, 501, 502, 503]);
    const done = await Promise.all(jobs.map((job) => waitTerminal(studio, job.id)));
    assert.equal(done.every((job) => job.status === 'done'), true);
    assert.equal(studio.busy, false);
  } finally {
    await cleanup();
  }
});

test('每张图只过一次 gate，gate 串行执行', async () => {
  const order = [];
  const gate = {
    calls: 0,
    async run(task) {
      this.calls += 1;
      order.push('start');
      try {
        return await task();
      } finally {
        order.push('end');
      }
    }
  };
  const { studio, cleanup } = await setup({ gate });
  try {
    const { jobs } = await studio.submit({ prompt: '三张图', count: 3, seed: 1 });
    await Promise.all(jobs.map((job) => waitTerminal(studio, job.id)));
    assert.equal(gate.calls, 3);
    assert.deepEqual(order, ['start', 'end', 'start', 'end', 'start', 'end']);
  } finally {
    await cleanup();
  }
});

test('未启用生图与队列已满返回 503/429', async () => {
  const off = await setup({ enabled: false });
  try {
    await assert.rejects(off.studio.submit({ prompt: 'x' }), (err) => err.status === 503);
  } finally {
    await off.cleanup();
  }

  let release;
  const blocking = new Promise((resolve) => { release = resolve; });
  const full = await setup({
    config: { maxQueued: 1 },
    generate: async (params) => {
      await blocking;
      const file = full.store.path('characters', '.tmp', 'x.png');
      await fsp.writeFile(file, PNG);
      return { file, bytes: PNG.length, params };
    }
  });
  try {
    const first = await full.studio.submit({ prompt: '第一张', count: 1 });
    await assert.rejects(
      full.studio.submit({ prompt: '第二张', count: 1 }),
      (err) => err.status === 429
    );
    release();
    await waitTerminal(full.studio, first.jobs[0].id);
  } finally {
    await full.cleanup();
  }
});

test('参考图：本地上传、资产库与穿越校验', async () => {
  const seen = [];
  // The batch staging dir is removed when the job ends, so snapshot the bytes
  // while the fake generator is running.
  const { studio, store, assets, cleanup } = await setup({
    generate: async (params) => {
      for (const ref of params.references ?? []) {
        seen.push({ filename: ref.filename, buffer: await fsp.readFile(ref.filePath) });
      }
      const file = studio.store.path('characters', '.tmp', `${crypto.randomUUID()}.png`);
      await fsp.writeFile(file, PNG);
      return { file, bytes: PNG.length, params };
    }
  });
  try {
    await fsp.writeFile(store.path('uploads', 'pic.png'), PNG);
    const upload = await studio.submit({
      prompt: '参考这张',
      count: 1,
      references: [{ uploadId: 'pic', storedName: 'pic.png', name: 'pic.png' }]
    });
    await waitTerminal(studio, upload.jobs[0].id);
    assert.equal(seen[0].filename, 'ref-1.png');
    assert.deepEqual(seen[0].buffer, PNG);

    assets.addImage('asset-1');
    const assetJob = await studio.submit({
      prompt: '资产参考',
      count: 1,
      references: [{ assetId: 'asset-1', name: '人物.png' }]
    });
    await waitTerminal(studio, assetJob.jobs[0].id);
    assert.equal(seen[1].filename, 'ref-1.png');
    assert.deepEqual(seen[1].buffer, PNG);

    await assert.rejects(
      studio.submit({ prompt: 'x', references: [{ uploadId: 'a', storedName: '../pic.png' }] }),
      (err) => err.status === 400
    );
    await assert.rejects(
      studio.submit({ prompt: 'x', references: [{ uploadId: 'a', storedName: 'missing.png' }] }),
      (err) => err.status === 400
    );
    await assert.rejects(
      studio.submit({ prompt: 'x', references: [{ assetId: 'nope' }] }),
      (err) => err.status === 400
    );
  } finally {
    await cleanup();
  }
});

test('没有编辑工作流时参考图提交返回 503', async () => {
  const { studio, cleanup } = await setup({ editEnabled: false });
  try {
    await assert.rejects(
      studio.submit({ prompt: 'x', references: [{ assetId: 'a' }] }),
      (err) => err.status === 503
    );
  } finally {
    await cleanup();
  }
});

test('取消排队与运行中的任务，终态可删除，运行中不能删除', async () => {
  const { studio, cleanup } = await setup({
    generate: async (params) => {
      while (!params.shouldCancel()) await wait(5);
      throw Object.assign(new Error('已取消'), { canceled: true });
    }
  });
  try {
    const first = await studio.submit({ prompt: '慢任务', count: 1 });
    const runningId = first.jobs[0].id;
    await waitJob(studio, (job) => job.id === runningId && job.status === 'running');

    const second = await studio.submit({ prompt: '排队任务', count: 1 });
    const queuedId = second.jobs[0].id;
    await waitJob(studio, (job) => job.id === queuedId && job.status === 'queued');
    const canceled = await studio.cancel(queuedId);
    assert.equal(canceled.status, 'canceled');
    assert.equal(studio.queue.includes(queuedId), false);

    await assert.rejects(studio.remove(runningId), (err) => err.status === 409);
    await studio.cancel(runningId);
    const stopped = await waitTerminal(studio, runningId);
    assert.equal(stopped.status, 'canceled');

    const removed = await studio.remove(runningId);
    assert.deepEqual(removed, { ok: true });
    assert.equal(studio.get(runningId), null);
    // A canceled job never produced a gallery file; deleting it must not throw.
    assert.equal(await fsp.access(studio.filePath(stopped)).then(() => true, () => false), false);

    await assert.rejects(studio.cancel('missing'), (err) => err.status === 404);
  } finally {
    await cleanup();
  }
});

test('保存到资产库：无 R2 返回 400，有 R2 调用 upload 且幂等', async () => {
  const { studio, assets, cleanup } = await setup();
  try {
    const { jobs } = await studio.submit({ prompt: '存档测试', count: 1, seed: 7 });
    const job = await waitTerminal(studio, jobs[0].id);

    assets.enabled = false;
    await assert.rejects(studio.save(job.id), (err) => err.status === 400);
    assets.enabled = true;

    const saved = await studio.save(job.id, { folder: '生图', name: '测试图' });
    assert.equal(saved.asset.kind, 'image');
    assert.equal(assets.uploads.length, 1);
    assert.equal(assets.uploads[0].folder, '生图');
    assert.equal(assets.uploads[0].name, '测试图.png');

    const again = await studio.save(job.id, { folder: '别的' });
    assert.equal(again.asset.id, saved.asset.id);
    assert.equal(assets.uploads.length, 1);
    assert.equal(studio.get(job.id).savedFolder, '生图');

    await assert.rejects(studio.save('missing'), (err) => err.status === 404);
  } finally {
    await cleanup();
  }
});

test('重启恢复：进行中标记中断，缺文件标记丢失，不自动执行', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-images-restart-'));
  try {
    const store = new Store(dir);
    await store.init();
    const now = Date.now();
    const jobs = [
      { id: 'running-1', batchId: 'b1', status: 'running', prompt: '跑着', createdAt: now, fileName: 'running-1.png' },
      { id: 'queued-1', batchId: 'b1', status: 'queued', prompt: '排着', createdAt: now + 1, fileName: 'queued-1.png' },
      { id: 'done-1', batchId: 'b2', status: 'done', prompt: '好了', createdAt: now + 2, finishedAt: now + 2, fileName: 'done-1.png' },
      { id: 'done-2', batchId: 'b2', status: 'done', prompt: '丢了', createdAt: now + 3, finishedAt: now + 3, fileName: 'done-2.png' }
    ];
    await store.writeJson('gallery.json', { version: 1, jobs });
    await fsp.writeFile(store.path('gallery', 'done-1.png'), PNG);

    const imageGen = fakeImageGen(store);
    const studio = new ImageStudio({
      imageGen,
      assets: fakeAssets(),
      store,
      config: baseConfig
    });
    await studio.init();

    assert.equal(studio.get('running-1').status, 'interrupted');
    assert.equal(studio.get('queued-1').status, 'interrupted');
    assert.equal(studio.get('running-1').error.includes('服务重启'), true);
    assert.equal(studio.get('queued-1').status === 'queued', false);
    assert.equal(studio.get('done-1').fileMissing, false);
    assert.equal(studio.get('done-2').fileMissing, true);
    assert.equal(studio.busy, false);
    assert.equal(imageGen.calls.length, 0);
    assert.equal(studio.list().jobs.find((job) => job.id === 'done-2').fileUrl, null);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('prune 保留进行中的任务，按 TTL 和数量删除终态', async () => {
  const { studio, store, cleanup } = await setup({ config: { galleryMaxJobs: 20, galleryTtlMs: 1000 } });
  try {
    const old = 1_000_000_000_000;
    const now = 1_000_000_100_000;
    studio.now = () => now;
    const make = (id, status, finishedAt) => {
      const job = {
        id,
        batchId: 'b',
        batchIndex: 1,
        batchSize: 1,
        prompt: id,
        negative: '',
        width: 864,
        height: 1536,
        steps: 30,
        cfg: 3.5,
        seed: 1,
        mode: 'text',
        references: [],
        status,
        progress: 100,
        cancelRequested: false,
        error: '',
        fileName: `${id}.png`,
        bytes: 0,
        params: null,
        createdAt: finishedAt,
        startedAt: finishedAt,
        finishedAt,
        savedAssetId: null,
        savedFolder: '',
        savedAt: null,
        fileMissing: false
      };
      studio.jobs.set(id, job);
      return job;
    };
    make('active', 'running', now);
    make('old-done', 'done', old);
    make('fresh-done', 'done', now - 100);

    const removed = await studio.prune();
    assert.equal(removed, 1);
    assert.equal(studio.get('active')?.status, 'running');
    assert.equal(studio.get('fresh-done')?.status, 'done');
    assert.equal(studio.get('old-done'), null);

    const persisted = await store.readJson('gallery.json', { jobs: [] });
    assert.equal(persisted.jobs.some((job) => job.id === 'old-done'), false);
  } finally {
    await cleanup();
  }
});
