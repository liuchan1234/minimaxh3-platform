import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CharacterLibrary } from '../src/lib/characters.js';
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

async function setup() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-drama-'));
  const store = new Store(dir);
  await store.init();
  const characters = new CharacterLibrary({ store });
  await characters.init();
  const drama = new DramaManager({ store, characters, config });
  await drama.init();
  return { dir, store, characters, drama, cleanup: () => fsp.rm(dir, { recursive: true, force: true }) };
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

test('删除项目会清理镜头目录', async () => {
  const { drama, cleanup } = await setup();
  const project = await drama.create({ story: '故事', storyboard: storyboard([shot()]) });
  await fsp.mkdir(drama.clipDir(project.id), { recursive: true });
  await drama.remove(project);
  assert.equal(drama.get(project.id), null);
  await assert.rejects(() => fsp.stat(drama.clipDir(project.id)), /ENOENT/);
  await cleanup();
});
