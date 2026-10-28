// Reference-image allocation and prompt assembly for a single shot.
//
// The same `refs.images` array is used for both the ComfyUI LoadImage nodes and
// the `<Picture N>` numbering in the prompt, so the two can never drift apart.

const MAX_PROMPT_CHARS = 4000;

/** Build the upload filename ComfyUI will see for one character portrait. */
export function characterUploadName(projectId, characterId, image) {
  const project = String(projectId).replace(/-/g, '').slice(0, 8) || 'project';
  const character = String(characterId).replace(/-/g, '').slice(0, 8) || 'char';
  const imageId = String(image.id).replace(/-/g, '').slice(0, 8) || 'image';
  const ext = String(image.ext || '.png').toLowerCase().startsWith('.')
    ? String(image.ext).toLowerCase()
    : `.${String(image.ext || 'png').toLowerCase()}`;
  return `drama_${project}_${character}_${imageId}${ext}`;
}

/**
 * Assign each shot up to `perCharacter` portraits, round-robin so every
 * character gets one before anyone gets a second. Ranges stay contiguous per
 * character, which keeps `<Picture a> 至 <Picture b>` meaningful.
 */
export function resolveShotReferences(project, shot, options = {}) {
  const perCharacter = Math.max(1, Number(options.perCharacter) || 2);
  const maxImages = Math.max(1, Number(options.maxImages) || 9);
  const warnings = [];

  const characters = Array.isArray(project.characters) ? project.characters : [];
  const byId = new Map(characters.map((char) => [char.id, char]));

  let ids = Array.isArray(shot.characterIds) ? shot.characterIds.filter((id) => byId.has(id)) : [];
  ids = [...new Set(ids)];

  if (!ids.length && characters.length) {
    const fallback = characters.find((char) => (char.images ?? []).length > 0);
    if (fallback) {
      ids = [fallback.id];
      warnings.push(`镜头没有可用角色，已使用「${fallback.name}」的参考图`);
    }
  }

  const selected = ids.map((id) => byId.get(id));
  const counts = selected.map(() => 0);
  let total = 0;

  for (let pass = 0; pass < perCharacter; pass++) {
    for (const [index, char] of selected.entries()) {
      if (total >= maxImages) break;
      const images = char.images ?? [];
      if (pass >= images.length) continue;
      counts[index] += 1;
      total += 1;
    }
  }

  const images = [];
  const ranges = new Map();
  for (const [index, char] of selected.entries()) {
    const count = counts[index];
    if (!count) continue;
    const start = images.length + 1;
    for (const image of (char.images ?? []).slice(0, count)) {
      images.push({
        characterId: char.id,
        characterName: char.name,
        id: image.id,
        storedName: image.storedName,
        ext: image.ext
      });
    }
    ranges.set(char.id, { start, end: images.length });
  }

  const usedCharacters = [];
  for (const char of selected) {
    const range = ranges.get(char.id);
    if (!range) {
      warnings.push(`角色「${char.name}」还没有定妆图，已从本镜参考图中跳过`);
      continue;
    }
    usedCharacters.push({
      id: char.id,
      name: char.name,
      description: char.description ?? '',
      voice: char.voice ?? '',
      pictureStart: range.start,
      pictureEnd: range.end
    });
  }

  return {
    images,
    characters: usedCharacters,
    characterIds: usedCharacters.map((char) => char.id),
    warnings
  };
}

/** `S1`, `S2` ... in the order the characters appear in the image list. */
function subjectLabels(characters) {
  return new Map(characters.map((char, index) => [char.id, `S${index + 1}`]));
}

export function composeShotPrompt(project, shot, refs) {
  const labels = subjectLabels(refs.characters);
  const lines = [];

  if (refs.characters.length) {
    lines.push('subject_definitions:');
    for (const char of refs.characters) {
      const label = labels.get(char.id);
      const range = char.pictureStart === char.pictureEnd
        ? `<Picture ${char.pictureStart}>`
        : `<Picture ${char.pictureStart}> 至 <Picture ${char.pictureEnd}>`;
      const description = char.description ? `，${char.description}` : '';
      lines.push(`- ${label} = ${char.name}${description}；外形参考 ${range}`);
    }
  }

  if (project.synopsis) lines.push(`summary: ${project.synopsis}`);
  if (project.style) lines.push(`style: ${project.style}`);

  lines.push('detailed_description:');
  lines.push(`[Shot ${shot.index}]`);
  lines.push(shot.prompt);

  if (shot.dialogue) {
    const speaker = refs.characters[0] ? `(${labels.get(refs.characters[0].id)}) ` : '';
    lines.push(`${speaker}<d>（${shot.dialogue}）</d>`);
  }

  if (shot.sound) lines.push(`overall_soundscape: ${shot.sound}`);
  lines.push('non_diegetic_music: 按剧情情绪铺底，克制，结尾收住。');

  const prompt = lines.join('\n');
  return prompt.length > MAX_PROMPT_CHARS ? prompt.slice(0, MAX_PROMPT_CHARS) : prompt;
}
