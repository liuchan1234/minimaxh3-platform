import fsp from 'node:fs/promises';
import path from 'node:path';

/** Tiny JSON store with serialized, atomic writes. Single process only. */
export class Store {
  constructor(dir) {
    this.dir = dir;
    this.chain = Promise.resolve();
  }

  async init() {
    await fsp.mkdir(path.join(this.dir, 'uploads'), { recursive: true });
    await fsp.mkdir(path.join(this.dir, 'results'), { recursive: true });
    // Character portraits and drama clips live outside the swept dirs.
    await fsp.mkdir(path.join(this.dir, 'characters', '.tmp'), { recursive: true });
    await fsp.mkdir(path.join(this.dir, 'drama', 'clips'), { recursive: true });
    await fsp.mkdir(path.join(this.dir, 'drama', 'final'), { recursive: true });
    // Standalone image workbench gallery: kept images plus per-batch staging.
    await fsp.mkdir(path.join(this.dir, 'gallery'), { recursive: true });
    await fsp.mkdir(path.join(this.dir, 'gallery', '.tmp'), { recursive: true });
    // Multi-shot batches keep their own clips and staged reference images.
    await fsp.mkdir(path.join(this.dir, 'shot-batches'), { recursive: true });
    await fsp.mkdir(path.join(this.dir, 'shot-batches', '.tmp'), { recursive: true });
    await this.assertWritable();
  }

  async assertWritable() {
    const probe = path.join(this.dir, '.write-test');
    await fsp.writeFile(probe, 'ok');
    await fsp.rm(probe, { force: true });
  }

  path(...parts) {
    return path.join(this.dir, ...parts);
  }

  async readJson(name, fallback) {
    try {
      return JSON.parse(await fsp.readFile(path.join(this.dir, name), 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return fallback;
      if (err instanceof SyntaxError) {
        console.error(`[store] ${name} 损坏，已忽略`);
        return fallback;
      }
      throw err;
    }
  }

  writeJson(name, value) {
    const target = path.join(this.dir, name);
    const tmp = `${target}.tmp`;
    const data = JSON.stringify(value, null, 2);
    this.chain = this.chain
      .catch(() => {})
      .then(async () => {
        await fsp.writeFile(tmp, data);
        await fsp.rename(tmp, target);
      });
    return this.chain;
  }
}
