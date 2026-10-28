import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractJson,
  normalizeShotEdit,
  normalizeStoryboard,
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

test('没有指定角色时用第一个角色兜底并记 warning', () => {
  const result = normalizeStoryboard({ shots: [shot({ characters: [] })] }, { characters });
  assert.deepEqual(result.shots[0].characterIds, ['c1']);
  assert.equal(result.warnings.some((w) => w.includes('没有指定角色')), true);
});

test('duration 夹到 2–15', () => {
  const result = normalizeStoryboard({
    shots: [
      shot({ duration: 99 }),
      shot({ duration: 1 })
    ]
  }, { characters, maxProjectSeconds: 60 });

  assert.equal(result.shots[0].duration, 15);
  assert.equal(result.shots[1].duration, 2);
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

test('normalizeShotEdit 缺 prompt 时拒绝', () => {
  assert.throws(
    () => normalizeShotEdit({ prompt: '' }, { characters, index: 1 }),
    (err) => err.status === 400 && /第 2 个镜头/.test(err.message)
  );
});
