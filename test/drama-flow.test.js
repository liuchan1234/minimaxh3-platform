import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DISPLAY_STEPS,
  canDeleteProject,
  displayStepIndex,
  displayStepOf,
  gateState,
  groupProjects,
  groupSubjects,
  nextAction,
  plainError,
  plainPromptSource,
  plainStatus,
  progressSummary,
  projectCardView,
  stageForDisplayStep
} from '../public/drama-flow.js';

const shot = (patch = {}) => ({
  id: patch.id ?? 's1',
  index: 1,
  status: 'pending',
  duration: 6,
  promptFinal: '',
  ...patch
});

const project = (patch = {}) => ({
  id: 'p1',
  title: '雨夜急诊',
  mode: 'manual',
  status: 'draft',
  stage: 'storyboard',
  shots: [shot()],
  assetPlan: { subjects: [], missing: [], unapproved: [] },
  progress: { completed: 0, total: 1 },
  totalDuration: 6,
  hasFinal: false,
  result: null,
  updatedAt: 1,
  ...patch
});

test('DISPLAY_STEPS 是 5 步，外部生成与上传视频合为一步', () => {
  assert.equal(DISPLAY_STEPS.length, 5);
  assert.deepEqual(DISPLAY_STEPS.map((step) => step.key), [
    'storyboard', 'assets', 'prompts', 'generate', 'done'
  ]);
  assert.equal(displayStepOf('external').key, 'generate');
  assert.equal(displayStepOf('videos').key, 'generate');
  assert.equal(displayStepOf('assembling').key, 'done');
  assert.equal(displayStepOf('unknown').key, 'storyboard');
});

test('displayStepIndex 映射六个后端阶段', () => {
  assert.deepEqual(
    ['storyboard', 'assets', 'prompts', 'external', 'videos', 'done'].map(displayStepIndex),
    [0, 1, 2, 3, 3, 4]
  );
});

test('stageForDisplayStep：生成步默认看上传，外部生成阶段留在外部生成', () => {
  assert.equal(stageForDisplayStep('generate', 'external'), 'external');
  assert.equal(stageForDisplayStep('generate', 'videos'), 'videos');
  assert.equal(stageForDisplayStep('generate', 'done'), 'videos');
  assert.equal(stageForDisplayStep('assets', 'done'), 'assets');
  assert.equal(stageForDisplayStep('nope', 'assets'), 'storyboard');
});

test('progressSummary 处理 0 镜、部分完成和全部完成', () => {
  assert.deepEqual(progressSummary(project({ shots: [], progress: { completed: 0, total: 0 } })), {
    completed: 0, total: 0, percent: 0, hasFinal: false
  });
  assert.deepEqual(progressSummary(project({
    shots: [shot({ id: 'a', status: 'done' }), shot({ id: 'b', index: 2 })],
    progress: { completed: 1, total: 2 }
  })), {
    completed: 1, total: 2, percent: 50, hasFinal: false
  });
  assert.deepEqual(progressSummary(project({
    shots: [shot({ status: 'done' })],
    result: { size: 1 },
    progress: { completed: 1, total: 1 }
  })), {
    completed: 1, total: 1, percent: 100, hasFinal: true
  });
});

test('gateState 分别报告缺图、未选定妆照、空提示词和还没有视频', () => {
  const gate = gateState(project({
    shots: [shot({ index: 1, promptFinal: '' }), shot({ id: 's2', index: 2, promptFinal: '写好了' })],
    assetPlan: {
      missing: [{ kind: 'scene', name: '牢房' }],
      unapproved: [{ kind: 'character', name: '林霜晚' }]
    }
  }));
  assert.equal(gate.missing.length, 1);
  assert.equal(gate.unapproved.length, 1);
  assert.deepEqual(gate.blankPrompts, [1]);
  assert.deepEqual(gate.pendingVideos, [1, 2]);
  assert.deepEqual(gate.blockers.map((item) => item.code), [
    'missing-assets', 'unapproved-characters', 'blank-prompts', 'pending-videos'
  ]);
  assert.match(gate.blockers[1].message, /林霜晚/);
  assert.match(gate.blockers[3].message, /还没有视频/);
});

test('nextAction：镜头脚本没有镜头时拦住并解释', () => {
  const next = nextAction(project({ shots: [], progress: { completed: 0, total: 0 } }));
  assert.equal(next.action, 'confirm');
  assert.equal(next.disabled, true);
  assert.match(next.reason, /还没有镜头/);
  assert.match(next.label, /镜头脚本/);
});

