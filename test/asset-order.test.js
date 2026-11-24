import assert from 'node:assert/strict';
import test from 'node:test';
import { AssetImageRunner, pendingCharacterSubjects } from '../src/lib/asset-images.js';

const subject = (patch) => ({
  key: 'character:甲',
  kind: 'character',
  name: '甲',
  used: true,
  missing: false,
  hasImage: false,
  approvalRequired: true,
  approved: false,
  ...patch
});

const planOf = (subjects) => ({ subjects, missing: subjects.filter((item) => item.missing) });

function runnerWith(plan) {
  const runner = new AssetImageRunner({
    drama: { assetPlanView: () => plan, get: () => null },
    characters: {},
    imageGen: { enabled: true },
    store: {}
  });
  // The gate is queue-time behaviour; keep the drain loop out of the test.
  runner.schedule = () => {};
  return runner;
}

test('pendingCharacterSubjects 只算已用、缺图或待采用的角色', () => {
  const plan = planOf([
    subject({ key: 'character:缺图', missing: true }),
    subject({ key: 'character:待采用', hasImage: true }),
    subject({ key: 'character:已采用', hasImage: true, approved: true }),
    subject({ key: 'character:未用', used: false, missing: true }),
    subject({ key: 'scene:牢房', kind: 'scene', name: '牢房', missing: true, approvalRequired: false }),
    subject({ key: 'character:老项目', hasImage: true, approvalRequired: false })
  ]);
  assert.deepEqual(
    pendingCharacterSubjects(plan).map((item) => item.key),
    ['character:缺图', 'character:待采用']
  );
  assert.deepEqual(pendingCharacterSubjects(null), []);
});

test('角色未核验时，单独生成场景被 400 拦住', () => {
  const plan = planOf([
    subject({ key: 'character:林霜晚', name: '林霜晚', missing: true }),
    subject({ key: 'scene:牢房', kind: 'scene', name: '牢房', missing: true })
  ]);
  const runner = runnerWith(plan);
  assert.throws(
    () => runner.start({ id: 'p1', title: '牢房' }, { subjectKeys: ['scene:牢房'] }),
    (err) => err.status === 400 && /林霜晚/.test(err.message) && /定妆图/.test(err.message)
  );
  assert.equal(runner.tasks.length, 0);
});

test('角色未核验时，单独生成角色仍然允许', () => {
  const plan = planOf([
    subject({ key: 'character:林霜晚', name: '林霜晚', missing: true }),
    subject({ key: 'scene:牢房', kind: 'scene', name: '牢房', missing: true })
  ]);
  const runner = runnerWith(plan);
  const tasks = runner.start({ id: 'p1', title: '牢房' }, { subjectKeys: ['character:林霜晚'] });
  assert.deepEqual(tasks.map((task) => task.subjectKey), ['character:林霜晚']);
});

test('不指定 subjectKeys 时只排角色，场景/道具等核验后再来', () => {
  const plan = planOf([
    subject({ key: 'character:林霜晚', name: '林霜晚', missing: true }),
    subject({ key: 'scene:牢房', kind: 'scene', name: '牢房', missing: true }),
    subject({ key: 'prop:枷锁', kind: 'prop', name: '枷锁', missing: true })
  ]);
  const runner = runnerWith(plan);
  const tasks = runner.start({ id: 'p1', title: '牢房' });
  assert.deepEqual(tasks.map((task) => task.subjectKey), ['character:林霜晚']);
});

test('只有待采用、没有缺图角色时，拒绝生成场景并提示先采用', () => {
  const plan = planOf([
    subject({ key: 'character:林霜晚', name: '林霜晚', hasImage: true }),
    subject({ key: 'scene:牢房', kind: 'scene', name: '牢房', missing: true })
  ]);
  const runner = runnerWith(plan);
  assert.throws(
    () => runner.start({ id: 'p1', title: '牢房' }),
    (err) => err.status === 400 && /林霜晚/.test(err.message)
  );
});

test('角色全部采用后，场景/道具恢复生成', () => {
  const plan = planOf([
    subject({ key: 'character:林霜晚', name: '林霜晚', hasImage: true, approved: true }),
    subject({ key: 'scene:牢房', kind: 'scene', name: '牢房', missing: true }),
    subject({ key: 'prop:枷锁', kind: 'prop', name: '枷锁', missing: true })
  ]);
  const runner = runnerWith(plan);
  const tasks = runner.start({ id: 'p1', title: '牢房' });
  assert.deepEqual(tasks.map((task) => task.subjectKey), ['scene:牢房', 'prop:枷锁']);
  const explicit = runner.start({ id: 'p1', title: '牢房' }, { subjectKeys: ['prop:枷锁'] });
  assert.equal(explicit.length, 1);
  assert.equal(explicit[0].subjectKey, 'prop:枷锁');
});

