import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CharacterLibrary } from '../src/lib/characters.js';
import { DramaManager } from '../src/lib/drama.js';
import { H3_TEMPLATE_VERSION } from '../src/lib/h3-template.js';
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
    shotMaxRuntimeMs: 1_200_000,
    projectMaxRuntimeMs: 10_800_000
  }
};

const storyboard = (shots) => ({
  title: '测试短剧',
  synopsis: '梗概',
  style: '冷色',
  warnings: [],
  shots
});

const shot = (patch = {}) => ({
  prompt: '雨夜走廊',
  duration: 6,
  characterIds: [],
  dialogue: '台词',
  sound: '雨声',
  ...patch
});

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(32, 1)
]);
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64, 1)]);

async function setup({ promptDirector = null } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-drama-'));
  const store = new Store(dir);
  await store.init();
  const characters = new CharacterLibrary({ store });
  await characters.init();
  const drama = new DramaManager({ store, characters, config, promptDirector });
  await drama.init();
  return { dir, store, characters, drama, cleanup: () => fsp.rm(dir, { recursive: true, force: true }) };
}

async function addImage(characters, id, name = 'extra.png') {
  const temp = path.join(characters.store.path('characters', '.tmp'), name);
  await fsp.writeFile(temp, PNG);
  return characters.addImageFromPath(id, temp, name);
}

const planSubject = (asset, patch = {}) => ({
  key: `character:${asset.name}`,
  kind: 'character',
  name: asset.name,
  libraryId: asset.id,
  approvedImageId: null,
  usedInShots: [1],
  ...patch
});

async function projectWithCast({ drama, characters, character, mode = 'manual', plan = {} }) {
  const board = storyboard([shot({ characterIds: [character.id], dialogueLines: [] })]);
  board.assetPlan = { subjects: [planSubject(character, plan)] };
  return drama.create({
    story: '雨夜急诊',
    mode,
    characterIds: [character.id],
    storyboard: board
  });
}

const validDirection = (duration = 6) => ({
  // PromptDirector.direct() stamps this; the fake directors in these tests
  // must do the same or recompose treats the direction as pre-template.
  formatVersion: H3_TEMPLATE_VERSION,
  summary: 'A tense beat in a rain-soaked corridor.',
  tone: 'Cold, restrained.',
  subjects: [],
  beats: [{
    start: 0,
    end: duration,
    camera: 'medium shot, eye level',
    action: 'she waits without moving',
    performance: 'still, controlled',
    subjects: []
  }],
  dialogue_beats: [],
  soundscape: 'rain on windows',
  music: 'N/A'
});

async function addCharacterMedia(characters, { image = true, audio = true, name = '苏晚' } = {}) {
  const character = await characters.create({ name });
  if (image) {
    const temp = path.join(characters.store.path('characters', '.tmp'), `${name}.png`);
    await fsp.writeFile(temp, PNG);
    await characters.addImageFromPath(character.id, temp, `${name}.png`);
  }
  if (audio) {
    const temp = path.join(characters.store.path('characters', '.tmp'), `${name}.mp3`);
    await fsp.writeFile(temp, MP3);
    await characters.addAudioFromPath(character.id, temp, `${name}.mp3`);
  }
  return character;
}

test('创建项目生成镜头 id/seed 并计算进度和估算', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({ story: '一个雨夜', storyboard: storyboard([shot(), shot({ duration: 4 })]) });

  assert.equal(project.status, 'draft');
  assert.equal(project.shots.length, 2);
  assert.ok(project.shots[0].id);
  assert.equal(typeof project.shots[0].seed, 'number');
  assert.equal(drama.totalDuration(project), 10);
  assert.deepEqual(drama.progress(project), { completed: 0, total: 2 });
  assert.equal(project.estimate.gpuMinutes, Math.ceil((10 * 32 + 40) / 60));

  const view = drama.publicView(project);
  assert.equal(view.shots[0].index, 1);
  assert.equal(view.shots[0].streamUrl, null);
  await cleanup();
});

test('创建项目保存节奏和 AI 估算，并在摘要/详情中暴露', async () => {
  const { drama, cleanup } = await setup();
  const board = {
    ...storyboard([shot()]),
    pacing: '舒缓',
    estimatedSeconds: 48
  };
  const project = await drama.create({ story: '一个雨夜', storyboard: board });
  assert.equal(project.pacing, '舒缓');
  assert.equal(project.estimatedSeconds, 48);

  const summary = drama.summary(project);
  assert.equal(summary.pacing, '舒缓');
  assert.equal(summary.estimatedSeconds, 48);
  const view = drama.publicView(project);
  assert.equal(view.pacing, '舒缓');
  assert.equal(view.estimatedSeconds, 48);

  await drama.update(project, { pacing: 'fast' });
  assert.equal(project.pacing, '紧凑');
  assert.equal(drama.list().find((item) => item.id === project.id).pacing, '紧凑');
  await cleanup();
});

test('没有节奏和估算的老项目按标准/空值读取', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({ story: '故事', storyboard: storyboard([shot()]) });
  delete project.pacing;
  delete project.estimatedSeconds;

  assert.equal(drama.summary(project).pacing, '标准');
  assert.equal(drama.summary(project).estimatedSeconds, null);
  assert.equal(drama.publicView(project).pacing, '标准');
  assert.equal(drama.publicView(project).estimatedSeconds, null);
  await cleanup();
});

test('运行中的项目不能删除', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({ story: '故事', storyboard: storyboard([shot()]) });
  project.status = 'running';
  await assert.rejects(
    () => drama.remove(project),
    (err) => err.status === 409 && /运行中/.test(err.message)
  );
  assert.ok(drama.get(project.id));
  project.status = 'draft';
  await drama.remove(project);
  assert.equal(drama.get(project.id), null);
  await cleanup();
});

test('创建项目优先使用运营填写的标题，留空时回落到故事开头', async () => {
  const { drama, cleanup } = await setup();
  const named = await drama.create({
    story: '故事',
    title: '  牢房风云  ',
    storyboard: storyboard([shot()])
  });
  assert.equal(named.title, '牢房风云');

  const unnamed = await drama.create({ story: '故事', title: '   ', storyboard: storyboard([shot()]) });
  assert.equal(unnamed.title, '测试短剧');
  await cleanup();
});

test('编辑保留已完成镜头，不能删除已完成镜头', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({ story: '故事', storyboard: storyboard([shot(), shot()]) });
  project.shots[0].status = 'done';
  project.shots[0].result = { size: 1 };
  await drama.persist();

  await drama.update(project, {
    title: '新标题',
    shots: [
      { id: project.shots[0].id, prompt: '改了也不会生效', duration: 9 },
      { id: project.shots[1].id, prompt: '第二镜改过', duration: 5 }
    ]
  });
  assert.equal(project.title, '新标题');
  assert.equal(project.shots[0].status, 'done');
  assert.equal(project.shots[0].prompt, '雨夜走廊');
  assert.equal(project.shots[1].prompt, '第二镜改过');
  assert.equal(project.shots[1].duration, 5);

  await assert.rejects(
    () => drama.update(project, { shots: [{ id: project.shots[1].id, prompt: '只留第二镜' }] }),
    (err) => err.status === 409
  );
  await cleanup();
});

