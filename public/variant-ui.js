// Pure helpers shared by the drama UI for character looks. The server has the
// same rules in src/lib/character-variants.js; this module only covers what the
// browser needs to pick, label and persist them, and stays free of DOM access so
// it can be unit-tested under node --test.

export const DEFAULT_VARIANT_ID = 'default';
export const DEFAULT_VARIANT_LABEL = '默认造型';
export const VARIANT_SEPARATOR = '::';
export const VARIANT_LABEL_MAX = 40;

const DEFAULT_LABEL_ALIASES = new Set(['默认', '默认造型', '默认形象', 'default', 'default look']);

/** Same normalisation the server applies, so a typed label maps to one look. */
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

/** Label to show for a look; the unnamed default gets a readable name. */
export function variantDisplayLabel(label) {
  return normalizeVariantLabel(label) || DEFAULT_VARIANT_LABEL;
}

/** Plan look id: the normalised label, or `default` for the unnamed look. */
export function planVariantId(label) {
  return normalizeVariantLabel(label) || DEFAULT_VARIANT_ID;
}

/** `character:苏念薇` + `古装官服` -> `character:苏念薇::古装官服`. */
export function variantKey(identityKey, variantId = DEFAULT_VARIANT_ID) {
  const key = String(identityKey ?? '').trim();
  const id = String(variantId ?? '').trim() || DEFAULT_VARIANT_ID;
  return id === DEFAULT_VARIANT_ID ? key : `${key}${VARIANT_SEPARATOR}${id}`;
}

/**
 * The look rows of a plan subject. Characters always carry `variants`; scenes,
 * props and legacy payloads fall back to the subject itself so every caller can
 * iterate looks uniformly.
 */
export function planVariantRows(subject) {
  if (!subject) return [];
  const rows = Array.isArray(subject.variants) ? subject.variants : [];
  return rows.length ? rows : [subject];
}

/** Identity key of a look row (the row key or its `identityKey` field). */
export function rowIdentityKey(row) {
  return row?.identityKey ?? row?.key ?? '';
}

/** A look row's plan variant id, defaulting to the unnamed look. */
export function rowVariantId(row) {
  return String(row?.variantId ?? DEFAULT_VARIANT_ID).trim() || DEFAULT_VARIANT_ID;
}

/**
 * Keep the user's chosen look when it still exists, otherwise fall back to the
 * first (default) look.
 */
export function activeVariantId(rows, wanted) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return DEFAULT_VARIANT_ID;
  const id = String(wanted ?? '').trim();
  if (id && list.some((row) => rowVariantId(row) === id)) return id;
  return rowVariantId(list[0]);
}

/**
 * Group library images by look id, in the order the looks are declared. Images
 * tagged with an unknown id stay in their own trailing bucket instead of being
 * silently attached to the default look.
 */
export function groupImagesByVariant(images, variants) {
  const looks = Array.isArray(variants) ? variants : [];
  const buckets = new Map(looks.map((look) => [String(look.id ?? DEFAULT_VARIANT_ID), []]));
  for (const image of Array.isArray(images) ? images : []) {
    const id = String(image?.variantId ?? '').trim() || DEFAULT_VARIANT_ID;
    if (!buckets.has(id)) buckets.set(id, []);
    buckets.get(id).push(image);
  }
  return [...buckets.entries()].map(([variantId, list]) => ({ variantId, images: list }));
}

/**
 * Look selector options for the shot editor. Only a character with more than
 * one look needs a selector; a single-look row returns an empty list so the
 * editor renders exactly as before.
 */
export function shotVariantOptions(subject, identityKey = '') {
  const rows = planVariantRows(subject);
  if (rows.length < 2) return [];
  const key = identityKey || rowIdentityKey(subject);
  return rows.map((row) => {
    const id = rowVariantId(row);
    return {
      id,
      label: variantDisplayLabel(row.variantLabel ?? row.label ?? ''),
      variantKey: variantKey(key, id)
    };
  });
}

/** The look a shot currently uses for an identity (case-insensitive keys). */
export function shotVariantValue(shot, identityKey) {
  const map = shot?.characterVariants ?? {};
  const wanted = String(identityKey ?? '').trim().toLowerCase();
  if (!wanted) return DEFAULT_VARIANT_ID;
  for (const [key, label] of Object.entries(map)) {
    if (String(key ?? '').trim().toLowerCase() === wanted) return planVariantId(label);
  }
  return DEFAULT_VARIANT_ID;
}

/** Is this plan subject actually part of the shot? Mirrors the shot checkboxes. */
export function subjectInShot(shot, subject) {
  const key = rowIdentityKey(subject);
  if (key && (shot?.subjectKeys ?? []).includes(key)) return true;
  const libraryId = subject?.libraryId;
  return Boolean(
    key.startsWith('character:')
    && libraryId
    && (shot?.characterIds ?? []).includes(libraryId)
  );
}

/**
 * Non-default look choices for one shot, keyed by identity subject key. Empty
 * entries are dropped so a default-only shot saves without `characterVariants`.
 */
export function collectShotVariants(shot, subjects) {
  const result = {};
  for (const subject of Array.isArray(subjects) ? subjects : []) {
    const key = rowIdentityKey(subject);
    if (!key || !key.startsWith('character:')) continue;
    if (!subjectInShot(shot, subject)) continue;
    const rows = planVariantRows(subject);
    if (rows.length < 2) continue;
    const chosen = shotVariantValue(shot, key);
    if (chosen === DEFAULT_VARIANT_ID) continue;
    if (!rows.some((row) => rowVariantId(row) === chosen)) continue;
    result[key] = chosen;
  }
  return result;
}
