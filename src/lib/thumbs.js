import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_OUTPUT = 4 * 1024 * 1024;

function runFfmpeg(bin, args, timeoutMs, spawnImpl) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const child = spawnImpl(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const chunks = [];
    let size = 0;
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      done(reject, new Error(`ffmpeg 生成缩略图超时（${timeoutMs}ms）`));
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_OUTPUT) {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
        done(reject, new Error('缩略图输出过大'));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    child.on('error', (err) => done(reject, err));
    child.on('close', (code) => {
      if (code === 0 && size > 0) done(resolve, Buffer.concat(chunks));
      else done(reject, new Error(`ffmpeg 退出码 ${code}：${stderr.trim().slice(0, 300)}`));
    });
  });
}

/**
 * Disk-cached cover thumbnails for R2-backed image / video assets.
 *
 * The asset library used to paint cards with the original object URLs, so
 * opening /assets pulled dozens of full-size PNGs and video metadata headers
 * straight from R2. Here each asset gets one small JPEG (longest side ≤ 480)
 * built with ffmpeg (which is already required by the drama pipeline) and
 * cached under DATA_DIR/thumbs/. Generation is bounded so a cold grid does not
 * fork a dozen ffmpeg processes at once.
 */
export class Thumbs {
  constructor({
    dir,
    ffmpegBin = 'ffmpeg',
    timeoutMs = 20_000,
    concurrency = 4,
    spawnImpl = spawn
  } = {}) {
    this.dir = dir;
    this.bin = ffmpegBin;
    this.timeoutMs = timeoutMs;
    this.concurrency = Math.max(1, concurrency);
    this.spawnImpl = spawnImpl;
    this.pending = new Map();
    this.active = 0;
    this.waiters = [];
  }

  fileFor(item) {
    return path.join(this.dir, `${item.id}.jpg`);
  }

  async cached(item) {
    try {
      const stat = await fs.stat(this.fileFor(item));
      return stat.size > 0 ? this.fileFor(item) : null;
    } catch {
      return null;
    }
  }

  async remove(id) {
    await fs.rm(path.join(this.dir, `${id}.jpg`), { force: true }).catch(() => {});
  }

  /** Returns the cached/generated JPEG path, or null when ffmpeg cannot make one. */
  async get(item, urlFactory) {
    if (!item?.id || !['image', 'video'].includes(item.kind)) return null;
    const hit = await this.cached(item);
    if (hit) return hit;
    if (this.pending.has(item.id)) return this.pending.get(item.id);
    const job = this.enqueue(async () => {
      const again = await this.cached(item);
      if (again) return again;
      let url;
      try {
        url = typeof urlFactory === 'function' ? await urlFactory() : urlFactory;
      } catch {
        return null;
      }
      if (!url) return null;
      try {
        return await this.build(item, url, this.fileFor(item));
      } catch (err) {
        console.warn(`[thumbs] ${item.kind} ${item.id} 生成失败：${err.message}`);
        return null;
      }
    }).finally(() => this.pending.delete(item.id));
    this.pending.set(item.id, job);
    return job;
  }

  enqueue(fn) {
    return new Promise((resolve, reject) => {
      const run = async () => {
        try { resolve(await fn()); } catch (err) { reject(err); }
        finally { this.release(); }
      };
      if (this.active < this.concurrency) {
        this.active += 1;
        run();
      } else {
        this.waiters.push(run);
      }
    });
  }

  release() {
    const next = this.waiters.shift();
    if (next) next();
    else this.active = Math.max(0, this.active - 1);
  }

  async build(item, url, output) {
    const base = ['-hide_banner', '-loglevel', 'error'];
    const outputArgs = [
      '-frames:v', '1',
      '-vf', "scale='min(480,iw)':-2",
      '-q:v', '5',
      '-f', 'image2pipe', '-vcodec', 'mjpeg', 'pipe:1'
    ];
    let buffer = null;
    if (item.kind === 'video') {
      // Grab a frame slightly into the clip so a black fade-in doesn't become
      // the cover; fall back to the very first frame for very short clips.
      buffer = await runFfmpeg(
        this.bin,
        [...base, '-ss', '0.5', '-i', url, ...outputArgs],
        this.timeoutMs,
        this.spawnImpl
      ).catch(() => null);
      if (!buffer?.length) {
        buffer = await runFfmpeg(
          this.bin,
          [...base, '-i', url, ...outputArgs],
          this.timeoutMs,
          this.spawnImpl
        ).catch(() => null);
      }
    } else {
      buffer = await runFfmpeg(
        this.bin,
        [...base, '-i', url, ...outputArgs],
        this.timeoutMs,
        this.spawnImpl
      );
    }
    if (!buffer?.length) return null;

    await fs.mkdir(this.dir, { recursive: true });
    const tmp = `${output}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, buffer);
    try {
      await fs.rename(tmp, output);
    } catch (err) {
      // Windows: rename over an existing file can fail if another request won.
      await fs.rm(tmp, { force: true }).catch(() => {});
      const again = await this.cached(item);
      if (!again) throw err;
      return again;
    }
    return output;
  }
}
