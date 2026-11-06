// Character costume/look variants. One character name is one identity (one
// voice, one set of shot/dialogue references), but it can carry several looks:
// the modern office outfit before a transmigration and the immortal-official
// robe after it. Library records, plan subjects and shots all share the helpers
// here so labels normalise the same way everywhere.
//
// Two id spaces intentionally differ:
//   - a library variant holds a stable generated id (`default` / `var-<uuid>`),
//     so renaming its label does not break the link to images or projects;
//   - a plan variant is keyed by its normalised label (`古装官服`), which stays
//     stable across re-analysis as long as the model writes the same label.

import crypto from 'node:crypto';

export const DEFAULT_VARIANT_ID = 'default';
export const DEFAULT_VARIANT_LABEL = '默认造型';
export const VARIANT_LABEL_MAX = 40;
export const VARIANT_SEPARATOR = '::';

const DEFAULT_LABEL_ALIASES = new Set(['默认', '默认造型', '默认形象', 'default', 'default look']);

const clean = (value, max) => String(value ?? '').trim().slice(0, max);

function cleanViews(value) {
  return [...new Set((Array.isArray(value) ? value : [])
    .map((view) => String(view ?? '').trim().slice(0, 40))
    .filter(Boolean))].slice(0, 12);
}

/**
 * Human label -> canonical label. The empty string means "the default look".
 * Normalising here keeps `默认`, `默认造型` and `default` from creating extra
 * variants when the storyboard model paraphrases.
 */
export function normalizeVariantLabel(value) {
  const text = String(value ?? '')
    .normalize('NFKC')
    .replace(/::/g, '：')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, VARIANT_LABEL_MAX)
    .trim();
  return DEFAULT_LABEL_ALIASES.has(text.toLowerCase()) ? '' : text;
}

/** Label shown in the UI and in error messages. */
export function variantDisplayLabel(label) {
  return normalizeVariantLabel(label) || DEFAULT_VARIANT_LABEL;
}

/** Plan variant id: the normalised label, or `default` for the unnamed look. */
export function planVariantId(label) {
  return normalizeVariantLabel(label) || DEFAULT_VARIANT_ID;
}

/** Keep an explicit generated id when valid; fall back to the label. */
export function normalizeVariantId(value, label = '') {
  const cleanId = String(value ?? '').trim().slice(0, 80);
  if (cleanId === DEFAULT_VARIANT_ID) return DEFAULT_VARIANT_ID;
  if (cleanId) return cleanId;
  return planVariantId(label);
}

export function newLibraryVariantId() {
  return `var-${crypto.randomUUID()}`;
}

/** Images that belong to one look. Untagged legacy images are the default look. */
export function imagesForVariant(images, variantId = DEFAULT_VARIANT_ID) {
  const wanted = normalizeVariantId(variantId);
  return (Array.isArray(images) ? images : []).filter((image) => (
    normalizeVariantId(image?.variantId ?? DEFAULT_VARIANT_ID) === wanted
  ));
}

/** The default look of a library record, mirrored from its top-level fields. */
export function defaultLibraryVariant(source = {}) {
  return {
    id: DEFAULT_VARIANT_ID,
    label: '',
    description: clean(source.description, 600),
    imagePrompt: clean(source.imagePrompt, 1000),
    sheetLayout: source.sheetLayout === '2x3' ? '2x3' : '',
    sheetViews: cleanViews(source.sheetViews)
  };
}

export function normalizeLibraryVariant(source = {}) {
  const label = normalizeVariantLabel(source.label);
  let id = DEFAULT_VARIANT_ID;
  if (label) {
    id = String(source.id ?? '').trim().slice(0, 80) || newLibraryVariantId();
    // Only the unnamed look may own the `default` id.
    if (id === DEFAULT_VARIANT_ID) id = newLibraryVariantId();
  }
  return {
    id,
    label,
    description: clean(source.description, 600),
    imagePrompt: clean(source.imagePrompt, 1000),
    sheetLayout: source.sheetLayout === '2x3' ? '2x3' : '',
    sheetViews: cleanViews(source.sheetViews)
  };
}

/**
 * A character record's variants, guaranteed to contain the default look first
 * and to have unique ids/labels. Scenes and props have exactly one default.
 */
