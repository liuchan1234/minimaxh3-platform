// Parsing and validation for the LLM storyboard.
//
// Everything here is pure so it can be unit-tested without a network or disk.
// The LLM is an untrusted source: names must map back to the user's character
// library, durations are clamped, and the total episode length is enforced.

const DEFAULT_OPTIONS = {
  maxShots: 10,
  maxProjectSeconds: 60,
  targetSeconds: 0,
  minShotSeconds: 2,
  maxShotSeconds: 15,
  maxPromptChars: 2000,
  maxDialogueChars: 1000,
  maxStoryChars: 12000,
  maxSubjects: 24
};

export const KINDS = ['character', 'scene', 'prop'];
export const SIX_VIEWS = [
  'head_front', 'head_three_quarter', 'head_back',
  'body_front', 'body_three_quarter', 'body_back'
];
const kindOf = (value) => (KINDS.includes(value) ? value : 'character');
const subjectKey = (kind, name) => `${kind}:${String(name ?? '').trim().toLowerCase()}`;

export function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

const clampInt = (value, lo, hi, fallback) => {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(hi, Math.max(lo, Math.round(parsed)));
};

const text = (value, max) => String(value ?? '').trim().slice(0, max);

/** Pull a JSON object out of an LLM reply, tolerating fences and prose. */
export function extractJson(content) {
  if (typeof content !== 'string' || !content.trim()) {
    throw httpError(422, '模型没有返回分镜内容');
  }
  let raw = content.trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) raw = fenced[1].trim();

  const candidates = [raw];
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start !== -1 && end > start) candidates.push(raw.slice(start, end + 1));

  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch {
      /* try the next candidate */
    }
  }
  throw httpError(422, '模型返回的分镜不是合法 JSON');
}

function normalizeDurations(shots, maxSeconds, minSeconds) {
  const warnings = [];
  let total = shots.reduce((sum, shot) => sum + shot.duration, 0);
  if (total <= maxSeconds) return { shots, warnings };

  // Not even the minimum length fits: drop trailing shots.
  const maxShotsByTime = Math.max(1, Math.floor(maxSeconds / minSeconds));
  if (shots.length > maxShotsByTime) {
    warnings.push(`镜头太多，已保留前 ${maxShotsByTime} 个以满足总时长上限`);
    shots = shots.slice(0, maxShotsByTime);
    total = shots.reduce((sum, shot) => sum + shot.duration, 0);
  }

  const shrinkable = shots.reduce((sum, shot) => sum + Math.max(0, shot.duration - minSeconds), 0);
  const excess = total - maxSeconds;
  if (excess > 0 && shrinkable > 0) {
    const factor = Math.max(0, (shrinkable - excess) / shrinkable);
    let remaining = excess;
    for (const shot of shots) {
      const room = Math.max(0, shot.duration - minSeconds);
      if (!room) continue;
      const cut = Math.min(room, Math.round(room * (1 - factor)));
      shot.duration -= cut;
      remaining -= cut;
    }
    // Rounding can leave a second or two over; trim the longest shots.
    for (const shot of [...shots].sort((a, b) => b.duration - a.duration)) {
      if (remaining <= 0) break;
      const cut = Math.min(remaining, shot.duration - minSeconds);
      shot.duration -= cut;
      remaining -= cut;
    }
    warnings.push(`总时长超过 ${maxSeconds} 秒，已自动压缩各镜时长`);
  }
  return { shots, warnings };
}

/**
 * @param {object} raw              parsed LLM JSON
 * @param {object} options
 * @param {Array}  options.characters  selected library characters [{id,name,description,voice}]
 * @param {string} [options.story]     original text, used for the title fallback
 * @returns {{title:string, synopsis:string, style:string, shots:Array, warnings:string[]}}
 */