/** fillMissing: fake start() completes synchronously and mutates the plan. */
function fillHarness({ characterApproved = true, characterFails = false } = {}) {
  let plan = planOf([
    subject({ key: 'character:林霜晚', name: '林霜晚', missing: true }),
    subject({ key: 'character:妇人', name: '妇人', missing: true }),
    subject({ key: 'scene:牢房', kind: 'scene', name: '牢房', missing: true }),
    subject({ key: 'prop:枷锁', kind: 'prop', name: '枷锁', missing: true })
  ]);
  const calls = [];
  const progress = [];
  const pushTask = (key, status) => {
    const item = plan.subjects.find((entry) => entry.key === key);
    const task = {
      id: `t-${key}`,
      projectId: 'p1',
      subjectKey: key,
      kind: item.kind,
      name: item.name,
      status
    };
    runner.tasks.push(task);
    return task;
  };
  const drama = {
    assetPlanView: () => plan,
    get: () => null,
    ensureAutoApprovals: async () => {
      calls.push('approve');
      if (!characterApproved) return;
      for (const item of plan.subjects) {
        if (item.kind === 'character') item.approved = true;
      }
    }
  };
  const runner = new AssetImageRunner({
    drama,
    characters: {},
    imageGen: { enabled: true },
    store: {}
  });
  runner.start = (project, { subjectKeys }) => {
    const tasks = subjectKeys.map((key) => pushTask(key, key.startsWith('character:') && characterFails ? 'failed' : 'done'));
    calls.push(...subjectKeys);
    // A finished character gets a still; auto mode then adopts it.
    for (const key of subjectKeys) {
      const item = plan.subjects.find((entry) => entry.key === key);
      if (item.kind === 'character' && !characterFails) {
        item.hasImage = true;
        item.missing = false;
        item.approved = false;
      }
    }
    return tasks;
  };
  return { runner, calls, progress, plan: () => plan };
}

const project = { id: 'p1', title: '牢房', mode: 'auto' };

test('fillMissing 先角色、自动采用，再场景/道具', async () => {
  const { runner, calls, progress } = fillHarness();
  const tasks = await runner.fillMissing(project, {
    onProgress: (update) => progress.push(update)
  });
  assert.deepEqual(calls, [
    'character:林霜晚',
    'character:妇人',
    'approve',
    'scene:牢房',
    'prop:枷锁'
  ]);
  assert.deepEqual(tasks.map((task) => task.subjectKey).sort(), [
    'character:妇人',
    'character:林霜晚',
    'prop:枷锁',
    'scene:牢房'
  ]);
  assert.deepEqual(progress.at(-1), { done: 4, total: 4, pending: 0 });
});

test('角色生图失败时不继续场景/道具，也不自动采用', async () => {
  const { runner, calls } = fillHarness({ characterFails: true });
  const tasks = await runner.fillMissing(project);
  assert.deepEqual(calls, ['character:林霜晚', 'character:妇人']);
  assert.equal(tasks.every((task) => task.status === 'failed'), true);
});

test('角色没有被自动采用时停在角色阶段', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const { runner, calls } = fillHarness({ characterApproved: false });
  const tasks = await runner.fillMissing(project);
  assert.deepEqual(calls, ['character:林霜晚', 'character:妇人', 'approve']);
  assert.equal(tasks.length, 2);
  assert.equal(warn.mock.callCount() > 0, true);
});

test('没有缺图时不排队', async () => {
  const { runner, calls } = fillHarness();
  runner.drama = { assetPlanView: () => planOf([]), get: () => null };
  assert.deepEqual(await runner.fillMissing(project), []);
  assert.deepEqual(calls, []);
});

test('生图未启用时 fillMissing 直接返回空', async () => {
  const { runner } = fillHarness();
  runner.imageGen = { enabled: false };
  assert.deepEqual(await runner.fillMissing(project), []);
});

test('自定义提示词原样提交生图，不再套用全片风格', async () => {
  let seen = null;
  const item = subject({
    key: 'character:甲',
    name: '甲',
    promptOverride: '现代都市白领，短发，绿色风衣，纯白背景六视图角色板'
  });
  const project = {
    id: 'p1',
    title: '测试',
    mode: 'manual',
    stylePreset: 'donghua3d',
    assetPlan: { subjects: [item] }
  };
  const runner = new AssetImageRunner({
    drama: {
      get: () => project,
      refreshAssets: async () => {},
      mapAsset: async () => {},
      approveAssetImage: async () => {}
    },
    characters: {
      addImageFromPath: async () => ({ id: 'img-1' })
    },
    imageGen: {
      enabled: true,
      generate: async (options) => {
        seen = options;
        return { file: '/tmp/x.png' };
      }
    },
    store: {}
  });
  runner.ensureAsset = async () => ({ id: 'c1' });
  runner.schedule = () => {};

  const task = {
    id: 't1',
    projectId: 'p1',
    subjectKey: item.key,
    kind: 'character',
    name: '甲',
    status: 'running',
    progress: 0,
    cancelRequested: false
  };
  await runner.runTask(task);

  assert.equal(task.status, 'done');
  assert.equal(seen.prompt, '现代都市白领，短发，绿色风衣，纯白背景六视图角色板');
  assert.doesNotMatch(seen.prompt, /中国3D动画/);
  assert.match(seen.negative, /真人照片/);
});

