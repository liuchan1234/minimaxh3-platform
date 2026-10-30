import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { EXTENSIONS, extensionOf, looksLike } from './media.js';

const bad = (status, message) => Object.assign(new Error(message), { status });

export const KINDS = ['character', 'scene', 'prop'];
export const KIND_LABELS = { character: '角色', scene: '场景', prop: '道具' };
/** One sheet image with six views, per the reference character board. */
export const SIX_VIEWS = [
  'head_front', 'head_three_quarter', 'head_back',
  'body_front', 'body_three_quarter', 'body_back'
];
export const SCENE_VIEWS = ['wide_establishing', 'reverse_wide', 'medium', 'detail'];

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

function sheetDefaults(kind, { sheetLayout, sheetViews } = {}) {
  const isCharacter = kind === 'character';
  const layout = sheetLayout === undefined
    ? (isCharacter ? '2x3' : '')
    : (sheetLayout === '2x3' || sheetLayout === '' ? sheetLayout : (isCharacter ? '2x3' : ''));
  const views = Array.isArray(sheetViews)
    ? [...new Set(sheetViews.map((view) => String(view ?? '').trim().slice(0, 40)).filter(Boolean))].slice(0, 12)
    : (layout === '2x3' ? [...SIX_VIEWS] : []);
  return { sheetLayout: layout, sheetViews: views };
}

/**
 * Character / scene / prop library. Images and voice clips live under
 * DATA_DIR/characters/<id>/, outside the swept uploads/ directory and
 * independent of R2.
 */
export class CharacterLibrary {
  constructor({
    store,
    maxCharacters = 6,
    imagesPerCharacter = 3,
    maxImageBytes = 20 * 1024 * 1024,
    audiosPerCharacter = 1,
    maxAudioBytes = 20 * 1024 * 1024
  }) {
    this.store = store;
    this.root = store.path('characters');
    this.maxCharacters = maxCharacters;
    this.imagesPerCharacter = imagesPerCharacter;
    this.maxImageBytes = maxImageBytes;
    this.audiosPerCharacter = audiosPerCharacter;
    this.maxAudioBytes = maxAudioBytes;
    this.characters = [];
  }

