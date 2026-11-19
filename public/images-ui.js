// Pure helpers for the standalone image workbench. Kept DOM-free so node:test
// can exercise the form rules without a browser.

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
export const MAX_SEED = 2 ** 48;
const ACTIVE = new Set(['queued', 'running']);

export function presetFor(key) {
  return IMAGE_SIZE_PRESETS.find((item) => item.key === key) ?? null;
}

export function presetKeyFor(width, height) {
  return IMAGE_SIZE_PRESETS.find((item) => item.width === Number(width) && item.height === Number(height))?.key ?? '';
}

export function randomSeed() {
  const webCrypto = globalThis.crypto;
  if (webCrypto?.getRandomValues) {
    const words = new Uint32Array(2);
    webCrypto.getRandomValues(words);
    return (words[0] * 0x10000 + (words[1] >>> 16)) % MAX_SEED;
  }
  return Math.floor(Math.random() * MAX_SEED);
}

/**
 * One seed per image: an explicit base seed yields consecutive values, a blank
 * seed draws fresh ones (collisions retried, which matters for tiny batches).
 */
export function seedsForBatch({ seed, count, random = randomSeed } = {}) {
  const size = Math.min(4, Math.max(1, Math.floor(Number(count) || 1)));
  const hasBase = seed !== null && seed !== undefined && seed !== '' && Number.isFinite(Number(seed));
  if (hasBase) {
    const base = Math.max(0, Math.floor(Number(seed))) % MAX_SEED;
    return Array.from({ length: size }, (_, index) => (base + index) % MAX_SEED);
  }
  const seeds = new Set();
  for (let attempt = 0; attempt < size * 8 && seeds.size < size; attempt += 1) {
    seeds.add(Math.abs(Math.floor(Number(random()) || 0)) % MAX_SEED);
  }
  if (seeds.size < size) {
    let candidate = seeds.size ? Math.max(...seeds) + 1 : 0;
    while (seeds.size < size) {
      seeds.add(candidate % MAX_SEED);
      candidate += 1;
    }
  }
  return [...seeds];
}

export function clampCount(value, maxBatch = 4) {
  return Math.min(Math.max(1, maxBatch), Math.max(1, Math.floor(Number(value) || 1)));
}

/** Empty string means valid; the caller renders whatever comes back. */
export function validateImageForm({
  prompt,
  count = 1,
  references = [],
  enabled = true,
  editEnabled = true,
  maxBatch = 4,
  maxReferences = 3
} = {}) {
  if (!enabled) return '生图未配置：缺少图片工作流或生图 GPU';
  if (!String(prompt ?? '').trim()) return '先写一段提示词';
  if (String(prompt).length > 4000) return '提示词最多 4000 字';
  if (Number(count) < 1 || Number(count) > maxBatch) return `一次可选 1–${maxBatch} 张`;
  if (references.length > maxReferences) return `参考图最多 ${maxReferences} 张`;
  if (references.length && !editEnabled) {
    return '参考图生图未配置：缺少编辑工作流，请先只用提示词生成';
  }
  const missing = references.find((ref) => ref.source === 'asset'
    ? !ref.assetId
    : !(ref.storedName && ref.uploadId));
  if (missing) return '有一张参考图不完整，请删除后重新选择';
  return '';
}

/** Map the workbench state to the POST body; local refs and library refs differ. */
export function requestBody(state = {}) {
  const references = (state.references ?? []).map((ref) => (ref.source === 'asset'
    ? { assetId: ref.assetId, name: ref.name ?? '' }
    : {
      uploadId: ref.uploadId,
      storedName: ref.storedName,
      name: ref.name ?? '',
      previewUrl: ref.previewUrl ?? ''
    }));
  const seed = state.seed === '' || state.seed === null || state.seed === undefined
    ? null
    : Math.floor(Number(state.seed));
  return {
    prompt: String(state.prompt ?? ''),
    negative: String(state.negative ?? ''),
    width: Number(state.width),
    height: Number(state.height),
    steps: Number(state.steps),
    cfg: Number(state.cfg),
    seed: Number.isFinite(seed) ? seed : null,
    count: Number(state.count) || 1,
    references
  };
}

export function isActiveJob(job) {
  return ACTIVE.has(job?.status);
}

export function jobStatusText(job) {
  switch (job?.status) {
    case 'queued': return '排队中';
    case 'running': return job.progress ? `生成中 ${Math.min(99, job.progress)}%` : '生成中';
    case 'done': return '完成';
    case 'failed': return '失败';
    case 'canceled': return '已取消';
    case 'interrupted': return '已中断';
    default: return job?.status ?? '';
  }
}

export function formatParams(job = {}) {
  return [
    job.width && job.height ? `${job.width}×${job.height}` : '',
    Number(job.steps) ? `${job.steps} 步` : '',
    job.cfg !== undefined && job.cfg !== null ? `CFG ${job.cfg}` : '',
    job.seed !== undefined && job.seed !== null ? `种子 ${job.seed}` : ''
  ].filter(Boolean).join(' · ');
}

/**
 * Newest batch first. Each batch keeps the server's per-image order so
 * batchIndex 1..N reads naturally.
 */
export function groupJobs(jobs = []) {
  const batches = new Map();
  for (const job of jobs) {
    const key = job.batchId || job.id;
    const entry = batches.get(key) ?? {
      batchId: key,
      prompt: job.prompt ?? '',
      createdAt: 0,
      jobs: [],
      done: 0,
      failed: 0,
      active: 0
    };
    entry.jobs.push(job);
    entry.createdAt = Math.max(entry.createdAt, Number(job.createdAt) || 0);
    if (job.status === 'done') entry.done += 1;
    else if (job.status === 'failed') entry.failed += 1;
    else if (ACTIVE.has(job.status)) entry.active += 1;
    batches.set(key, entry);
  }
  return [...batches.values()]
    .map((entry) => ({
      ...entry,
      jobs: entry.jobs.slice().sort((a, b) => (a.batchIndex ?? 0) - (b.batchIndex ?? 0))
    }))
    .sort((a, b) => b.createdAt - a.createdAt);
}
