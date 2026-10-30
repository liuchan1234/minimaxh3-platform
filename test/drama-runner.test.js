import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CharacterLibrary } from '../src/lib/characters.js';
import { DramaRunner } from '../src/lib/drama-runner.js';
import { DramaManager } from '../src/lib/drama.js';
import { Store } from '../src/lib/store.js';

const config = {
  hourlyUsd: 0.89,
  maxStoryChars: 12_000,
  drama: {
    maxShots: 10,
    maxProjectSeconds: 60,
    maxCharacters: 6,
    characterImagesPerShot: 2,
    concatMode: 'auto',
    chainMode: 'video',
    shotMaxRuntimeMs: 1_200_000,
    projectMaxRuntimeMs: 10_800_000
  }
};

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(32, 1)
]);

const storyboard = (count = 2) => ({
  title: '测试',
  synopsis: '梗概',
  style: '冷色',
  warnings: [],
  shots: Array.from({ length: count }, (_, index) => ({
    prompt: `第${index + 1}镜`,
    duration: 4,
    characterIds: [],
    dialogue: '',
    sound: ''
  }))
});

async function setup({ generateClip, assemble, dramaConfig } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-runner-'));
  const store = new Store(dir);
  await store.init();
  const characters = new CharacterLibrary({ store });
  await characters.init();
  const cfg = dramaConfig ? { ...config, drama: { ...config.drama, ...dramaConfig } } : config;
  const drama = new DramaManager({ store, characters, config: cfg });
  await drama.init();

  const calls = { uploads: [], generates: [], touches: [] };
  const fakeComfy = { baseUrl: 'http://fake', isReady: async () => true };
  const jobManager = {
    activeComfy: null,
    resolvedComfy: async () => ({ comfy: fakeComfy, podId: 'pod-1' }),
    waitUntilReady: async () => {},
    uploadEntry: async (comfy, entry, name) => {
      calls.uploads.push({ entry, name });
      return name;
    },
    generateClip: async (args) => {
      calls.generates.push(args);
      if (generateClip) return generateClip(args, calls);
      return { buffer: Buffer.from('fake-mp4'), params: args.params };
    },
    touch: async (job, patch = {}) => {
      Object.assign(job, patch);
      calls.touches.push(patch);
    },
    fail: async (job, message, status = 'failed') => {
      job.status = status;
      job.error = message;
    }
  };

  const ffmpeg = {
    bin: 'ffmpeg',
    isAvailable: async () => true,
    probe: async () => ({ duration: 4, width: 720, height: 1280, hasAudio: true, fps: 24 }),
    assemble: async ({ clips, outPath }) => {
      if (assemble) return assemble({ clips, outPath });
      await fsp.writeFile(outPath, Buffer.concat([Buffer.from('ftyp'), Buffer.alloc(16)]));
      return { duration: clips.length * 4, width: 720, height: 1280, hasAudio: true };
    },
    // Raw ffmpeg use: cropping and frame extraction just copy the input so the
    // upload path and name can be asserted; SSIM reports a fixed score.
    run: async (bin, args) => {
      if (args.includes('-lavfi')) {
        return { stdout: '', stderr: 'SSIM Y:0.93 U:0.95 V:0.94 All:0.912345 (10.57)' };
      }
      const input = args[args.indexOf('-i') + 1];
      await fsp.mkdir(path.dirname(args.at(-1)), { recursive: true });
      await fsp.copyFile(input, args.at(-1));
      return { stdout: '', stderr: '' };
    }
  };

  const runner = new DramaRunner({ drama, characters, ffmpeg, config: cfg });
  return {
    dir, store, characters, drama, runner, calls, jobManager, ffmpeg,
    cleanup: () => fsp.rm(dir, { recursive: true, force: true })
  };
}

function makeJob(project, extra = {}) {
  return {
    id: 'job-1',
    kind: 'drama',
    projectId: project.id,
    status: 'queued',
    progress: { completed: 0, total: project.shots.length },
    cancelRequested: false,
    ...extra
  };
}

test('逐镜生成并拼接成片', async () => {
  const { drama, runner, jobManager, calls, cleanup } = await setup();
  const project = await drama.create({ story: '故事', storyboard: storyboard(2) });
  const job = makeJob(project);

  await runner.run(job, jobManager);

  assert.equal(project.status, 'done');
  assert.equal(project.shots.every((shot) => shot.status === 'done'), true);
  assert.equal(job.status, 'done');
  assert.equal(job.progress.completed, 2);
  assert.ok(project.result.size > 0);
  assert.ok((await fsp.stat(drama.finalPath(project.id))).size > 0);
  assert.equal(calls.generates.length, 2);
  assert.deepEqual(calls.generates[0].params.seed, project.shots[0].seed);
  await cleanup();
});