test('检查视频页可以改已完成镜头的时长和提示词，旧视频保留', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({ story: '故事', storyboard: storyboard([shot()]), mode: 'manual' });
  project.stage = 'videos';
  const target = project.shots[0];
  Object.assign(target, {
    status: 'done',
    promptFinal: '旧提示词',
    promptSource: 'director',
    promptUpdatedAt: 1000,
    updatedAt: 1000,
    seed: 111,
    finishedAt: 2000,
    result: { source: 'generated', duration: 6, storedName: 'clip.mp4' }
  });
  await drama.persist();

  await drama.update(project, {
    shots: [{
      id: target.id,
      prompt: '雨夜走廊',
      duration: 10,
      promptFinal: '新的八段式提示词',
      characterIds: [],
      dialogueLines: []
    }]
  });

  const updated = project.shots[0];
  assert.equal(updated.duration, 10);
  assert.equal(updated.promptFinal, '新的八段式提示词');
  assert.equal(updated.promptSource, 'edited');
  assert.equal(updated.status, 'done');
  assert.equal(updated.result.duration, 6);
  assert.equal(updated.result.storedName, 'clip.mp4');
  const view = drama.publicView(project).shots[0];
  assert.equal(view.promptStale, false);
  assert.equal(view.videoStale, true);

  await assert.rejects(
    () => drama.update(project, {
      shots: [{ id: target.id, prompt: '雨夜走廊', promptFinal: '   ' }]
    }),
    (err) => err.status === 400 && /不能为空/.test(err.message)
  );
  await cleanup();
});

test('超过总时长时开始生成被拒绝', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({
    story: '故事',
    storyboard: storyboard(Array.from({ length: 5 }, () => shot({ duration: 15 })))
  });
  assert.equal(drama.validate(project), '总时长超过 60 秒');
  await assert.rejects(() => drama.start(project, {}), (err) => err.status === 400);
  await cleanup();
});

test('有角色时每镜必须绑定且角色必须有图', async () => {
  const { drama, characters, cleanup } = await setup();
  const character = await characters.create({ name: '苏晚', description: '医生' });
  const project = await drama.create({
    story: '故事',
    characterIds: [character.id],
    storyboard: storyboard([shot({ characterIds: [character.id] })])
  });
  assert.equal(drama.validate(project), '角色「苏晚」还没有定妆图');
  await cleanup();
});

test('start 创建 drama job 并重置未完成镜头', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({ story: '故事', storyboard: storyboard([shot()]) });
  project.shots[0].status = 'interrupted';
  await drama.persist();

  let created = null;
  const jobs = {
    createDrama: async (args) => {
      created = args;
      return { id: 'job-1' };
    },
    cancel: async () => {}
  };
  await drama.start(project, jobs);
  assert.equal(project.status, 'queued');
  assert.equal(project.jobId, 'job-1');
  assert.equal(project.runNumber, 1);
  assert.equal(project.shots[0].status, 'pending');
  assert.deepEqual(created, { projectId: project.id, title: '测试短剧', total: 1, mode: 'full' });
  await cleanup();
});

test('队列满时 start 回滚状态', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({ story: '故事', storyboard: storyboard([shot()]) });
  const jobs = {
    createDrama: async () => {
      throw Object.assign(new Error('队列已满'), { status: 429 });
    }
  };
  await assert.rejects(() => drama.start(project, jobs), (err) => err.status === 429);
  assert.equal(project.status, 'draft');
  assert.equal(project.jobId, null);
  await cleanup();
});

test('手动模式不能自动开始', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({
    story: '故事',
    storyboard: storyboard([shot()]),
    mode: 'manual'
  });
  await assert.rejects(
    () => drama.start(project, {}),
    (err) => err.status === 400 && /手动模式/.test(err.message)
  );
  assert.equal(project.status, 'draft');
  assert.equal(project.jobId, null);
  await cleanup();
});

test('generateAll 只重置未完成镜头并进入检查视频', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({
    story: '故事',
    storyboard: storyboard([shot(), shot()]),
    mode: 'manual'
  });
  project.shots[0].promptFinal = '第一镜最终提示词';
  project.shots[1].promptFinal = '第二镜最终提示词';
  Object.assign(project.shots[0], {
    status: 'done',
    attempts: 1,
    seed: 111,
    result: { source: 'upload', duration: 6 }
  });
  Object.assign(project.shots[1], {
    status: 'failed',
    attempts: 2,
    seed: 222,
    error: '显存不足',
    result: { source: 'generated', duration: 6 }
  });
  project.stage = 'external';
  await drama.persist();

  let created = null;
  const jobs = {
    createDrama: async (args) => {
      created = args;
      return { id: 'job-batch' };
    }
  };
  await drama.generateAll(project, jobs);

  assert.equal(project.stage, 'videos');
  assert.equal(project.status, 'queued');
  assert.equal(project.jobId, 'job-batch');
  assert.equal(project.runNumber, 1);
  assert.equal(project.error, null);

  assert.equal(project.shots[0].status, 'done');
  assert.equal(project.shots[0].attempts, 1);
  assert.equal(project.shots[0].seed, 111);
  assert.equal(project.shots[0].result.source, 'upload');

  assert.equal(project.shots[1].status, 'pending');
  assert.equal(project.shots[1].attempts, 0);
  assert.equal(project.shots[1].seed, 222);
  assert.equal(project.shots[1].error, null);
  assert.equal(project.shots[1].result, null);

  assert.deepEqual(created, {
    projectId: project.id,
    title: '测试短剧',
    total: 1,
    mode: 'manual-batch',
    shotId: null,
    assemble: false
  });
  await cleanup();
});

test('generateAll 队列失败时回滚阶段和镜头快照', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({
    story: '故事',
    storyboard: storyboard([shot(), shot()]),
    mode: 'manual'
  });
  project.shots[0].promptFinal = '第一镜';
  project.shots[1].promptFinal = '第二镜';
  project.shots[0].status = 'done';
  project.shots[0].result = { source: 'upload' };
  Object.assign(project.shots[1], {
    status: 'failed',
    attempts: 2,
    seed: 222,
    error: '显存不足',
    result: { source: 'generated' }
  });
  project.stage = 'external';
  project.status = 'failed';
  project.error = '之前失败';
  await drama.persist();

  await assert.rejects(
    () => drama.generateAll(project, {
      createDrama: async () => {
        throw Object.assign(new Error('队列已满'), { status: 429 });
      }
    }),
    (err) => err.status === 429
  );

  assert.equal(project.stage, 'external');
  assert.equal(project.status, 'failed');
  assert.equal(project.jobId, null);
  assert.equal(project.error, '之前失败');
  assert.equal(project.shots[0].status, 'done');
  assert.equal(project.shots[0].result.source, 'upload');
  assert.equal(project.shots[1].status, 'failed');
  assert.equal(project.shots[1].attempts, 2);
  assert.equal(project.shots[1].seed, 222);
  assert.equal(project.shots[1].error, '显存不足');
  assert.equal(project.shots[1].result.source, 'generated');
  await cleanup();
});