export function normalizeStoryboard(raw, options = {}) {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const libraryAssets = Array.isArray(options.characters) ? options.characters : [];
  const warnings = [];

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw httpError(422, '分镜必须是 JSON 对象');
  }
  if (!Array.isArray(raw.shots) || raw.shots.length === 0) {
    throw httpError(422, '分镜里没有 shots 数组');
  }

  const libByName = new Map();
  for (const asset of libraryAssets) {
    libByName.set(subjectKey(kindOf(asset.kind), asset.name), asset);
  }
  const findLibrary = (kind, name) => libByName.get(subjectKey(kind, name)) ?? null;

  const visuals = new Map();
  for (const item of Array.isArray(raw.characters) ? raw.characters : []) {
    if (!item || typeof item !== 'object') continue;
    const key = text(item.name, 80).toLowerCase();
    if (!key) continue;
    visuals.set(key, {
      visual: text(item.visual, 600),
      voice: text(item.voice, 200)
    });
  }

  const characters = libraryAssets.filter((asset) => kindOf(asset.kind) === 'character');
  const charsByName = new Map(characters.map((char) => [String(char.name).trim().toLowerCase(), char]));
  const fallbackCharacter = characters[0] ?? null;

  // ------------------------------------------------------------- asset plan
  const subjects = [];
  const subjectByKey = new Map();
  const addSubject = (input = {}) => {
    const kind = kindOf(input.kind);
    const name = text(input.name, 40);
    if (!name) return null;
    const key = subjectKey(kind, name);
    const existing = subjectByKey.get(key);
    if (existing) {
      if (!existing.description && input.description) existing.description = text(input.description, 600);
      if (!existing.imagePrompt && input.imagePrompt) existing.imagePrompt = text(input.imagePrompt, 1000);
      if (!existing.libraryId && input.libraryId) existing.libraryId = input.libraryId;
      if (input.requiredViews?.length && !existing.requiredViews.length) {
        existing.requiredViews = uniqueViews(input.requiredViews);
      }
      return existing;
    }
    if (subjects.length >= opts.maxSubjects) return null;

    const sheetLayout = kind === 'character'
      ? (input.sheetLayout === '' ? '' : '2x3')
      : (input.sheetLayout ?? '');
    const sheetViews = Array.isArray(input.sheetViews) && input.sheetViews.length
      ? uniqueViews(input.sheetViews)
      : (sheetLayout === '2x3' ? [...SIX_VIEWS] : []);
    const visual = visuals.get(name.toLowerCase());
    const subject = {
      key,
      kind,
      name,
      description: text(input.description ?? visual?.visual, 600),
      imagePrompt: text(input.imagePrompt, 1000),
      libraryId: input.libraryId ?? null,
      sheet: sheetLayout === '2x3',
      sheetLayout,
      sheetViews,
      requiredViews: input.requiredViews?.length ? uniqueViews(input.requiredViews) : [...sheetViews],
      usedInShots: []
    };
    subjects.push(subject);
    subjectByKey.set(key, subject);
    return subject;
  };

  for (const asset of libraryAssets) {
    addSubject({
      kind: asset.kind,
      name: asset.name,
      description: asset.description,
      imagePrompt: asset.imagePrompt,
      libraryId: asset.id,
      sheetLayout: asset.sheetLayout,
      sheetViews: asset.sheetViews
    });
  }

  const rawAssets = Array.isArray(raw.assets)
    ? raw.assets
    : (Array.isArray(raw.assetPlan?.subjects) ? raw.assetPlan.subjects : []);
  for (const item of rawAssets) {
    if (!item || typeof item !== 'object') continue;
    const kind = kindOf(item.kind);
    const name = text(item.name, 40);
    if (!name) continue;
    const lib = findLibrary(kind, name);
    if (kind === 'character' && !lib) {
      warnings.push(`模型列出的角色「${name}」不在资产库里，已忽略`);
      continue;
    }
    addSubject({
      kind,
      name,
      description: item.description ?? (kind === 'character' ? visuals.get(name.toLowerCase())?.visual : ''),
      imagePrompt: item.imagePrompt ?? item.prompt,
      libraryId: lib?.id,
      sheetLayout: item.sheetLayout ?? lib?.sheetLayout,
      sheetViews: item.sheetViews ?? lib?.sheetViews,
      requiredViews: item.views ?? item.requiredViews
    });
  }

  const subjectByName = (name, preferredKind = null) => {
    const clean = text(name, 40).toLowerCase();
    if (!clean) return null;
    if (preferredKind) {
      const hit = subjectByKey.get(subjectKey(preferredKind, name));
      if (hit) return hit;
    }
    return subjects.find((subject) => subject.name.toLowerCase() === clean) ?? null;
  };

  const ensureSubject = (name, kind, item = {}) => {
    const found = subjectByName(name, kind);
    if (found) return found;
    return addSubject({
      kind,
      name,
      description: item.description,
      imagePrompt: item.imagePrompt,
      requiredViews: kind === 'scene' ? ['wide_establishing', 'reverse_wide', 'medium', 'detail'] : []
    });
  };

  const mapNames = (names, shotIndex) => {
    const ids = [];
    for (const name of Array.isArray(names) ? names : []) {
      const key = text(name, 80).toLowerCase();
      if (!key) continue;
      const char = charsByName.get(key);
      if (!char) {
        warnings.push(`第 ${shotIndex + 1} 镜提到的角色「${text(name, 40)}」不在资产库里，已忽略`);
        continue;
      }
      if (!ids.includes(char.id)) ids.push(char.id);
    }
    return ids;
  };

  let shots = Array.isArray(raw.shots) ? raw.shots : [];
  if (shots.length > opts.maxShots) {
    warnings.push(`镜头超过 ${opts.maxShots} 个，已截断`);
    shots = shots.slice(0, opts.maxShots);
  }

  const normalizedShots = [];
  for (const [index, item] of shots.entries()) {
    if (!item || typeof item !== 'object') {
      throw httpError(422, `第 ${index + 1} 个镜头格式不正确`);
    }
    const prompt = text(item.prompt ?? item.description ?? item.text, opts.maxPromptChars);
    if (!prompt) throw httpError(422, `第 ${index + 1} 个镜头缺少画面描述`);

    const subjectKeys = [];
    const pushSubject = (subject) => {
      if (subject && !subjectKeys.includes(subject.key)) subjectKeys.push(subject.key);
    };

    let characterIds = mapNames(item.characters ?? item.characterIds, index);
    if (!characterIds.length && fallbackCharacter) {
      characterIds = [fallbackCharacter.id];
      warnings.push(`第 ${index + 1} 个镜头没有指定角色，已使用「${fallbackCharacter.name}」`);
    }
    for (const id of characterIds) {
      const char = libraryAssets.find((asset) => asset.id === id);
      if (char) pushSubject(subjectByName(char.name, 'character'));
    }

    const sceneName = text(item.scene ?? item.location ?? item.setting, 40);
    if (sceneName) pushSubject(ensureSubject(sceneName, 'scene', item.sceneAsset ?? {}));

    const propNames = Array.isArray(item.props)
      ? item.props
      : (item.prop ? [item.prop] : []);
    for (const prop of propNames) {
      const name = typeof prop === 'object' ? prop?.name : prop;
      if (text(name, 40)) pushSubject(ensureSubject(name, 'prop', typeof prop === 'object' ? prop : {}));
    }

    for (const required of Array.isArray(item.requiredAssets) ? item.requiredAssets : []) {
      const name = typeof required === 'object' ? required?.name : required;
      const kind = typeof required === 'object' && KINDS.includes(required?.kind) ? required.kind : null;
      const clean = text(name, 40);
      if (!clean) continue;
      const found = subjectByName(clean, kind);
      if (found) pushSubject(found);
      else warnings.push(`第 ${index + 1} 镜需要的资产「${clean}」没有在资产清单里`);
    }

    const speakerName = text(item.speaker, 40);
    let speakerId = null;
    if (speakerName) {
      const hit = libraryAssets.find((asset) => (
        kindOf(asset.kind) === 'character'
        && String(asset.name).trim().toLowerCase() === speakerName.toLowerCase()
      ));
      if (hit && (characterIds.includes(hit.id) || !characterIds.length)) {
        speakerId = hit.id;
        if (!characterIds.includes(hit.id)) characterIds = [hit.id, ...characterIds];
      } else {
        warnings.push(`第 ${index + 1} 镜的说话人「${speakerName}」不在本镜角色里，已改用第一个角色`);
      }
    }
    if (!speakerId) speakerId = characterIds[0] ?? null;

    normalizedShots.push({
      prompt,
      duration: clampInt(item.duration, opts.minShotSeconds, opts.maxShotSeconds, 6),
      characterIds,
      subjectKeys,
      speakerId,
      framing: text(item.framing ?? item.shotSize, 40),
      angle: text(item.angle ?? item.camera, 40),
      dialogue: text(item.dialogue, opts.maxDialogueChars),
      sound: text(item.sound ?? item.soundscape, opts.maxDialogueChars)
    });
  }

  const maxSeconds = opts.targetSeconds > 0
    ? Math.min(opts.targetSeconds, opts.maxProjectSeconds)
    : opts.maxProjectSeconds;
  const shrunk = normalizeDurations(normalizedShots, maxSeconds, opts.minShotSeconds);
  warnings.push(...shrunk.warnings);

  shrunk.shots.forEach((shot, index) => {
    for (const key of shot.subjectKeys ?? []) {
      const subject = subjectByKey.get(key);
      if (subject && !subject.usedInShots.includes(index + 1)) {
        subject.usedInShots.push(index + 1);
      }
    }
  });

  const firstLine = String(options.story ?? '').split(/\r?\n/).find((line) => line.trim()) ?? '';
  const title = text(raw.title, 120) || text(firstLine, 60) || '未命名短剧';

  return {
    title,
    synopsis: text(raw.synopsis ?? raw.summary, 1000),
    style: text(raw.style, 1000),
    assetPlan: { subjects },
    shots: shrunk.shots,
    warnings
  };
}

