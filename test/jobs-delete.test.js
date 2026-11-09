import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { JobManager } from '../src/lib/jobs.js';

async function setup() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-jobs-delete-'));
  const store = {
    path: (...parts) => path.join(dir, ...parts),
    writeJson: async () => {}
  };
  const manager = new JobManager({
    store,
    runpod: null,
    comfyFactory: () => null,
    template: {},
    config: {}
  });
  return { dir, store, manager };
}

test('删除已完成任务会移除记录和本机成片', async () => {
  const { dir, store, manager } = await setup();
  try {
    await fsp.mkdir(store.path('results'), { recursive: true });
    const file = store.path('results', 'job.mp4');
    await fsp.writeFile(file, 'video-bytes');
    manager.jobs = [
      { id: 'done', status: 'done', result: { storedName: 'job.mp4' } },
      { id: 'failed', status: 'failed' }
    ];

    let writes = 0;
    store.writeJson = async () => { writes += 1; };

    const removed = await manager.remove('done');
    assert.equal(removed.id, 'done');
    assert.deepEqual(manager.jobs.map((job) => job.id), ['failed']);
    await assert.rejects(fsp.access(file));
    assert.equal(writes, 1);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('失败 / 取消的任务也可以删除，但没有成片时不报错', async () => {
  const { dir, manager } = await setup();
  try {
    manager.jobs = [
      { id: 'failed', status: 'failed' },
      { id: 'canceled', status: 'canceled' }
    ];
    await manager.remove('failed');
    await manager.remove('canceled');
    assert.deepEqual(manager.jobs, []);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test('运行中的任务拒绝删除，未知任务 404', async () => {
  const { dir, manager } = await setup();
  try {
    manager.jobs = [{ id: 'running', status: 'generating' }];
    await assert.rejects(
      () => manager.remove('running'),
      (err) => err.status === 409
    );
    assert.equal(manager.jobs.length, 1);
    await assert.rejects(
      () => manager.remove('missing'),
      (err) => err.status === 404
    );
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