test('generateAll 没有待生成镜头时拒绝', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({
    story: '故事',
    storyboard: storyboard([shot()]),
    mode: 'manual'
  });
  project.shots[0].promptFinal = '写好了';
  project.shots[0].status = 'done';
  project.stage = 'videos';
  await drama.persist();

  await assert.rejects(
    () => drama.generateAll(project, {}),
    (err) => err.status === 409 && /都已经有视频/.test(err.message)
  );
  await cleanup();
});

test('regenerateShot 只重置目标镜并默认换种子', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({
    story: '故事',
    storyboard: storyboard([shot(), shot()]),
    mode: 'manual'
  });
  project.stage = 'videos';
  for (const item of project.shots) item.promptFinal = `第 ${item.index} 镜提示词`;
  Object.assign(project.shots[0], {
    status: 'done',
    seed: 111,
    attempts: 1,
    result: { source: 'upload', duration: 6 }
  });
  Object.assign(project.shots[1], {
    status: 'done',
    seed: 222,
    attempts: 1,
    result: { source: 'generated', duration: 6 }
  });
  await drama.persist();

  let created = null;
  const jobs = {
    createDrama: async (args) => {
      created = args;
      return { id: 'job-shot' };
    }
  };
  await drama.regenerateShot(project, project.shots[1], jobs);

  assert.equal(project.status, 'queued');
  assert.equal(project.stage, 'videos');
  assert.equal(project.jobId, 'job-shot');
  assert.equal(project.shots[0].status, 'done');
  assert.equal(project.shots[0].seed, 111);
  assert.equal(project.shots[0].result.source, 'upload');
  assert.equal(project.shots[1].status, 'pending');
  assert.equal(project.shots[1].attempts, 0);
  assert.equal(project.shots[1].result, null);
  assert.notEqual(project.shots[1].seed, 222);

  assert.deepEqual(created, {
    projectId: project.id,
    title: '测试短剧',
    total: 1,
    mode: 'manual-shot',
    shotId: project.shots[1].id,
    assemble: false
  });
  await cleanup();
});

test('regenerateShot 显式种子时保留该值', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({
    story: '故事',
    storyboard: storyboard([shot()]),
    mode: 'manual'
  });
  project.stage = 'videos';
  project.shots[0].promptFinal = '写好了';
  project.shots[0].status = 'done';
  project.shots[0].seed = 222;
  project.shots[0].result = { source: 'generated' };
  await drama.persist();

  await drama.regenerateShot(project, project.shots[0], {
    createDrama: async () => ({ id: 'job-shot-2' })
  }, { seed: 12345 });

  assert.equal(project.shots[0].seed, 12345);
  assert.equal(project.shots[0].status, 'pending');
  assert.equal(project.status, 'queued');
  await cleanup();
});

test('regenerateShot 队列失败时回滚目标镜', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({
    story: '故事',
    storyboard: storyboard([shot()]),
    mode: 'manual'
  });
  project.stage = 'videos';
  project.status = 'failed';
  project.error = '生成失败';
  project.shots[0].promptFinal = '写好了';
  project.shots[0].status = 'failed';
  project.shots[0].seed = 222;
  project.shots[0].attempts = 2;
  project.shots[0].error = '显存不足';
  project.shots[0].result = { source: 'generated' };
  await drama.persist();

  await assert.rejects(
    () => drama.regenerateShot(project, project.shots[0], {
      createDrama: async () => {
        throw Object.assign(new Error('队列已满'), { status: 429 });
      }
    }),
    (err) => err.status === 429
  );

  assert.equal(project.status, 'failed');
  assert.equal(project.stage, 'videos');
  assert.equal(project.error, '生成失败');
  assert.equal(project.shots[0].status, 'failed');
  assert.equal(project.shots[0].seed, 222);
  assert.equal(project.shots[0].attempts, 2);
  assert.equal(project.shots[0].error, '显存不足');
  assert.equal(project.shots[0].result.source, 'generated');
  await cleanup();
});

test('取消会重置进行中的镜头并保留已完成镜头', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({ story: '故事', storyboard: storyboard([shot(), shot()]) });
  project.status = 'running';
  project.jobId = 'job-9';
  project.shots[0].status = 'done';
  project.shots[1].status = 'generating';
  await drama.persist();

  let canceled = null;
  await drama.cancel(project, { cancel: async (id) => { canceled = id; } });
  assert.equal(canceled, 'job-9');
  assert.equal(project.status, 'canceled');
  assert.equal(project.shots[0].status, 'done');
  assert.equal(project.shots[1].status, 'pending');
  await cleanup();
});

test('重启对账把运行中项目改为 paused、镜头改为 interrupted', async () => {
  const { store, characters, drama, cleanup } = await setup();
  const project = await drama.create({ story: '故事', storyboard: storyboard([shot()]) });
  project.status = 'running';
  project.shots[0].status = 'generating';
  await drama.persist();

  const fresh = new DramaManager({ store, characters, config });
  await fresh.init();
  const loaded = fresh.get(project.id);
  assert.equal(loaded.status, 'paused');
  assert.equal(loaded.jobId, null);
  assert.equal(loaded.shots[0].status, 'interrupted');
  await cleanup();
});

test('估算只统计未完成镜头', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({ story: '故事', storyboard: storyboard([shot({ duration: 6 }), shot({ duration: 4 })]) });
  project.shots[0].status = 'done';
  const estimate = drama.estimate(project);
  assert.equal(estimate.gpuMinutes, Math.ceil((4 * 32 + 20) / 60));
  await cleanup();
});

test('手动项目可以确认进入回传视频阶段，合成阶段不能手动确认', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({
    story: '故事',
    storyboard: storyboard([shot()]),
    mode: 'manual'
  });
  project.shots[0].promptFinal = '完整提示词';
  await drama.persist();

  await drama.confirmStage(project, 'external');
  await drama.confirmStage(project, 'videos');
  assert.equal(project.stage, 'videos');

  await assert.rejects(
    () => drama.confirmStage(project, 'assembling'),
    (err) => err.status === 400 && /自动进入/.test(err.message)
  );
  await assert.rejects(
    () => drama.confirmStage(project, 'done'),
    (err) => err.status === 400
  );
  await cleanup();
});

