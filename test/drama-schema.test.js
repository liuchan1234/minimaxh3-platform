import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_PACING,
  PACING_OPTIONS,
  extractJson,
  normalizePacing,
  normalizeShotEdit,
  normalizeStoryboard,
  pacingRange,
  parseStoryboard
} from '../src/lib/drama-schema.js';

const characters = [
  { id: 'c1', name: '苏晚', description: '医生', voice: '低沉' },
  { id: 'c2', name: '陆沉', description: '警察', voice: '沙哑' }
];

const shot = (patch = {}) => ({
  duration: 6,
  prompt: '雨夜走廊，人物快步走来',
  characters: ['苏晚'],
  dialogue: '别走',
  sound: '雨声',
  ...patch
});

test('extractJson 容忍围栏和前后说明', () => {
  assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('好的，结果是 {"a":2} 请查收'), { a: 2 });
  assert.throws(() => extractJson('完全不是 JSON'), /不是合法 JSON/);
});

test('normalizeStoryboard 把角色名映射成 id', () => {
  const result = normalizeStoryboard({
    title: '测试',
    synopsis: '梗概',
    style: '冷色',
    shots: [shot(), shot({ characters: ['苏晚', '陆沉', '路人'] })]
  }, { characters });

  assert.equal(result.shots.length, 2);
  assert.deepEqual(result.shots[0].characterIds, ['c1']);
  assert.deepEqual(result.shots[1].characterIds, ['c1', 'c2']);
  assert.equal(result.warnings.some((w) => w.includes('路人')), true);
  assert.equal(result.shots[0].duration, 6);
});

test('景别/机位/运镜/接法折叠成标准词，非标准原文保留', () => {
  const result = normalizeStoryboard({
    shots: [
      shot({ framing: 'medium close-up', angle: 'eye level', movement: 'dolly in', transition: 'continuous', mood: '压抑' }),
      shot({ framing: '中景（半身）', angle: '从背后', movement: '摇镜向右', transition: 'hard cut' }),
      shot({ framing: '腰上景', angle: '低角度', movement: '推镜', transition: '新镜头' }),
      shot({ framing: '奇怪的景别', angle: '奇怪机位', movement: '奇怪运镜', transition: '跳切' })
    ]
  }, { characters });

  assert.equal(result.shots[0].framing, '中近景');
  assert.equal(result.shots[0].angle, '平视');
  assert.equal(result.shots[0].movement, '推近');
  assert.equal(result.shots[0].transition, 'continuous');
  assert.equal(result.shots[0].mood, '压抑');

  assert.equal(result.shots[1].framing, '中景');
  assert.equal(result.shots[1].angle, '背面');
  assert.equal(result.shots[1].movement, '右摇');
  assert.equal(result.shots[1].transition, 'cut');

  assert.equal(result.shots[2].framing, '中景');
  assert.equal(result.shots[2].angle, '仰拍');
  assert.equal(result.shots[2].movement, '推近');
  assert.equal(result.shots[2].transition, 'cut');

  // Unknown values are kept verbatim instead of being silently dropped.
  assert.equal(result.shots[3].framing, '奇怪的景别');
  assert.equal(result.shots[3].angle, '奇怪机位');
  assert.equal(result.shots[3].movement, '奇怪运镜');
  assert.equal(result.shots[3].transition, '跳切');
});

test('换场景的「连续」自动改成「切」并提示', () => {
  const result = normalizeStoryboard({
    shots: [
      shot({ scene: '客厅-夜', transition: 'cut' }),
      shot({ scene: '街道-夜', transition: 'continuous' })
    ]
  }, { characters });

  assert.equal(result.shots[1].transition, 'cut');
  assert.equal(result.warnings.some((warning) => warning.includes('换了场景')), true);
});

test('相邻硬切景别机位相同会提示剪辑点生硬', () => {
  const result = normalizeStoryboard({
    shots: [
      shot({ framing: '中景', angle: '平视', transition: 'cut' }),
      shot({ framing: '中景', angle: '平视', transition: 'cut' })
    ]
  }, { characters });

  assert.equal(result.warnings.some((warning) => warning.includes('景别、机位相同')), true);
});

test('没有指定角色时用第一个角色兜底并记 warning', () => {
  const result = normalizeStoryboard({ shots: [shot({ characters: [] })] }, { characters });
  assert.deepEqual(result.shots[0].characterIds, ['c1']);
  assert.equal(result.warnings.some((w) => w.includes('没有指定角色')), true);
});

test('duration 夹到 2–12 秒，上限可被配置调低', () => {
  const result = normalizeStoryboard({
    shots: [
      shot({ duration: 99 }),
      shot({ duration: 1 })
    ]
  }, { characters, maxProjectSeconds: 60 });

  assert.equal(result.shots[0].duration, 12);
  assert.equal(result.shots[1].duration, 2);

  const lowered = normalizeStoryboard({ shots: [shot({ duration: 99 })] }, {
    characters,
    maxProjectSeconds: 60,
    maxShotSeconds: 8
  });
  assert.equal(lowered.shots[0].duration, 8);
});

