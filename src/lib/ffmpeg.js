import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';

export class FfmpegError extends Error {
  constructor(message, stderr = '') {
    super(message);
    this.name = 'FfmpegError';
    this.stderr = stderr;
  }
}

const FPS = 24;

/** One line for the concat demuxer's list file. */
export function concatListLine(file) {
  return `file '${String(file).replace(/'/g, `'\\''`)}'`;
}

export function probeArgs(file) {
  return ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file];
}

export function concatCopyArgs({ listPath, outPath }) {
  return [
    '-hide_banner', '-nostdin', '-y',
    '-f', 'concat', '-safe', '0', '-i', listPath,
    '-map', '0:v:0', '-map', '0:a?',
    '-c', 'copy', '-movflags', '+faststart',
    outPath
  ];
}

export function normalizeArgs({ inPath, outPath, width, height, hasAudio }) {
  const w = Math.max(2, Math.round(width / 2) * 2);
  const h = Math.max(2, Math.round(height / 2) * 2);
  const args = ['-hide_banner', '-nostdin', '-y', '-i', inPath];
  if (!hasAudio) {
    args.push('-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000');
  }
  args.push(
    '-vf', `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${FPS}`,
    '-map', '0:v:0', '-map', hasAudio ? '0:a:0' : '1:a:0',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
    '-shortest', '-movflags', '+faststart',
    outPath
  );
  return args;
}

function parseFps(value) {
  if (!value) return null;
  const [num, den] = String(value).split('/').map(Number);
  if (Number.isFinite(num) && Number.isFinite(den) && den > 0) return num / den;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Flatten ffprobe JSON into the handful of fields the assembler needs. */
export function parseProbe(json) {
  let data = json;
  if (typeof json === 'string') data = JSON.parse(json);
  const streams = Array.isArray(data?.streams) ? data.streams : [];
  const video = streams.find((stream) => stream.codec_type === 'video');
  const audio = streams.find((stream) => stream.codec_type === 'audio');
  if (!video) throw new FfmpegError('文件里没有视频流');
  const duration = Number(data?.format?.duration ?? video.duration);
  return {
    duration: Number.isFinite(duration) ? duration : 0,
    width: Number(video.width) || 0,
    height: Number(video.height) || 0,
    videoCodec: String(video.codec_name ?? ''),
    audioCodec: String(audio?.codec_name ?? ''),
    hasAudio: Boolean(audio),
    fps: parseFps(video.avg_frame_rate ?? video.r_frame_rate)
  };
}

export function isUniform(probes) {
  if (!probes.length) return false;
  const first = probes[0];
  if (!first.width || !first.height) return false;
  return probes.every((probe) => (
    probe.width === first.width
    && probe.height === first.height
    && probe.videoCodec === 'h264'
    && probe.hasAudio
    && probe.audioCodec === 'aac'
    && probe.fps !== null
    && Math.abs(probe.fps - FPS) < 0.1
  ));
}

export class Ffmpeg {
  constructor({ bin = 'ffmpeg', probeBin = 'ffprobe', timeoutMs = 600_000, spawnImpl = spawn } = {}) {
    this.bin = bin;
    this.probeBin = probeBin;
    this.timeoutMs = timeoutMs;
    this.spawnImpl = spawnImpl;
  }

  run(bin, args, { timeoutMs = this.timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let child;
      try {
        child = this.spawnImpl(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false });
      } catch (err) {
        reject(new FfmpegError(`无法启动 ${bin}：${err.message}`));
        return;
      }

      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
        reject(new FfmpegError(`${bin} 超时`));
      }, timeoutMs);

      child.stdout?.on('data', (chunk) => {
        stdout = (stdout + chunk).slice(-65536);
      });
      child.stderr?.on('data', (chunk) => {
        stderr = (stderr + chunk).slice(-8192);
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(new FfmpegError(`无法启动 ${bin}：${err.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve({ stdout, stderr });
        else reject(new FfmpegError(`${bin} 退出码 ${code}`, stderr));
      });
    });
  }

  async isAvailable() {
    try {
      await this.run(this.bin, ['-version'], { timeoutMs: 10_000 });
      await this.run(this.probeBin, ['-version'], { timeoutMs: 10_000 });
      return true;
    } catch {
      return false;
    }
  }

  async probe(file) {
    const { stdout } = await this.run(this.probeBin, probeArgs(file), { timeoutMs: 30_000 });
    try {
      return parseProbe(stdout);
    } catch (err) {
      throw new FfmpegError(`探测 ${path.basename(file)} 失败：${err.message}`, stdout.slice(-2000));
    }
  }

  async verify(outPath, expectedDuration, { requireAudio = true } = {}) {
    const probe = await this.probe(outPath);
    if (requireAudio && !probe.hasAudio) throw new FfmpegError('成片没有音轨');
    if (expectedDuration > 0) {
      const tolerance = Math.max(2, expectedDuration * 0.05);
      if (Math.abs(probe.duration - expectedDuration) > tolerance) {
        throw new FfmpegError(
          `成片时长异常：${probe.duration.toFixed(1)}s，期望 ${expectedDuration.toFixed(1)}s`
        );
      }
    }
    return probe;
  }

  async concatCopy(clips, outPath) {
    const listPath = `${outPath}.list.txt`;
    await fsp.writeFile(listPath, `${clips.map(concatListLine).join('\n')}\n`, 'utf8');
    try {
      await this.run(this.bin, concatCopyArgs({ listPath, outPath }));
    } finally {
      await fsp.rm(listPath, { force: true });
    }
  }

  async reencode(clips, probes, outPath, { width, height } = {}) {
    const first = probes.find((probe) => probe.width && probe.height);
    const targetWidth = width || first?.width || 720;
    const targetHeight = height || first?.height || 1280;
    const dir = path.dirname(outPath);
    const base = path.basename(outPath, path.extname(outPath));
    const normalized = [];

    try {
      for (const [index, clip] of clips.entries()) {
        const target = path.join(dir, `${base}.norm-${index}.mp4`);
        normalized.push(target);
        await this.run(this.bin, normalizeArgs({
          inPath: clip,
          outPath: target,
          width: targetWidth,
          height: targetHeight,
          hasAudio: probes[index].hasAudio
        }));
      }
      await this.concatCopy(normalized, outPath);
    } finally {
      await Promise.all(normalized.map((file) => fsp.rm(file, { force: true })));
    }
  }

  /**
   * Concatenate clips into outPath.
   * mode: auto (copy then fall back), copy (copy only), reencode (always).
   */
  async assemble({ clips, outPath, mode = 'auto', width, height } = {}) {
    if (!Array.isArray(clips) || clips.length === 0) throw new FfmpegError('没有可拼接的镜头');
    const effectiveMode = ['auto', 'copy', 'reencode'].includes(mode) ? mode : 'auto';

    const probes = [];
    for (const clip of clips) probes.push(await this.probe(clip));
    const expected = probes.reduce((sum, probe) => sum + probe.duration, 0);

    if (effectiveMode !== 'reencode') {
      if (isUniform(probes)) {
        try {
          await this.concatCopy(clips, outPath);
          return await this.verify(outPath, expected);
        } catch (err) {
          await fsp.rm(outPath, { force: true });
          if (effectiveMode === 'copy') throw err;
        }
      } else if (effectiveMode === 'copy') {
        throw new FfmpegError('镜头参数不一致，无法直接 copy 拼接');
      }
    }

    await fsp.rm(outPath, { force: true });
    await this.reencode(clips, probes, outPath, { width, height });
    return this.verify(outPath, expected);
  }
}
