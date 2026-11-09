// Pure helpers for the quick-generate task queue (no DOM, unit-testable).

const ACTIVE_STATUSES = new Set([
  'queued', 'waking', 'uploading', 'submitting', 'generating', 'downloading'
]);

export const activeJob = (job) => ACTIVE_STATUSES.has(job?.status);

/**
 * Keep every running task in view, but only the newest `limit` finished ones.
 * History stays available behind a toggle instead of stretching the page.
 */
export function jobRowsForDisplay(jobs, { limit = 3, showAll = false } = {}) {
  const list = Array.isArray(jobs) ? jobs : [];
  const active = [];
  const finished = [];
  for (const job of list) (activeJob(job) ? active : finished).push(job);

  const keep = new Set(active);
  const shownFinished = showAll ? finished : finished.slice(0, Math.max(0, limit));
  for (const job of shownFinished) keep.add(job);

  return {
    visible: list.filter((job) => keep.has(job)),
    olderCount: Math.max(0, finished.length - Math.max(0, limit)),
    hiddenCount: showAll ? 0 : Math.max(0, finished.length - Math.max(0, limit))
  };
}