test('总时长超限自动压缩', () => {
  const result = normalizeStoryboard({
    shots: [
      shot({ duration: 15 }),
      shot({ duration: 2 }),
      shot({ duration: 15 })
    ]
  }, { characters, maxProjectSeconds: 20 });

  const total = result.shots.reduce((sum, item) => sum + item.duration, 0);
  assert.ok(total <= 20, `total=${total}`);
  assert.ok(result.shots.every((item) => item.duration >= 2));
  assert.equal(result.warnings.some((w) => w.includes('压缩')), true);
});

test('镜头超过上限会截断', () => {
  const result = normalizeStoryboard({
    shots: Array.from({ length: 5 }, () => shot({ duration: 2 }))
  }, { characters, maxShots: 3, maxProjectSeconds: 60 });
  assert.equal(result.shots.length, 3);
  assert.equal(result.warnings.some((w) => w.includes('截断')), true);
});

test('缺少画面描述直接拒绝', () => {
  assert.throws(
    () => normalizeStoryboard({ shots: [shot({ prompt: '   ' })] }, { characters }),
    (err) => err.status === 422 && /缺少画面描述/.test(err.message)
  );
});

test('没有标题时用原文首行', () => {
  const result = normalizeStoryboard({ shots: [shot()] }, {
    characters,
    story: '第一行标题\n第二行正文'
  });
  assert.equal(result.title, '第一行标题');
});

test('parseStoryboard 组合解析和校验', () => {
  const result = parseStoryboard(
    `\`\`\`json\n${JSON.stringify({ shots: [shot()] })}\n\`\`\``,
    { characters }
  );
  assert.equal(result.shots.length, 1);
});

test('normalizeShotEdit 过滤未知角色并保留种子', () => {
  const edited = normalizeShotEdit({
    id: 's1',
    prompt: '新画面',
    duration: 8,
    characterIds: ['c1', 'nope'],
    dialogue: '台词',
    sound: '风声',
    seed: 123
  }, { characters, index: 0 });
  assert.deepEqual(edited.characterIds, ['c1']);
  assert.equal(edited.duration, 8);
  assert.equal(edited.seed, 123);
});

test('分镜同时产出资产清单：角色板 / 场景 / 道具', () => {
  const result = normalizeStoryboard({
    shots: [shot({
      characters: ['苏晚'],
      scene: '急诊走廊',
      props: ['病历夹'],
      speaker: '苏晚',
      framing: '中景',
      angle: '平视'
    })],
    assets: [
      { name: '苏晚', kind: 'character', description: '白大褂医生', imagePrompt: '六视图角色板' },
      { name: '急诊走廊', kind: 'scene', description: '冷白灯管', views: ['wide_establishing', 'medium'] },
      { name: '病历夹', kind: 'prop', description: '蓝色塑料夹' },
      { name: '不存在的人', kind: 'character' }
    ]
  }, { characters });

  const subjects = result.assetPlan.subjects;
  assert.deepEqual(subjects.map((subject) => `${subject.kind}:${subject.name}`), [
    'character:苏晚', 'character:陆沉', 'scene:急诊走廊', 'prop:病历夹'
  ]);
  assert.equal(subjects[0].sheet, true);
  assert.equal(subjects[0].sheetLayout, '2x3');
  assert.deepEqual(subjects[0].sheetViews.length, 6);
  assert.equal(subjects[2].libraryId, null);
  assert.deepEqual(subjects[2].usedInShots, [1]);

  const only = result.shots[0];
  assert.equal(only.framing, '中景');
  assert.equal(only.angle, '平视');
  assert.equal(only.speakerId, 'c1');
  assert.deepEqual(only.characterIds, ['c1']);
  assert.deepEqual(only.subjectKeys, ['character:苏晚', 'scene:急诊走廊', 'prop:病历夹']);
  assert.equal(result.warnings.some((warning) => warning.includes('不存在的人')), true);
});

test('normalizeShotEdit 保留说话人、景别和最终提示词', () => {
  const edited = normalizeShotEdit({
    id: 's1',
    prompt: '新画面',
    characterIds: ['c1', 'c2'],
    subjectKeys: ['character:苏晚', 'character:陆沉'],
    speakerId: 'c2',
    framing: '近景',
    angle: '过肩',
    promptFinal: '最终提示词'
  }, { characters, index: 0 });
  assert.equal(edited.speakerId, 'c2');
  assert.equal(edited.framing, '近景');
  assert.equal(edited.angle, '过肩');
  assert.equal(edited.promptFinal, '最终提示词');
  assert.deepEqual(edited.subjectKeys, ['character:苏晚', 'character:陆沉']);
});