test('回传视频把镜头标记完成并清掉旧的失败状态', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({
    story: '故事',
    storyboard: storyboard([shot(), shot()]),
    mode: 'manual'
  });
  project.stage = 'videos';
  project.status = 'failed';
  project.error = '合成失败';
  await drama.persist();

  await drama.setShotVideo(project, project.shots[0], {
    probe: { duration: 6.04, width: 720, height: 1280, hasAudio: true },
    size: 2048,
    originalName: 'shot-1.mp4'
  });

  assert.equal(project.shots[0].status, 'done');
  assert.deepEqual(project.shots[0].result, {
    storedName: `drama/clips/${project.id}/${project.shots[0].id}.mp4`,
    size: 2048,
    duration: 6.04,
    width: 720,
    height: 1280,
    hasAudio: true,
    source: 'upload',
    originalName: 'shot-1.mp4',
    uploadedAt: project.shots[0].result.uploadedAt
  });
  assert.equal(project.status, 'draft');
  assert.equal(project.error, null);
  assert.deepEqual(drama.progress(project), { completed: 1, total: 2 });

  const view = drama.publicView(project);
  assert.match(view.shots[0].streamUrl, /\/stream$/);
  assert.equal(view.shots[0].result.source, 'upload');
  await cleanup();
});

test('删除回传视频让镜头回到未完成', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({
    story: '故事',
    storyboard: storyboard([shot()]),
    mode: 'manual'
  });
  project.stage = 'videos';
  await drama.setShotVideo(project, project.shots[0], {
    probe: { duration: 6, width: 720, height: 1280, hasAudio: true },
    size: 1
  });

  await drama.clearShotVideo(project, project.shots[0]);
  assert.equal(project.shots[0].status, 'pending');
  assert.equal(project.shots[0].result, null);
  assert.deepEqual(drama.progress(project), { completed: 0, total: 1 });
  await cleanup();
});

test('回传视频只允许手动项目的回传阶段', async () => {
  const { drama, cleanup } = await setup();
  const auto = await drama.create({
    story: '故事',
    storyboard: storyboard([shot()]),
    mode: 'auto'
  });
  auto.stage = 'videos';
  await assert.rejects(
    () => drama.setShotVideo(auto, auto.shots[0], { probe: {}, size: 1 }),
    (err) => err.status === 400 && /精细审核/.test(err.message)
  );

  const manual = await drama.create({
    story: '故事',
    storyboard: storyboard([shot()]),
    mode: 'manual'
  });
  manual.stage = 'external';
  await assert.rejects(
    () => drama.setShotVideo(manual, manual.shots[0], { probe: {}, size: 1 }),
    (err) => err.status === 409 && /上传视频/.test(err.message)
  );
  await cleanup();
});

test('已合成项目可以重新编辑视频，成片记录被清空', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({
    story: '故事',
    storyboard: storyboard([shot()]),
    mode: 'manual'
  });
  project.status = 'done';
  project.stage = 'videos';
  project.result = { size: 10, duration: 6 };
  await drama.persist();

  await drama.reopen(project);
  assert.equal(project.status, 'draft');
  assert.equal(project.stage, 'videos');
  assert.equal(project.result, null);
  assert.equal(drama.stageOf(project), 'videos');

  const auto = await drama.create({
    story: '故事',
    storyboard: storyboard([shot()]),
    mode: 'auto'
  });
  auto.status = 'done';
  await assert.rejects(
    () => drama.reopen(auto),
    (err) => err.status === 400
  );
  await cleanup();
});

test('已回传视频的镜头提示词锁定：单镜被拒、批量跳过', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({
    story: '故事',
    storyboard: storyboard([shot(), shot()]),
    mode: 'manual'
  });
  project.stage = 'videos';
  await drama.setShotVideo(project, project.shots[0], {
    probe: { duration: 6, width: 720, height: 1280, hasAudio: true },
    size: 1
  });
  project.shots[0].promptFinal = '手改过的提示词';
  project.shots[0].promptUpdatedAt = Date.now();

  await assert.rejects(
    () => drama.generatePrompts(project, { shotId: project.shots[0].id }),
    (err) => err.status === 409 && /锁定/.test(err.message)
  );
  assert.equal(project.shots[0].promptFinal, '手改过的提示词');

  await drama.generatePrompts(project);
  assert.equal(project.shots[0].promptFinal, '手改过的提示词');
  assert.match(project.shots[1].promptFinal, /=== HARD CONSTRAINTS ===/);
  await cleanup();
});

test('allowLocked 只对单镜生效：按新时长重写提示词并标记视频待更新', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({
    story: '故事',
    storyboard: storyboard([shot(), shot()]),
    mode: 'manual'
  });
  project.stage = 'videos';
  const target = project.shots[0];
  await drama.setShotVideo(project, target, {
    probe: { duration: 6, width: 720, height: 1280, hasAudio: true },
    size: 1
  });
  target.promptFinal = '=== SPEC ===\nDuration: 6s\n旧提示词';
  target.promptSource = 'director';
  target.promptUpdatedAt = 1000;
  target.duration = 9;

  await drama.generatePrompts(project, { shotId: target.id, allowLocked: true });
  assert.match(target.promptFinal, /Duration: 9s/);
  assert.equal(target.videoStale, true);
  assert.ok(target.promptUpdatedAt > 1000);

  // 批量生成不能借 allowLocked 绕开锁定：已完成镜头照旧跳过。
  const before = target.promptFinal;
  target.duration = 10;
  await drama.generatePrompts(project, { allowLocked: true });
  assert.equal(target.promptFinal, before);
  await cleanup();
});

test('项目创建后替换参考音频，refreshAssets 更新快照', async () => {
  const { drama, characters, cleanup } = await setup();
  const character = await addCharacterMedia(characters);
  const project = await drama.create({
    story: '故事',
    characterIds: [character.id],
    storyboard: storyboard([shot({ characterIds: [character.id] })])
  });
  const before = project.characters[0].audios[0].id;

  const temp = path.join(characters.store.path('characters', '.tmp'), 'new.mp3');
  await fsp.writeFile(temp, MP3);
  const replacement = await characters.addAudioFromPath(character.id, temp, 'new.mp3');
  assert.notEqual(replacement.id, before);

  const updatedAt = project.updatedAt;
  await drama.refreshAssets(project);
  assert.equal(project.characters[0].audios.length, 1);
  assert.equal(project.characters[0].audios[0].id, replacement.id);
  assert.ok(project.updatedAt >= updatedAt);
  await cleanup();
});

test('替换参考音频后提示词改用新音频，不需要重新生成', async () => {
  const { drama, characters, cleanup } = await setup();
  const character = await addCharacterMedia(characters);
  const board = storyboard([shot({ characterIds: [character.id], speakerId: character.id })]);
  const project = await drama.create({ story: '故事', characterIds: [character.id], storyboard: board });

  await drama.generatePrompts(project);
  assert.match(project.shots[0].promptFinal, /<Audio 1>/);
  assert.equal(drama.publicView(project).shots[0].promptStale, false);

  const temp = path.join(characters.store.path('characters', '.tmp'), 'new.mp3');
  await fsp.writeFile(temp, MP3);
  const replacement = await characters.addAudioFromPath(character.id, temp, 'new.mp3');
  await drama.refreshAssets(project);

  // <Audio 1> stays the same reference slot; the prompt record now points at
  // the replacement clip, so the shot can be generated without a rebuild.
  assert.equal(drama.publicView(project).shots[0].promptStale, false);
  assert.deepEqual(
    project.shots[0].promptAssets.flatMap((asset) => asset.audioIds ?? []),
    [replacement.id]
  );
  await cleanup();
});

