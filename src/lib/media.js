import path from 'node:path';

export const EXTENSIONS = {
  image: new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']),
  audio: new Set(['.mp3', '.wav', '.flac', '.m4a', '.ogg', '.aac']),
  video: new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi'])
};

export const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo'
};

export const extensionOf = (name) => path.extname(String(name ?? '')).toLowerCase();

export const safeName = (name) => String(name).replace(/[^\w.\-一-龥]/g, '_').slice(0, 120);

/**
 * R2 has no directories: a "folder" is just a key prefix. Normalise what the UI
 * sends into `人物/主角` style paths, collapsing stray slashes and rejecting
 * anything that could escape the prefix.
 */
export function normalizeFolder(input) {
  const raw = String(input ?? '').replace(/\\/g, '/').trim();
  if (!raw) return '';
  const segments = [];
  for (const part of raw.split('/')) {
    const segment = part.trim();
    if (!segment || segment === '.') continue;
    if (segment === '..') throw Object.assign(new Error('文件夹名称不合法'), { status: 400 });
    if (/[\u0000-\u001f\u007f]/.test(segment)) {
      throw Object.assign(new Error('文件夹名称包含非法字符'), { status: 400 });
    }
    if (segment.length > 60) throw Object.assign(new Error('文件夹名称太长'), { status: 400 });
    segments.push(segment);
  }
  if (!segments.length) return '';
  if (segments.length > 4) throw Object.assign(new Error('文件夹最多 4 级'), { status: 400 });
  const folder = segments.join('/');
  if (folder.length > 160) throw Object.assign(new Error('文件夹路径太长'), { status: 400 });
  return folder;
}

/**
 * Busboy decodes `filename="..."` as latin1 while browsers send UTF-8 bytes, so
 * Chinese filenames arrive as mojibake. Re-decode only when that round-trips.
 */
export function decodeUploadName(name) {
  const raw = String(name ?? '');
  if (!/[\u0080-ÿ]/.test(raw)) return raw;
  const fixed = Buffer.from(raw, 'latin1').toString('utf8');
  if (fixed.includes('�')) return raw;
  return Buffer.from(fixed, 'utf8').toString('latin1') === raw ? fixed : raw;
}

/**
 * Cheap magic-byte check so a renamed executable cannot enter the library.
 * Only the first 16 bytes are needed.
 */
export function looksLike(kind, head) {
  if (!Buffer.isBuffer(head) || head.length < 12) return false;
  if (kind === 'image') {
    const png = head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const jpeg = head[0] === 0xff && head[1] === 0xd8;
    const gif = head.subarray(0, 3).toString('latin1') === 'GIF';
    const webp = head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP';
    return png || jpeg || gif || webp;
  }
  if (kind === 'video') {
    const ftyp = head.subarray(4, 8).toString('latin1') === 'ftyp';
    const matroska = head.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    const riff = head.subarray(0, 4).toString('latin1') === 'RIFF';
    return ftyp || matroska || riff;
  }
  if (kind === 'audio') {
    const id3 = head.subarray(0, 3).toString('latin1') === 'ID3';
    const riff = head.subarray(0, 4).toString('latin1') === 'RIFF';
    const ftyp = head.subarray(4, 8).toString('latin1') === 'ftyp';
    const ogg = head.subarray(0, 4).toString('latin1') === 'OggS';
    const flac = head.subarray(0, 4).toString('latin1') === 'fLaC';
    const mp3 = head[0] === 0xff && (head[1] & 0xe0) === 0xe0;
    return id3 || riff || ftyp || ogg || flac || mp3;
  }
  return false;
}
