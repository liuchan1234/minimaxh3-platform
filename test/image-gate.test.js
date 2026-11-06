import assert from 'node:assert/strict';
import test from 'node:test';
import { ImageGate } from '../src/lib/image-gate.js';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('ImageGate 串行执行并让失败不堵住后续任务', async () => {
  const gate = new ImageGate();
  let active = 0;
  let peak = 0;
  const order = [];
  const task = (name, fail = false) => gate.run(async () => {
    active += 1;
    peak = Math.max(peak, active);
    order.push(`start:${name}`);
    await wait(5);
    active -= 1;
    order.push(`end:${name}`);
    if (fail) throw new Error(name);
    return name;
  });

  const first = task('a');
  const second = task('b', true);
  const third = task('c');

  assert.equal(await first, 'a');
  await assert.rejects(second, /b/);
  assert.equal(await third, 'c');
  assert.equal(peak, 1);
  assert.deepEqual(order, [
    'start:a', 'end:a',
    'start:b', 'end:b',
    'start:c', 'end:c'
  ]);
});
