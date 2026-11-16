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
const editTemplate = JSON.parse(
  await fsp.readFile(path.join(here, '..', 'workflows', 'qwen-image-edit-2509-api.json'), 'utf8')
);

const MINUTE = 60_000;

async function setup({ config = {}, runpod = null, comfy = null, edit = null } = {}) {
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
    editTemplate: edit,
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

test('有参考图时先上传再提交编辑工作流', async () => {
  const uploads = [];
  const submitted = [];
  const comfy = {
    isReady: async () => true,
    upload: async (filePath, filename) => {
      uploads.push({ filePath, filename });
      return { name: 'uploaded-reference.png' };
    },
    submit: async (prompt) => {
      submitted.push(prompt);
      return 'pid-1';
    },
    history: async () => ({
      'pid-1': {
        status: { status_str: 'success' },
        outputs: { 12: { images: [{ filename: 'qwen/edit_00001_.png' }] } }
      }
    }),
    download: async () => ({ arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer })
  };
  const { imageGen, cleanup } = await setup({
    config: { comfyUrlOverride: 'http://fake' },
    comfy,
    edit: editTemplate
  });

  const result = await imageGen.generate({
    prompt: '换成青灰色官服',
    width: 1056,
    height: 1584,
    references: [{ filePath: '/tmp/ref.png', filename: 'ref.png' }]
  });

  assert.equal(imageGen.editEnabled, true);
  assert.deepEqual(uploads, [{ filePath: '/tmp/ref.png', filename: 'ref.png' }]);
  const graph = submitted[0];
  const load = Object.values(graph).find((node) => node.class_type === 'LoadImage');
  assert.equal(load.inputs.image, 'uploaded-reference.png');
  const positive = Object.values(graph)
    .find((node) => node.class_type === 'TextEncodeQwenImageEditPlus' && node.inputs.prompt === '换成青灰色官服');
  assert.ok(positive);
  assert.equal(result.params.mode, 'edit');
  assert.equal(result.params.referenceCount, 1);
  await cleanup();
});

test('部署默认采样参数生效：cfg>1、负向词进入编码器、LoRA 被旁路', async () => {
  const submitted = [];
  const comfy = {
    isReady: async () => true,
    submit: async (prompt) => {
      submitted.push(prompt);
      return 'pid-1';
    },
    history: async () => ({
      'pid-1': {
        status: { status_str: 'success' },
        outputs: { 9: { images: [{ filename: 'qwen/asset_00001_.png' }] } }
      }
    }),
    download: async () => ({ arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer })
  };
  const { imageGen, cleanup } = await setup({
    config: { comfyUrlOverride: 'http://fake', steps: 30, cfg: 3.5, loraName: '' },
    comfy
  });

  const result = await imageGen.generate({ prompt: '角色设定图', negative: '真人照片' });

  const nodes = Object.values(submitted[0]);
  const sampler = nodes.find((node) => node.class_type === 'KSampler');
  assert.equal(sampler.inputs.steps, 30);
  assert.equal(sampler.inputs.cfg, 3.5);
  assert.equal(nodes.some((node) => node.class_type === 'LoraLoaderModelOnly'), false);
  assert.ok(
    nodes.some((node) => node.class_type === 'CLIPTextEncode' && node.inputs.text === '真人照片'),
    '负向提示词没有进入负向编码器'
  );
  assert.equal(result.params.cfg, 3.5);
  await cleanup();
});

test('调用方显式步数/CFG 覆盖部署默认，Lightning 快速稿仍可用', async () => {
  const submitted = [];
  const comfy = {
    isReady: async () => true,
    submit: async (prompt) => {
      submitted.push(prompt);
      return 'pid-1';
    },
    history: async () => ({
      'pid-1': {
        status: { status_str: 'success' },
        outputs: { 9: { images: [{ filename: 'qwen/asset_00001_.png' }] } }
      }
    }),
    download: async () => ({ arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer })
  };
  const { imageGen, cleanup } = await setup({
    config: {
      comfyUrlOverride: 'http://fake',
      steps: 30,
      cfg: 3.5,
      loraName: 'Qwen-Image-2512-Lightning-4steps-V1.0-fp32.safetensors'
    },
    comfy
  });

  await imageGen.generate({ prompt: 'x', steps: 4, cfg: 1 });

  const nodes = Object.values(submitted[0]);
  const sampler = nodes.find((node) => node.class_type === 'KSampler');
  assert.equal(sampler.inputs.steps, 4);
  assert.equal(sampler.inputs.cfg, 1);
  assert.equal(nodes.some((node) => node.class_type === 'LoraLoaderModelOnly'), true);
  await cleanup();
});

test('编辑链路用独立的步数/CFG（cfg>1）并旁路编辑 LoRA', async () => {
  const submitted = [];
  const comfy = {
    isReady: async () => true,
    upload: async () => ({ name: 'uploaded-reference.png' }),
    submit: async (prompt) => {
      submitted.push(prompt);
      return 'pid-1';
    },
    history: async () => ({
      'pid-1': {
        status: { status_str: 'success' },
        outputs: { 12: { images: [{ filename: 'qwen/edit_00001_.png' }] } }
      }
    }),
    download: async () => ({ arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer })
  };
  const { imageGen, cleanup } = await setup({
    config: {
      comfyUrlOverride: 'http://fake',
      steps: 30,
      cfg: 3.5,
      editSteps: 20,
      editCfg: 2.5,
      editLoraName: ''
    },
    comfy,
    edit: editTemplate
  });

  const result = await imageGen.generate({
    prompt: '换成青灰色官服',
    negative: '真人照片',
    references: [{ filePath: '/tmp/ref.png', filename: 'ref.png' }]
  });

  const nodes = Object.values(submitted[0]);
  const sampler = nodes.find((node) => node.class_type === 'KSampler');
  assert.equal(sampler.inputs.steps, 20);
  assert.equal(sampler.inputs.cfg, 2.5);
  assert.equal(nodes.some((node) => node.class_type === 'LoraLoaderModelOnly'), false);
  assert.ok(nodes.some(
    (node) => node.class_type === 'TextEncodeQwenImageEditPlus' && node.inputs.prompt === '真人照片'
  ));
  assert.equal(result.params.cfg, 2.5);
  await cleanup();
});

test('没有编辑工作流时拒绝参考图生图，不退回静默文生图', async () => {
  const { imageGen, cleanup } = await setup({ config: { comfyUrlOverride: 'http://fake' } });
  assert.equal(imageGen.editEnabled, false);
  await assert.rejects(
    imageGen.generate({ prompt: 'x', references: [{ filePath: '/tmp/ref.png' }] }),
    /参考图生图未配置/
  );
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

test('控制接口限流时用 ComfyUI 探活判断生图 pod 状态', async () => {
  const limited = Object.assign(new Error('RunPod API 限流中，约 1203 秒后恢复'), { status: 429 });
  const { imageGen, cleanup } = await setup({
    runpod: { getPod: async () => { throw limited; } },
    config: { podId: 'p1' }
  });
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => ({ ok: true });
    const up = await imageGen.status();
    assert.equal(up.status, 'running');
    assert.match(up.warning, /限流/);

    // Nothing answers on the proxy either: report "limited" rather than
    // pretending the pod is stopped (it may be booting or running).
    globalThis.fetch = async () => ({ ok: false });
    const unknown = await imageGen.status();
    assert.equal(unknown.status, 'limited');
  } finally {
    globalThis.fetch = original;
    await cleanup();
  }
});
