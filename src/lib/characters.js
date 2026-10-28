import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { EXTENSIONS, extensionOf, looksLike } from './media.js';

const bad = (status, message) => Object.assign(new Error(message), { status });

async function readHead(file) {
  const handle = await fsp.open(file, 'r');
  try {
    const buffer = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buffer, 0, 16, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * Character library: portraits live under DATA_DIR/characters/<id>/, outside the
 * swept uploads/ directory and independent of R2.
 */
export class CharacterLibrary {
  constructor({ store, maxCharacters = 6, imagesPerCharacter = 3, maxImageBytes = 20 * 1024 * 1024 }) {
    this.store = store;
    this.root = store.path('characters');
    this.maxCharacters = maxCharacters;
    this.imagesPerCharacter = imagesPerCharacter;
    this.maxImageBytes = maxImageBytes;
    this.characters = [];
  }

  async init() {
    await fsp.mkdir(path.join(this.root, '.tmp'), { recursive: true });
    const data = await this.store.readJson('characters.json', { characters: [] });
    this.characters = Array.isArray(data?.characters) ? data.characters : [];
    for (const character of this.characters) {
      if (!Array.isArray(character.images)) character.images = [];
    }
  }

  persist() {
    return this.store.writeJson('characters.json', { version: 1, characters: this.characters });
  }

  list() {
    return this.characters.map((character) => this.publicView(character));
  }

  get(id) {
    return this.characters.find((character) => character.id === id) ?? null;
  }

  publicView(character) {
    return {
      id: character.id,
      name: character.name,
      description: character.description ?? '',
      voice: character.voice ?? '',
      images: (character.images ?? []).map((image) => ({
        id: image.id,
        size: image.size ?? 0,
        url: `/api/characters/${character.id}/images/${encodeURIComponent(image.storedName)}`
      })),
      createdAt: character.createdAt,
      updatedAt: character.updatedAt
    };
  }

  assertName(name, exceptId = null) {
    const trimmed = String(name ?? '').trim();
    if (!trimmed) throw bad(400, '角色名不能为空');
    if (trimmed.length > 40) throw bad(400, '角色名最多 40 个字');
    const clash = this.characters.find((character) => (
      character.id !== exceptId && character.name.toLowerCase() === trimmed.toLowerCase()
    ));
    if (clash) throw bad(409, `角色「${trimmed}」已存在`);
    return trimmed;
  }

  async create({ name, description = '', voice = '' } = {}) {
    if (this.characters.length >= this.maxCharacters) {
      throw bad(409, `角色库最多 ${this.maxCharacters} 个角色`);
    }
    const now = Date.now();
    const character = {
      id: crypto.randomUUID(),
      name: this.assertName(name),
      description: String(description ?? '').trim().slice(0, 600),
      voice: String(voice ?? '').trim().slice(0, 200),
      images: [],
      createdAt: now,
      updatedAt: now
    };
    this.characters.push(character);
    await fsp.mkdir(this.dirFor(character.id), { recursive: true });
    await this.persist();
    return character;
  }

  async update(id, patch = {}) {
    const character = this.get(id);
    if (!character) throw bad(404, '角色不存在');
    if (patch.name !== undefined) character.name = this.assertName(patch.name, id);
    if (patch.description !== undefined) character.description = String(patch.description).trim().slice(0, 600);
    if (patch.voice !== undefined) character.voice = String(patch.voice).trim().slice(0, 200);
    character.updatedAt = Date.now();
    await this.persist();
    return character;
  }

  async remove(id, { isReferenced = () => false } = {}) {
    const character = this.get(id);
    if (!character) throw bad(404, '角色不存在');
    if (isReferenced(id)) throw bad(409, `角色「${character.name}」仍被短剧项目引用，不能删除`);
    this.characters = this.characters.filter((item) => item.id !== id);
    await this.persist();
    await fsp.rm(this.dirFor(id), { recursive: true, force: true });
  }

  dirFor(id) {
    return path.join(this.root, id);
  }

  filePath(id, storedName) {
    const character = this.get(id);
    if (!character) throw bad(404, '角色不存在');
    const name = path.basename(String(storedName ?? ''));
    const image = character.images.find((item) => item.storedName === name);
    if (!image) throw bad(404, '图片不存在');
    return path.join(this.dirFor(id), name);
  }

  async addImageFromPath(id, tempFile, originalName = 'image.png') {
    const character = this.get(id);
    if (!character) throw bad(404, '角色不存在');
    if (character.images.length >= this.imagesPerCharacter) {
      throw bad(409, `每个角色最多 ${this.imagesPerCharacter} 张定妆图`);
    }

    const ext = extensionOf(originalName) || extensionOf(tempFile);
    if (!EXTENSIONS.image.has(ext)) throw bad(400, '只支持 PNG / JPEG / WebP / GIF 图片');
    const stat = await fsp.stat(tempFile);
    if (stat.size > this.maxImageBytes) throw bad(413, '图片太大');
    const head = await readHead(tempFile);
    if (!looksLike('image', head)) throw bad(400, '文件内容不是有效图片');

    const storedName = `${crypto.randomUUID()}${ext}`;
    const target = path.join(this.dirFor(id), storedName);
    await fsp.mkdir(this.dirFor(id), { recursive: true });
    try {
      await fsp.rename(tempFile, target);
    } catch (err) {
      if (err.code !== 'EXDEV') throw err;
      await fsp.copyFile(tempFile, target);
      await fsp.rm(tempFile, { force: true });
    }

    const image = { id: crypto.randomUUID(), storedName, ext, size: stat.size };
    character.images.push(image);
    character.updatedAt = Date.now();
    try {
      await this.persist();
    } catch (err) {
      await fsp.rm(target, { force: true });
      character.images = character.images.filter((item) => item.id !== image.id);
      throw err;
    }
    return image;
  }

  async addImageFromUpload(id, uploadId) {
    const name = path.parse(String(uploadId ?? '')).name;
    if (!name) throw bad(400, '缺少 uploadId');
    const files = await fsp.readdir(this.store.path('uploads'));
    const match = files.find((file) => file.startsWith(`${name}.`));
    if (!match) throw bad(404, '上传文件不存在或已过期');
    return this.addImageFromPath(id, this.store.path('uploads', match), match);
  }

  async addImageFromAsset(id, assetId, assets) {
    if (!assets?.enabled) throw bad(400, '素材库未启用');
    const asset = assets.get(assetId);
    if (!asset || asset.kind !== 'image') throw bad(404, '素材不存在');
    const buffer = await assets.buffer(asset.key);
    const temp = this.store.path('characters', '.tmp', `${crypto.randomUUID()}${extensionOf(asset.name || asset.key)}`);
    await fsp.writeFile(temp, buffer);
    try {
      return await this.addImageFromPath(id, temp, asset.name || asset.key);
    } finally {
      await fsp.rm(temp, { force: true });
    }
  }

  async removeImage(id, imageId) {
    const character = this.get(id);
    if (!character) throw bad(404, '角色不存在');
    const image = character.images.find((item) => item.id === imageId);
    if (!image) throw bad(404, '图片不存在');
    character.images = character.images.filter((item) => item.id !== imageId);
    character.updatedAt = Date.now();
    await this.persist();
    await fsp.rm(path.join(this.dirFor(id), image.storedName), { force: true });
  }

  /** Immutable-ish copy embedded into a drama project at run time. */
  snapshot(ids) {
    const wanted = new Set(ids);
    return this.characters
      .filter((character) => wanted.has(character.id))
      .map((character) => ({
        id: character.id,
        name: character.name,
        description: character.description ?? '',
        voice: character.voice ?? '',
        images: (character.images ?? []).map((image) => ({
          id: image.id,
          storedName: image.storedName,
          ext: image.ext
        }))
      }));
  }
}