test('角色定妆图只上传一次并作为参考图传入', async () => {
  const { drama, characters, runner, jobManager, calls, cleanup } = await setup();
  const character = await characters.create({ name: '苏晚', description: '医生' });
  const temp = path.join(characters.store.path('characters', '.tmp'), 'a.png');
  await fsp.writeFile(temp, PNG);
  await characters.addImageFromPath(character.id, temp, 'a.png');

  const project = await drama.create({
    story: '故事',
    characterIds: [character.id],
    storyboard: {
      ...storyboard(2),
      shots: storyboard(2).shots.map((shot) => ({ ...shot, characterIds: [character.id] }))
    }
  });
  const job = makeJob(project);
  await runner.run(job, jobManager);

  assert.equal(calls.uploads.length, 1);
  assert.ok(calls.uploads[0].entry.filePath);
  assert.equal(calls.generates.length, 2);
  assert.equal(calls.generates[0].images.length, 1);
  assert.equal(calls.generates[1].images.length, 1);
  await cleanup();
});

test('六视图角色板按景别裁成单视图再上传', async () => {
  const { drama, characters, runner, jobManager, calls, cleanup } = await setup();
  const sheetViews = ['head_front', 'head_three_quarter', 'head_back', 'body_front', 'body_three_quarter', 'body_back'];
  const character = await characters.create({
    name: '医生',
    description: '白大褂',
    sheetLayout: '2x3',
    sheetViews
  });
  const temp = path.join(characters.store.path('characters', '.tmp'), 'sheet.png');
  await fsp.writeFile(temp, PNG);
  await characters.addImageFromPath(character.id, temp, 'sheet.png', { view: 'sheet' });

  const board = storyboard(1);
  board.shots[0].characterIds = [character.id];
  board.shots[0].framing = '特写';
  const project = await drama.create({ story: '故事', characterIds: [character.id], storyboard: board });
  await runner.run(makeJob(project), jobManager);

  assert.equal(calls.uploads.length, 1);
  assert.match(calls.uploads[0].name, /-head_front\.png$/);
  assert.match(calls.uploads[0].entry.filePath, /[\\/]crops[\\/].+-head_front\.png$/);
  assert.match(calls.generates[0].prompt, /cropped from a 2x3 six-view character sheet/);
  assert.equal(project.status, 'done');
  await cleanup();
});

test('同场景相邻镜头把上一镜成片作为 ref_video_0', async () => {
  const { drama, runner, jobManager, calls, cleanup } = await setup();
  const board = storyboard(2);
  board.shots = board.shots.map((item) => ({ ...item, subjectKeys: ['scene:客厅-夜'] }));
  board.assetPlan = { subjects: [{ key: 'scene:客厅-夜', kind: 'scene', name: '客厅-夜' }] };
  const project = await drama.create({ story: '故事', storyboard: board });
  const job = makeJob(project);
  await runner.run(job, jobManager);

  assert.equal(calls.generates[0].video, null);
  assert.equal(
    calls.generates[1].video,
    `drama_${project.id.replace(/-/g, '').slice(0, 8)}_${project.shots[0].id.replace(/-/g, '').slice(0, 8)}_prev.mp4`
  );
  assert.equal(calls.uploads.length, 1);
  assert.equal(calls.uploads[0].entry.filePath, drama.clipPath(project.id, project.shots[0].id));
  assert.doesNotMatch(calls.generates[0].prompt, /ref_video_0/);
  assert.match(calls.generates[1].prompt, /ref_video_0/);
  assert.equal(project.status, 'done');
  await cleanup();
});

test('同场景同景别：auto 模式用上一镜末帧作参考图开画', async () => {
  const { drama, runner, jobManager, calls, cleanup } = await setup({ dramaConfig: { chainMode: 'auto' } });
  const board = storyboard(2);
  board.shots = board.shots.map((item) => ({
    ...item,
    subjectKeys: ['scene:客厅-夜'],
    framing: '全景',
    angle: '正面'
  }));
  board.assetPlan = { subjects: [{ key: 'scene:客厅-夜', kind: 'scene', name: '客厅-夜' }] };
  const project = await drama.create({ story: '故事', storyboard: board });
  await runner.run(makeJob(project), jobManager);

  // Frame mode reserves an image slot for the anchor instead of ref_video_0.
  assert.equal(calls.generates[1].video, null);
  assert.equal(calls.generates[1].images.length, 1);
  assert.match(calls.uploads[0].name, /_last\.png$/);
  assert.equal(calls.uploads[0].entry.filePath, drama.store.path('drama', 'frames', `${project.shots[0].id}-last.png`));
  assert.match(calls.generates[1].prompt, /<Picture 1> is the last frame of the previous shot/);
  assert.match(calls.generates[1].prompt, /第一个画面必须与 <Picture 1>/);
  assert.doesNotMatch(calls.generates[1].prompt, /ref_video_0/);
  assert.equal(project.shots[1].result.anchor.mode, 'frame');
  assert.equal(project.shots[1].result.anchor.similarity, 0.912345);
  assert.equal(project.status, 'done');
  await cleanup();
});

