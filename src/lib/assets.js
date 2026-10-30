import crypto from 'node:crypto';
import path from 'node:path';
import { EXTENSIONS, MIME, extensionOf, looksLike, normalizeFolder, safeName } from './media.js';

const KINDS = new Set(['image', 'audio', 'video']);
const ID_RE = /^[0-9a-f-]{36}$/i;

// Folders are key prefixes. An empty folder is represented by a zero-byte
// object whose key ends in "/", which R2 (like any S3 console) renders as a
// folder. One marker per namespace keeps the bucket browsable by kind.
const MARKER_BASES = ['assets/image', 'assets/audio', 'assets/video', 'results'];
const markerKeys = (folder) => MARKER_BASES.map((base) => `${base}/${folder}/`);

const assetKey = (kind, folder, id, ext) =>
  `assets/${kind}/${folder ? `${folder}/` : ''}${id}${ext}`;
const resultKey = (folder, jobId) =>
  `results/${folder ? `${folder}/` : ''}${jobId}.mp4`;

/**
 * The user's asset library. Metadata lives in DATA_DIR/assets.json; the bytes
 * live in R2 under `assets/<kind>/<folder>/<id><ext>` and
 * `results/<folder>/<jobId>.mp4`.
 */
export class Assets {
  constructor({ store, r2, maxBytes = 100 * 1024 * 1024 }) {
    this.store = store;
    this.r2 = r2;
    this.maxBytes = maxBytes;
    this.items = [];
    this.folderEntries = [];
    this.settings = { resultFolder: '' };
  }

  get enabled() {
    return Boolean(this.r2);
  }

  async init() {
    const data = await this.store.readJson('assets.json', { assets: [], folders: [] });
    this.items = Array.isArray(data.assets) ? data.assets : [];
    this.folderEntries = Array.isArray(data.folders)
      ? data.folders.filter((entry) => entry && typeof entry.path === 'string')
      : [];
    const settings = await this.store.readJson('settings.json', {});
    this.settings = {
      resultFolder: typeof settings?.resultFolder === 'string' ? settings.resultFolder : ''
    };

    let changed = false;
    for (const item of this.items) {
      if (typeof item.folder !== 'string') {
        item.folder = '';
        changed = true;
      }
      if (item.folder && this.registerChain(item.folder)) changed = true;
    }
    if (changed) await this.persist();
  }

  persist() {
    return this.store.writeJson('assets.json', {
      assets: this.items,
      folders: this.folderEntries
    });
  }

  /** R2 folder that finished clips are archived into ('' = results root). */
  get resultFolder() {
    return this.settings.resultFolder;
  }

  async setResultFolder(raw) {
    const folder = normalizeFolder(raw);
    this.settings = { ...this.settings, resultFolder: folder };
    await this.store.writeJson('settings.json', this.settings);
    return folder;
  }

  get(id) {
    return this.items.find((item) => item.id === id) ?? null;
  }

  /** Register a folder and its ancestors (no bucket writes). */
  registerChain(folder) {
    if (!folder) return false;
    const parts = folder.split('/');
    let added = false;
    for (let i = 1; i <= parts.length; i += 1) {
      const p = parts.slice(0, i).join('/');
      if (!this.folderEntries.some((entry) => entry.path === p)) {
        this.folderEntries.push({ path: p, createdAt: Date.now() });
        added = true;
      }
    }
    return added;
  }

  /**
   * Counts include descendants, matching the UI filter: clicking a parent
   * folder shows everything below it.
   */
  listFolders() {
    const counts = new Map();
    for (const item of this.items) {
      if (!item.folder) continue;
      const parts = item.folder.split('/');
      for (let i = 1; i <= parts.length; i += 1) {
        const p = parts.slice(0, i).join('/');
        const entry = counts.get(p) ?? { image: 0, audio: 0, video: 0 };
        entry[item.kind] = (entry[item.kind] ?? 0) + 1;
        counts.set(p, entry);
      }
    }
    return this.folderEntries
      .map((entry) => ({
        path: entry.path,
        createdAt: entry.createdAt,
        counts: counts.get(entry.path) ?? { image: 0, audio: 0, video: 0 }
      }))
      .sort((a, b) => a.path.localeCompare(b.path, 'zh-CN'));
  }

  async publicView(item) {
    return {
      id: item.id,
      kind: item.kind,
      name: item.name,
      size: item.size,
      source: item.source,
      folder: item.folder ?? '',
      jobId: item.jobId ?? null,
      createdAt: item.createdAt,
      url: await this.r2.presignGet(item.key, { expires: 3600 })
    };
  }