test('normalizeShotEdit 不会丢掉还没入库的场景和道具引用', () => {
  const edited = normalizeShotEdit({
    prompt: '推门进入走廊',
    characterIds: ['c1'],
    subjectKeys: ['character:苏晚', 'scene:急诊走廊', 'prop:病历夹', 'scene:没在清单里']
  }, {
    characters,
    subjects: [
      { key: 'character:苏晚', kind: 'character', name: '苏晚' },
      { key: 'scene:急诊走廊', kind: 'scene', name: '急诊走廊' },
      { key: 'prop:病历夹', kind: 'prop', name: '病历夹' }
    ],
    index: 0
  });
  assert.deepEqual(edited.subjectKeys, ['character:苏晚', 'scene:急诊走廊', 'prop:病历夹']);
});

test('normalizeShotEdit 缺 prompt 时拒绝', () => {
  assert.throws(
    () => normalizeShotEdit({ prompt: '' }, { characters, index: 1 }),
    (err) => err.status === 400 && /第 2 个镜头/.test(err.message)
  );
});

test('节奏别名归一，未知值回落到标准', () => {
  assert.equal(DEFAULT_PACING, '标准');
  assert.equal(PACING_OPTIONS.length, 3);
  assert.equal(normalizePacing('舒缓'), '舒缓');
  assert.equal(normalizePacing('relaxed'), '舒缓');
  assert.equal(normalizePacing('FAST'), '紧凑');
  assert.equal(normalizePacing('standard'), '标准');
  assert.equal(normalizePacing(''), '标准');
  assert.equal(normalizePacing('慢速'), '标准');
});

test('节奏参考区间会被单集上限截断', () => {
  assert.deepEqual(pacingRange('舒缓'), { key: '舒缓', minSeconds: 60, maxSeconds: 100 });
  assert.deepEqual(pacingRange('紧凑', 120), { key: '紧凑', minSeconds: 20, maxSeconds: 40 });
  assert.deepEqual(pacingRange('舒缓', 60), { key: '舒缓', minSeconds: 60, maxSeconds: 60 });
  assert.deepEqual(pacingRange('标准', 30), { key: '标准', minSeconds: 30, maxSeconds: 30 });
});

test('默认单集上限是 120 秒', () => {
  const shots = Array.from({ length: 10 }, () => shot({ duration: 12, dialogue: '' }));
  const result = normalizeStoryboard({ shots }, { characters });
  const total = result.shots.reduce((sum, item) => sum + item.duration, 0);
  assert.equal(total, 120);
  assert.equal(result.warnings.some((warning) => warning.includes('单集上限')), false);
});

test('AI 估算超上限时压缩并建议拆成多集', () => {
  const result = normalizeStoryboard({
    estimatedSeconds: 200,
    shots: [shot({ duration: 6 }), shot({ duration: 6 })]
  }, { characters });

  assert.equal(result.estimatedSeconds, 120);
  assert.equal(result.warnings.some((warning) => (
    warning.includes('按「标准」节奏') && warning.includes('超过单集上限 120 秒')
    && warning.includes('建议拆成多集')
  )), true);
});

test('缺少 estimatedSeconds 时回落到镜头时长之和', () => {
  const result = normalizeStoryboard({
    shots: [shot({ duration: 6 }), shot({ duration: 5 })]
  }, { characters });

  assert.equal(result.estimatedSeconds, 11);
  assert.equal(result.shots.reduce((sum, item) => sum + item.duration, 0), 11);
});

test('估算过小时仍保留每个镜头的最短时长', () => {
  const shots = Array.from({ length: 4 }, () => shot({ duration: 2, dialogue: '' }));
  const result = normalizeStoryboard({ estimatedSeconds: 1, shots }, { characters });

  assert.equal(result.shots.length, 4);
  assert.ok(result.shots.every((item) => item.duration >= 2));
  assert.equal(result.estimatedSeconds, 1);
});

test('分镜记录本次节奏', () => {
  const result = normalizeStoryboard({
    estimatedSeconds: 30,
    shots: [shot({ duration: 6 })]
  }, { characters, pacing: '紧凑' });
  assert.equal(result.pacing, '紧凑');
});

test('旧版 targetSeconds 仍作为硬上限生效', () => {
  const result = normalizeStoryboard({
    estimatedSeconds: 90,
    shots: Array.from({ length: 8 }, () => shot({ duration: 12, dialogue: '' }))
  }, { characters, targetSeconds: 40 });

  const total = result.shots.reduce((sum, item) => sum + item.duration, 0);
  assert.ok(total <= 40, `total=${total}`);
});

test('资产清单默认没有采用图，重复提到同一角色也不产生值', () => {
  const result = normalizeStoryboard({
    shots: [shot(), shot({ characters: ['苏晚', '陆沉'] })],
    assets: [{ name: '苏晚', kind: 'character' }, { name: '急诊走廊', kind: 'scene' }]
  }, { characters });
  const su = result.assetPlan.subjects.find((subject) => subject.key === 'character:苏晚');
  const corridor = result.assetPlan.subjects.find((subject) => subject.key === 'scene:急诊走廊');
  assert.equal(su.approvedImageId, null);
  assert.equal(corridor.approvedImageId, null);
  assert.equal(result.assetPlan.subjects.filter((subject) => subject.key === 'character:苏晚').length, 1);
});