test('同场景换景别：auto 模式改用参考视频而不是末帧', async () => {
  const { drama, runner, jobManager, calls, cleanup } = await setup({ dramaConfig: { chainMode: 'auto' } });
  const board = storyboard(2);
  board.shots = board.shots.map((item, index) => ({
    ...item,
    subjectKeys: ['scene:客厅-夜'],
    framing: index === 0 ? '全景' : '特写'
  }));
  board.assetPlan = { subjects: [{ key: 'scene:客厅-夜', kind: 'scene', name: '客厅-夜' }] };
  const project = await drama.create({ story: '故事', storyboard: board });
  await runner.run(makeJob(project), jobManager);

  assert.match(calls.generates[1].video, /_prev\.mp4$/);
  assert.doesNotMatch(calls.generates[1].prompt, /last frame of the previous shot/);
  assert.equal(project.shots[1].result.anchor.mode, 'video');
  await cleanup();
});

test('分镜写明 continuous 时即使换了景别也用末帧开画', async () => {
  const { drama, runner, jobManager, calls, cleanup } = await setup({ dramaConfig: { chainMode: 'auto' } });
  const board = storyboard(2);
  board.shots = board.shots.map((item, index) => ({
    ...item,
    subjectKeys: ['scene:客厅-夜'],
    framing: index === 0 ? '全景' : '特写',
    transition: index === 0 ? 'cut' : 'continuous'
  }));
  board.assetPlan = { subjects: [{ key: 'scene:客厅-夜', kind: 'scene', name: '客厅-夜' }] };
  const project = await drama.create({ story: '故事', storyboard: board });
  await runner.run(makeJob(project), jobManager);

  assert.equal(calls.generates[1].video, null);
  assert.match(calls.generates[1].prompt, /last frame of the previous shot/);
  await cleanup();
});

test('分镜写明 cut 时即使景别相同也走参考视频', async () => {
  const { drama, runner, jobManager, calls, cleanup } = await setup({ dramaConfig: { chainMode: 'auto' } });
  const board = storyboard(2);
  board.shots = board.shots.map((item) => ({
    ...item,
    subjectKeys: ['scene:客厅-夜'],
    framing: '全景',
    angle: '平视',
    transition: 'cut'
  }));
  board.assetPlan = { subjects: [{ key: 'scene:客厅-夜', kind: 'scene', name: '客厅-夜' }] };
  const project = await drama.create({ story: '故事', storyboard: board });
  await runner.run(makeJob(project), jobManager);

  assert.match(calls.generates[1].video, /_prev\.mp4$/);
  assert.doesNotMatch(calls.generates[1].prompt, /last frame of the previous shot/);
  await cleanup();
});

test('chainMode=off 时相邻镜头互不参考', async () => {
  const { drama, runner, jobManager, calls, cleanup } = await setup({ dramaConfig: { chainMode: 'off' } });
  const board = storyboard(2);
  board.shots = board.shots.map((item) => ({ ...item, subjectKeys: ['scene:客厅-夜'], framing: '全景' }));
  board.assetPlan = { subjects: [{ key: 'scene:客厅-夜', kind: 'scene', name: '客厅-夜' }] };
  const project = await drama.create({ story: '故事', storyboard: board });
  await runner.run(makeJob(project), jobManager);

  assert.equal(calls.uploads.length, 0);
  assert.equal(calls.generates[1].video, null);
  assert.equal(calls.generates[1].images.length, 0);
  assert.equal(project.shots[1].result.anchor, null);
  await cleanup();
});

test('换场景时不承接上一镜', async () => {
  const { drama, runner, jobManager, calls, cleanup } = await setup();
  const board = storyboard(2);
  board.shots[0].subjectKeys = ['scene:客厅-夜'];
  board.shots[1].subjectKeys = ['scene:天台-雨夜'];
  board.assetPlan = {
    subjects: [
      { key: 'scene:客厅-夜', kind: 'scene', name: '客厅-夜' },
      { key: 'scene:天台-雨夜', kind: 'scene', name: '天台-雨夜' }
    ]
  };
  const project = await drama.create({ story: '故事', storyboard: board });
  const job = makeJob(project);
  await runner.run(job, jobManager);

  assert.equal(calls.generates[1].video, null);
  assert.equal(calls.uploads.length, 0);
  assert.doesNotMatch(calls.generates[1].prompt, /ref_video_0/);
  await cleanup();
});

