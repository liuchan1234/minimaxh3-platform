// Shared image sizes for every Qwen-Image entry point. The workbench has always
// accepted arbitrary width/height; drama assets and the look studio used fixed
// per-kind sizes. These constants and validators keep the three paths agreeing
// on the same 256..2048 / multiple-of-16 envelope that patchSampler enforces.

const bad = (status, message) => Object.assign(new Error(message), { status });

export const IMAGE_MIN = 256;
export const IMAGE_MAX = 2048;
export const IMAGE_STEP = 16;

/** 2x3 sheet: two columns, three rows — heads on top, full bodies below. */
export const SHEET_SIZE = { width: 1056, height: 1584 };
export const DEFAULT_SIZES = {
  sheet: SHEET_SIZE,
  scene: { width: 1536, height: 1024 },
  prop: { width: 1024, height: 1024 }
};

export const SIZE_KINDS = ['character', 'scene', 'prop'];
const EMPTY_SIZES = () => ({ character: null, scene: null, prop: null });

/** Finite numbers and digit-only strings are accepted; booleans/empty/NaN are not. */
function toSizeNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    return Number(value.trim());
  }
  return null;
}

function snap(value) {
  const clamped = Math.min(IMAGE_MAX, Math.max(IMAGE_MIN, value));
  return Math.round(clamped / IMAGE_STEP) * IMAGE_STEP;
}

/**
 * `{width,height}` -> normalized pair, or null. Strict mode throws a 400 for
 * malformed input; non-strict mode (project migration) silently drops it.
 */
export function normalizeImageSize(value, { strict = true } = {}) {
  if (value === null || value === undefined) return null;
  const invalid = () => {
    if (strict) throw bad(400, '素材图尺寸格式不正确');
    return null;
  };
  if (typeof value !== 'object' || Array.isArray(value)) return invalid();
  const width = toSizeNumber(value.width);
  const height = toSizeNumber(value.height);
  if (width === null || height === null) return invalid();
  return { width: snap(width), height: snap(height) };
}

/**
 * Per-kind map. Always returns all three keys (missing = null, meaning "use the
 * built-in default"). Strict mode rejects unknown kinds; migration ignores them.
 */
export function normalizeImageSizes(input, { strict = true } = {}) {
  const out = EMPTY_SIZES();
  if (input === null || input === undefined) return out;
  if (typeof input !== 'object' || Array.isArray(input)) {
    if (strict) throw bad(400, '素材图尺寸格式不正确');
    return out;
  }
  for (const key of Object.keys(input)) {
    if (!SIZE_KINDS.includes(key)) {
      if (strict) throw bad(400, '素材图尺寸只能设置角色、场景、道具');
      continue;
    }
  }
  for (const key of SIZE_KINDS) out[key] = normalizeImageSize(input[key], { strict });
  return out;
}

/** Explicit width/height pair for one-off jobs (look studio). */
export function normalizeSizePair(width, height, { fallback = null } = {}) {
  const noWidth = width === null || width === undefined || width === '';
  const noHeight = height === null || height === undefined || height === '';
  if (noWidth && noHeight) return fallback ? normalizeImageSize(fallback) : null;
  if (noWidth || noHeight) throw bad(400, '宽度和高度必须同时提供');
  return normalizeImageSize({ width, height });
}