test('映射资产不能突破项目资产上限', async () => {
  const { store, characters, cleanup } = await setup();
  // 资产库允许 6 个，这里刻意把项目上限压到 2，验证映射接口自己也守上限。
  const tight = { ...config, drama: { ...config.drama, maxCharacters: 2 } };
  const drama = new DramaManager({ store, characters, config: tight });
  await drama.init();

  const first = await characters.create({ name: '甲' });
  const second = await characters.create({ name: '乙' });
  const prop = await characters.create({ name: '钥匙', kind: 'prop' });

  const project = await drama.create({
    story: '故事',
    characterIds: [first.id, second.id],
    storyboard: {
      ...storyboard([shot({ characterIds: [first.id, second.id] })]),
      assetPlan: {
        subjects: [
          { key: 'prop:钥匙', kind: 'prop', name: '钥匙', libraryId: null, usedInShots: [1] }
        ]
      }
    }
  });

  await assert.rejects(
    () => drama.mapAsset(project, 'prop:钥匙', prop.id),
    (err) => err.status === 400 && /最多/.test(err.message)
  );

  await drama.mapAsset(project, 'prop:钥匙', null);
  await cleanup();
});

test('删除项目会清理镜头目录', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({ story: '故事', storyboard: storyboard([shot()]) });
  await fsp.mkdir(drama.clipDir(project.id), { recursive: true });
  await drama.remove(project);
  assert.equal(drama.get(project.id), null);
  await assert.rejects(() => fsp.stat(drama.clipDir(project.id)), /ENOENT/);
  await cleanup();
});

test('选了风格预设后覆盖分镜风格，切回智能恢复分镜原样', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({
    story: '故事',
    storyboard: storyboard([shot()]),
    stylePreset: 'donghua3d',
    styleExtra: '冷色调'
  });
  assert.equal(project.stylePreset, 'donghua3d');
  assert.match(project.style, /中国3D动画/);
  assert.match(project.style, /冷色调$/);
  assert.equal(project.styleAuto, '冷色');

  await drama.update(project, { stylePreset: '', styleExtra: '' });
  assert.equal(project.stylePreset, '');
  assert.equal(project.style, '冷色');

  await drama.update(project, { stylePreset: 'real' });
  assert.match(project.style, /真人实拍/);

  // 直接改文本视为自定义，预设被清掉，之后的资产图不会被预设覆盖
  await drama.update(project, { style: '赛博朋克霓虹' });
  assert.equal(project.stylePreset, '');
  assert.equal(project.style, '赛博朋克霓虹');
  const view = drama.publicView(project);
  assert.equal(view.style, '赛博朋克霓虹');
  assert.equal(view.stylePreset, '');
  await cleanup();
});

test('资产视图给出最终生图提示词，包含所选风格与负向提示词', async () => {
  const { drama, cleanup } = await setup();
  const board = storyboard([shot()]);
  board.assetPlan = {
    subjects: [{
      key: 'character:林晚',
      kind: 'character',
      name: '林晚',
      description: '短发，白色西装',
      imagePrompt: '侧逆光',
      usedInShots: [1]
    }]
  };
  const project = await drama.create({ story: '故事', storyboard: board, stylePreset: 'donghua3d' });

  const subject = drama.assetPlanView(project).subjects[0];
  assert.match(subject.imagePromptFinal, /角色设定图/);
  assert.match(subject.imagePromptFinal, /整体风格：中国3D动画电影CG渲染/);
  assert.match(subject.imagePromptFinal, /侧逆光/);
  assert.equal(subject.imagePromptCustom, false);
  assert.match(subject.imageNegative, /真人照片/);

  await drama.saveAssetPrompt(project, 'character:林晚', '现代都市白领，短发，白色西装，纯白背景六视图角色板');
  const edited = drama.assetPlanView(project).subjects[0];
  assert.equal(edited.imagePromptFinal, '现代都市白领，短发，白色西装，纯白背景六视图角色板');
  assert.equal(edited.imagePromptCustom, true);
  // The custom positive prompt replaces the auto text, but the style's
  // negative prompt still applies.
  assert.match(edited.imageNegative, /真人照片/);

  await drama.saveAssetPrompt(project, 'character:林晚', '');
  const restored = drama.assetPlanView(project).subjects[0];
  assert.match(restored.imagePromptFinal, /角色设定图/);
  assert.equal(restored.imagePromptCustom, false);

  await drama.update(project, { style: '赛博朋克霓虹' });
  const custom = drama.assetPlanView(project).subjects[0];
  assert.match(custom.imagePromptFinal, /整体风格：赛博朋克霓虹/);
  assert.equal(custom.imageNegative, '');
  await cleanup();
});

test('采用定妆图只接受本资产的图，镜头随后只引用这一张', async () => {
  const { drama, characters, cleanup } = await setup();
  const character = await addCharacterMedia(characters, { name: '苏晚' });
  await addImage(characters, character.id, '苏晚二.png');
  const project = await projectWithCast({ drama, characters, character });

  let view = drama.assetPlanView(project);
  assert.equal(view.unapproved.length, 1);
  assert.equal(view.summary.unapproved, 1);
  assert.equal(view.subjects[0].approved, false);

  await assert.rejects(
    () => drama.approveAssetImage(project, 'character:苏晚', 'missing-image'),
    (err) => err.status === 400 && /不属于该资产/.test(err.message)
  );

  const approvedId = characters.get(character.id).images[1].id;
  await drama.approveAssetImage(project, 'character:苏晚', approvedId);
  view = drama.assetPlanView(project);
  assert.equal(view.unapproved.length, 0);
  assert.equal(view.subjects[0].approvedImageId, approvedId);

  await drama.generatePrompts(project);
  const scene = project.shots[0];
  assert.equal(scene.promptSource, 'auto');
  assert.deepEqual(scene.promptAssets[0].imageIds, [approvedId]);
  assert.match(scene.promptFinal, /<Picture 1>/);
  assert.doesNotMatch(scene.promptFinal, /<Picture 2>/);
  await cleanup();
});

test('未采用时确认资产和生成提示词都被拦住，force 可跳过', async () => {
  const { drama, characters, cleanup } = await setup();
  const character = await addCharacterMedia(characters, { name: '苏晚' });
  const project = await projectWithCast({ drama, characters, character });

  await assert.rejects(
    () => drama.generatePrompts(project),
    (err) => err.status === 400 && /没有采用定妆图/.test(err.message)
  );
  await assert.rejects(
    () => drama.confirmStage(project, 'prompts'),
    (err) => err.status === 400 && /没有采用定妆图/.test(err.message)
  );

  const forced = await drama.generatePrompts(project, { force: true });
  assert.equal(forced.project.shots[0].promptFinal.length > 0, true);
  await cleanup();
});