test('继续运行时跳过已完成镜头', async () => {
  const { drama, runner, jobManager, calls, cleanup } = await setup();
  const project = await drama.create({ story: '故事', storyboard: storyboard(2) });
  const first = project.shots[0];
  const dir = drama.clipDir(project.id);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(drama.clipPath(project.id, first.id), Buffer.from('old-clip'));
  Object.assign(first, {
    status: 'done',
    attempts: 1,
    result: {
      storedName: `drama/clips/${project.id}/${first.id}.mp4`,
      size: 8, duration: 4, width: 720, height: 1280, hasAudio: true
    }
  });
  await drama.persist();

  const job = makeJob(project);
  await runner.run(job, jobManager);

  assert.equal(calls.generates.length, 1);
  assert.equal(project.shots[0].status, 'done');
  assert.equal(project.shots[0].attempts, 1);
  assert.equal(project.status, 'done');
  assert.equal(job.progress.completed, 2);
  await cleanup();
});

test('单镜失败会重试一次，第二次成功则继续', async () => {
  let attempts = 0;
  const { drama, runner, jobManager, cleanup } = await setup({
    generateClip: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('显存不足');
      return { buffer: Buffer.from('ok'), params: {} };
    }
  });
  const project = await drama.create({ story: '故事', storyboard: storyboard(1) });
  const job = makeJob(project);
  await runner.run(job, jobManager);

  assert.equal(attempts, 2);
  assert.equal(project.status, 'done');
  assert.equal(project.shots[0].attempts, 2);
  await cleanup();
});

test('两次失败后项目 failed，保留已完成镜头', async () => {
  let attempts = 0;
  const { drama, runner, jobManager, cleanup } = await setup({
    generateClip: async () => {
      attempts += 1;
      if (attempts > 1) throw new Error('执行失败');
      return { buffer: Buffer.from('ok'), params: {} };
    }
  });
  const project = await drama.create({ story: '故事', storyboard: storyboard(2) });
  const job = makeJob(project);
  await runner.run(job, jobManager);

  assert.equal(project.status, 'failed');
  assert.equal(project.shots[0].status, 'done');
  assert.equal(project.shots[1].status, 'failed');
  assert.match(project.error, /第 2 镜生成失败/);
  assert.equal(job.status, 'failed');
  assert.ok((await fsp.stat(drama.clipPath(project.id, project.shots[0].id))).size > 0);
  await cleanup();
});

test('开始前已取消则项目 canceled，不调用生成', async () => {
  const { drama, runner, jobManager, calls, cleanup } = await setup();
  const project = await drama.create({ story: '故事', storyboard: storyboard(1) });
  const job = makeJob(project, { cancelRequested: true });
  await runner.run(job, jobManager);

  assert.equal(project.status, 'canceled');
  assert.equal(job.status, 'canceled');
  assert.equal(calls.generates.length, 0);
  await cleanup();
});

test('合成中取消不会被写回 done', async () => {
  let env;
  let projectRef;
  env = await setup({
    assemble: async ({ outPath }) => {
      await fsp.writeFile(outPath, 'ftyp');
      projectRef.status = 'canceled';
      projectRef.jobId = null;
      await env.drama.persist();
      return { duration: 8, width: 720, height: 1280, hasAudio: true };
    }
  });
  const project = await env.drama.create({ story: '故事', storyboard: storyboard(1) });
  projectRef = project;
  const job = makeJob(project);

  await env.runner.run(job, env.jobManager);

  assert.equal(project.status, 'canceled');
  assert.equal(project.result, null);
  assert.equal(job.status, 'canceled');
  await assert.rejects(fsp.access(env.drama.finalPath(project.id)));
  await env.cleanup();
});

test('合成失败时项目 failed 但保留镜头文件', async () => {
  const { drama, runner, jobManager, cleanup } = await setup({
    assemble: async ({ outPath }) => {
      await fsp.writeFile(outPath, 'bad');
      throw new Error('时长异常');
    }
  });
  const project = await drama.create({ story: '故事', storyboard: storyboard(1) });
  const job = makeJob(project);
  await runner.run(job, jobManager);

  assert.equal(project.status, 'failed');
  assert.match(project.error, /合成失败：时长异常/);
  assert.equal(project.result, null);
  assert.equal(job.status, 'failed');
  assert.ok((await fsp.stat(drama.clipPath(project.id, project.shots[0].id))).size > 0);
  await cleanup();
});