test('nextAction：列表摘要没有 shots 但有 progress.total 时不再误报没镜头', () => {
  // `/api/drama/projects` returns summaries without the shots array.
  const summary = project({ shots: undefined, progress: { completed: 3, total: 9 } });
  const next = nextAction(summary);
  assert.equal(next.disabled, false);
  assert.equal(next.reason, '');
});

test('canDeleteProject 只放行不在运行的项目', () => {
  for (const status of ['draft', 'paused', 'failed', 'canceled', 'done']) {
    assert.equal(canDeleteProject(project({ status })), true, status);
  }
  for (const status of ['queued', 'running', 'assembling']) {
    assert.equal(canDeleteProject(project({ status })), false, status);
  }
  assert.equal(canDeleteProject(null), false);
});

test('nextAction：资产阶段按缺图/未选定妆照拦住', () => {
  const missing = nextAction(project({
    stage: 'assets',
    assetPlan: { missing: [{ kind: 'scene', name: '牢房' }], unapproved: [] }
  }));
  assert.equal(missing.disabled, true);
  assert.match(missing.reason, /牢房/);
  assert.equal(missing.allowForce, true);

  const clean = nextAction(project({
    stage: 'assets',
    assetPlan: { missing: [], unapproved: [] }
  }));
  assert.equal(clean.disabled, false);
  assert.equal(clean.targetStage, 'prompts');
  assert.match(clean.nextLabel, /画面提示词/);
});

test('nextAction：提示词有空缺时不能确认', () => {
  const next = nextAction(project({ stage: 'prompts' }));
  assert.equal(next.disabled, true);
  assert.match(next.reason, /第 1 个镜头还没有提示词/);
});

test('nextAction：外部生成阶段主操作是一次生成全部镜头', () => {
  const external = nextAction(project({
    stage: 'external',
    shots: [shot({ promptFinal: '写好了' })]
  }));
  assert.equal(external.action, 'generate-all');
  assert.match(external.label, /一次生成全部 1 镜/);
  assert.equal(external.disabled, false);

  const partial = nextAction(project({
    stage: 'external',
    shots: [
      shot({ id: 's1', status: 'done', promptFinal: '写好了' }),
      shot({ id: 's2', index: 2, promptFinal: '也写好了' })
    ]
  }));
  assert.equal(partial.action, 'generate-all');
  assert.match(partial.label, /继续生成未完成 1 镜/);

  const blank = nextAction(project({ stage: 'external' }));
  assert.equal(blank.action, 'generate-all');
  assert.equal(blank.disabled, true);
  assert.match(blank.reason, /还没有提示词/);

  const noFfmpeg = nextAction(project({
    stage: 'external',
    shots: [shot({ promptFinal: '写好了' })]
  }), { ffmpeg: false });
  assert.equal(noFfmpeg.disabled, true);
  assert.match(noFfmpeg.reason, /不能生成视频/);
});

test('nextAction：检查视频阶段可补生成，全部完成才合成', () => {
  const pending = nextAction(project({
    stage: 'videos',
    shots: [shot({ promptFinal: '写好了' })]
  }));
  assert.equal(pending.action, 'generate-all');
  assert.match(pending.label, /一次生成剩余 1 镜/);
  assert.match(pending.reason, /上传本地视频/);

  for (const status of ['failed', 'canceled', 'paused']) {
    const retry = nextAction(project({
      status,
      error: '第 1 镜生成失败：显存不足',
      stage: 'videos',
      shots: [shot({ promptFinal: '写好了' })]
    }));
    assert.equal(retry.action, 'generate-all', status);
    assert.match(retry.label, /继续生成剩余 1 镜/, status);
  }

  const blank = nextAction(project({
    stage: 'videos',
    shots: [shot({ promptFinal: '' })]
  }));
  assert.equal(blank.action, 'generate-all');
  assert.equal(blank.disabled, true);
  assert.match(blank.reason, /还没有提示词/);

  const doneShot = nextAction(project({
    stage: 'videos',
    shots: [shot({ status: 'done', promptFinal: '写好了' })]
  }));
  assert.equal(doneShot.action, 'assemble');
  assert.equal(doneShot.disabled, false);

  const noFfmpegPending = nextAction(project({
    stage: 'videos',
    shots: [shot({ promptFinal: '写好了' })]
  }), { ffmpeg: false });
  assert.equal(noFfmpegPending.action, 'generate-all');
  assert.equal(noFfmpegPending.disabled, true);
  assert.match(noFfmpegPending.reason, /不能生成视频/);

  const noFfmpegDone = nextAction(project({
    stage: 'videos',
    shots: [shot({ status: 'done', promptFinal: '写好了' })]
  }), { ffmpeg: false });
  assert.equal(noFfmpegDone.action, 'assemble');
  assert.equal(noFfmpegDone.disabled, true);
  assert.match(noFfmpegDone.reason, /不能合成视频/);
});

