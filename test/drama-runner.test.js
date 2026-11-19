import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CharacterLibrary } from '../src/lib/characters.js';
import { DramaRunner } from '../src/lib/drama-runner.js';
import { DramaManager } from '../src/lib/drama.js';
import { resolveShotReferences } from '../src/lib/drama-refs.js';
import { directionSignature } from '../src/lib/prompt-director.js';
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
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64, 1)]);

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

async function setup({ generateClip, assemble, dramaConfig, promptDirector = null } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-runner-'));
  const store = new Store(dir);
  await store.init();
  const characters = new CharacterLibrary({ store });
  await characters.init();
  const cfg = dramaConfig ? { ...config, drama: { ...config.drama, ...dramaConfig } } : config;
  const drama = new DramaManager({ store, characters, config: cfg, promptDirector });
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

  const runner = new DramaRunner({ drama, characters, ffmpeg, config: cfg, promptDirector });
  return {
    dir, store, characters, drama, runner, calls, jobManager, ffmpeg,
    cleanup: () => fsp.rm(dir, { recursive: true, force: true })
  };
}

async function voiceCharacter(characters, name = '苏晚') {
  const character = await characters.create({ name });
  const imageTemp = path.join(characters.store.path('characters', '.tmp'), `${name}.png`);
  await fsp.writeFile(imageTemp, PNG);
  await characters.addImageFromPath(character.id, imageTemp, `${name}.png`);
  const audioTemp = path.join(characters.store.path('characters', '.tmp'), `${name}.mp3`);
  await fsp.writeFile(audioTemp, MP3);
  await characters.addAudioFromPath(character.id, audioTemp, `${name}.mp3`);
  return character;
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

async function manualProject(drama, count = 2) {
  const project = await drama.create({
    story: '故事',
    mode: 'manual',
    storyboard: storyboard(count)
  });
  project.stage = 'videos';
  for (const item of project.shots) {
    item.promptFinal = `用户确认的最终提示词 ${item.index}`;
  }
  await drama.persist();
  return project;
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

test('说话角色的参考音频每项目只上传一次并传给生成', async () => {
  const { drama, characters, runner, jobManager, calls, cleanup } = await setup();
  const character = await voiceCharacter(characters);
  const board = storyboard(2);
  board.shots = board.shots.map((shot) => ({
    ...shot,
    characterIds: [character.id],
    dialogue: '你走吧',
    speakerId: character.id
  }));
  const project = await drama.create({ story: '故事', characterIds: [character.id], storyboard: board });
  await runner.run(makeJob(project), jobManager);

  const audioUploads = calls.uploads.filter((upload) => /\.mp3$/.test(upload.name));
  assert.equal(audioUploads.length, 1);
  assert.match(audioUploads[0].name, /^drama_.+_a[0-9a-f]{8}\.mp3$/);
  assert.equal(calls.generates.length, 2);
  assert.deepEqual(calls.generates[0].audios, [audioUploads[0].name]);
  assert.deepEqual(calls.generates[1].audios, [audioUploads[0].name]);
  assert.match(calls.generates[0].prompt, /<Audio 1> is the voice-timbre reference for <Subject 1>\./);
  assert.match(calls.generates[0].prompt, /using the vocal identity and timbre of <Audio 1>/);
  assert.equal(project.status, 'done');
  await cleanup();
});

test('没有台词的镜头不传音频', async () => {
  const { drama, characters, runner, jobManager, calls, cleanup } = await setup();
  const character = await voiceCharacter(characters);
  const board = storyboard(1);
  board.shots[0] = { ...board.shots[0], characterIds: [character.id], dialogue: '' };
  const project = await drama.create({ story: '故事', characterIds: [character.id], storyboard: board });
  await runner.run(makeJob(project), jobManager);

  assert.deepEqual(calls.generates[0].audios, []);
  assert.doesNotMatch(calls.generates[0].prompt, /<Audio/);
  assert.equal(calls.uploads.filter((upload) => /\.mp3$/.test(upload.name)).length, 0);
  await cleanup();
});

test('参考音频文件丢失时镜头失败而不是静默无音频', async () => {
  const { drama, characters, runner, jobManager, calls, cleanup } = await setup();
  const character = await voiceCharacter(characters);
  const board = storyboard(1);
  board.shots[0] = {
    ...board.shots[0],
    characterIds: [character.id],
    dialogue: '你走吧',
    speakerId: character.id
  };
  const project = await drama.create({ story: '故事', characterIds: [character.id], storyboard: board });
  // Simulate the file disappearing after the project snapshot was taken.
  await drama.refreshAssets(project);
  const audio = project.characters[0].audios[0];
  await fsp.rm(characters.audioPath(character.id, audio.storedName));
  await runner.run(makeJob(project), jobManager);

  assert.equal(project.status, 'failed');
  assert.match(project.error, /角色参考音频丢失/);
  assert.equal(calls.generates.length, 0);
  await cleanup();
});

test('首帧对齐镜头同时带额外图片和参考音频', async () => {
  const { drama, characters, runner, jobManager, calls, cleanup } = await setup({ dramaConfig: { chainMode: 'auto' } });
  const character = await voiceCharacter(characters);
  const board = storyboard(2);
  board.shots = board.shots.map((shot) => ({
    ...shot,
    characterIds: [character.id],
    subjectKeys: ['character:苏晚', 'scene:客厅-夜'],
    dialogue: '你走吧',
    speakerId: character.id,
    framing: '全景',
    angle: '平视'
  }));
  board.assetPlan = {
    subjects: [
      { key: 'character:苏晚', kind: 'character', name: '苏晚', libraryId: character.id },
      { key: 'scene:客厅-夜', kind: 'scene', name: '客厅-夜' }
    ]
  };
  const project = await drama.create({ story: '故事', characterIds: [character.id], storyboard: board });
  await runner.run(makeJob(project), jobManager);

  assert.equal(calls.generates[1].images.length, 2);
  assert.equal(calls.generates[1].audios.length, 1);
  assert.match(calls.generates[1].prompt, /<Picture 2> is the last frame of the previous shot/);
  assert.match(calls.generates[1].prompt, /<Audio 1> is the voice-timbre reference for <Subject 1>/);
  assert.equal(project.status, 'done');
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
  assert.match(calls.generates[0].prompt, /a 2x3 six-view character sheet; use ONLY the head front view, ignore the other five views/);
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
  assert.match(calls.generates[1].prompt, /The first frame of this shot must match <Picture 1> in framing/);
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

const directionFor = (duration) => ({
  summary: 'A tense beat.',
  tone: 'Cold.',
  subjects: [],
  beats: [{
    start: 0,
    end: duration,
    camera: 'medium shot, eye level',
    action: 'she waits without moving',
    performance: 'still and controlled',
    subjects: []
  }],
  dialogue_beats: [],
  soundscape: 'rain',
  music: 'N/A'
});

const runnerRefs = (project, shot) => resolveShotReferences(project, shot, {
  perCharacter: 2,
  maxImages: 9,
  maxAudios: 3,
  cropSheet: true
});

test('导演签名一致的已存导演稿直接复用，不再调用导演', async () => {
  const director = { enabled: true, calls: 0, async direct() { this.calls += 1; return directionFor(4); } };
  const { drama, runner, jobManager, calls, cleanup } = await setup({ promptDirector: director });
  const project = await drama.create({ story: '故事', storyboard: storyboard(1) });
  const scene = project.shots[0];
  scene.direction = directionFor(scene.duration);
  scene.directionSig = directionSignature(project, scene, runnerRefs(project, scene));
  await drama.persist();

  await runner.run(makeJob(project), jobManager);

  assert.equal(director.calls, 0);
  assert.match(calls.generates[0].prompt, /0\.0–4\.0  medium shot, eye level\. she waits without moving\. still and controlled\./);
  assert.equal(project.status, 'done');
  await cleanup();
});

test('分镜变了以后重新请导演写 beat', async () => {
  const director = { enabled: true, calls: 0, async direct() { this.calls += 1; return directionFor(4); } };
  const { drama, runner, jobManager, calls, cleanup } = await setup({ promptDirector: director });
  const project = await drama.create({ story: '故事', storyboard: storyboard(1) });
  project.shots[0].direction = { stale: true };
  project.shots[0].directionSig = 'old-signature';
  await drama.persist();

  await runner.run(makeJob(project), jobManager);

  assert.equal(director.calls, 1);
  assert.equal(project.shots[0].directionSig === 'old-signature', false);
  assert.match(calls.generates[0].prompt, /0\.0–4\.0  medium shot, eye level\. she waits without moving\. still and controlled\./);
  await cleanup();
});

test('导演失败只回退模板，镜头照常生成', async () => {
  const director = { enabled: true, async direct() { throw new Error('DeepSeek 500'); } };
  const { drama, runner, jobManager, calls, cleanup } = await setup({ promptDirector: director });
  const project = await drama.create({ story: '故事', storyboard: storyboard(1) });

  await runner.run(makeJob(project), jobManager);

  assert.equal(project.status, 'done');
  assert.equal(project.shots[0].direction, null);
  assert.doesNotMatch(calls.generates[0].prompt, /At 00:00\.000/);
  assert.match(calls.generates[0].prompt, /^=== SPEC ===/);
  assert.match(calls.generates[0].prompt, /=== SHOT 1 \(0\.0–4\.0s\) ===/);
  assert.ok(project.warnings.some((warning) => warning.includes('导演稿生成失败')));
  await cleanup();
});

test('导演稿的时间轴 warning 进入项目警告并持久化', async () => {
  const warning = '第 1 镜导演稿写到 14.0 秒，已按 4 秒截断';
  const director = {
    enabled: true,
    async direct() {
      return { ...directionFor(4), warnings: [warning] };
    }
  };
  const { drama, runner, jobManager, cleanup } = await setup({ promptDirector: director });
  const project = await drama.create({ story: '故事', storyboard: storyboard(1) });

  await runner.run(makeJob(project), jobManager);

  assert.equal(project.status, 'done');
  assert.ok(project.warnings.includes(warning));
  await cleanup();
});

test('自动模式开机前自动采用最新定妆图', async () => {
  const { drama, characters, runner, jobManager, calls, cleanup } = await setup();
  const character = await voiceCharacter(characters, '苏晚');
  const board = storyboard(1);
  board.shots[0] = { ...board.shots[0], characterIds: [character.id], dialogueLines: [] };
  board.assetPlan = {
    subjects: [{
      key: 'character:苏晚', kind: 'character', name: '苏晚',
      libraryId: character.id, approvedImageId: null, usedInShots: [1]
    }]
  };
  const project = await drama.create({
    story: '故事',
    mode: 'auto',
    characterIds: [character.id],
    storyboard: board
  });

  await runner.run(makeJob(project), jobManager);

  const latest = characters.get(character.id).images.at(-1).id;
  assert.equal(project.assetPlan.subjects[0].approvedImageId, latest);
  assert.match(calls.generates[0].prompt, /<Picture 1>/);
  assert.doesNotMatch(calls.generates[0].prompt, /<Picture 2>/);
  await cleanup();
});

test('一镜多句台词：每个说话人的音频各上传一次并按顺序传入', async () => {
  const { drama, characters, runner, jobManager, calls, cleanup } = await setup();
  const su = await voiceCharacter(characters, '苏晚');
  const lu = await voiceCharacter(characters, '陆沉');
  const board = storyboard(1);
  board.shots[0] = {
    ...board.shots[0],
    characterIds: [su.id, lu.id],
    dialogueLines: [
      { speakerId: su.id, speakerName: '苏晚', text: '第一句。', delivery: '低声' },
      { speakerId: lu.id, speakerName: '陆沉', text: '第二句。', delivery: '' }
    ]
  };
  const project = await drama.create({
    story: '故事',
    characterIds: [su.id, lu.id],
    storyboard: board
  });

  await runner.run(makeJob(project), jobManager);

  const audioUploads = calls.uploads.filter((upload) => upload.name.endsWith('.mp3'));
  assert.equal(audioUploads.length, 2);
  assert.equal(new Set(audioUploads.map((upload) => upload.name)).size, 2);
  assert.equal(calls.generates[0].audios.length, 2);
  assert.match(calls.generates[0].prompt, /<Audio 1>/);
  assert.match(calls.generates[0].prompt, /<Audio 2>/);
  assert.match(calls.generates[0].prompt, /第一句。/);
  assert.match(calls.generates[0].prompt, /第二句。/);
  await cleanup();
});

test('manual-batch 生成全部镜头但不自动合成，提示词原样使用', async () => {
  let assembles = 0;
  const { drama, runner, jobManager, calls, cleanup } = await setup({
    assemble: async ({ outPath }) => {
      assembles += 1;
      await fsp.writeFile(outPath, Buffer.from('should-not-exist'));
      return { duration: 8, width: 720, height: 1280, hasAudio: true };
    }
  });
  const project = await manualProject(drama, 2);
  const job = makeJob(project, { mode: 'manual-batch', assemble: false });

  await runner.run(job, jobManager);

  assert.equal(assembles, 0);
  assert.equal(project.stage, 'videos');
  assert.equal(project.status, 'draft');
  assert.equal(project.jobId, null);
  assert.equal(project.result, null);
  assert.equal(project.shots.every((shot) => shot.status === 'done'), true);
  assert.equal(project.shots.every((shot) => shot.result.source === 'generated'), true);
  assert.equal(job.status, 'done');
  assert.deepEqual(job.progress, { completed: 2, total: 2 });
  assert.equal(calls.generates.length, 2);
  assert.equal(calls.generates[1].prompt, project.shots[1].promptFinal);
  assert.equal(calls.generates[1].video, null);
  await assert.rejects(() => fsp.access(drama.finalPath(project.id)), /ENOENT/);
  await cleanup();
});

test('manual-shot 只生成目标镜头，兄弟镜头和成片都不受影响', async () => {
  let assembles = 0;
  const { drama, runner, jobManager, calls, cleanup } = await setup({
    assemble: async ({ outPath }) => {
      assembles += 1;
      await fsp.writeFile(outPath, Buffer.from('should-not-exist'));
      return { duration: 8, width: 720, height: 1280, hasAudio: true };
    }
  });
  const project = await manualProject(drama, 2);
  Object.assign(project.shots[0], {
    status: 'done',
    attempts: 1,
    seed: 111,
    result: { source: 'upload', duration: 4, storedName: 'keep.mp4' }
  });
  Object.assign(project.shots[1], {
    status: 'pending',
    attempts: 0,
    seed: 333,
    result: null
  });
  await drama.persist();

  const job = makeJob(project, {
    mode: 'manual-shot',
    shotId: project.shots[1].id,
    assemble: false,
    progress: { completed: 0, total: 1 }
  });
  await runner.run(job, jobManager);

  assert.equal(assembles, 0);
  assert.equal(calls.generates.length, 1);
  assert.equal(calls.generates[0].params.seed, 333);
  assert.equal(calls.generates[0].prompt, project.shots[1].promptFinal);
  assert.equal(calls.generates[0].video, null);
  assert.equal(project.shots[0].status, 'done');
  assert.equal(project.shots[0].seed, 111);
  assert.deepEqual(project.shots[0].result, {
    source: 'upload', duration: 4, storedName: 'keep.mp4'
  });
  assert.equal(project.shots[1].status, 'done');
  assert.equal(project.shots[1].result.source, 'generated');
  assert.equal(project.status, 'draft');
  assert.equal(project.stage, 'videos');
  assert.deepEqual(job.progress, { completed: 1, total: 1 });
  await assert.rejects(() => fsp.access(drama.finalPath(project.id)), /ENOENT/);
  await cleanup();
});

test('manual-batch 失败保留已完成镜头，之后可以用单镜任务补', async () => {
  let attempts = 0;
  const { drama, runner, jobManager, calls, cleanup } = await setup({
    generateClip: async (args) => {
      attempts += 1;
      if (attempts === 2 || attempts === 3) throw new Error('显存不足');
      return { buffer: Buffer.from('ok'), params: args.params };
    }
  });
  const project = await manualProject(drama, 2);
  const firstJob = makeJob(project, { mode: 'manual-batch', assemble: false });
  await runner.run(firstJob, jobManager);

  assert.equal(project.status, 'failed');
  assert.match(project.error, /第 2 镜生成失败/);
  assert.equal(project.shots[0].status, 'done');
  assert.equal(project.shots[0].result.source, 'generated');
  assert.equal(project.shots[1].status, 'failed');
  assert.equal(firstJob.status, 'failed');

  const secondJob = makeJob(project, {
    id: 'job-2',
    mode: 'manual-shot',
    shotId: project.shots[1].id,
    assemble: false,
    progress: { completed: 0, total: 1 }
  });
  await runner.run(secondJob, jobManager);

  assert.equal(attempts, 4);
  assert.equal(project.status, 'draft');
  assert.equal(project.stage, 'videos');
  assert.equal(project.shots[0].status, 'done');
  assert.equal(project.shots[1].status, 'done');
  assert.equal(secondJob.status, 'done');
  assert.equal(calls.generates.length, 4);
  await cleanup();
});
