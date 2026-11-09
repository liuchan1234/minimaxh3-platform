import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canSaveJob,
  categoryOptions,
  defaultReferenceImage,
  folderSummary,
  isActiveJob,
  jobRows,
  jobStatusText,
  referenceChoices
} from '../public/look-studio-ui.js';

const image = (id, options = {}) => ({
  id,
  url: `/api/characters/c1/images/${id}.png`,
  variantId: 'default',
  view: '',
  originalName: `${id}.png`,
  ...options
});

test('categoryOptions 标记自定义分类', () => {
  assert.deepEqual(categoryOptions([
    { id: 'xianxia', label: '仙子', custom: false },
    { id: 'cat-1', label: '蒸汽朋克', custom: true },
    null
  ]), [
    { value: 'xianxia', label: '仙子', custom: false },
    { value: 'cat-1', label: '蒸汽朋克（自定义）', custom: true }
  ]);
  assert.deepEqual(categoryOptions(null), []);
});

test('默认参考图优先默认造型里的角色板', () => {
  const plain = image('plain');
  const sheet = image('sheet', { view: 'sheet' });
  const lookSheet = image('look-sheet', { view: 'sheet', variantId: 'var-1' });
  assert.equal(defaultReferenceImage({ images: [plain, sheet, lookSheet] }).id, 'sheet');
  assert.equal(defaultReferenceImage({ images: [lookSheet] }).id, 'look-sheet');
  assert.equal(defaultReferenceImage({ images: [plain] }).id, 'plain');
  assert.equal(defaultReferenceImage({ images: [] }), null);

  const mine = image('mine', { variantId: 'var-1' });
  assert.equal(
    defaultReferenceImage({ variants: [{ id: 'var-1' }], images: [plain, mine] }).id,
    'mine'
  );
});

test('referenceChoices 输出缩略图选项并标出默认项', () => {
  const choices = referenceChoices(
    { images: [image('front', { view: 'body_front' }), image('sheet', { view: 'sheet' })] },
    { body_front: '全身正', sheet: '六视图板' }
  );
  assert.deepEqual(choices.map((item) => item.label), ['全身正', '六视图板']);
  assert.equal(choices[0].selected, false);
  assert.equal(choices[1].selected, true);
  assert.equal(choices[1].url, '/api/characters/c1/images/sheet.png');
});

test('folderSummary 统计造型、图片和音频', () => {
  assert.equal(
    folderSummary({
      kind: 'character',
      variants: [{ id: 'default' }, { id: 'var-1' }],
      images: [image('a'), image('b')],
      audios: [{ id: 'au1' }]
    }),
    '2 个造型 · 2 张图 · 1 条音频'
  );
  assert.equal(folderSummary({ kind: 'scene', images: [image('a')] }), '1 张图');
});

test('任务状态文案与可保存判断', () => {
  assert.equal(jobStatusText({ status: 'queued' }), '排队中');
  assert.equal(jobStatusText({ status: 'running', progress: 40 }), '生成中 40%');
  assert.equal(jobStatusText({ status: 'done' }), '预览已生成');
  assert.equal(jobStatusText({ status: 'done', previewUrl: '/p' }), '预览已生成');
  assert.equal(jobStatusText({ status: 'done', previewUrl: '' }), '预览已过期');
  assert.equal(jobStatusText({ status: 'saved', savedVariantLabel: '仙子' }), '已保存为「仙子」');
  assert.equal(jobStatusText({ status: 'failed', error: '显存不足' }), '生成失败：显存不足');
  assert.equal(canSaveJob({ status: 'done', previewUrl: '/p' }), true);
  assert.equal(canSaveJob({ status: 'done', previewUrl: '' }), false);
  assert.equal(canSaveJob({ status: 'saved', previewUrl: '/p' }), false);

  const rows = jobRows([
    { id: '2', status: 'done', previewUrl: '/p', variantLabel: '古风' },
    { id: '1', status: 'running', progress: 10 }
  ]);
  assert.deepEqual(rows.map((row) => [row.id, row.active, row.canSave]), [
    ['2', false, true],
    ['1', true, false]
  ]);
  assert.equal(isActiveJob({ status: 'queued' }), true);
  assert.equal(isActiveJob({ status: 'done' }), false);

  // An unsaved preview or a running job must not disappear just because newer
  // terminal rows pushed it past the visible cap.
  const many = [
    { id: '6', status: 'saved' },
    { id: '5', status: 'failed' },
    { id: '4', status: 'cancelled' },
    { id: '3', status: 'saved' },
    { id: '2', status: 'saved' },
    { id: '1', status: 'done', previewUrl: '/old' },
    { id: '0', status: 'running', progress: 5 }
  ];
  assert.deepEqual(jobRows(many, 5).map((row) => row.id), ['6', '5', '4', '3', '2', '1', '0']);
});
