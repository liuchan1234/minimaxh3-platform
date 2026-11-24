import assert from 'node:assert/strict';
import test from 'node:test';
import {
  addShot,
  batchSignature,
  buildBody,
  createShot,
  hasActiveBatch,
  listSignature,
  moveShot,
  removeShot,
  retryableShots,
  shouldPoll,
  statusText,
  validateDraft
} from '../public/shot-batch-ui.js';

const shots = (...prompts) => prompts.map((prompt, index) => createShot({ key: `k${index}`, prompt }));

test('createShot 提供默认时长、空种子和参考图列表', () => {
  const first = createShot();
  const second = createShot();
  assert.equal(first.duration, 6);
  assert.equal(first.seed, '');
  assert.deepEqual(first.images, []);
  assert.notEqual(first.key, second.key);
  assert.equal(createShot({ key: 'fixed', duration: 9 }).key, 'fixed');
});

test('增删移动保持顺序，边界移动无副作用', () => {
  const list = shots('a', 'b', 'c');
  const added = addShot(list, createShot({ key: 'd', prompt: 'd' }));
  assert.deepEqual(added.map((shot) => shot.prompt), ['a', 'b', 'c', 'd']);
  assert.deepEqual(list.map((shot) => shot.prompt), ['a', 'b', 'c'], 'addShot 不修改原数组');

  assert.deepEqual(removeShot(added, 'k1').map((shot) => shot.prompt), ['a', 'c', 'd']);
  assert.deepEqual(moveShot(added, 'k0', 1).map((shot) => shot.prompt), ['b', 'a', 'c', 'd']);
  assert.deepEqual(moveShot(added, 'd', -1).map((shot) => shot.prompt), ['a', 'b', 'd', 'c']);
  assert.equal(moveShot(added, 'k0', -1), added);
  assert.equal(moveShot(added, 'd', 1), added);
  assert.equal(moveShot(added, 'missing', 1), added);
});

test('validateDraft 覆盖空列表、数量、提示词、时长、图片和上传中', () => {
  assert.equal(validateDraft({ shots: [] }).ok, false);
  assert.match(validateDraft({ shots: shots('a', 'b') }, { maxShots: 1 }).error, /最多 1 条/);

  const blank = shots('a', '   ');
  assert.match(validateDraft({ shots: blank }).error, /第 2 条分镜的提示词不能为空/);

  assert.match(
    validateDraft({ shots: shots('x'.repeat(11)) }, { maxPromptChars: 10 }).error,
    /超过 10 字符/
  );

  assert.match(
    validateDraft({ shots: [createShot({ prompt: 'a', duration: 20 })] }).error,
    /时长需要在 2–12 秒之间/
  );
  assert.equal(validateDraft({ shots: [createShot({ prompt: 'a', duration: '' })] }).ok, true);
  assert.match(
    validateDraft({ shots: [createShot({ prompt: 'a', duration: 'abc' })] }).error,
    /时长格式不正确/
  );

  const many = createShot({ prompt: 'a', images: Array.from({ length: 10 }, (_, i) => ({ assetId: `${i}` })) });
  assert.match(validateDraft({ shots: [many] }).error, /最多 9 张/);

  assert.match(validateDraft({ shots: shots('a') }, { uploading: 1 }).error, /上传/);
  assert.equal(validateDraft({ shots: shots('a', 'b') }).ok, true);
});

test('buildBody 映射素材 id、抽取种子并夹取时长', () => {
  const body = buildBody({
    title: '  雨夜  ',
    shots: [
      createShot({
        prompt: '  第一镜  ',
        duration: 99,
        seed: '42',
        images: [
          { assetId: 'asset-1' },
          { uploadId: 'upload-1' },
          { assetId: 'asset-1' },
          { name: 'broken' },
          { assetId: null, uploadId: null }
        ]
      }),
      createShot({ prompt: '第二镜', duration: '', seed: '  ' }),
      createShot({ prompt: '第三镜', duration: 1, seed: 'abc' })
    ],
    params: { steps: 8, aspect_ratio: '9:16' }
  });

  assert.equal(body.title, '雨夜');
  assert.equal(body.params.steps, 8);
  assert.deepEqual(body.shots[0], {
    prompt: '第一镜',
    duration: 12,
    seed: 42,
    images: ['asset-1', 'upload-1']
  });
  assert.equal(body.shots[1].duration, 6);
  assert.equal(body.shots[1].seed, 'random');
  assert.equal(body.shots[2].duration, 2);
  assert.equal(body.shots[2].seed, 'random');
});

test('retryableShots 只返回未完成或失败的镜头', () => {
  const batch = {
    shots: [
      { id: '1', status: 'done' },
      { id: '2', status: 'failed' },
      { id: '3', status: 'pending' },
      { id: '4', status: 'canceled' },
      { id: '5', status: 'interrupted' },
      { id: '6', status: 'generating' }
    ]
  };
  assert.deepEqual(retryableShots(batch).map((shot) => shot.id), ['2', '3', '4', '5']);
  assert.deepEqual(retryableShots(null), []);
});

test('batchSignature 随状态、进度、结束时间和错误变化', () => {
  const base = { id: 'b1', status: 'queued', progress: { completed: 0, total: 3 } };
  assert.equal(batchSignature(base), 'b1:queued:0:3::');
  assert.notEqual(batchSignature(base), batchSignature({ ...base, status: 'running' }));
  assert.notEqual(batchSignature(base), batchSignature({ ...base, progress: { completed: 1, total: 3 } }));
  assert.notEqual(batchSignature(base), batchSignature({ ...base, finishedAt: 5 }));
  assert.notEqual(batchSignature(base), batchSignature({ ...base, error: 'x' }));
  assert.equal(listSignature([base, base]), `${batchSignature(base)}|${batchSignature(base)}`);
  assert.equal(listSignature([]), '');
  assert.equal(batchSignature(null), '');
});

test('shouldPoll 只在快速生成页的多条模式且有进行中批次时为真', () => {
  const active = [{ status: 'running' }];
  const done = [{ status: 'done' }];
  assert.equal(shouldPoll({ visible: true, mode: 'multi', batches: active }), true);
  assert.equal(shouldPoll({ visible: false, mode: 'multi', batches: active }), false);
  assert.equal(shouldPoll({ visible: true, mode: 'single', batches: active }), false);
  assert.equal(shouldPoll({ visible: true, mode: 'multi', batches: done }), false);
  assert.equal(shouldPoll({ visible: true, mode: 'multi', batches: [] }), false);
  assert.equal(hasActiveBatch([{ status: 'queued' }]), true);
  assert.equal(hasActiveBatch(done), false);
});

test('statusText 覆盖批次与镜头状态', () => {
  assert.equal(statusText('partial'), '部分完成');
  assert.equal(statusText('uploading'), '上传参考图');
  assert.equal(statusText('weird'), 'weird');
});