const lookProject = (lookPatch = {}) => {
  const item = subject({
    key: 'character:苏念薇',
    name: '苏念薇',
    variants: [
      { id: 'default', label: '', approvedImageId: 'img-default', sheet: true },
      { id: '古装官服', label: '古装官服', sheet: true, ...lookPatch }
    ]
  });
  return {
    id: 'p1',
    title: '两世',
    mode: 'manual',
    stylePreset: 'donghua3d',
    assetPlan: { subjects: [item] }
  };
};

const lookAsset = {
  id: 'c1',
  kind: 'character',
  variants: [
    { id: 'default', label: '' },
    { id: 'var-x', label: '古装官服' }
  ],
  images: [
    { id: 'img-default', storedName: 'default.png', variantId: 'default' },
    { id: 'img-x', storedName: 'look.png', variantId: 'var-x' }
  ]
};

function lookHarness({ project, editEnabled, seen }) {
  const runner = new AssetImageRunner({
    drama: {
      get: () => project,
      refreshAssets: async () => {},
      mapAsset: async () => {},
      approveAssetImage: async () => {}
    },
    characters: {
      filePath: (id, storedName) => `/tmp/${id}-${storedName}`,
      addImageFromPath: async () => ({ id: 'img-new' })
    },
    imageGen: {
      enabled: true,
      editEnabled,
      generate: async (options) => {
        seen.push(options);
        return { file: '/tmp/x.png' };
      }
    },
    store: {}
  });
  runner.ensureAsset = async () => lookAsset;
  runner.schedule = () => {};
  return runner;
}

const lookTask = () => ({
  id: 't1',
  projectId: 'p1',
  subjectKey: 'character:苏念薇',
  variantId: '古装官服',
  kind: 'character',
  name: '苏念薇',
  status: 'running',
  progress: 0,
  cancelRequested: false
});

test('非默认造型生成时把默认造型的采用图作为参考上传', async () => {
  const seen = [];
  const project = lookProject();
  const runner = lookHarness({ project, editEnabled: true, seen });
  const task = lookTask();
  await runner.runTask(task);

  assert.equal(task.status, 'done');
  assert.equal(task.referenceUsed, true);
  assert.equal(task.referenceMode, 'auto');
  assert.equal(task.referenceEffectiveImageId, 'img-default');
  assert.equal(seen[0].references.length, 1);
  assert.equal(seen[0].references[0].filePath, '/tmp/c1-default.png');
  assert.match(seen[0].references[0].filename, /^ref-img-default\.png$/);
  assert.match(seen[0].prompt, /同一张脸/);
  assert.match(seen[0].prompt, /古装官服/);
});

test('编辑工作流未配置时自动参考退回文生图，手动固定参考则报错', async (t) => {
  const error = t.mock.method(console, 'error', () => {});
  const seen = [];

  const autoRunner = lookHarness({ project: lookProject(), editEnabled: false, seen });
  const autoTask = lookTask();
  await autoRunner.runTask(autoTask);
  assert.equal(autoTask.status, 'done');
  assert.equal(autoTask.referenceUsed, false);
  assert.equal(autoTask.referenceMode, 'none');
  assert.match(autoTask.referenceWarning, /文生图/);
  assert.deepEqual(seen[0].references, []);
  assert.doesNotMatch(seen[0].prompt, /同一张脸/);

  const manualRunner = lookHarness({
    project: lookProject({ referenceImageId: 'img-x' }),
    editEnabled: false,
    seen
  });
  const manualTask = lookTask();
  await manualRunner.runTask(manualTask);
  assert.equal(manualTask.status, 'failed');
  assert.match(manualTask.error, /参考图生图未配置/);
  assert.equal(seen.length, 1);
  assert.equal(error.mock.callCount() > 0, true);
});

test('素材图尺寸按项目类型设置，subject 宽高仍最优先', async () => {
  const seen = [];
  const project = lookProject();
  project.imageSizes = {
    character: { width: 1536, height: 864 },
    scene: null,
    prop: null
  };
  const runner = lookHarness({ project, editEnabled: false, seen });

  const first = lookTask();
  await runner.runTask(first);
  assert.equal(first.status, 'done');
  assert.equal(seen[0].width, 1536);
  assert.equal(seen[0].height, 864);

  const item = project.assetPlan.subjects[0];
  item.width = 1024;
  item.height = 1024;
  const second = lookTask();
  second.id = 't2';
  await runner.runTask(second);
  assert.equal(seen[1].width, 1024);
  assert.equal(seen[1].height, 1024);
});