test('没被任何镜头用到的角色不触发验收门禁', async () => {
  const { drama, characters, cleanup } = await setup();
  const character = await addCharacterMedia(characters, { name: '苏晚' });
  const board = storyboard([shot({ characterIds: [], dialogueLines: [] })]);
  board.assetPlan = { subjects: [planSubject(character, { usedInShots: [] })] };
  const project = await drama.create({ story: '故事', storyboard: board });

  const view = drama.assetPlanView(project);
  assert.equal(view.subjects[0].used, false);
  assert.equal(view.unapproved.length, 0);
  await drama.generatePrompts(project);
  assert.ok(project.shots[0].promptFinal);
  await cleanup();
});

test('资产库后加的造型自动进入已有项目，未使用不拦截', async () => {
  const { drama, characters, cleanup } = await setup();
  const character = await addCharacterMedia(characters, { name: '苏念薇' });
  const project = await projectWithCast({ drama, characters, character });
  await drama.approveAssetImage(
    project,
    'character:苏念薇',
    characters.get(character.id).images[0].id
  );
  assert.equal(drama.assetPlanView(project).subjects[0].variants.length, 1);

  // The project was analysed before this costume existed in the library.
  const look = await characters.ensureVariant(character.id, {
    label: '古装官服',
    description: '仙界三处青灰色官服'
  });
  const temp = path.join(characters.store.path('characters', '.tmp'), '古装.png');
  await fsp.writeFile(temp, PNG);
  await characters.addImageFromPath(character.id, temp, '古装.png', { variantId: look.id });

  await drama.refreshAssets(project);
  const view = drama.assetPlanView(project);
  const looks = view.subjects[0].variants;
  assert.equal(looks.length, 2);
  const added = looks.find((row) => row.variantLabel === '古装官服');
  assert.equal(added.libraryVariantId, look.id);
  assert.equal(added.imageCount, 1);
  assert.equal(added.used, false);
  // A costume nobody picked yet must not gate the stages it is not used by.
  assert.equal(view.missing.length, 0);
  assert.equal(view.unapproved.length, 0);
  await drama.confirmStage(project, 'prompts');

  // Refreshing again is idempotent.
  await drama.refreshAssets(project);
  assert.equal(drama.assetPlanView(project).subjects[0].variants.length, 2);
  await cleanup();
});

test('造型参考图三态：自动/关闭/指定，并同步最终提示词', async () => {
  const { drama, characters, cleanup } = await setup();
  const character = await addCharacterMedia(characters, { name: '苏念薇' });
  const project = await projectWithCast({ drama, characters, character });
  const defaultImageId = characters.get(character.id).images[0].id;
  await drama.approveAssetImage(project, 'character:苏念薇', defaultImageId);

  const look = await characters.ensureVariant(character.id, {
    label: '古装官服',
    description: '仙界青灰色官服'
  });
  const temp = path.join(characters.store.path('characters', '.tmp'), '官服.png');
  await fsp.writeFile(temp, PNG);
  const lookImage = await characters.addImageFromPath(character.id, temp, '官服.png', {
    variantId: look.id
  });
  const lookImageId = lookImage.id;
  assert.equal(characters.get(character.id).images.at(-1).variantId, look.id);

  await drama.refreshAssets(project);
  const findLook = () => drama.assetPlanView(project).subjects[0].variants
    .find((row) => row.variantLabel === '古装官服');

  // Default: a named look borrows the default look's approved still.
  let row = findLook();
  assert.equal(row.referenceMode, 'auto');
  assert.equal(row.referenceAutoImageId, defaultImageId);
  assert.equal(row.referenceEffectiveImageId, defaultImageId);
  assert.equal(row.imagePromptMode, 'edit');
  assert.match(row.imagePromptFinal, /同一张脸/);
  assert.match(row.imagePromptFinal, /古装官服/);

  const defaultRow = drama.assetPlanView(project).subjects[0].variants
    .find((item) => item.variantLabel === '');
  assert.equal(defaultRow.referenceMode, 'none');
  assert.equal(defaultRow.imagePromptMode, 'text');

  // Explicitly off: plain text-to-image, no edit instruction in the prompt.
  await drama.saveAssetReference(project, 'character:苏念薇', 'none', '古装官服');
  row = findLook();
  assert.equal(row.referenceMode, 'disabled');
  assert.equal(row.referenceEffectiveImageId, null);
  assert.equal(row.imagePromptMode, 'text');
  assert.doesNotMatch(row.imagePromptFinal, /同一张脸/);

  // Manual: pin any still of the same character.
  await drama.saveAssetReference(project, 'character:苏念薇', lookImageId, '古装官服');
  row = findLook();
  assert.equal(row.referenceMode, 'manual');
  assert.equal(row.referenceImageId, lookImageId);
  assert.equal(row.referenceEffectiveImageId, lookImageId);
  assert.equal(row.imagePromptMode, 'edit');

  await assert.rejects(
    () => drama.saveAssetReference(project, 'character:苏念薇', 'not-this-character', '古装官服'),
    (err) => err.status === 400 && /不属于该角色/.test(err.message)
  );
  await assert.rejects(
    () => drama.saveAssetReference(project, 'character:苏念薇', lookImageId, '不存在的造型'),
    (err) => err.status === 404
  );

  // Back to auto.
  await drama.saveAssetReference(project, 'character:苏念薇', '', '古装官服');
  row = findLook();
  assert.equal(row.referenceMode, 'auto');
  assert.equal(row.referenceEffectiveImageId, defaultImageId);

  // A manually pinned still that is later deleted must not stay dangling.
  await drama.saveAssetReference(project, 'character:苏念薇', lookImageId, '古装官服');
  await characters.removeImage(character.id, lookImageId);
  await drama.refreshAssets(project);
  const planLook = project.assetPlan.subjects[0].variants.find((item) => item.label === '古装官服');
  assert.equal(planLook.referenceImageId, null);
  assert.equal(findLook().referenceMode, 'auto');
  await cleanup();
});

test('场景/道具不能设置参考图', async () => {
  const { drama, cleanup } = await setup();
  const board = storyboard([shot({ characterIds: [], dialogueLines: [] })]);
  board.assetPlan = {
    subjects: [{ key: 'scene:办公室', kind: 'scene', name: '办公室', usedInShots: [1] }]
  };
  const project = await drama.create({ story: '故事', storyboard: board });
  await assert.rejects(
    () => drama.saveAssetReference(project, 'scene:办公室', 'none'),
    (err) => err.status === 400 && /只用于角色造型/.test(err.message)
  );
  await cleanup();
});

test('换绑资产或删掉采用图都会清空采用', async () => {
  const { drama, characters, cleanup } = await setup();
  const character = await addCharacterMedia(characters, { name: '苏晚' });
  const other = await addCharacterMedia(characters, { name: '陆沉' });
  const project = await projectWithCast({ drama, characters, character });
  const approvedId = characters.get(character.id).images[0].id;
  await drama.approveAssetImage(project, 'character:苏晚', approvedId);

  await drama.mapAsset(project, 'character:苏晚', other.id);
  assert.equal(project.assetPlan.subjects[0].approvedImageId, null);

  const otherImageId = characters.get(other.id).images[0].id;
  await drama.approveAssetImage(project, 'character:苏晚', otherImageId);
  assert.equal(project.assetPlan.subjects[0].approvedImageId, otherImageId);

  await characters.removeImage(other.id, otherImageId);
  await drama.refreshAssets(project);
  assert.equal(project.assetPlan.subjects[0].approvedImageId, null);
  await cleanup();
});