export function normalizeLibraryVariants(record = {}) {
  if ((record.kind ?? 'character') !== 'character') return [];
  const raw = Array.isArray(record.variants) ? record.variants : [];
  const fallback = defaultLibraryVariant(record);
  if (!raw.length) return [fallback];

  const result = [];
  const byLabel = new Map();
  let hasDefault = false;
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const variant = normalizeLibraryVariant(item);
    if (!variant.label) {
      if (hasDefault) continue;
      hasDefault = true;
      result.unshift({
        ...fallback,
        description: fallback.description || variant.description,
        imagePrompt: fallback.imagePrompt || variant.imagePrompt,
        sheetLayout: fallback.sheetLayout || variant.sheetLayout,
        sheetViews: fallback.sheetViews.length ? fallback.sheetViews : variant.sheetViews
      });
      continue;
    }
    const existing = byLabel.get(variant.label);
    if (existing) {
      if (!existing.description && variant.description) existing.description = variant.description;
      if (!existing.imagePrompt && variant.imagePrompt) existing.imagePrompt = variant.imagePrompt;
      if (!existing.sheetLayout && variant.sheetLayout) existing.sheetLayout = variant.sheetLayout;
      if (!existing.sheetViews.length && variant.sheetViews.length) existing.sheetViews = variant.sheetViews;
      continue;
    }
    byLabel.set(variant.label, variant);
    result.push(variant);
  }
  if (!hasDefault) result.unshift(fallback);
  return uniqueVariantIds(result);
}

function uniqueVariantIds(variants) {
  const seen = new Set();
  return variants.map((variant) => {
    if (!seen.has(variant.id)) {
      seen.add(variant.id);
      return variant;
    }
    const next = { ...variant, id: newLibraryVariantId() };
    seen.add(next.id);
    return next;
  });
}

/**
 * Copy the default look back onto the top-level record fields, which older
 * readers (and every pre-variant caller) still use.
 */
export function mirrorDefaultLibraryVariant(record) {
  if ((record.kind ?? 'character') !== 'character') return record;
  const variants = normalizeLibraryVariants(record);
  const def = variants[0];
  record.description = def.description;
  record.imagePrompt = def.imagePrompt;
  record.sheetLayout = def.sheetLayout;
  record.sheetViews = def.sheetViews;
  record.variants = variants;
  return record;
}

export function findLibraryVariant(asset, { variantId = null, label = '' } = {}) {
  const variants = Array.isArray(asset?.variants) ? asset.variants : [];
  if (variantId) {
    const byId = variants.find((variant) => variant.id === normalizeVariantId(variantId));
    if (byId) return byId;
  }
  const wanted = normalizeVariantLabel(label);
  return variants.find((variant) => normalizeVariantLabel(variant.label) === wanted) ?? null;
}

export function libraryVariantForPlan(asset, variant = {}) {
  if (!asset) return null;
  const hit = findLibraryVariant(asset, {
    variantId: variant.libraryVariantId,
    label: variant.label
  });
  if (hit) return hit;
  // Unknown label on a record that predates variants: the default look is all
  // we can honestly offer.
  return findLibraryVariant(asset, { label: '' });
}

export function libraryVariantLabel(asset, variantId) {
  const variant = findLibraryVariant(asset, { variantId });
  return variant ? variantDisplayLabel(variant.label) : DEFAULT_VARIANT_LABEL;
}

// ---------------------------------------------------------------- plan shape