  async init() {
    // Nothing is in flight at boot, so leftovers here are from a crashed upload.
    await fsp.rm(path.join(this.root, '.tmp'), { recursive: true, force: true });
    await fsp.mkdir(path.join(this.root, '.tmp'), { recursive: true });
    const data = await this.store.readJson('characters.json', { characters: [] });
    this.characters = Array.isArray(data?.characters) ? data.characters : [];
    for (const character of this.characters) {
      if (!Array.isArray(character.images)) character.images = [];
      if (!Array.isArray(character.audios)) character.audios = [];
      // Existing records predate kinds and sheets; treat them as characters.
      if (!KINDS.includes(character.kind)) character.kind = 'character';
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
      kind: character.kind ?? 'character',
      description: character.description ?? '',
      voice: character.voice ?? '',
      imagePrompt: character.imagePrompt ?? '',
      sheetLayout: character.sheetLayout ?? '',
      sheetViews: Array.isArray(character.sheetViews) ? character.sheetViews : [],
      images: (character.images ?? []).map((image) => ({
        id: image.id,
        size: image.size ?? 0,
        view: image.view ?? '',
        originalName: image.originalName ?? '',
        url: `/api/characters/${character.id}/images/${encodeURIComponent(image.storedName)}`
      })),
      audios: (character.audios ?? []).map((audio) => ({
        id: audio.id,
        size: audio.size ?? 0,
        originalName: audio.originalName ?? '',
        url: `/api/characters/${character.id}/audios/${encodeURIComponent(audio.storedName)}`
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
    if (clash) throw bad(409, `资产「${trimmed}」已存在`);
    return trimmed;
  }

  async create({ name, description = '', voice = '', kind = 'character', sheetLayout, sheetViews, imagePrompt = '' } = {}) {
    if (this.characters.length >= this.maxCharacters) {
      throw bad(409, `资产库最多 ${this.maxCharacters} 个资产`);
    }
    const normalizedKind = KINDS.includes(kind) ? kind : 'character';
    const now = Date.now();
    const character = {
      id: crypto.randomUUID(),
      name: this.assertName(name),
      kind: normalizedKind,
      description: String(description ?? '').trim().slice(0, 600),
      voice: String(voice ?? '').trim().slice(0, 200),
      imagePrompt: String(imagePrompt ?? '').trim().slice(0, 1000),
      ...sheetDefaults(normalizedKind, { sheetLayout, sheetViews }),
      images: [],
      audios: [],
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
    if (!character) throw bad(404, '资产不存在');
    if (patch.name !== undefined) character.name = this.assertName(patch.name, id);
    if (patch.description !== undefined) character.description = String(patch.description).trim().slice(0, 600);
    if (patch.voice !== undefined) character.voice = String(patch.voice).trim().slice(0, 200);
    if (patch.imagePrompt !== undefined) character.imagePrompt = String(patch.imagePrompt).trim().slice(0, 1000);
    const previousKind = character.kind;
    const previousAudios = Array.isArray(character.audios) ? character.audios : [];
    let evictedAudios = [];
    if (patch.kind !== undefined && KINDS.includes(patch.kind) && patch.kind !== character.kind) {
      character.kind = patch.kind;
      Object.assign(character, sheetDefaults(patch.kind, {}));
      // Voice clips belong to characters; scenes and props must not keep them.
      if (patch.kind !== 'character') {
        evictedAudios = previousAudios;
        character.audios = [];
      }
    }
    if (patch.sheetLayout !== undefined || patch.sheetViews !== undefined) {
      Object.assign(character, sheetDefaults(character.kind, {
        sheetLayout: patch.sheetLayout,
        sheetViews: patch.sheetViews
      }));
    }
    character.updatedAt = Date.now();
    try {
      await this.persist();
    } catch (err) {
      character.kind = previousKind;
      character.audios = previousAudios;
      throw err;
    }
    for (const audio of evictedAudios) {
      await fsp.rm(path.join(this.dirFor(id), audio.storedName), { force: true }).catch(() => {});
    }
    return character;
  }

  async remove(id, { isReferenced = () => false } = {}) {
    const character = this.get(id);
    if (!character) throw bad(404, '资产不存在');
    if (isReferenced(id)) throw bad(409, `资产「${character.name}」仍被短剧项目引用，不能删除`);
    this.characters = this.characters.filter((item) => item.id !== id);
    await this.persist();
    await fsp.rm(this.dirFor(id), { recursive: true, force: true });
  }

  dirFor(id) {
    return path.join(this.root, id);
  }

  filePath(id, storedName) {
    const character = this.get(id);
    if (!character) throw bad(404, '资产不存在');
    const name = path.basename(String(storedName ?? ''));
    const image = character.images.find((item) => item.storedName === name);
    if (!image) throw bad(404, '图片不存在');
    return path.join(this.dirFor(id), name);
  }

  /** Same registry check as filePath, but for voice clips. */
  audioPath(id, storedName) {
    const character = this.get(id);
    if (!character) throw bad(404, '资产不存在');
    const name = path.basename(String(storedName ?? ''));
    const audio = (character.audios ?? []).find((item) => item.storedName === name);
    if (!audio) throw bad(404, '参考音频不存在');
    return path.join(this.dirFor(id), name);
  }

  async addImageFromPath(id, tempFile, originalName = 'image.png', { view = '' } = {}) {
    const character = this.get(id);
    if (!character) throw bad(404, '资产不存在');
    if (character.images.length >= this.imagesPerCharacter) {
      throw bad(409, `每个资产最多 ${this.imagesPerCharacter} 张图`);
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

    const image = {
      id: crypto.randomUUID(),
      storedName,
      ext,
      size: stat.size,
      originalName: String(originalName ?? '').slice(0, 200),
      view: String(view ?? '').trim().slice(0, 40)
    };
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

  async addImageFromUpload(id, uploadId, options = {}) {
    const name = path.parse(String(uploadId ?? '')).name;
    if (!name) throw bad(400, '缺少 uploadId');
    const files = await fsp.readdir(this.store.path('uploads'));
    const match = files.find((file) => file.startsWith(`${name}.`));
    if (!match) throw bad(404, '上传文件不存在或已过期');
    return this.addImageFromPath(id, this.store.path('uploads', match), match, options);
  }

  async addImageFromAsset(id, assetId, assets, options = {}) {
    if (!assets?.enabled) throw bad(400, '素材库未启用');
    const asset = assets.get(assetId);
    if (!asset || asset.kind !== 'image') throw bad(404, '素材不存在');
    const buffer = await assets.buffer(asset.key);
    const temp = this.store.path('characters', '.tmp', `${crypto.randomUUID()}${extensionOf(asset.name || asset.key)}`);
    await fsp.writeFile(temp, buffer);
    try {
      return await this.addImageFromPath(id, temp, asset.name || asset.key, options);
    } finally {
      await fsp.rm(temp, { force: true });
    }
  }

  async removeImage(id, imageId) {
    const character = this.get(id);
    if (!character) throw bad(404, '资产不存在');
    const image = character.images.find((item) => item.id === imageId);
    if (!image) throw bad(404, '图片不存在');
    character.images = character.images.filter((item) => item.id !== imageId);
    character.updatedAt = Date.now();
    await this.persist();
    await fsp.rm(path.join(this.dirFor(id), image.storedName), { force: true });
  }

  /**
   * Store one voice clip. With replace (the default) the oldest clip is evicted
   * once the per-character cap is hit, so re-uploading swaps the voice instead
   * of returning 409. The new file is written and persisted before the evicted
   * file is removed, so a failed write never loses the old voice.
   */
  async addAudioFromPath(id, tempFile, originalName = 'audio.mp3', { replace = true } = {}) {
    const character = this.get(id);
    if (!character) throw bad(404, '资产不存在');
    if ((character.kind ?? 'character') !== 'character') throw bad(400, '只有角色可以设置参考音频');
    if (this.audiosPerCharacter < 1) throw bad(400, '角色参考音频功能未启用');
    if (!Array.isArray(character.audios)) character.audios = [];

    const ext = extensionOf(originalName) || extensionOf(tempFile);
    if (!EXTENSIONS.audio.has(ext)) throw bad(400, '只支持 MP3 / WAV / FLAC / M4A / OGG / AAC 音频');
    const stat = await fsp.stat(tempFile);
    if (stat.size > this.maxAudioBytes) throw bad(413, '音频太大');
    const head = await readHead(tempFile);
    if (!looksLike('audio', head)) throw bad(400, '文件内容不是有效音频');

    if (!replace && character.audios.length >= this.audiosPerCharacter) {
      throw bad(409, `每个角色最多 ${this.audiosPerCharacter} 条参考音频`);
    }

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

    const audio = {
      id: crypto.randomUUID(),
      storedName,
      ext,
      size: stat.size,
      originalName: String(originalName ?? '').slice(0, 200),
      createdAt: Date.now()
    };
    const previous = character.audios;
    const next = [...previous, audio].slice(-this.audiosPerCharacter);
    const kept = new Set(next.map((item) => item.id));
    const evicted = previous.filter((item) => !kept.has(item.id));
    character.audios = next;
    character.updatedAt = Date.now();
    try {
      await this.persist();
    } catch (err) {
      character.audios = previous;
      await fsp.rm(target, { force: true });
      throw err;
    }
    for (const item of evicted) {
      await fsp.rm(path.join(this.dirFor(id), item.storedName), { force: true }).catch(() => {});
    }
    return audio;
  }

  async addAudioFromUpload(id, uploadId, options = {}) {
    const name = path.parse(String(uploadId ?? '')).name;
    if (!name) throw bad(400, '缺少 uploadId');
    const files = await fsp.readdir(this.store.path('uploads'));
    const match = files.find((file) => file.startsWith(`${name}.`));
    if (!match) throw bad(404, '上传文件不存在或已过期');
    return this.addAudioFromPath(id, this.store.path('uploads', match), match, options);
  }

  async addAudioFromAsset(id, assetId, assets, options = {}) {
    if (!assets?.enabled) throw bad(400, '素材库未启用');
    const asset = assets.get(assetId);
    if (!asset || asset.kind !== 'audio') throw bad(404, '素材不存在');
    const buffer = await assets.buffer(asset.key);
    const temp = this.store.path('characters', '.tmp', `${crypto.randomUUID()}${extensionOf(asset.name || asset.key)}`);
    await fsp.writeFile(temp, buffer);
    try {
      return await this.addAudioFromPath(id, temp, asset.name || asset.key, options);
    } finally {
      await fsp.rm(temp, { force: true });
    }
  }

  async removeAudio(id, audioId) {
    const character = this.get(id);
    if (!character) throw bad(404, '资产不存在');
    const audio = (character.audios ?? []).find((item) => item.id === audioId);
    if (!audio) throw bad(404, '参考音频不存在');
    character.audios = character.audios.filter((item) => item.id !== audioId);
    character.updatedAt = Date.now();
    await this.persist();
    await fsp.rm(path.join(this.dirFor(id), audio.storedName), { force: true });
  }

  /** Immutable-ish copy embedded into a drama project at run time. */
  snapshot(ids) {
    const wanted = new Set(ids);
    return this.characters
      .filter((character) => wanted.has(character.id))
      .map((character) => ({
        id: character.id,
        name: character.name,
        kind: character.kind ?? 'character',
        description: character.description ?? '',
        voice: character.voice ?? '',
        imagePrompt: character.imagePrompt ?? '',
        sheetLayout: character.sheetLayout ?? '',
        sheetViews: Array.isArray(character.sheetViews) ? [...character.sheetViews] : [],
        images: (character.images ?? []).map((image) => ({
          id: image.id,
          storedName: image.storedName,
          ext: image.ext,
          view: image.view ?? '',
          originalName: image.originalName ?? ''
        })),
        audios: (character.audios ?? []).map((audio) => ({
          id: audio.id,
          storedName: audio.storedName,
          ext: audio.ext,
          originalName: audio.originalName ?? ''
        }))
      }));
  }

  /** Find a library asset by kind + case-insensitive name, for plan mapping. */
  findByName(name, kind) {
    const key = String(name ?? '').trim().toLowerCase();
    if (!key) return null;
    return this.characters.find((character) => (
      (character.kind ?? 'character') === kind
      && String(character.name).trim().toLowerCase() === key
    )) ?? null;
  }
}
