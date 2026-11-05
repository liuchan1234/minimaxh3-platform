// Cast preparation: before a storyboard is normalised, make sure every person
// it mentions exists in the asset library. The normaliser drops names it does
// not know (that is its contract for hand-written input), so this runs first
// and turns "the LLM invented a character" into a real library record.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const nameOf = (item) => {
  if (typeof item === 'string') return item.trim();
  if (!item || typeof item !== 'object') return '';
  return String(item.name ?? item.speaker ?? item.speakerName ?? '').trim();
};

/**
 * Every person the raw storyboard mentions, in first-seen order, de-duplicated
 * case-insensitively. Library ids (UUIDs) are not names and are ignored.
 */
export function collectCharacterNames(raw) {
  const names = [];
  const seen = new Set();
  const add = (value) => {
    const name = nameOf(value).slice(0, 40);
    if (!name || UUID.test(name)) return;
    const key = name.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    names.push(name);
  };

  for (const item of Array.isArray(raw?.characters) ? raw.characters : []) add(item);
  for (const item of [
    ...(Array.isArray(raw?.assets) ? raw.assets : []),
    ...(Array.isArray(raw?.assetPlan?.subjects) ? raw.assetPlan.subjects : [])
  ]) {
    if (item && typeof item === 'object' && item.libraryId) continue;
    if (item && typeof item === 'object' && item.kind !== undefined && item.kind !== 'character') continue;
    add(item);
  }
  for (const shot of Array.isArray(raw?.shots) ? raw.shots : []) {
    for (const name of Array.isArray(shot?.characters) ? shot.characters : []) add(name);
    add(shot?.speaker);
    for (const line of [
      ...(Array.isArray(shot?.dialogue_lines) ? shot.dialogue_lines : []),
      ...(Array.isArray(shot?.dialogueLines) ? shot.dialogueLines : [])
    ]) {
      add(line?.speaker ?? line?.speakerName);
    }
  }
  return names;
}

/** Description/voice/imagePrompt the storyboard offered for each name. */
function profilesByName(raw) {
  const profiles = new Map();
  const remember = (item) => {
    const name = nameOf(item);
    if (!name || UUID.test(name)) return;
    const key = name.toLowerCase();
    if (profiles.has(key)) return;
    profiles.set(key, typeof item === 'object' ? item : {});
  };
  for (const item of Array.isArray(raw?.characters) ? raw.characters : []) remember(item);
  for (const item of Array.isArray(raw?.assets) ? raw.assets : []) {
    if (!item || typeof item !== 'object') continue;
    if (item.kind !== undefined && item.kind !== 'character') continue;
    remember(item);
  }
  return profiles;
}

const librarySize = (characters) => {
  if (Array.isArray(characters?.characters)) return characters.characters.length;
  if (typeof characters?.list === 'function') return characters.list().length;
  return 0;
};

/**
 * Reuse a same-name library character or create one, then return the ids and a
 * snapshot so `normalizeStoryboard` accepts those names. A single failing
 * create is a warning, never a hard stop for the whole storyboard.
 */
export async function ensureStoryboardCharacters({
  raw,
  characters,
  selectedIds = []
} = {}) {
  if (!characters) return { castIds: [], snapshot: [], warnings: [] };
  // Auto-creation fills the shared library, so the library's own capacity is
  // the limit here. The (smaller) per-project cast limit is applied later.
  const cap = Number(characters.maxCharacters) || 200;
  const profiles = profilesByName(raw);
  const warnings = [];
  const castIds = [];

  for (const name of collectCharacterNames(raw)) {
    let asset = characters.findByName(name, 'character');
    if (!asset) {
      if (librarySize(characters) >= cap) {
        warnings.push(`资产库已达 ${cap} 个上限，角色「${name}」未自动创建`);
        continue;
      }
      const profile = profiles.get(name.toLowerCase()) ?? {};
      try {
        asset = await characters.create({
          name,
          description: String(profile.description ?? profile.visual ?? '').trim(),
          voice: String(profile.voice ?? '').trim(),
          kind: 'character',
          sheetLayout: '2x3',
          imagePrompt: String(profile.imagePrompt ?? '').trim()
        });
      } catch (err) {
        warnings.push(`角色「${name}」自动创建失败：${err.message}`);
        continue;
      }
    }
    if (!castIds.includes(asset.id)) castIds.push(asset.id);
  }

  // Characters the user picked in the create dialog stay in the cast even if
  // this storyboard never names them.
  for (const id of Array.isArray(selectedIds) ? selectedIds : []) {
    const asset = characters.get?.(id);
    if (!asset || asset.kind !== 'character' || castIds.includes(id)) continue;
    castIds.push(id);
  }

  return { castIds, snapshot: characters.snapshot(castIds), warnings };
}
