import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import {
  Ffmpeg,
  FfmpegError,
  aspectRatioOf,
  clipProbeError,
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

test('parseProbe 提取宽高、时长、音轨、帧率与音频/像素格式', () => {
  const result = parseProbe(JSON.stringify({
    format: { duration: '6.04' },
    streams: [
      { codec_type: 'video', codec_name: 'h264', width: 720, height: 1280, avg_frame_rate: '24/1', pix_fmt: 'yuv420p' },
      { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2 }
    ]
  }));
  assert.deepEqual(result, {
    duration: 6.04,
    width: 720,
    height: 1280,
    videoCodec: 'h264',
    audioCodec: 'aac',
    hasAudio: true,
    fps: 24,
    pixFmt: 'yuv420p',
    audioSampleRate: 48000,
    audioChannels: 2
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

test('isUniform 拒绝采样率/声道/像素格式不一致的片段', () => {
  const base = probe({ pixFmt: 'yuv420p', audioSampleRate: 48000, audioChannels: 2 });
  assert.equal(isUniform([base, probe({ pixFmt: 'yuv420p', audioSampleRate: 48000, audioChannels: 2 })]), true);
  assert.equal(isUniform([base, probe({ pixFmt: 'yuv420p', audioSampleRate: 44100, audioChannels: 2 })]), false);
  assert.equal(isUniform([base, probe({ pixFmt: 'yuv420p', audioSampleRate: 48000, audioChannels: 1 })]), false);
  assert.equal(isUniform([base, probe({ pixFmt: 'yuvj420p', audioSampleRate: 48000, audioChannels: 2 })]), false);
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

test('aspectRatioOf 解析工作流的画幅字符串', () => {
  assert.equal(aspectRatioOf('9:16 (Portrait)'), 0.5625);
  assert.equal(aspectRatioOf('16:9 (Widescreen)'), 16 / 9);
  assert.equal(aspectRatioOf('bad'), null);
});

test('clipProbeError 接受时长接近、画幅一致、有音轨的 mp4', () => {
  assert.equal(clipProbeError(probe({ duration: 6.2 }), {
    duration: 6,
    aspectRatio: '9:16 (Portrait)'
  }), null);
});

test('clipProbeError 拒绝无音轨、时长差太多、画幅不符', () => {
  assert.match(
    clipProbeError(probe({ hasAudio: false }), { duration: 6, aspectRatio: '9:16 (Portrait)' }),
    /音轨/
  );
  assert.match(
    clipProbeError(probe({ duration: 10 }), { duration: 6, aspectRatio: '9:16 (Portrait)' }),
    /时长/
  );
  assert.match(
    clipProbeError(probe({ width: 1280, height: 720, duration: 6 }), {
      duration: 6,
      aspectRatio: '9:16 (Portrait)'
    }),
    /画幅/
  );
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
