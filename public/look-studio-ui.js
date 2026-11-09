// Pure helpers for the library look studio. No DOM here so the same rules the
// panel uses (reference priority, status copy, folder summary) can be tested
// with node --test, like variant-ui.js.

export const DEFAULT_VARIANT_ID = 'default';
export const ACTIVE_LOOK_STATUSES = new Set(['queued', 'running']);

const viewText = (image, labels = {}) => {
  const view = String(image?.view ?? '').trim();
  if (view && labels[view]) return labels[view];
  if (view) return view;
  const name = String(image?.originalName ?? '').trim();
  return name || '图片';
};

/** <select> options for built-in + custom categories. */
export function categoryOptions(categories = []) {
  return (Array.isArray(categories) ? categories : [])
    .filter((item) => item && item.id && item.label)
    .map((item) => ({
      value: item.id,
      label: item.custom ? `${item.label}（自定义）` : String(item.label),
      custom: Boolean(item.custom)
    }));
}

/**
 * The still the server would pick on its own: a sheet in the default look
 * first, then the newest default image, then any sheet, then the newest image.
 */
export function defaultReferenceImage(character) {
  const images = Array.isArray(character?.images) ? character.images : [];
  if (!images.length) return null;
  const defaultId = character?.variants?.[0]?.id ?? DEFAULT_VARIANT_ID;
  const own = images.filter((image) => (image.variantId ?? DEFAULT_VARIANT_ID) === defaultId);
  const lastSheet = [...own].reverse().find((image) => image.view === 'sheet');
  if (lastSheet) return lastSheet;
  if (own.length) return own[own.length - 1];
  const anySheet = [...images].reverse().find((image) => image.view === 'sheet');
  if (anySheet) return anySheet;
  return images[images.length - 1];
}

/** One radio option per still in the character folder. */
export function referenceChoices(character, labels = {}) {
  const images = Array.isArray(character?.images) ? character.images : [];
  const fallback = defaultReferenceImage(character);
  return images.map((image) => ({
    id: image.id,
    url: image.url,
    label: viewText(image, labels),
    selected: image.id === fallback?.id
  }));
}

/** "3 个造型 · 12 张图 · 1 条音频" for the folder summary. */
export function folderSummary(character) {
  const images = Array.isArray(character?.images) ? character.images : [];
  const audios = Array.isArray(character?.audios) ? character.audios : [];
  const parts = [];
  if ((character?.kind ?? 'character') === 'character') {
    const looks = Array.isArray(character?.variants) ? character.variants.length : 1;
    parts.push(`${looks} 个造型`);
  }
  parts.push(`${images.length} 张图`);
  if (audios.length) parts.push(`${audios.length} 条音频`);
  return parts.join(' · ');
}

export function jobStatusText(job) {
  switch (job?.status) {
    case 'queued': return '排队中';
    case 'running': return `生成中 ${Number(job.progress) || 0}%`;
    // The server keeps a `done` record after its temp preview ages out, but an
    // empty previewUrl means there is nothing left to look at or save.
    case 'done': return job.previewUrl === '' ? '预览已过期' : '预览已生成';
    case 'saved': return `已保存为「${job.savedVariantLabel || job.variantLabel || '造型'}」`;
    case 'cancelled': return '已取消';
    case 'failed': return job.error ? `生成失败：${job.error}` : '生成失败';
    default: return String(job?.status ?? '');
  }
}

export function canSaveJob(job) {
  return job?.status === 'done' && Boolean(job.previewUrl);
}

export function isActiveJob(job) {
  return ACTIVE_LOOK_STATUSES.has(job?.status);
}

/**
 * Newest first, one line of status copy per job. The list is capped so the
 * panel does not grow forever, but a finished preview is GPU work the user may
 * still want to save (and a running job still needs its cancel button), so
 * those stay visible even when newer rows pushed them past the cap.
 */
export function jobRows(jobs = [], limit = 5) {
  const list = Array.isArray(jobs) ? jobs : [];
  const keep = new Set(list.slice(0, limit).map((job) => job.id));
  for (const job of list) {
    if (canSaveJob(job) || isActiveJob(job)) keep.add(job.id);
  }
  return list
    .filter((job) => keep.has(job.id))
    .map((job) => ({
      id: job.id,
      status: job.status,
      text: jobStatusText(job),
      previewUrl: canSaveJob(job) ? job.previewUrl : '',
      active: isActiveJob(job),
      canSave: canSaveJob(job)
    }));
}
