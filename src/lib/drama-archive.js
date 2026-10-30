// Archives what the short-drama pipeline produces into the R2 asset library.
//
// Local disk stays the working copy; R2 is the durable one. Every method here is
// best-effort by design: a failed upload logs and returns null, it must never
// fail image generation, an upload response, or the final assembly. Keys are
// derived from the source record (image id / shot id / project id), so a retry
// overwrites the same object instead of piling up duplicates.
import fsp from 'node:fs/promises';
import path from 'node:path';

const KIND_DIR = { character: 'characters', scene: 'scenes', prop: 'props' };

/** A folder segment that is safe in an R2 key and readable in the folder tree. */
export function safeSegment(text, fallback = '未命名', max = 30) {
  const cleaned = String(text ?? '')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .trim();
  return cleaned || fallback;
}

/**
 * One stable folder per project. Computed once at creation and stored on the
 * project, because a later rename must not fork the folder and split the clips.
 */
export function archiveFolderFor(project) {
  if (!project.archiveFolder) {
    project.archiveFolder = `${safeSegment(project.title, '短剧', 24)}-${String(project.id).slice(0, 8)}`;
  }
  return project.archiveFolder;
}

export const assetImageKey = (subject, image) => {
  const ext = String(image.ext || path.extname(image.storedName) || '.png').toLowerCase();
  return `assets/image/角色库/${KIND_DIR[subject?.kind] ?? 'characters'}/${image.id}${ext}`;
};

export const assetAudioKey = (subject, audio) => {
  const ext = String(audio.ext || path.extname(audio.storedName) || '.mp3').toLowerCase();
  return `assets/audio/角色库/${KIND_DIR[subject?.kind] ?? 'characters'}/${audio.id}${ext}`;
};

export const shotClipKey = (folder, shot) =>
  `assets/video/${folder}/镜头/${String(shot.index ?? 0).padStart(2, '0')}-${String(shot.id).slice(0, 8)}.mp4`;

export const finalKey = (folder) => `results/${folder}/final.mp4`;

export class DramaArchive {
  constructor({ assets = null, characters, drama }) {
    this.assets = assets;
    this.characters = characters;
    this.drama = drama;
  }

  get enabled() {
    return Boolean(this.assets?.enabled);
  }

  /** Project folder, persisted on first use so old projects do not re-fork it. */
  async #folder(project) {
    const before = project.archiveFolder;
    const folder = archiveFolderFor(project);
    if (!before) await this.drama.touch(project).catch(() => {});
    return folder;
  }

  async #put({ key, kind, name, buffer, folder }) {
    if (!buffer?.length) return null;
    try {
      await this.assets.archive({ key, kind, name, buffer, folder });
      return { key };
    } catch (err) {
      console.error(`[archive] ${key} 归档失败：${err.message}`);
      return null;
    }
  }

  /**
   * A generated or uploaded image for a role/scene/prop. `subject` is the plan
   * subject when the image came from the image runner; uploads only have the
   * library asset, which carries the same kind and name.
   */
  async assetImage({ subject = null, asset, image }) {
    if (!this.enabled || !asset || !image) return null;
    try {
      const kind = subject?.kind ?? asset.kind ?? 'character';
      const name = subject?.name ?? asset.name ?? '资产';
      const file = path.join(this.characters.dirFor(asset.id), image.storedName);
      const buffer = await fsp.readFile(file);
      const key = assetImageKey({ kind }, image);
      const result = await this.#put({
        key,
        kind: 'image',
        name: `${safeSegment(name, '资产', 60)}${path.extname(image.storedName) || '.png'}`,
        buffer,
        folder: `角色库/${KIND_DIR[kind] ?? 'characters'}`
      });
      if (result && image.r2Key !== result.key) {
        image.r2Key = result.key;
        await this.characters.persist();
      }
      return result;
    } catch (err) {
      console.error(`[archive] 资产图归档失败：${err.message}`);
      return null;
    }
  }

  /** A character's voice clip, kept next to the role's images in the library. */
  async assetAudio({ asset, audio }) {
    if (!this.enabled || !asset || !audio) return null;
    try {
      const file = path.join(this.characters.dirFor(asset.id), audio.storedName);
      const buffer = await fsp.readFile(file);
      const key = assetAudioKey({ kind: asset.kind ?? 'character' }, audio);
      const result = await this.#put({
        key,
        kind: 'audio',
        name: `${safeSegment(asset.name, '角色', 60)}${path.extname(audio.storedName) || '.mp3'}`,
        buffer,
        folder: '角色库/characters'
      });
      if (result && audio.r2Key !== result.key) {
        audio.r2Key = result.key;
        await this.characters.persist();
      }
      return result;
    } catch (err) {
      console.error(`[archive] 角色音频归档失败：${err.message}`);
      return null;
    }
  }

  /** A finished shot clip. These stay pickable as 参考视频 for later shots. */
  async shotClip(project, shot, file) {
    if (!this.enabled) return null;
    try {
      const buffer = await fsp.readFile(file);
      const folder = await this.#folder(project);
      return await this.#put({
        key: shotClipKey(folder, shot),
        kind: 'video',
        name: `第 ${shot.index} 镜.mp4`,
        buffer,
        folder: `${folder}/镜头`
      });
    } catch (err) {
      console.error(`[archive] 第 ${shot.index} 镜归档失败：${err.message}`);
      return null;
    }
  }

  /** A shot clip was rejected or replaced: drop the stale archived copy. */
  async removeShotClip(project, shot) {
    if (!this.enabled) return null;
    try {
      const folder = archiveFolderFor(project);
      await this.assets.removeByKey(shotClipKey(folder, shot));
      return true;
    } catch (err) {
      console.error(`[archive] 删除第 ${shot.index} 镜归档失败：${err.message}`);
      return null;
    }
  }

  async final(project, file) {
    if (!this.enabled) return null;
    try {
      const buffer = await fsp.readFile(file);
      const folder = await this.#folder(project);
      return await this.#put({
        key: finalKey(folder),
        kind: 'video',
        name: `${safeSegment(project.title, '短剧', 60)}-成片.mp4`,
        buffer,
        folder
      });
    } catch (err) {
      console.error(`[archive] 成片归档失败：${err.message}`);
      return null;
    }
  }
}
