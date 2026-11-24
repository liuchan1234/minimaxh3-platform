// Shared upload helpers for the single-shot workbench and multi-shot batches.

import { api } from './lib.js';

/**
 * R2 direct uploads depend on bucket CORS. After the first failure we stay on
 * the server relay for the rest of the session instead of retrying every file.
 */
let direct = true;

async function uploadToR2(file, kind) {
  // Uploads land at the library root; /assets is where folders are managed.
  const folder = '';
  const presign = await api('/api/assets/presign', {
    method: 'POST',
    body: { name: file.name, kind, size: file.size, folder }
  });
  const put = await fetch(presign.uploadUrl, {
    method: presign.method || 'PUT',
    headers: presign.headers || {},
    body: file
  });
  if (!put.ok) throw new Error(`直传 R2 失败 (${put.status})`);
  const ext = presign.key.slice(presign.key.lastIndexOf('.'));
  return api('/api/assets/commit', {
    method: 'POST',
    body: { assetId: presign.assetId, kind, ext, name: file.name, folder: presign.folder ?? folder }
  });
}

/**
 * Direct-to-bucket when CORS allows it; otherwise the server relays the same
 * bytes into R2. Without R2 at all, the file stays on the Railway volume.
 */
export async function storeFile(file, kind, { r2 = false } = {}) {
  if (r2 && direct) {
    try {
      return await uploadToR2(file, kind);
    } catch (err) {
      console.warn('[upload] R2 直传失败，改用服务器中转', err);
      direct = false;
    }
  }
  const form = new FormData();
  form.append('kind', kind);
  form.append('folder', '');
  form.append('file', file);
  return api(r2 ? '/api/assets/upload' : '/api/uploads', { method: 'POST', body: form });
}

export const toEntry = (data, kind) => ({
  kind,
  name: data.originalName ?? data.name ?? 'file',
  size: data.size ?? 0,
  previewUrl: data.previewUrl ?? data.url ?? null,
  url: data.url ?? null,
  assetId: data.id ?? null,
  uploadId: data.uploadId ?? null
});
