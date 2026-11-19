import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_PRESET,
  IMAGE_SIZE_PRESETS,
  formatParams,
  groupJobs,
  jobStatusText,
  presetFor,
  presetKeyFor,
  requestBody,
  seedsForBatch,
  validateImageForm
} from '../public/images-ui.js';

test('尺寸预设都在 Qwen 允许的范围内且是 16 的倍数', () => {
  assert.equal(IMAGE_SIZE_PRESETS.length >= 5, true);
  assert.equal(presetFor(DEFAULT_PRESET)?.key, DEFAULT_PRESET);
  for (const preset of IMAGE_SIZE_PRESETS) {
    assert.equal(preset.width % 16, 0, preset.key);
    assert.equal(preset.height % 16, 0, preset.key);
    assert.equal(preset.width >= 256 && preset.width <= 2048, true, preset.key);
    assert.equal(preset.height >= 256 && preset.height <= 2048, true, preset.key);
  }
  assert.equal(presetFor('9:16').width, 864);
  assert.equal(presetFor('9:16').height, 1536);
  assert.equal(presetKeyFor(1024, 1024), '1:1');
  assert.equal(presetKeyFor(1000, 1000), '');
  assert.equal(presetFor('nope'), null);
});

test('seedsForBatch 连续、回绕、随机去重', () => {
  assert.deepEqual(seedsForBatch({ seed: 10, count: 3 }), [10, 11, 12]);
  assert.deepEqual(seedsForBatch({ seed: 2 ** 48 - 1, count: 2 }), [2 ** 48 - 1, 0]);
  assert.equal(seedsForBatch({ count: 1 }).length, 1);

  const sequence = [5, 5, 6, 7];
  let index = 0;
  const drawn = seedsForBatch({ count: 3, random: () => sequence[index++] });
  assert.deepEqual(drawn, [5, 6, 7]);
  assert.equal(new Set(drawn).size, 3);

  const big = seedsForBatch({ count: 4 });
  assert.equal(big.length, 4);
  assert.equal(big.every((seed) => Number.isInteger(seed) && seed >= 0 && seed < 2 ** 48), true);
});

test('validateImageForm 覆盖必填、数量、参考图与未启用', () => {
  assert.equal(validateImageForm({ prompt: '一只猫' }), '');
  assert.equal(validateImageForm({ prompt: '   ' }), '先写一段提示词');
  assert.equal(validateImageForm({ prompt: 'x', enabled: false }).includes('未配置'), true);
  assert.equal(validateImageForm({ prompt: 'x', count: 5, maxBatch: 4 }).includes('1–4'), true);
  assert.equal(validateImageForm({ prompt: 'x', references: [{}, {}, {}, {}] }).includes('最多 3 张'), true);
  assert.equal(
    validateImageForm({ prompt: 'x', references: [{ source: 'asset', assetId: 'a' }], editEnabled: false }).includes('编辑工作流'),
    true
  );
  assert.equal(
    validateImageForm({ prompt: 'x', references: [{ source: 'upload', storedName: 'a.png' }] }).includes('不完整'),
    true
  );
  assert.equal(
    validateImageForm({
      prompt: 'x',
      references: [{ source: 'upload', uploadId: 'u', storedName: 'a.png' }]
    }),
    ''
  );
});

test('requestBody 区分本地上传与资产库引用，空种子为 null', () => {
  assert.deepEqual(requestBody({
    prompt: '  猫  ',
    negative: '糊',
    width: 864,
    height: 1536,
    steps: 30,
    cfg: 3.5,
    seed: '',
    count: 2,
    references: [
      { source: 'upload', uploadId: 'u1', storedName: 'a.png', name: 'a.png', previewUrl: '/api/uploads/a.png' },
      { source: 'asset', assetId: 'asset-1', name: '人物' }
    ]
  }), {
    prompt: '  猫  ',
    negative: '糊',
    width: 864,
    height: 1536,
    steps: 30,
    cfg: 3.5,
    seed: null,
    count: 2,
    references: [
      { uploadId: 'u1', storedName: 'a.png', name: 'a.png', previewUrl: '/api/uploads/a.png' },
      { assetId: 'asset-1', name: '人物' }
    ]
  });

  assert.equal(requestBody({ prompt: 'x', seed: '42' }).seed, 42);
  assert.equal(requestBody({ prompt: 'x' }).count, 1);
});

test('groupJobs 按批次聚合、统计状态并按时间倒序', () => {
  const jobs = [
    { id: 'a1', batchId: 'b1', batchIndex: 2, status: 'done', createdAt: 100 },
    { id: 'a2', batchId: 'b1', batchIndex: 1, status: 'failed', createdAt: 100 },
    { id: 'b1', batchId: 'b2', batchIndex: 1, status: 'running', createdAt: 200 },
    { id: 'b2', batchId: 'b2', batchIndex: 2, status: 'queued', createdAt: 201 }
  ];
  const groups = groupJobs(jobs);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].batchId, 'b2');
  assert.equal(groups[0].active, 2);
  assert.equal(groups[0].jobs.map((job) => job.id).join(','), 'b1,b2');
  assert.equal(groups[1].batchId, 'b1');
  assert.equal(groups[1].done, 1);
  assert.equal(groups[1].failed, 1);
  assert.equal(groups[1].jobs.map((job) => job.id).join(','), 'a2,a1');
});

test('jobStatusText 与 formatParams', () => {
  assert.equal(jobStatusText({ status: 'queued' }), '排队中');
  assert.equal(jobStatusText({ status: 'running', progress: 20 }), '生成中 20%');
  assert.equal(jobStatusText({ status: 'running', progress: 100 }), '生成中 99%');
  assert.equal(jobStatusText({ status: 'done' }), '完成');
  assert.equal(jobStatusText({ status: 'interrupted' }), '已中断');

  assert.equal(
    formatParams({ width: 864, height: 1536, steps: 30, cfg: 3.5, seed: 42 }),
    '864×1536 · 30 步 · CFG 3.5 · 种子 42'
  );
  assert.equal(formatParams({ width: 1024, height: 1024 }), '1024×1024');
  assert.equal(formatParams({}), '');
});