function uniqueViews(views) {
  return [...new Set((Array.isArray(views) ? views : [])
    .map((view) => String(view ?? '').trim().slice(0, 40))
    .filter(Boolean))].slice(0, 12);
}

/** Convenience wrapper used by routes: parse then validate. */
export function parseStoryboard(content, options) {
  return normalizeStoryboard(extractJson(content), options);
}

/** Validate an edited shot list (PATCH). Returns a normalized copy or throws. */
export function normalizeShotEdit(shot, { characters, subjects = [], existing = null, index = 0 } = {}) {
  const ids = new Set(characters.map((char) => char.id));
  const characterIds = Array.isArray(shot.characterIds)
    ? [...new Set(shot.characterIds.filter((id) => ids.has(id)))]
    : existing?.characterIds ?? [];
  const prompt = text(shot.prompt ?? existing?.prompt, DEFAULT_OPTIONS.maxPromptChars);
  if (!prompt) throw httpError(400, `第 ${index + 1} 个镜头缺少画面描述`);

  // Known subjects are the library assets *plus* the plan entries the analysis
  // invented. Scenes and props usually have no library record yet when the
  // storyboard is first edited, and dropping their keys here meant the shot
  // silently lost every reference that had not been uploaded as an image.
  const knownKeys = new Set(
    characters.map((char) => subjectKey(kindOf(char.kind), char.name))
  );
  for (const subject of Array.isArray(subjects) ? subjects : []) {
    if (!subject || typeof subject !== 'object') continue;
    const key = subject.name
      ? subjectKey(kindOf(subject.kind), subject.name)
      : String(subject.key ?? '').trim().toLowerCase();
    if (key) knownKeys.add(key);
  }
  const subjectKeys = Array.isArray(shot.subjectKeys)
    ? [...new Set(shot.subjectKeys.map((key) => String(key).trim().toLowerCase()))]
      .filter((key) => knownKeys.has(key))
    : existing?.subjectKeys ?? [];

  const rawSpeaker = shot.speakerId ?? existing?.speakerId ?? null;
  const speakerId = rawSpeaker && characterIds.includes(rawSpeaker) ? rawSpeaker : (characterIds[0] ?? null);

  const promptFinal = text(shot.promptFinal ?? existing?.promptFinal, 8000);

  return {
    prompt,
    duration: clampInt(shot.duration ?? existing?.duration, DEFAULT_OPTIONS.minShotSeconds, DEFAULT_OPTIONS.maxShotSeconds, 6),
    characterIds,
    subjectKeys,
    speakerId,
    framing: text(shot.framing ?? existing?.framing, 40),
    angle: text(shot.angle ?? existing?.angle, 40),
    dialogue: text(shot.dialogue ?? existing?.dialogue, DEFAULT_OPTIONS.maxDialogueChars),
    sound: text(shot.sound ?? existing?.sound, DEFAULT_OPTIONS.maxDialogueChars),
    promptFinal,
    seed: shot.seed === undefined || shot.seed === null || shot.seed === ''
      ? existing?.seed ?? Math.floor(Math.random() * 2 ** 48)
      : Math.floor(clampInt(shot.seed, 0, 2 ** 48, 0))
  };
}