export function defaultPlanVariant(source = {}) {
  return {
    id: DEFAULT_VARIANT_ID,
    label: '',
    description: clean(source.description, 600),
    imagePrompt: clean(source.imagePrompt, 1000),
    sheet: Boolean(source.sheet),
    sheetLayout: source.sheetLayout === '2x3' ? '2x3' : '',
    sheetViews: cleanViews(source.sheetViews),
    requiredViews: cleanViews(source.requiredViews),
    libraryVariantId: source.libraryVariantId ? String(source.libraryVariantId) : null,
    approvedImageId: source.approvedImageId ?? null,
    // Reference still for Qwen-Image-Edit. An explicit id pins one picture;
    // `referenceDisabled` means "never use a reference for this look", which is
    // different from the default (auto: reuse the default look's approved
    // still when generating another look).
    referenceImageId: source.referenceDisabled
      ? null
      : (source.referenceImageId ? String(source.referenceImageId) : null),
    referenceDisabled: Boolean(source.referenceDisabled),
    promptOverride: clean(source.promptOverride, 4000) || undefined,
    usedInShots: [...new Set((Array.isArray(source.usedInShots) ? source.usedInShots : [])
      .map(Number).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b)
  };
}

export function normalizePlanVariant(source = {}) {
  const label = normalizeVariantLabel(source.label);
  return {
    id: label || DEFAULT_VARIANT_ID,
    label,
    description: clean(source.description, 600),
    imagePrompt: clean(source.imagePrompt, 1000),
    sheet: Boolean(source.sheet),
    sheetLayout: source.sheetLayout === '2x3' ? '2x3' : '',
    sheetViews: cleanViews(source.sheetViews),
    requiredViews: cleanViews(source.requiredViews),
    libraryVariantId: source.libraryVariantId ? String(source.libraryVariantId) : null,
    approvedImageId: source.approvedImageId ?? null,
    // Reference still for Qwen-Image-Edit. An explicit id pins one picture;
    // `referenceDisabled` means "never use a reference for this look", which is
    // different from the default (auto: reuse the default look's approved
    // still when generating another look).
    referenceImageId: source.referenceDisabled
      ? null
      : (source.referenceImageId ? String(source.referenceImageId) : null),
    referenceDisabled: Boolean(source.referenceDisabled),
    promptOverride: clean(source.promptOverride, 4000) || undefined,
    usedInShots: [...new Set((Array.isArray(source.usedInShots) ? source.usedInShots : [])
      .map(Number).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b)
  };
}

/**
 * Plan subject variants, default first, merged by label. A character without
 * variants gets one default variant built from its top-level fields, so every
 * caller can treat characters uniformly.
 */
export function normalizePlanVariants(subject = {}) {
  if ((subject.kind ?? 'character') !== 'character') return [];
  const raw = Array.isArray(subject.variants) ? subject.variants : [];
  const fallback = defaultPlanVariant(subject);
  if (!raw.length) return [fallback];

  const result = [];
  const byId = new Map();
  let hasDefault = false;
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const variant = normalizePlanVariant(item);
    if (variant.id === DEFAULT_VARIANT_ID) {
      if (hasDefault) continue;
      hasDefault = true;
      result.unshift({
        ...fallback,
        description: fallback.description || variant.description,
        imagePrompt: fallback.imagePrompt || variant.imagePrompt,
        sheet: fallback.sheet || variant.sheet,
        sheetLayout: fallback.sheetLayout || variant.sheetLayout,
        sheetViews: fallback.sheetViews.length ? fallback.sheetViews : variant.sheetViews,
        requiredViews: fallback.requiredViews.length ? fallback.requiredViews : variant.requiredViews,
        libraryVariantId: variant.libraryVariantId,
        // A default look that is present in `variants` wins over the legacy
        // top-level mirror (which is itself derived from it). Using the mirror
        // here would resurrect a prompt or approval that was just cleared.
        approvedImageId: variant.approvedImageId,
        referenceImageId: variant.referenceImageId,
        referenceDisabled: variant.referenceDisabled,
        promptOverride: variant.promptOverride,
        usedInShots: mergeShotNumbers(fallback.usedInShots, variant.usedInShots)
      });
      continue;
    }
    const existing = byId.get(variant.id);
    if (existing) {
      Object.assign(existing, mergePlanVariant(existing, variant));
      continue;
    }
    byId.set(variant.id, variant);
    result.push(variant);
  }
  if (!hasDefault) result.unshift(fallback);
  return result;
}

function mergeShotNumbers(a, b) {
  return [...new Set([...(a ?? []), ...(b ?? [])])].sort((x, y) => x - y);
}

/** Fill empty fields of `target` from `source` without overwriting data. */
export function mergePlanVariant(target, source) {
  const merged = { ...target };
  for (const field of ['description', 'imagePrompt', 'sheetLayout']) {
    if (!merged[field] && source[field]) merged[field] = source[field];
  }
  for (const field of ['sheetViews', 'requiredViews']) {
    if (!merged[field]?.length && source[field]?.length) merged[field] = [...source[field]];
  }
  if (!merged.sheet && source.sheet) merged.sheet = true;
  if (!merged.libraryVariantId && source.libraryVariantId) merged.libraryVariantId = source.libraryVariantId;
  if (!merged.approvedImageId && source.approvedImageId) merged.approvedImageId = source.approvedImageId;
  if (!merged.referenceImageId && source.referenceImageId) merged.referenceImageId = source.referenceImageId;
  if (source.referenceDisabled) merged.referenceDisabled = true;
  if (!merged.promptOverride && source.promptOverride) merged.promptOverride = source.promptOverride;
  merged.usedInShots = mergeShotNumbers(merged.usedInShots, source.usedInShots);
  return merged;
}

/** Append variants the LLM invented, merging into the plan by label. */
export function mergePlanVariants(variants, extra) {
  const result = [...(Array.isArray(variants) ? variants : [])];
  for (const raw of Array.isArray(extra) ? extra : []) {
    const incoming = normalizePlanVariant(raw);
    const hit = result.find((variant) => variant.id === incoming.id);
    if (hit) Object.assign(hit, mergePlanVariant(hit, incoming));
    else result.push(incoming);
  }
  return result;
}

/** Mirror the default variant onto the legacy top-level subject fields. */
export function mirrorPlanDefault(subject) {
  if ((subject.kind ?? 'character') !== 'character') return subject;
  const variants = normalizePlanVariants(subject);
  const def = variants[0];
  subject.description = def.description;
  subject.imagePrompt = def.imagePrompt;
  subject.sheet = def.sheet;
  subject.sheetLayout = def.sheetLayout;
  subject.sheetViews = def.sheetViews;
  subject.requiredViews = def.requiredViews;
  subject.approvedImageId = def.approvedImageId;
  if (def.promptOverride) subject.promptOverride = def.promptOverride;
  else delete subject.promptOverride;
  // The identity-level flag is the union of every look.
  subject.usedInShots = mergeShotNumbers([], variants.flatMap((variant) => variant.usedInShots));
  subject.variants = variants;
  return subject;
}

export function resolvePlanVariant(subject, variantId = DEFAULT_VARIANT_ID) {
  const variants = Array.isArray(subject?.variants) ? subject.variants : [];
  const wanted = normalizeVariantId(variantId);
  return variants.find((variant) => variant.id === wanted) ?? variants[0] ?? null;
}

// ------------------------------------------------------------ qualified keys

/**
 * `character:苏念薇` + `古装官服` -> `character:苏念薇::古装官服`. The default
 * look stays unqualified so prompts and task keys written before variants are
 * still valid.
 */
export function qualifySubjectKey(identityKey, variantId = DEFAULT_VARIANT_ID) {
  const key = String(identityKey ?? '').trim();
  const id = normalizeVariantId(variantId);
  return id === DEFAULT_VARIANT_ID ? key : `${key}${VARIANT_SEPARATOR}${id}`;
}

/** Split a possibly qualified subject key. Labels cannot contain `::`. */
export function parseQualifiedSubjectKey(value) {
  const raw = String(value ?? '').trim();
  const at = raw.lastIndexOf(VARIANT_SEPARATOR);
  if (at < 1 || at + VARIANT_SEPARATOR.length >= raw.length) {
    return { identityKey: raw, variantId: DEFAULT_VARIANT_ID, qualified: false };
  }
  const identityKey = raw.slice(0, at).trim();
  const variantId = planVariantId(raw.slice(at + VARIANT_SEPARATOR.length));
  return { identityKey, variantId, qualified: variantId !== DEFAULT_VARIANT_ID };
}

/** Strip a redundant `::default` so old and new prompt records compare equal. */
export function canonicalAssetKey(value) {
  const parsed = parseQualifiedSubjectKey(value);
  return qualifySubjectKey(parsed.identityKey, parsed.variantId);
}

/** Drop empty/default entries; keys are identity subject keys. */
export function cleanCharacterVariants(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const result = {};
  for (const [key, label] of Object.entries(value)) {
    const identityKey = String(key ?? '').trim().toLowerCase();
    const id = planVariantId(label);
    if (!identityKey || id === DEFAULT_VARIANT_ID) continue;
    result[identityKey] = id;
  }
  return result;
}

/** The look a shot uses for one identity; null/empty means the default look. */
export function shotVariantId(shot, identityKey) {
  const map = shot?.characterVariants ?? {};
  if (!identityKey) return DEFAULT_VARIANT_ID;
  for (const [key, label] of Object.entries(map)) {
    if (String(key).trim().toLowerCase() === String(identityKey).trim().toLowerCase()) {
      return planVariantId(label);
    }
  }
  return DEFAULT_VARIANT_ID;
}
