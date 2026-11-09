import assert from 'node:assert/strict';
import test from 'node:test';
import { activeJob, jobRowsForDisplay } from '../public/job-list.js';

const job = (id, status) => ({ id, status });

test('活动任务始终显示，已完成只保留最新三条', () => {
  const jobs = [
    job('5', 'done'),
    job('4', 'failed'),
    job('3', 'done'),
    job('2', 'done'),
    job('1', 'done')
  ];
  const rows = jobRowsForDisplay(jobs);
  assert.deepEqual(rows.visible.map((item) => item.id), ['5', '4', '3']);
  assert.equal(rows.olderCount, 2);
  assert.equal(rows.hiddenCount, 2);
});

test('showAll 展开全部历史后再收起', () => {
  const jobs = [
    job('4', 'done'),
    job('3', 'done'),
    job('2', 'done'),
    job('1', 'done')
  ];
  const open = jobRowsForDisplay(jobs, { showAll: true });
  assert.deepEqual(open.visible.map((item) => item.id), ['4', '3', '2', '1']);
  assert.equal(open.olderCount, 1);
  assert.equal(open.hiddenCount, 0);

  const closed = jobRowsForDisplay(jobs, { showAll: false });
  assert.deepEqual(closed.visible.map((item) => item.id), ['4', '3', '2']);
  assert.equal(closed.hiddenCount, 1);
});

test('运行中的任务不受历史条数限制，且保持原顺序', () => {
  const jobs = [
    job('9', 'generating'),
    job('8', 'done'),
    job('7', 'done'),
    job('6', 'done'),
    job('5', 'done'),
    job('4', 'queued')
  ];
  const rows = jobRowsForDisplay(jobs, { limit: 2 });
  assert.deepEqual(rows.visible.map((item) => item.id), ['9', '8', '7', '4']);
  assert.equal(rows.olderCount, 2);
});

test('没有任务或历史不足时没有展开按钮', () => {
  assert.deepEqual(jobRowsForDisplay([]), { visible: [], olderCount: 0, hiddenCount: 0 });
  const rows = jobRowsForDisplay([job('1', 'done'), job('2', 'failed')]);
  assert.equal(rows.visible.length, 2);
  assert.equal(rows.olderCount, 0);
});

test('activeJob 只认运行中的状态', () => {
  for (const status of ['queued', 'waking', 'uploading', 'submitting', 'generating', 'downloading']) {
    assert.equal(activeJob(job('x', status)), true, status);
  }
  for (const status of ['done', 'failed', 'canceled', 'interrupted']) {
    assert.equal(activeJob(job('x', status)), false, status);
  }
});
