import crypto from 'node:crypto';
import { EXTENSIONS, MIME, extensionOf, looksLike, safeName } from './media.js';

const KINDS = new Set(['image', 'audio', 'video']);
const ID_RE = /^[0-9a-f-]{36}$/i;

/**
 * The user's asset library. Metadata lives in DATA_DIR/assets.json; the bytes
 * live in R2 under `assets/<kind>/<id><ext>` and `results/<jobId>.mp4`.
 */
export class Assets {
  constructor({ store, r2, maxBytes = 100 * 1024 * 1024 }) {
    this.store = store;
    this.r2 = r2;
    this.maxBytes = maxBytes;
    this.items = [];
  }

  get enabled() {
    return Boolean(this.r2);
  }

  async init() {
    const data = await this.store.readJson('assets.json', { assets: [] });
    this.items = Array.isArray(data.assets) ? data.assets : [];
  }

  persist() {
    return this.store.writeJson('assets.json', { assets: this.items });
  }

  get(id) {
    return this.items.find((item) => item.id === id) ?? null;
  }

  async publicView(item) {
    return {
      id: item.id,
      kind: item.kind,
      name: item.name,
      size: item.size,
      source: item.source,
      createdAt: item.createdAt,
      url: await this.r2.presignGet(item.key, { expires: 3600 })
    };
  }

  async list(limit = 200) {
    if (!this.enabled) return [];
    const items = this.items.slice(0, limit);
    return Promise.all(items.map((item) => this.publicView(item)));
  }

  /** Step 1 of a direct upload: validate and hand the browser a signed PUT. */
  async presign({ name, kind, size }) {
    if (!this.enabled) throw Object.assign(new Error('没有配置 R2'), { status: 400 });
    if (!KINDS.has(kind)) throw Object.assign(new Error('素材类型不正确'), { status: 400 });

    const ext = extensionOf(name);
    if (!EXTENSIONS[kind].has(ext)) {
      throw Object.assign(new Error(`不支持的文件类型：${ext || '未知'}`), { status: 400 });
    }
    const bytes = Number(size);
    if (!Number.isFinite(bytes) || bytes <= 0) throw Object.assign(new Error('文件大小不正确'), { status: 400 });
    if (bytes > this.maxBytes) {
      throw Object.assign(new Error(`文件超过 ${Math.round(this.maxBytes / 1024 / 1024)} MB`), { status: 413 });
    }

    const id = crypto.randomUUID();
    const key = `assets/${kind}/${id}${ext}`;
    const contentType = MIME[ext];
    const uploadUrl = await this.r2.presignPut(key, contentType);

    return {
      assetId: id,
      key,
      uploadUrl,
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      expiresIn: 900
    };
  }

  /** Step 2: the browser finished the PUT — verify what actually landed. */
  async commit({ assetId, kind, ext, name }) {
    if (!this.enabled) throw Object.assign(new Error('没有配置 R2'), { status: 400 });
    if (!ID_RE.test(String(assetId ?? ''))) throw Object.assign(new Error('assetId 不合法'), { status: 400 });
    if (!KINDS.has(kind)) throw Object.assign(new Error('素材类型不正确'), { status: 400 });

    const suffix = String(ext ?? '').toLowerCase();
    if (!EXTENSIONS[kind].has(suffix)) throw Object.assign(new Error('扩展名不正确'), { status: 400 });

    const key = `assets/${kind}/${assetId}${suffix}`;
    const head = await this.r2.head(key);
    if (!head) throw Object.assign(new Error('文件没有上传成功，请重试'), { status: 400 });
    if (head.size > this.maxBytes) {
      await this.r2.delete(key).catch(() => {});
      throw Object.assign(new Error('文件超过大小上限'), { status: 413 });
    }

    const probe = await this.r2.head16(key).catch(() => null);
    if (!looksLike(kind, probe)) {
      await this.r2.delete(key).catch(() => {});
      throw Object.assign(new Error('文件内容与类型不符'), { status: 400 });
    }

    const existing = this.get(assetId);
    const item = existing ?? {
      id: assetId,
      kind,
      name: safeName(name || `${assetId}${suffix}`),
      size: head.size,
      contentType: MIME[suffix],
      key,
      source: 'upload',
      createdAt: Date.now()
    };
    if (!existing) this.items.unshift(item);
    await this.persist();
    return this.publicView(item);
  }

  /**
   * Relay upload for browsers that cannot PUT to R2 directly (CORS not granted
   * on a shared bucket, corporate proxy, etc.). Same verification as commit.
   */
  async upload({ kind, name, buffer }) {
    if (!this.enabled) throw Object.assign(new Error('没有配置 R2'), { status: 400 });
    if (!KINDS.has(kind)) throw Object.assign(new Error('素材类型不正确'), { status: 400 });

    const ext = extensionOf(name);
    if (!EXTENSIONS[kind].has(ext)) {
      throw Object.assign(new Error(`不支持的文件类型：${ext || '未知'}`), { status: 400 });
    }
    if (!buffer?.length) throw Object.assign(new Error('没有收到文件'), { status: 400 });
    if (buffer.length > this.maxBytes) {
      throw Object.assign(new Error(`文件超过 ${Math.round(this.maxBytes / 1024 / 1024)} MB`), { status: 413 });
    }
    if (!looksLike(kind, buffer.subarray(0, 16))) {
      throw Object.assign(new Error('文件内容与类型不符'), { status: 400 });
    }

    const id = crypto.randomUUID();
    const key = `assets/${kind}/${id}${ext}`;
    await this.r2.put(key, buffer, MIME[ext]);

    const item = {
      id,
      kind,
      name: safeName(name || `${id}${ext}`),
      size: buffer.length,
      contentType: MIME[ext],
      key,
      source: 'upload',
      createdAt: Date.now()
    };
    this.items.unshift(item);
    await this.persist();
    return this.publicView(item);
  }

  async remove(id) {
    const index = this.items.findIndex((item) => item.id === id);
    if (index === -1) throw Object.assign(new Error('素材不存在'), { status: 404 });
    const [item] = this.items.splice(index, 1);
    await this.persist();
    await this.r2.delete(item.key).catch((err) => console.error('[assets] 删除对象失败', err.message));
    return item;
  }

  async buffer(key) {
    if (!this.enabled) throw new Error('没有配置 R2');
    return this.r2.get(key);
  }

  /** Persist a finished clip in R2 and surface it in the library. */
  async saveResult({ jobId, buffer, filename }) {
    if (!this.enabled) return null;
    const id = crypto.randomUUID();
    const key = `results/${jobId}.mp4`;
    await this.r2.put(key, buffer, 'video/mp4');
    const item = {
      id,
      kind: 'video',
      name: safeName(filename || `${jobId}.mp4`),
      size: buffer.length,
      contentType: 'video/mp4',
      key,
      source: 'result',
      jobId,
      createdAt: Date.now()
    };
    this.items.unshift(item);
    await this.persist();
    return { id, key };
  }
}