test('自动模式采用最新一张，手动模式保持待采用', async () => {
  const { drama, characters, cleanup } = await setup();
  const character = await addCharacterMedia(characters, { name: '苏晚' });
  await addImage(characters, character.id, '苏晚二.png');

  const auto = await projectWithCast({ drama, characters, character, mode: 'auto' });
  await drama.ensureAutoApprovals(auto);
  const latest = characters.get(character.id).images.at(-1).id;
  assert.equal(auto.assetPlan.subjects[0].approvedImageId, latest);

  const manual = await projectWithCast({ drama, characters, character, mode: 'manual' });
  await drama.ensureAutoApprovals(manual);
  assert.equal(manual.assetPlan.subjects[0].approvedImageId, null);
  await cleanup();
});

test('生成提示词保存导演稿，改镜头后清空', async () => {
  const director = { enabled: true, calls: 0, async direct() { this.calls += 1; return validDirection(6); } };
  const { drama, characters, cleanup } = await setup({ promptDirector: director });
  const character = await addCharacterMedia(characters, { name: '苏晚', audio: false });
  const project = await projectWithCast({ drama, characters, character });
  await drama.approveAssetImage(project, 'character:苏晚', characters.get(character.id).images[0].id);

  const result = await drama.generatePrompts(project);
  assert.equal(director.calls, 1);
  assert.equal(result.project.shots[0].promptSource, 'director');
  assert.ok(project.shots[0].direction);
  assert.ok(project.shots[0].directionSig);
  assert.match(project.shots[0].promptFinal, /0\.0–6\.0  medium shot, eye level\./);
  assert.equal(drama.publicView(project).shots[0].hasDirection, true);

  await drama.update(project, {
    shots: [{ id: project.shots[0].id, prompt: '改成一个全新的画面', duration: 6, characterIds: [character.id] }]
  });
  assert.equal(project.shots[0].direction, null);
  assert.equal(project.shots[0].directionSig, null);
  await cleanup();
});

test('导演失败时回退模板并告警，不阻断其余流程', async () => {
  const director = { enabled: true, async direct() { throw new Error('DeepSeek 超时'); } };
  const { drama, characters, cleanup } = await setup({ promptDirector: director });
  const character = await addCharacterMedia(characters, { name: '苏晚' });
  const project = await projectWithCast({ drama, characters, character });
  await drama.approveAssetImage(project, 'character:苏晚', characters.get(character.id).images[0].id);

  const result = await drama.generatePrompts(project);
  assert.equal(project.shots[0].promptSource, 'auto');
  assert.equal(project.shots[0].direction, null);
  assert.equal(result.warnings.some((warning) => warning.includes('导演稿生成失败')), true);
  assert.doesNotMatch(project.shots[0].promptFinal, /At 00:00\.000/);
  await cleanup();
});

test('导演开关关闭时完全不调用', async () => {
  const director = { enabled: false, calls: 0, async direct() { this.calls += 1; return validDirection(6); } };
  const { drama, characters, cleanup } = await setup({ promptDirector: director });
  const project = await drama.create({ story: '故事', storyboard: storyboard([shot()]) });
  await drama.generatePrompts(project);
  assert.equal(director.calls, 0);
  assert.equal(project.shots[0].promptSource, 'auto');
  await cleanup();
});

test('改造型描述后已生成的镜头提示词自动同步，不必重新生成', async () => {
  const { drama, characters, cleanup } = await setup();
  const character = await addCharacterMedia(characters, { name: '苏晚' });
  const key = 'character:苏晚';
  const board = storyboard([shot({
    characterIds: [character.id],
    subjectKeys: [key],
    dialogueLines: []
  })]);
  board.assetPlan = { subjects: [planSubject(character, { description: '青灰色窄袖官服' })] };
  const project = await drama.create({
    story: '雨夜急诊',
    characterIds: [character.id],
    storyboard: board
  });
  await drama.approveAssetImage(project, key, characters.get(character.id).images[0].id);
  await drama.generatePrompts(project);
  assert.match(project.shots[0].promptFinal, /青灰色窄袖官服/);

  await drama.saveAssetDescription(project, key, '绯红织金长裙');
  assert.match(project.shots[0].promptFinal, /绯红织金长裙/);
  assert.doesNotMatch(project.shots[0].promptFinal, /青灰色窄袖官服/);
  assert.equal(drama.publicView(project).shots[0].promptStale, false);
  // The default look is this story's own text; the library record is untouched.
  assert.notEqual(characters.get(character.id).description, '绯红织金长裙');
  await cleanup();
});

test('改造型描述后导演稿里旧的服装描述不会残留', async () => {
  const key = 'character:苏晚';
  const director = {
    enabled: true,
    async direct() {
      return {
        ...validDirection(6),
        subjects: [{ key, attributes: ['青灰色窄袖官服'] }]
      };
    }
  };
  const { drama, characters, cleanup } = await setup({ promptDirector: director });
  const character = await addCharacterMedia(characters, { name: '苏晚', audio: false });
  const board = storyboard([shot({
    characterIds: [character.id],
    subjectKeys: [key],
    speakerId: character.id
  })]);
  board.assetPlan = { subjects: [planSubject(character, { description: '青灰色窄袖官服' })] };
  const project = await drama.create({
    story: '故事',
    characterIds: [character.id],
    storyboard: board
  });
  await drama.approveAssetImage(project, key, characters.get(character.id).images[0].id);
  await drama.generatePrompts(project);
  assert.equal(project.shots[0].promptSource, 'director');
  assert.match(project.shots[0].promptFinal, /青灰色窄袖官服/);

  await drama.saveAssetDescription(project, key, '绯红织金长裙');
  assert.match(project.shots[0].promptFinal, /绯红织金长裙/);
  assert.doesNotMatch(project.shots[0].promptFinal, /青灰色窄袖官服/);
  await cleanup();
});

