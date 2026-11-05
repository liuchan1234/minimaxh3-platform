// Pure volume/segment helpers shared by the novel manager and the prompt
// builder. Kept separate from both so novel.js can import novel-prompts.js
// without a circular dependency.

export const DEFAULT_PLAN_SEGMENT_SIZE = 20;

const trim = (value) => String(value ?? '').trim();

export function planSegmentSize(settings) {
  const number = Number(settings?.planSegmentSize);
  if (!Number.isFinite(number)) return DEFAULT_PLAN_SEGMENT_SIZE;
  return Math.min(100, Math.max(5, Math.round(number)));
}

/** True when a chapter slot holds anything worth preserving on a resize. */
export function hasChapterData(chapter) {
  if (!chapter) return false;
  return Boolean(
    trim(chapter.title)
    || trim(chapter.plan)
    || trim(chapter.content)
    || trim(chapter.summary)
    || (chapter.status && chapter.status !== 'empty')
    || Number(chapter.updatedAt) > 0
  );
}

/**
 * All volumes. Old projects (and the prompt unit fixtures) have no `volumes`
 * array yet; build a virtual volume 1 from the legacy single artifacts so the
 * prompt builder keeps working before migration has run.
 */
export function volumeList(project) {
  if (Array.isArray(project?.volumes) && project.volumes.length) return project.volumes;

  const settings = project?.settings ?? {};
  const chaptersPerVolume = Math.max(1, Number(settings.chaptersPerVolume) || 50);
  const chapters = Array.isArray(project?.chapters) ? project.chapters : [];
  const legacyVolume = project?.artifacts?.volume ?? {};
  const legacyPlan = project?.artifacts?.chapterPlan ?? {};
  const from = Math.max(1, Number(legacyPlan.from) || 1);
  const to = Math.max(from, Number(legacyPlan.to) || Math.min(20, chaptersPerVolume));
  const endChapter = Math.max(1, chaptersPerVolume, chapters.length, to);

  const segments = trim(legacyPlan.raw)
    ? [{
        from,
        to: Math.min(to, endChapter),
        raw: String(legacyPlan.raw ?? ''),
        updatedAt: Number(legacyPlan.updatedAt) || 0
      }]
    : [];

  return [{
    number: 1,
    startChapter: 1,
    endChapter,
    outline: {
      raw: String(legacyVolume.raw ?? ''),
      updatedAt: Number(legacyVolume.updatedAt) || 0
    },
    segments,
    createdAt: 0
  }];
}

export function volumeOf(project, number) {
  const value = Number(number);
  if (!Number.isFinite(value)) return null;
  return volumeList(project).find((volume) => volume.number === Math.round(value)) ?? null;
}

export function activeVolume(project) {
  return volumeOf(project, project?.currentVolume) ?? volumeList(project)[0] ?? null;
}

export function volumeForChapter(project, index) {
  const value = Number(index);
  if (!Number.isFinite(value)) return null;
  return volumeList(project).find((volume) => (
    value >= volume.startChapter && value <= volume.endChapter
  )) ?? null;
}

export function segmentAt(volume, from) {
  const value = Number(from);
  if (!volume || !Number.isFinite(value)) return null;
  return (volume.segments ?? []).find((segment) => segment.from === Math.round(value)) ?? null;
}

export function segmentForChapter(volume, index) {
  const value = Number(index);
  if (!volume || !Number.isFinite(value)) return null;
  return (volume.segments ?? []).find((segment) => (
    value >= segment.from && value <= segment.to
  )) ?? null;
}

/** The next sequential segment, or null when the volume is fully planned. */
export function nextSegment(volume, size) {
  if (!volume) return null;
  const segments = [...(volume.segments ?? [])].sort((a, b) => a.from - b.from);
  const start = segments.length ? segments.at(-1).to + 1 : volume.startChapter;
  if (start > volume.endChapter) return null;
  const width = Math.max(1, Number(size) || DEFAULT_PLAN_SEGMENT_SIZE);
  return { from: start, to: Math.min(volume.endChapter, start + width - 1) };
}

/**
 * Fixed-size window used only for previewing context when the chapter's
 * segment has not been generated yet. It is never stored.
 */
export function windowForChapter(volume, index, size) {
  if (!volume) return null;
  const value = Number(index);
  if (!Number.isFinite(value) || value < volume.startChapter || value > volume.endChapter) return null;
  const width = Math.max(1, Number(size) || DEFAULT_PLAN_SEGMENT_SIZE);
  const offset = value - volume.startChapter;
  const from = volume.startChapter + Math.floor(offset / width) * width;
  return { from, to: Math.min(volume.endChapter, from + width - 1) };
}

/** Segments are created in order: an existing start or exactly the next one. */
export function validSegmentFrom(volume, from, size) {
  if (!volume) return false;
  const value = Number(from);
  if (!Number.isFinite(value)) return false;
  const start = Math.round(value);
  if (segmentAt(volume, start)) return true;
  const next = nextSegment(volume, size);
  return Boolean(next && next.from === start);
}

/**
 * Accept plans numbered either globally (21..40) or locally (1..20). Local
 * numbering is shifted into the segment so a segment can never overwrite the
 * chapters of an earlier segment.
 */
export function alignPlanRows(rows, from, to) {
  const start = Math.max(1, Math.round(Number(from) || 1));
  const end = Math.max(start, Math.round(Number(to) || start));
  const length = end - start + 1;
  const list = Array.isArray(rows) ? rows : [];

  const inRange = list.filter((row) => row.index >= start && row.index <= end).length;
  const local = list.filter((row) => row.index >= 1 && row.index <= length).length;
  const offset = start > 1 && local > inRange ? start - 1 : 0;

  const seen = new Set();
  const aligned = [];
  for (const row of list) {
    const index = Number(row.index) + offset;
    if (index < start || index > end || seen.has(index)) continue;
    seen.add(index);
    aligned.push({ ...row, index });
  }
  return aligned.sort((a, b) => a.index - b.index);
}
