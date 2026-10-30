import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ImageGen } from '../src/lib/image-gen.js';
import { Store } from '../src/lib/store.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const template = JSON.parse(
  await fsp.readFile(path.join(here, '..', 'workflows', 'qwen-image-2512-api.json'), 'utf8')
);

const MINUTE = 60_000;

async function setup({ config = {}, runpod = null, comfy = null } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-imagegen-'));
  const store = new Store(dir);
  await store.init();

  const calls = { terminated: [] };
  const fakeRunpod = runpod ?? {
    getPod: async (podId) => ({ id: podId, desiredStatus: 'RUNNING' }),
    terminate: async (podId) => {
      calls.terminated.push(podId);
    }
  };
  const fakeComfy = comfy ?? {
    isReady: async () => true,
    submit: async () => 'pid-1',
    history: async () => ({
      'pid-1': {
        status: { status_str: 'success' },
        outputs: { 9: { images: [{ filename: 'qwen/asset_00001_.png' }] } }
      }
    }),
    download: async () => ({ arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer })
  };

  const imageGen = new ImageGen({
    runpod: fakeRunpod,
    comfyFactory: () => fakeComfy,
    template,
    store,
    config: {
      stateFile: 'image-pod.json',
      pollMs: 1,
      wakeTimeoutMs: 1000,
      runtimeMs: 5000,
      hourlyUsd: 0.89,
      idleStopMs: 15 * MINUTE,
      ...config
    }
  });
  return { dir, store, imageGen, calls, cleanup: () => fsp.rm(dir, { recursive: true, force: true }) };
}

test('生图成功后把空闲计时重置为当前时间', async () => {
  const { imageGen, cleanup } = await setup({ config: { comfyUrlOverride: 'http://fake' } });
  const before = Date.now();
  const result = await imageGen.generate({ prompt: '角色设定图', width: 768, height: 1024 });
  assert.equal(result.bytes, 3);
  assert.ok(imageGen.lastUsedAt >= before);
  await cleanup();
});

test('生图失败也会重置空闲计时，避免把刚用过的 GPU 判为空闲', async () => {
  const failing = {
    isReady: async () => true,
    submit: async () => 'pid-1',
    history: async () => ({
      'pid-1': { status: { status_str: 'error', messages: [['execution_error', { exception_message: '显存不足' }]] } }
    }),
    download: async () => ({ arrayBuffer: async () => new ArrayBuffer(0) })
  };
  const { imageGen, cleanup } = await setup({
    config: { comfyUrlOverride: 'http://fake' },
    comfy: failing
  });
  imageGen.lastUsedAt = 0;
  await assert.rejects(
    imageGen.generate({ prompt: 'x', width: 512, height: 512 }),
    /显存不足/
  );
  assert.ok(imageGen.lastUsedAt > 0);
  await cleanup();
});

test('空闲超过阈值时停机并清空 podId', async () => {
  const { store, imageGen, calls, cleanup } = await setup();
  await store.writeJson('image-pod.json', { podId: 'pod-1', startedAt: Date.now() - 40 * MINUTE });
  imageGen.lastUsedAt = Date.now() - 20 * MINUTE;
  // Skip the real /system_stats probe; reachability is not what this test checks.
  imageGen.reachable = async () => true;

  const stopped = await imageGen.stopIfIdle();

  assert.equal(stopped, 'pod-1');
  assert.deepEqual(calls.terminated, ['pod-1']);
  const state = await store.readJson('image-pod.json', {});
  assert.equal(state.podId, '');
  assert.ok(state.autoStoppedAt > 0);
  assert.equal(await imageGen.currentPodId(), '');
  await cleanup();
});

test('刚用过或有排队任务时不停机', async () => {
  const { store, imageGen, calls, cleanup } = await setup();
  await store.writeJson('image-pod.json', { podId: 'pod-1', startedAt: Date.now() - 40 * MINUTE });
  imageGen.lastUsedAt = Date.now() - 1000;
  assert.equal(await imageGen.stopIfIdle(), null);

  imageGen.lastUsedAt = Date.now() - 20 * MINUTE;
  assert.equal(await imageGen.stopIfIdle({ isBusy: () => true }), null);

  assert.deepEqual(calls.terminated, []);
  assert.equal(await imageGen.currentPodId(), 'pod-1');
  await cleanup();
});

test('空闲阈值设 0 时从不自动停机', async () => {
  const { store, imageGen, calls, cleanup } = await setup({ config: { idleStopMs: 0 } });
  await store.writeJson('image-pod.json', { podId: 'pod-1', startedAt: Date.now() - 40 * MINUTE });
  imageGen.lastUsedAt = Date.now() - 40 * MINUTE;

  assert.equal(await imageGen.stopIfIdle(), null);
  assert.equal(imageGen.startIdleWatcher(), null);
  assert.deepEqual(calls.terminated, []);
  await cleanup();
});

test('外部 ComfyUI 模式下不碰 pod', async () => {
  const { store, imageGen, cleanup } = await setup({ config: { comfyUrlOverride: 'http://fake' } });
  await store.writeJson('image-pod.json', { podId: 'pod-1', startedAt: Date.now() - 40 * MINUTE });
  imageGen.lastUsedAt = Date.now() - 40 * MINUTE;

  assert.equal(await imageGen.stopIfIdle(), null);
  await cleanup();
});

test('startIdleWatcher 只启动一次并返回同一个定时器', async () => {
  const { imageGen, cleanup } = await setup();
  const timer = imageGen.startIdleWatcher({ intervalMs: 1000 });
  assert.ok(timer);
  assert.equal(imageGen.startIdleWatcher({ intervalMs: 1000 }), timer);
  clearInterval(timer);
  imageGen.idleTimer = null;
  await cleanup();
});
