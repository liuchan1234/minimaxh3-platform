import fsp from 'node:fs/promises';
import path from 'node:path';

const bad = (status, message) => Object.assign(new Error(message), { status });

/** Uploads directory listing, read once per request instead of per id. */
export async function loadUploadNames(store) {
  try {
    return await fsp.readdir(store.path('uploads'));
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
}

/**
 * An id is either a library asset (R2) or a legacy local upload. Assets win,
 * because a job may mix both when an R2 direct upload fell back to the relay.
 *
 * @returns {Promise<object>} `{assetId,key,name,kind,size}` for R2 assets or
 *   `{uploadId,storedName,originalName,kind,size}` for local uploads.
 */
export async function resolveMediaReference(id, kind, { assets = null, store, uploads = null }) {
  const raw = String(id ?? '').trim();
  if (!raw) throw bad(400, '素材参数不正确');

  const asset = assets?.get?.(raw);
  if (asset) {
    if (asset.kind !== kind) {
      throw bad(400, '素材类型不符，请刷新素材库');
    }
    return { assetId: asset.id, key: asset.key, name: asset.name, kind, size: asset.size };
  }

  const files = uploads ?? (await loadUploadNames(store));
  const base = path.parse(raw).name;
  const match = files.find((file) => file.startsWith(`${raw}.`) || file.startsWith(`${base}.`));
  if (!match) throw bad(400, '上传文件不存在或已过期');
  const stat = await fsp.stat(store.path('uploads', match));
  return { uploadId: raw, storedName: match, originalName: match, kind, size: stat.size };
}
