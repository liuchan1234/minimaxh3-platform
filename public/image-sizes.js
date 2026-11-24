// Shared image-size presets for the workbench and every drama image surface.
// DOM-free so node:test can exercise the option rules.

export const IMAGE_SIZE_PRESETS = [
  { key: '1:1', label: '1:1 方形', width: 1024, height: 1024 },
  { key: '4:3', label: '4:3 横图', width: 1152, height: 864 },
  { key: '3:4', label: '3:4 竖图', width: 864, height: 1152 },
  { key: '16:9', label: '16:9 宽屏', width: 1536, height: 864 },
  { key: '9:16', label: '9:16 竖屏', width: 864, height: 1536 },
  { key: '3:2', label: '3:2 照片', width: 1536, height: 1024 },
  { key: '2:3', label: '2:3 竖照片', width: 1024, height: 1536 }
];

export const DEFAULT_PRESET = '9:16';

// Mirrors src/lib/image-sizes.js DEFAULT_SIZES; a unit test keeps them in sync.
export const SIZE_DEFAULT_VALUE = 'default';
export const ASSET_SIZE_KINDS = ['character', 'scene', 'prop'];
export const IMAGE_KIND_DEFAULT = {
  character: { label: '角色定妆照', key: '2:3', width: 1056, height: 1584 },
  scene: { label: '场景图', key: '3:2', width: 1536, height: 1024 },
  prop: { label: '道具图', key: '1:1', width: 1024, height: 1024 }
};

export function presetFor(key) {
  return IMAGE_SIZE_PRESETS.find((item) => item.key === key) ?? null;
}

export function presetKeyFor(width, height) {
  return IMAGE_SIZE_PRESETS.find((item) => item.width === Number(width) && item.height === Number(height))?.key ?? '';
}

function kindDefault(kind) {
  return IMAGE_KIND_DEFAULT[kind] ?? IMAGE_KIND_DEFAULT.character;
}

/** Stored pair -> select value: the kind default becomes 'default'. */
export function imageSizeValue(size, kind = 'character') {
  if (!size) return SIZE_DEFAULT_VALUE;
  const width = Number(size.width);
  const height = Number(size.height);
  if (!Number.isFinite(width) || !Number.isFinite(height)) return SIZE_DEFAULT_VALUE;
  const fallback = kindDefault(kind);
  if (width === fallback.width && height === fallback.height) return SIZE_DEFAULT_VALUE;
  return `${width}x${height}`;
}

/** Select value -> size pair (null = follow the kind default). */
export function parseImageSizeValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') {
    const width = Number(value.width);
    const height = Number(value.height);
    return Number.isFinite(width) && Number.isFinite(height) ? { width, height } : null;
  }
  const text = String(value).trim();
  if (!text || text === SIZE_DEFAULT_VALUE) return null;
  const match = /^(\d+)x(\d+)$/.exec(text);
  return match ? { width: Number(match[1]), height: Number(match[2]) } : null;
}

/**
 * Options for a per-kind size select. The built-in default comes first, then
 * every preset with a different aspect ratio (so 2:3 is not listed twice for
 * characters), and a stored non-preset size is appended as 自定义.
 */
export function imageSizeOptions({ kind = 'character', value = SIZE_DEFAULT_VALUE, defaultText = '默认' } = {}) {
  const fallback = kindDefault(kind);
  const current = value ? String(value) : SIZE_DEFAULT_VALUE;
  const options = [{
    value: SIZE_DEFAULT_VALUE,
    label: `${defaultText} · ${fallback.key} · ${fallback.width}×${fallback.height}`,
    selected: current === SIZE_DEFAULT_VALUE
  }];
  for (const item of IMAGE_SIZE_PRESETS) {
    if (item.key === fallback.key) continue;
    const key = `${item.width}x${item.height}`;
    options.push({
      value: key,
      label: `${item.label} · ${item.width}×${item.height}`,
      selected: current === key
    });
  }
  if (!options.some((option) => option.value === current)) {
    const parsed = parseImageSizeValue(current);
    if (parsed) {
      options.push({
        value: current,
        label: `自定义 · ${parsed.width}×${parsed.height}`,
        selected: true
      });
    } else {
      options[0].selected = true;
    }
  }
  return options;
}
