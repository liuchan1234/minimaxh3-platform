import assert from 'node:assert/strict';
import test from 'node:test';
import { firstFrameArgs, isContinuation, lastFrameArgs, parseSsim, ssimArgs } from '../src/lib/frame-anchor.js';

test('末帧/首帧抽取参数', () => {
  const last = lastFrameArgs('a.mp4', 'last.png');
  assert.deepEqual(last, ['-y', '-sseof', '-0.15', '-i', 'a.mp4', '-frames:v', '1', '-update', '1', 'last.png']);
  const first = firstFrameArgs('b.mp4', 'first.png');
  assert.deepEqual(first, ['-y', '-i', 'b.mp4', '-frames:v', '1', '-update', '1', 'first.png']);
});

test('SSIM 参数先把两边缩到同宽', () => {
  const args = ssimArgs('a.png', 'b.png');
  assert.ok(args.includes('-lavfi'));
  assert.match(args[args.indexOf('-lavfi') + 1], /scale=512:-2/);
  assert.equal(args.at(-1), '-');
});

test('parseSsim 取出 All 值并夹到 0–1', () => {
  assert.equal(parseSsim('SSIM Y:0.93 U:0.95 V:0.94 All:0.912345 (10.57)'), 0.912345);
  assert.equal(parseSsim('SSIM All:1.02 (99)'), 1);
  assert.equal(parseSsim(''), null);
  assert.equal(parseSsim(undefined), null);
});

test('transition 字段优先于景别推测', () => {
  const previous = { framing: '中景', angle: '平视' };
  // Explicit continuous: same take even though the framing changed.
  assert.equal(isContinuation(previous, { framing: '特写', angle: '俯拍', transition: 'continuous' }), true);
  // Explicit cut: a new shot even when framing and angle match.
  assert.equal(isContinuation(previous, { framing: '中景', angle: '平视', transition: 'cut' }), false);
  // No transition (older storyboards): fall back to framing + angle.
  assert.equal(isContinuation(previous, { framing: '中景', angle: '平视' }), true);
  assert.equal(isContinuation(previous, { framing: '特写', angle: '平视' }), false);
  assert.equal(isContinuation(previous, { framing: '', angle: '' }), false);
});
