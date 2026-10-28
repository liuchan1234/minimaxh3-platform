import assert from 'node:assert/strict';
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
  comfyPollMs: 20,
  podId: 'pod-1',
  comfyUrlOverride: 'http://fake'
};

const JOB_ID = 'b88842b4-1111-2222-3333-444455556666';

function makeJob(patch = {}) {
  return {
    id: JOB_ID,
    kind: 'single',
    createdAt: 1,
    updatedAt: 1,
    status: 'generating',
    prompt: '一只猫在雨里奔跑',
    params: { duration: 4, megapixels: 0.6 },
    media: { images: [], audios: [], video: null },
    comfyPromptId: 'prompt-1',
    result: null,
    error: null,
    ...patch
  };
}

const outputEntry = {
  status: { status_str: 'success', messages: [] },
  outputs: { 364: { gifs: [{ filename: 'H3_b88842b4__00001-audio.mp4', subfolder: '', type: 'output' }] } }
};

function makeComfy(overrides = {}) {
  return {
    baseUrl: 'http://fake',
    isReady: async () => true,
    history: async (promptId) => ({ [promptId]: outputEntry }),
    historyRecent: async () => ({}),
    queue: async () => ({ queue_running: [], queue_pending: [] }),
    download: async () => ({ arrayBuffer: async () => Buffer.from('mp4-bytes') }),
    ...overrides
  };
}

async function setup({ jobs, comfy = makeComfy(), runpod = null, cfg = config }) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-resume-'));
  const store = new Store(dir);
  await store.init();
  await store.writeJson('jobs.json', { jobs });
  const manager = new JobManager({
    store,
    runpod,
    comfyFactory: () => comfy,
    template: {},
    config: cfg
  });
  return { dir, store, manager, comfy };
}

// The manager's background pump can still be writing when a test ends; on
// Windows that surfaces as EBUSY on rmdir, so retry briefly.
async function cleanup(dir) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fsp.rm(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (attempt >= 20) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
}

async function waitFor(fn, timeout = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('waitFor 超时');
}

test('重启后已提交的任务从 ComfyUI 历史里续跑完成', async () => {
  const { dir, store, manager } = await setup({ jobs: [makeJob()] });
  await manager.init();

  const job = await waitFor(() => {
    const current = manager.get(JOB_ID);
    return ['done', 'interrupted', 'failed'].includes(current?.status) ? current : null;
  });

  assert.equal(job.status, 'done');
  assert.equal(job.error, null);
  assert.equal(job.comfyPromptId, 'prompt-1');
  assert.equal(job.result.filename, 'H3_b88842b4__00001-audio.mp4');
  assert.equal(job.result.size, 'mp4-bytes'.length);
  assert.equal(await fsp.readFile(store.path('results', `${JOB_ID}.mp4`), 'utf8'), 'mp4-bytes');
  await cleanup(dir);
});

test('没开始过的排队任务保持排队，不会被标成续跑', async () => {
  const { dir, manager } = await setup({ jobs: [makeJob({ status: 'queued', comfyPromptId: null })] });
  manager.pump = () => {};
  await manager.init();

  const job = manager.get(JOB_ID);
  assert.equal(job.status, 'queued');
  assert.equal(job.resume, undefined);
  await cleanup(dir);
});

test('pod 已停止时不续跑、也不会偷偷再租一台', async () => {
  const cfg = { ...config, comfyUrlOverride: '' };
  const calls = { ensureRunning: 0, getPod: 0, comfy: 0 };
  const runpod = {
    getPod: async () => {
      calls.getPod += 1;
      return { desiredStatus: 'EXITED' };
    },
    ensureRunning: async () => {
      calls.ensureRunning += 1;
      return 'pod-new';
    }
  };
  const { dir, manager } = await setup({
    jobs: [makeJob()],
    cfg,
    runpod,
    comfy: makeComfy()
  });
  await manager.init();

  const job = await waitFor(() => {
    const current = manager.get(JOB_ID);
    return current?.status === 'interrupted' ? current : null;
  });

  assert.match(job.error, /GPU 已停止/);
  assert.equal(calls.getPod, 1);
  assert.equal(calls.ensureRunning, 0);
  await cleanup(dir);
});