test('镜头换造型后提示词立刻改用那套造型的描述', async () => {
  const { drama, characters, cleanup } = await setup();
  const character = await addCharacterMedia(characters, { name: '苏念薇' });
  const key = 'character:苏念薇';
  const board = storyboard([shot({
    characterIds: [character.id],
    subjectKeys: [key],
    dialogueLines: []
  })]);
  board.assetPlan = { subjects: [planSubject(character, { description: '现代白衬衫' })] };
  const project = await drama.create({
    story: '故事',
    characterIds: [character.id],
    storyboard: board
  });
  await drama.approveAssetImage(project, key, characters.get(character.id).images[0].id);
  await drama.generatePrompts(project);
  assert.match(project.shots[0].promptFinal, /现代白衬衫/);

  const look = await characters.ensureVariant(character.id, {
    label: '古装官服',
    description: '仙界青灰色官服'
  });
  const temp = path.join(characters.store.path('characters', '.tmp'), '古装.png');
  await fsp.writeFile(temp, PNG);
  const lookImage = await characters.addImageFromPath(character.id, temp, '古装.png', {
    variantId: look.id
  });
  await drama.refreshAssets(project);
  await drama.approveAssetImage(project, key, lookImage.id, { variantId: '古装官服' });

  await drama.update(project, {
    shots: [{ id: project.shots[0].id, characterVariants: { [key]: '古装官服' } }]
  });
  assert.match(project.shots[0].promptFinal, /仙界青灰色官服/);
  assert.doesNotMatch(project.shots[0].promptFinal, /现代白衬衫/);
  assert.equal(drama.publicView(project).shots[0].promptStale, false);

  // A named look belongs to the library, so editing it here must survive the
  // next refresh instead of being reverted by the library copy.
  await drama.saveAssetDescription(project, key, '绯红织金长裙', '古装官服');
  assert.match(project.shots[0].promptFinal, /绯红织金长裙/);
  const libraryLook = characters.get(character.id).variants.find((item) => item.label === '古装官服');
  assert.equal(libraryLook.description, '绯红织金长裙');
  await drama.refreshAssets(project);
  assert.match(project.shots[0].promptFinal, /绯红织金长裙/);

  // Editing the look in the library takes the refreshAssets path instead.
  await characters.update(character.id, {
    variants: characters.get(character.id).variants.map((item) => (
      item.label === '古装官服' ? { ...item, description: '墨蓝劲装' } : item
    ))
  });
  await drama.refreshAssets(project);
  assert.match(project.shots[0].promptFinal, /墨蓝劲装/);
  await cleanup();
});

test('改用另一张定妆图后已生成的提示词改用新图', async () => {
  const { drama, characters, cleanup } = await setup();
  const character = await addCharacterMedia(characters, { name: '苏晚' });
  const second = await addImage(characters, character.id, '苏晚二.png');
  const project = await projectWithCast({ drama, characters, character });
  const images = characters.get(character.id).images;
  await drama.approveAssetImage(project, 'character:苏晚', images[0].id);
  await drama.generatePrompts(project);
  assert.deepEqual(
    project.shots[0].promptAssets.flatMap((asset) => asset.imageIds ?? []),
    [images[0].id]
  );

  await drama.approveAssetImage(project, 'character:苏晚', second.id);
  assert.deepEqual(
    project.shots[0].promptAssets.flatMap((asset) => asset.imageIds ?? []),
    [second.id]
  );
  assert.equal(drama.publicView(project).shots[0].promptStale, false);
  await cleanup();
});

test('手改过的镜头提示词不会被素材同步覆盖', async () => {
  const { drama, characters, cleanup } = await setup();
  const character = await addCharacterMedia(characters, { name: '苏念薇' });
  const key = 'character:苏念薇';
  const board = storyboard([shot({
    characterIds: [character.id],
    subjectKeys: [key],
    dialogueLines: []
  })]);
  board.assetPlan = { subjects: [planSubject(character, { description: '现代白衬衫' })] };
  const project = await drama.create({
    story: '故事',
    characterIds: [character.id],
    storyboard: board
  });
  await drama.approveAssetImage(project, key, characters.get(character.id).images[0].id);
  await drama.generatePrompts(project);
  await drama.update(project, {
    shots: [{ id: project.shots[0].id, promptFinal: '我手写的画面提示词' }]
  });
  assert.equal(project.shots[0].promptSource, 'edited');

  const look = await characters.ensureVariant(character.id, {
    label: '古装官服',
    description: '仙界青灰色官服'
  });
  const temp = path.join(characters.store.path('characters', '.tmp'), '古装.png');
  await fsp.writeFile(temp, PNG);
  await characters.addImageFromPath(character.id, temp, '古装.png', { variantId: look.id });
  await drama.refreshAssets(project);
  await drama.update(project, {
    shots: [{ id: project.shots[0].id, characterVariants: { [key]: '古装官服' } }]
  });

  assert.equal(project.shots[0].promptFinal, '我手写的画面提示词');
  await cleanup();
});

test('项目按素材类型保存生图尺寸，PATCH 按类型合并', async () => {
  const { drama, cleanup } = await setup();
  try {
    const project = await drama.create({
      story: '一个雨夜',
      storyboard: storyboard([shot()]),
      imageSizes: { character: { width: 1000, height: 1000 } }
    });
    assert.deepEqual(project.imageSizes, {
      character: { width: 1008, height: 1008 },
      scene: null,
      prop: null
    });
    assert.deepEqual(drama.publicView(project).imageSizes, project.imageSizes);

    await drama.update(project, { imageSizes: { scene: { width: 1536, height: 864 } } });
    assert.deepEqual(project.imageSizes.character, { width: 1008, height: 1008 });
    assert.deepEqual(project.imageSizes.scene, { width: 1536, height: 864 });
    assert.equal(project.imageSizes.prop, null);

    await drama.update(project, { imageSizes: { character: null } });
    assert.equal(project.imageSizes.character, null);
    assert.deepEqual(project.imageSizes.scene, { width: 1536, height: 864 });

    await drama.update(project, { imageSizes: { scene: { width: 2050, height: 250 } } });
    assert.deepEqual(project.imageSizes.scene, { width: 2048, height: 256 });

    await drama.update(project, { imageSizes: null });
    assert.deepEqual(project.imageSizes, { character: null, scene: null, prop: null });
  } finally {
    await cleanup();
  }
});

test('创建项目不带尺寸时全部跟随默认', async () => {
  const { drama, cleanup } = await setup();
  try {
    const project = await drama.create({ story: '一个雨夜', storyboard: storyboard([shot()]) });
    assert.deepEqual(project.imageSizes, { character: null, scene: null, prop: null });
  } finally {
    await cleanup();
  }
});

test('非法生图尺寸返回 400', async () => {
  const { drama, cleanup } = await setup();
  try {
    const project = await drama.create({ story: '一个雨夜', storyboard: storyboard([shot()]) });
    for (const sizes of [
      { character: { width: 1024 } },
      { character: { width: 'wide', height: 1024 } },
      { unknown: { width: 1024, height: 1024 } },
      []
    ]) {
      await assert.rejects(
        () => drama.update(project, { imageSizes: sizes }),
        (err) => err.status === 400,
        JSON.stringify(sizes)
      );
    }
  } finally {
    await cleanup();
  }
});

test('老项目启动时补上生图尺寸字段', async () => {
  const { store, characters, drama, cleanup } = await setup();
  try {
    const project = await drama.create({ story: '一个雨夜', storyboard: storyboard([shot()]) });
    delete project.imageSizes;
    await drama.persist();

    const restored = new DramaManager({ store, characters, config });
    await restored.init();
    assert.deepEqual(restored.get(project.id).imageSizes, {
      character: null,
      scene: null,
      prop: null
    });
  } finally {
    await cleanup();
  }
});
