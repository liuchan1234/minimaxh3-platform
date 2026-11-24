// Pure helpers for the multi-shot composer: no DOM, unit-testable under node.

export const DEFAULT_DURATION = 6;
export const MIN_DURATION = 2;
export const MAX_DURATION = 12;

const RETRYABLE = new Set(['pending', 'failed', 'interrupted', 'canceled']);
const ACTIVE = new Set(['queued', 'running']);

const STATUS_TEXT = {
  queued: '排队中',
  running: '生成中',
  done: '已完成',
  partial: '部分完成',
  failed: '失败',
  canceled: '已取消',
  interrupted: '已中断',
  pending: '等待中',
  uploading: '上传参考图',
  generating: '生成中',
  downloading: '取回成片'
};

export const statusText = (status) => STATUS_TEXT[status] ?? String(status ?? '');

export const isBatchActive = (batch) => ACTIVE.has(batch?.status);

let keySeq = 0;

export function createShot(overrides = {}) {
  keySeq += 1;
  return {
    prompt: '',
    duration: DEFAULT_DURATION,
    seed: '',
    images: [],
    ...overrides,
    key: overrides.key ?? `shot-${Date.now().toString(36)}-${keySeq}`
  };
}

export function addShot(shots, shot = createShot()) {
  return [...shots, shot];
}

export function removeShot(shots, key) {
  return shots.filter((shot) => shot.key !== key);
}

export function moveShot(shots, key, delta) {
  const from = shots.findIndex((shot) => shot.key === key);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= shots.length) return shots;
  const next = shots.slice();
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}

export function clampDuration(value) {
  if (value === '' || value == null) return DEFAULT_DURATION;
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_DURATION;
  return Math.min(MAX_DURATION, Math.max(MIN_DURATION, Math.round(number)));
}

/** Blank / garbage seeds become "random"; the server draws the concrete value. */
export function normalizeSeed(value) {
  const text = String(value ?? '').trim();
  if (!text) return 'random';
  const number = Number(text);
  return Number.isFinite(number) ? Math.max(0, Math.floor(number)) : 'random';
}

export function validateDraft(draft, {
  maxShots = 12,
  maxPromptChars = 8000,
  maxImagesPerShot = 9,
  uploading = 0
} = {}) {
  const shots = Array.isArray(draft?.shots) ? draft.shots : [];
  if (!shots.length) return { ok: false, error: '至少需要 1 条分镜' };
  if (shots.length > maxShots) return { ok: false, error: `分镜最多 ${maxShots} 条` };
  if (uploading > 0) return { ok: false, error: '参考图还在上传，请稍等' };

  for (const [index, shot] of shots.entries()) {
    const label = `第 ${index + 1} 条分镜`;
    const prompt = String(shot.prompt ?? '').trim();
    if (!prompt) return { ok: false, error: `${label}的提示词不能为空` };
    if (prompt.length > maxPromptChars) {
      return { ok: false, error: `${label}的提示词超过 ${maxPromptChars} 字符` };
    }
    // A blank duration falls back to the default, so only validate real input.
    if (shot.duration !== '' && shot.duration != null) {
      const duration = Number(shot.duration);
      if (!Number.isFinite(duration)) return { ok: false, error: `${label}的时长格式不正确` };
      if (duration < MIN_DURATION || duration > MAX_DURATION) {
        return { ok: false, error: `${label}的时长需要在 ${MIN_DURATION}–${MAX_DURATION} 秒之间` };
      }
    }
    const images = Array.isArray(shot.images) ? shot.images : [];
    if (images.length > maxImagesPerShot) {
      return { ok: false, error: `${label}最多 ${maxImagesPerShot} 张参考图` };
    }
  }
  return { ok: true, error: '' };
}

/** Asset images (assetId) and local uploads (uploadId) both go in `images`. */
export function buildBody({ title = '', shots = [], params = {} } = {}) {
  return {
    title: String(title).trim(),
    params: { ...params },
    shots: shots.map((shot) => {
      const images = [];
      for (const image of Array.isArray(shot.images) ? shot.images : []) {
        const id = image?.assetId ?? image?.uploadId;
        if (!id) continue;
        const text = String(id);
        if (!images.includes(text)) images.push(text);
      }
      return {
        prompt: String(shot.prompt ?? '').trim(),
        duration: clampDuration(shot.duration),
        seed: normalizeSeed(shot.seed),
        images
      };
    })
  };
}

export function batchSignature(batch) {
  if (!batch) return '';
  return [
    batch.id,
    batch.status,
    batch.progress?.completed ?? 0,
    batch.progress?.total ?? 0,
    batch.finishedAt ?? '',
    batch.error ?? ''
  ].join(':');
}

export const listSignature = (batches = []) => batches.map(batchSignature).join('|');

export function retryableShots(batch) {
  return (batch?.shots ?? []).filter((shot) => RETRYABLE.has(shot.status));
}

export const hasActiveBatch = (batches = []) => batches.some(isBatchActive);

export function shouldPoll({ visible = false, mode = 'single', batches = [] } = {}) {
  return Boolean(visible) && mode === 'multi' && hasActiveBatch(batches);
}