test('nextAction：自动模式的开始、运行、继续和完成', () => {
  const draft = nextAction(project({ mode: 'auto', stage: 'storyboard' }));
  assert.equal(draft.action, 'start');
  assert.equal(draft.label, '开始自动生成');

  const running = nextAction(project({
    mode: 'auto', status: 'running', shots: [shot({ status: 'done' }), shot({ id: 's2', index: 2 })]
  }));
  assert.equal(running.action, 'wait');
  assert.match(running.reason, /1\/2/);

  const paused = nextAction(project({ mode: 'auto', status: 'paused', error: '服务重启' }));
  assert.equal(paused.action, 'resume');
  assert.equal(paused.label, '继续生成');

  const done = nextAction(project({ mode: 'auto', status: 'done', result: { size: 3 } }));
  assert.equal(done.action, 'download');

  const noFfmpeg = nextAction(project({ mode: 'auto', status: 'draft' }), { ffmpeg: false });
  assert.equal(noFfmpeg.disabled, true);
  assert.match(noFfmpeg.reason, /不能合成视频/);
});

test('groupProjects 把运行中、待继续和已完成分开，并保留原顺序', () => {
  const groups = groupProjects([
    project({ id: 'a', title: '运行', mode: 'auto', status: 'running' }),
    project({ id: 'b', title: '待做' }),
    project({ id: 'c', title: '完成', status: 'done', result: { size: 1 }, hasFinal: true }),
    project({ id: 'd', title: '暂停', mode: 'auto', status: 'paused' })
  ]);
  assert.deepEqual(groups.map((group) => group.key), ['active', 'continue', 'done']);
  assert.deepEqual(groups[0].items.map((item) => item.project.id), ['a']);
  assert.deepEqual(groups[1].items.map((item) => item.project.id), ['b', 'd']);
  assert.deepEqual(groups[2].items.map((item) => item.project.id), ['c']);
});

test('项目卡文案使用白话，不出现被替换的术语', () => {
  const views = [
    projectCardView(project()),
    projectCardView(project({ stage: 'assets' })),
    projectCardView(project({ mode: 'auto', status: 'running' })),
    projectCardView(project({ status: 'done', result: { size: 1 } }))
  ];
  const banned = ['分镜', '资产', '外部生成', '回传视频', '采用', '导演稿'];
  for (const view of views) {
    const text = `${view.stepText} ${view.nextText} ${view.modeLabel}`;
    for (const word of banned) assert.equal(text.includes(word), false, `${word} in ${text}`);
  }
});

test('groupSubjects 按角色→场景→道具排序，且已使用的排前面', () => {
  const groups = groupSubjects([
    { kind: 'prop', name: '枷锁', used: true },
    { kind: 'character', name: '配角', used: false },
    { kind: 'character', name: '主角', used: true },
    { kind: 'scene', name: '牢房', used: false }
  ]);
  assert.deepEqual(groups.map((group) => group.kind), ['character', 'scene', 'prop']);
  assert.deepEqual(groups[0].items.map((item) => item.name), ['主角', '配角']);
});

test('plainError 把服务端术语翻成运营话术，且重复调用不再变化', () => {
  const once = plainError('还有 1 个资产没有图片：场景「牢房」。补齐后再确认，或强制继续');
  assert.equal(once, '还有 1 个角色或场景没有图片：场景「牢房」。补齐后再确认');
  assert.equal(plainError(once), once);
  assert.match(plainError('第 1、2 镜还没有生成提示词'), /第 1、2 镜/);
  assert.equal(plainError('只支持 mp4 视频'), '请选择 mp4 格式的视频');
  assert.equal(plainError(''), '');
});

test('plainPromptSource / plainStatus 使用白话', () => {
  assert.equal(plainPromptSource('director'), 'AI 镜头脚本');
  assert.equal(plainPromptSource('edited'), '你改过');
  assert.equal(plainPromptSource(null), '还没生成');
  assert.equal(plainStatus(project()), '制作中');
  assert.equal(plainStatus(project({ mode: 'auto', status: 'draft' })), '待开始');
  assert.equal(plainStatus(project({ status: 'failed' })), '出错了');
});