  /** Per-kind counts for the whole library. */
  totals() {
    const counts = { image: 0, audio: 0, video: 0 };
    for (const item of this.items) counts[item.kind] = (counts[item.kind] ?? 0) + 1;
    return counts;
  }

  /** Counts for assets that do not live in any folder. */
  rootCounts() {
    const counts = { image: 0, audio: 0, video: 0 };
    for (const item of this.items) {
      if (!item.folder) counts[item.kind] = (counts[item.kind] ?? 0) + 1;
    }
    return counts;
  }

  /**
   * Filtered, paged listing for the asset manager. `folder` omitted = all
   * folders; `folder: ''` = uncategorised; a path includes its descendants.
   */
  async list({ kind, folder, q = '', offset = 0, limit = 200 } = {}) {
    if (!this.enabled) return { assets: [], total: 0 };
    let items = this.items;
    if (KINDS.has(kind)) items = items.filter((item) => item.kind === kind);
    if (folder === '') {
      items = items.filter((item) => !item.folder);
    } else if (typeof folder === 'string' && folder) {
      const prefix = normalizeFolder(folder);
      if (prefix) items = items.filter((item) => item.folder === prefix || item.folder.startsWith(`${prefix}/`));
    }
    const needle = String(q ?? '').trim().toLowerCase();
    if (needle) items = items.filter((item) => String(item.name ?? '').toLowerCase().includes(needle));

    const total = items.length;
    const page = items.slice(offset, offset + limit);
    return { assets: await Promise.all(page.map((item) => this.publicView(item))), total };
  }

  /** Change the display name only; the bucket key stays put. */
  async rename(id, rawName) {
    const item = this.get(id);
    if (!item) throw Object.assign(new Error('素材不存在'), { status: 404 });
    const name = safeName(String(rawName ?? '').trim());
    if (!name || /^[._-]+$/.test(name)) throw Object.assign(new Error('名称不能为空'), { status: 400 });
    const ext = path.extname(item.key).toLowerCase();
    item.name = path.extname(name) ? name : `${name}${ext}`;
    await this.persist();
    return this.publicView(item);
  }

  /** Step 1 of a direct upload: validate and hand the browser a signed PUT. */
  async presign({ name, kind, size, folder: rawFolder }) {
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

    const folder = normalizeFolder(rawFolder);
    const id = crypto.randomUUID();
    const key = assetKey(kind, folder, id, ext);
    const contentType = MIME[ext];
    const uploadUrl = await this.r2.presignPut(key, contentType);

    return {
      assetId: id,
      key,
      folder,
      uploadUrl,
      method: 'PUT',
      headers: { 'Content-Type': contentType },
      expiresIn: 900
    };
  }

