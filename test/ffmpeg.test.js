import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import {
  Ffmpeg,
  FfmpegError,
  concatListLine,
  isUniform,
  normalizeArgs,
  parseProbe
} from '../src/lib/ffmpeg.js';

const probe = (patch = {}) => ({
  duration: 6,
  width: 720,
  height: 1280,
  videoCodec: 'h264',
  audioCodec: 'aac',
  hasAudio: true,
  fps: 24,
  ...patch
});

function fakeSpawn({ code = 0, stdout = '', stderr = '' } = {}) {
  return (bin, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      if (stdout) child.stdout.emit('data', Buffer.from(stdout));
      if (stderr) child.stderr.emit('data', Buffer.from(stderr));
      child.emit('close', code);
    });
    return child;
  };
}

test('concat list 行会转义单引号', () => {
  assert.equal(concatListLine("/tmp/a'b.mp4"), "file '/tmp/a'\\''b.mp4'");
});

test('parseProbe 提取宽高、时长、音轨、帧率', () => {
  const result = parseProbe(JSON.stringify({
    format: { duration: '6.04' },
    streams: [
      { codec_type: 'video', codec_name: 'h264', width: 720, height: 1280, avg_frame_rate: '24/1' },
      { codec_type: 'audio', codec_name: 'aac' }
    ]
  }));
  assert.deepEqual(result, {
    duration: 6.04,
    width: 720,
    height: 1280,
    videoCodec: 'h264',
    audioCodec: 'aac',
    hasAudio: true,
    fps: 24
  });
});

test('parseProbe 没有视频流时报错', () => {
  assert.throws(
    () => parseProbe({ streams: [{ codec_type: 'audio', codec_name: 'aac' }] }),
    (err) => err instanceof FfmpegError
  );
});

test('isUniform 要求 h264/aac、同尺寸、24fps', () => {
  assert.equal(isUniform([probe(), probe({ duration: 4 })]), true);
  assert.equal(isUniform([probe(), probe({ width: 1080 })]), false);
  assert.equal(isUniform([probe(), probe({ audioCodec: 'opus' })]), false);
  assert.equal(isUniform([probe(), probe({ hasAudio: false })]), false);
  assert.equal(isUniform([probe(), probe({ fps: 30 })]), false);
});

test('normalizeArgs 无音轨时补静音并统一 24fps', () => {
  const args = normalizeArgs({
    inPath: 'in.mp4',
    outPath: 'out.mp4',
    width: 721,
    height: 1281,
    hasAudio: false
  });
  const joined = args.join(' ');
  assert.match(joined, /anullsrc/);
  assert.match(joined, /scale=722:1282/);
  assert.match(joined, /fps=24/);
  assert.match(joined, /-map 1:a:0/);
  assert.match(joined, /libx264/);
});

test('normalizeArgs 有音轨时映射原音轨', () => {
  const args = normalizeArgs({
    inPath: 'in.mp4',
    outPath: 'out.mp4',
    width: 720,
    height: 1280,
    hasAudio: true
  });
  const joined = args.join(' ');
  assert.doesNotMatch(joined, /anullsrc/);
  assert.match(joined, /-map 0:a:0/);
});

test('isAvailable 依赖 ffmpeg 和 ffprobe 都返回 0', async () => {
  const ok = new Ffmpeg({ spawnImpl: fakeSpawn({ code: 0 }) });
  assert.equal(await ok.isAvailable(), true);

  const missing = new Ffmpeg({ spawnImpl: fakeSpawn({ code: 127, stderr: 'not found' }) });
  assert.equal(await missing.isAvailable(), false);
});

test('assemble 拒绝空镜头列表', async () => {
  const ffmpeg = new Ffmpeg({ spawnImpl: fakeSpawn() });
  await assert.rejects(() => ffmpeg.assemble({ clips: [], outPath: 'x.mp4' }), /没有可拼接的镜头/);
});