test('comfyPromptId 丢失时按输出前缀从历史里找回任务', async () => {
  const comfy = makeComfy({
    history: async (promptId) =>
      promptId === 'found-by-prefix' ? { 'found-by-prefix': outputEntry } : {},
    historyRecent: async () => ({
      'found-by-prefix': {
        prompt: [0, 'found-by-prefix', { 364: { inputs: { filename_prefix: 'H3_b88842b4_' } } }],
        ...outputEntry
      },
      'someone-else': {
        prompt: [0, 'someone-else', { 364: { inputs: { filename_prefix: 'H3_ffffffff_' } } }],
        ...outputEntry
      }
    })
  });
  const { dir, manager } = await setup({ jobs: [makeJob({ comfyPromptId: null })], comfy });
  await manager.init();

  const job = await waitFor(() => {
    const current = manager.get(JOB_ID);
    return ['done', 'interrupted', 'failed'].includes(current?.status) ? current : null;
  });

  assert.equal(job.status, 'done');
  assert.equal(job.comfyPromptId, 'found-by-prefix');
  assert.equal(job.result.filename, 'H3_b88842b4__00001-audio.mp4');
  await cleanup(dir);
});

test('prompt 还在队列里时不会被误判成丢失', async () => {
  const comfy = makeComfy({
    history: async () => ({}),
    queue: async () => ({ queue_running: [[1, 'prompt-1', {}, {}, []]], queue_pending: [] })
  });
  const { dir, manager } = await setup({ jobs: [], comfy });
  const output = await manager.pollGeneration(comfy, 'prompt-1', Date.now() + 150, () => false, { detectMissing: true });
  assert.equal(output, null);
  await cleanup(dir);
});

test('队列和历史里都没有该 prompt 时提前结束等待', async () => {
  const comfy = makeComfy({
    history: async () => ({}),
    queue: async () => ({ queue_running: [], queue_pending: [] })
  });
  const { dir, manager } = await setup({ jobs: [], comfy });
  await assert.rejects(
    () => manager.pollGeneration(comfy, 'prompt-1', Date.now() + 5000, () => false, { detectMissing: true }),
    (err) => err.missingPrompt === true
  );
  await cleanup(dir);
});

test('历史中断的任务开机时再查一次，能找回就改成完成', async () => {
  const { dir, store, manager } = await setup({
    jobs: [makeJob({ status: 'interrupted', error: '服务重启，任务已中断', finishedAt: Date.now() - 60_000 })]
  });
  await manager.init();

  const job = await waitFor(() => {
    const current = manager.get(JOB_ID);
    return ['done', 'interrupted', 'failed'].includes(current?.status) ? current : null;
  });

  assert.equal(job.status, 'done');
  assert.equal(job.error, null);
  assert.equal(job.recoverAttempted, true);
  assert.equal(await fsp.readFile(store.path('results', `${JOB_ID}.mp4`), 'utf8'), 'mp4-bytes');
  await cleanup(dir);
});

test('补查过的中断任务不会每次开机都重试', async () => {
  let calls = 0;
  const comfy = makeComfy({
    history: async () => {
      calls += 1;
      return {};
    }
  });
  const { dir, manager } = await setup({
    jobs: [
      makeJob({
        status: 'interrupted',
        error: '服务重启后 GPU 已停止，任务未能续跑，请重新提交',
        finishedAt: Date.now() - 60_000,
        recoverAttempted: true
      })
    ],
    comfy
  });
  manager.pump = () => {};
  await manager.init();

  const job = manager.get(JOB_ID);
  assert.equal(job.status, 'interrupted');
  assert.equal(calls, 0);
  await cleanup(dir);
});

test('太久以前的中断任务不再补查', async () => {
  let calls = 0;
  const comfy = makeComfy({
    history: async () => {
      calls += 1;
      return {};
    }
  });
  const { dir, manager } = await setup({
    jobs: [makeJob({ status: 'interrupted', finishedAt: Date.now() - 3 * 24 * 60 * 60 * 1000 })],
    comfy
  });
  manager.pump = () => {};
  await manager.init();

  assert.equal(manager.get(JOB_ID).status, 'interrupted');
  assert.equal(calls, 0);
  await cleanup(dir);
});