  /** Step 2: the browser finished the PUT — verify what actually landed. */
  async commit({ assetId, kind, ext, name, folder: rawFolder }) {
    if (!this.enabled) throw Object.assign(new Error('没有配置 R2'), { status: 400 });
    if (!ID_RE.test(String(assetId ?? ''))) throw Object.assign(new Error('assetId 不合法'), { status: 400 });
    if (!KINDS.has(kind)) throw Object.assign(new Error('素材类型不正确'), { status: 400 });

    const suffix = String(ext ?? '').toLowerCase();
    if (!EXTENSIONS[kind].has(suffix)) throw Object.assign(new Error('扩展名不正确'), { status: 400 });

    const folder = normalizeFolder(rawFolder);
    const key = assetKey(kind, folder, assetId, suffix);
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
      folder,
      source: 'upload',
      createdAt: Date.now()
    };
    const folderAdded = this.registerChain(folder);
    if (!existing) this.items.unshift(item);
    if (!existing || folderAdded) await this.persist();
    return this.publicView(item);
  }

  /**
   * Relay upload for browsers that cannot PUT to R2 directly (CORS not granted
   * on a shared bucket, corporate proxy, etc.). Same verification as commit.
   */
  async upload({ kind, name, buffer, folder: rawFolder }) {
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

    const folder = normalizeFolder(rawFolder);
    const id = crypto.randomUUID();
    const key = assetKey(kind, folder, id, ext);
    await this.r2.put(key, buffer, MIME[ext]);

    const item = {
      id,
      kind,
      name: safeName(name || `${id}${ext}`),
      size: buffer.length,
      contentType: MIME[ext],
      key,
      folder,
      source: 'upload',
      createdAt: Date.now()
    };
    this.items.unshift(item);
    this.registerChain(folder);
    await this.persist();
    return this.publicView(item);
  }

  /** Create a (possibly empty) folder, visible in the bucket right away. */
  async createFolder(rawPath) {
    if (!this.enabled) throw Object.assign(new Error('没有配置 R2'), { status: 400 });
    const folder = normalizeFolder(rawPath);
    if (!folder) throw Object.assign(new Error('文件夹名不能为空'), { status: 400 });
    if (this.folderEntries.some((entry) => entry.path === folder)) {
      throw Object.assign(new Error('文件夹已存在'), { status: 409 });
    }
    this.registerChain(folder);
    await this.persist();
    await Promise.all(markerKeys(folder).map((key) =>
      this.r2.put(key, Buffer.alloc(0), 'application/octet-stream')
        .catch((err) => console.error(`[assets] 创建文件夹标记失败 ${key}: ${err.message}`))
    ));
    return { path: folder };
  }

  /** Delete only an empty folder (no direct assets, no child folders). */
  async deleteFolder(rawPath) {
    if (!this.enabled) throw Object.assign(new Error('没有配置 R2'), { status: 400 });
    const folder = normalizeFolder(rawPath);
    if (!folder) throw Object.assign(new Error('文件夹名不能为空'), { status: 400 });
    if (!this.folderEntries.some((entry) => entry.path === folder)) {
      throw Object.assign(new Error('文件夹不存在'), { status: 404 });
    }
    if (this.folderEntries.some((entry) => entry.path.startsWith(`${folder}/`))) {
      throw Object.assign(new Error('请先删除里面的子文件夹'), { status: 409 });
    }
    if (this.items.some((item) => item.folder === folder)) {
      throw Object.assign(new Error('文件夹里还有素材，请先移走或删除'), { status: 409 });
    }

    this.folderEntries = this.folderEntries.filter((entry) => entry.path !== folder);
    await this.persist();
    await Promise.all(markerKeys(folder).map((key) =>
      this.r2.delete(key).catch((err) => console.error(`[assets] 删除文件夹标记失败 ${key}: ${err.message}`))
    ));
    return { ok: true };
  }

  /**
   * Rename/move a folder and everything below it. Objects are copied first and
   * only deleted after the metadata is persisted, so a failed copy never loses
   * the original.
   */
  async renameFolder(rawFrom, rawTo) {
    if (!this.enabled) throw Object.assign(new Error('没有配置 R2'), { status: 400 });
    const from = normalizeFolder(rawFrom);
    const to = normalizeFolder(rawTo);
    if (!from || !to) throw Object.assign(new Error('文件夹名不能为空'), { status: 400 });
    if (from === to) return { ok: true, relocated: [] };
    if (!this.folderEntries.some((entry) => entry.path === from)) {
      throw Object.assign(new Error('文件夹不存在'), { status: 404 });
    }
    if (this.folderEntries.some((entry) => entry.path === to)) {
      throw Object.assign(new Error('目标文件夹已存在'), { status: 409 });
    }
    if (to.startsWith(`${from}/`)) {
      throw Object.assign(new Error('不能把文件夹移动到它自己的子文件夹里'), { status: 400 });
    }

    const affected = this.folderEntries
      .filter((entry) => entry.path === from || entry.path.startsWith(`${from}/`))
      .map((entry) => entry.path);
    const oldMarkers = affected.flatMap(markerKeys);

    const moves = this.items
      .filter((item) => item.folder === from || item.folder?.startsWith(`${from}/`))
      .map((item) => {
        const nextFolder = to + item.folder.slice(from.length);
        const key = item.source === 'result'
          ? resultKey(nextFolder, item.jobId)
          : assetKey(item.kind, nextFolder, item.id, path.extname(item.key));
        return { item, nextFolder, key, oldKey: item.key };
      });

    for (const move of moves) {
      await this.r2.copy(move.oldKey, move.key);
    }

    for (const move of moves) {
      move.item.folder = move.nextFolder;
      move.item.key = move.key;
    }
    for (const entry of this.folderEntries) {
      if (entry.path === from || entry.path.startsWith(`${from}/`)) {
        entry.path = to + entry.path.slice(from.length);
      }
    }
    this.registerChain(to);
    this.folderEntries = [...new Map(this.folderEntries.map((entry) => [entry.path, entry])).values()];
    await this.persist();

    await Promise.all(moves.map((move) =>
      this.r2.delete(move.oldKey).catch((err) => console.error(`[assets] 改名后删除旧对象失败 ${move.oldKey}: ${err.message}`))
    ));
    await Promise.all(oldMarkers.map((key) => this.r2.delete(key).catch(() => {})));
    const newMarkers = affected.flatMap((p) => markerKeys(to + p.slice(from.length)));
    await Promise.all(newMarkers.map((key) =>
      this.r2.put(key, Buffer.alloc(0), 'application/octet-stream').catch(() => {})
    ));

    return {
      ok: true,
      path: to,
      relocated: moves.map((move) => ({ assetId: move.item.id, key: move.key }))
    };
  }

  /** Move one asset between folders (copy, then delete the old object). */
  async move(id, rawFolder) {
    if (!this.enabled) throw Object.assign(new Error('没有配置 R2'), { status: 400 });
    const item = this.get(id);
    if (!item) throw Object.assign(new Error('素材不存在'), { status: 404 });
    const folder = normalizeFolder(rawFolder);
    if ((item.folder ?? '') === folder) {
      return { asset: await this.publicView(item), relocated: [] };
    }
    if (item.source === 'result' && !item.jobId) {
      throw Object.assign(new Error('成片对象缺少任务信息，无法移动'), { status: 400 });
    }

    const key = item.source === 'result'
      ? resultKey(folder, item.jobId)
      : assetKey(item.kind, folder, item.id, path.extname(item.key));
    await this.r2.copy(item.key, key);

    const oldKey = item.key;
    item.key = key;
    item.folder = folder;
    this.registerChain(folder);
    await this.persist();
    await this.r2.delete(oldKey).catch((err) => console.error(`[assets] 移动后删除旧对象失败 ${oldKey}: ${err.message}`));

    return {
      asset: await this.publicView(item),
      relocated: [{ assetId: item.id, key }]
    };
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

  /**
   * Archive a file this server produced itself (drama asset image, shot clip,
   * final film) under an explicit key. Unlike `upload`, the key is chosen by the
   * caller from the source record, and the index id is derived from it, so a
   * retry overwrites the same object and the same entry instead of duplicating.
   */
  async archive({ key, kind, name, buffer, folder: rawFolder }) {
    if (!this.enabled) return null;
    const objectKey = String(key ?? '').trim();
    if (!objectKey) throw Object.assign(new Error('归档 key 不能为空'), { status: 400 });
    if (!KINDS.has(kind)) throw Object.assign(new Error('素材类型不正确'), { status: 400 });

    const ext = path.extname(objectKey).toLowerCase();
    if (!EXTENSIONS[kind].has(ext)) {
      throw Object.assign(new Error(`不支持的文件类型：${ext || '未知'}`), { status: 400 });
    }
    if (!buffer?.length) throw Object.assign(new Error('没有内容可以归档'), { status: 400 });
    if (buffer.length > this.maxBytes) {
      throw Object.assign(new Error('文件超过大小上限'), { status: 413 });
    }
    if (!looksLike(kind, buffer.subarray(0, 16))) {
      throw Object.assign(new Error('文件内容与类型不符'), { status: 400 });
    }

    const folder = normalizeFolder(rawFolder);
    await this.r2.put(objectKey, buffer, MIME[ext]);

    const id = crypto.createHash('sha1').update(objectKey).digest('hex').slice(0, 32);
    const existing = this.items.find((item) => item.id === id);
    const item = existing ?? {
      id,
      kind,
      name: safeName(name || path.basename(objectKey)),
      size: buffer.length,
      contentType: MIME[ext],
      key: objectKey,
      folder,
      source: 'drama',
      createdAt: Date.now()
    };
    Object.assign(item, {
      kind,
      name: safeName(name || path.basename(objectKey)),
      size: buffer.length,
      key: objectKey,
      folder
    });
    if (!existing) this.items.unshift(item);
    this.registerChain(folder);
    await this.persist();
    return this.publicView(item);
  }

  /** Remove an archived object by its explicit key (no-op when not indexed). */
  async removeByKey(key) {
    const item = this.items.find((entry) => entry.key === String(key ?? ''));
    if (!item) return null;
    return this.remove(item.id);
  }

  /**
   * Persist a finished clip in R2 and surface it in the library. `folder`
   * defaults to the configured result folder; pass it explicitly to override
   * (an empty string means the results root).
   */
  async saveResult({ jobId, buffer, filename, folder }) {
    if (!this.enabled) return null;
    const target = normalizeFolder(folder === undefined ? this.resultFolder : folder);
    const id = crypto.randomUUID();
    const key = resultKey(target, jobId);
    await this.r2.put(key, buffer, 'video/mp4');
    const item = {
      id,
      kind: 'video',
      name: safeName(filename || `${jobId}.mp4`),
      size: buffer.length,
      contentType: 'video/mp4',
      key,
      folder: target,
      source: 'result',
      jobId,
      createdAt: Date.now()
    };
    this.registerChain(target);
    this.items.unshift(item);
    await this.persist();
    return { id, key };
  }
}
