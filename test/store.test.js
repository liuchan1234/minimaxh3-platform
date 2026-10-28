import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Store } from '../src/lib/store.js';

const tmpDir = () => fsp.mkdtemp(path.join(os.tmpdir(), 'h3-store-'));

test('init 创建目录并验证可写', async () => {
  const dir = await tmpDir();
  const store = new Store(dir);
  await store.init();
  for (const sub of ['uploads', 'results']) {
    const stat = await fsp.stat(path.join(dir, sub));
    assert.equal(stat.isDirectory(), true);
  }
  await fsp.rm(dir, { recursive: true, force: true });
});

test('读写 JSON', async () => {
  const dir = await tmpDir();
  const store = new Store(dir);
  await store.init();
  await store.writeJson('pod.json', { podId: 'abc' });
  assert.deepEqual(await store.readJson('pod.json', {}), { podId: 'abc' });
  assert.deepEqual(await store.readJson('missing.json', { fallback: true }), { fallback: true });
  await fsp.rm(dir, { recursive: true, force: true });
});

test('并发写不会互相覆盖或留下半截文件', async () => {
  const dir = await tmpDir();
  const store = new Store(dir);
  await store.init();
  const writes = Array.from({ length: 20 }, (_, i) => store.writeJson('jobs.json', { i }));
  await Promise.all(writes);
  assert.deepEqual(await store.readJson('jobs.json', null), { i: 19 });
  const files = await fsp.readdir(dir);
  assert.equal(files.filter((f) => f.endsWith('.tmp')).length, 0);
  await fsp.rm(dir, { recursive: true, force: true });
});

test('损坏的 JSON 回退到默认值', async () => {
  const dir = await tmpDir();
  const store = new Store(dir);
  await store.init();
  await fsp.writeFile(path.join(dir, 'jobs.json'), '{ not json');
  assert.deepEqual(await store.readJson('jobs.json', { jobs: [] }), { jobs: [] });
  await fsp.rm(dir, { recursive: true, force: true });
});

test('path 拼在数据目录内', async () => {
  const dir = await tmpDir();
  const store = new Store(dir);
  assert.equal(store.path('results', 'a.mp4'), path.join(dir, 'results', 'a.mp4'));
  await fsp.rm(dir, { recursive: true, force: true });
});
