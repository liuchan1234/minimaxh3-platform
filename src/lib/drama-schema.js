// Parsing and validation for the LLM storyboard.
//
// Everything here is pure so it can be unit-tested without a network or disk.
// The LLM is an untrusted source: names must map back to the user's character
// library, durations are clamped, and the total episode length is enforced.

const DEFAULT_OPTIONS = {
  maxShots: 10,
  maxProjectSeconds: 60,
  minShotSeconds: 2,
  maxShotSeconds: 15,
  maxPromptChars: 2000,
  maxDialogueChars: 1000,
  maxStoryChars: 12000
};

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
  const characters = Array.isArray(options.characters) ? options.characters : [];
  const warnings = [];

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw httpError(422, '分镜必须是 JSON 对象');
  }
  if (!Array.isArray(raw.shots) || raw.shots.length === 0) {
    throw httpError(422, '分镜里没有 shots 数组');
  }

  const byName = new Map(characters.map((char) => [String(char.name).trim().toLowerCase(), char]));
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

  const fallbackCharacter = characters[0] ?? null;
  const mapNames = (names) => {
    const ids = [];
    for (const name of Array.isArray(names) ? names : []) {
      const key = text(name, 80).toLowerCase();
      if (!key) continue;
      const char = byName.get(key);
      if (!char) {
        warnings.push(`模型提到的角色「${text(name, 40)}」不在角色库里，已忽略`);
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

    let characterIds = mapNames(item.characters ?? item.characterIds);
    if (!characterIds.length && fallbackCharacter) {
      characterIds = [fallbackCharacter.id];
      warnings.push(`第 ${index + 1} 个镜头没有指定角色，已使用「${fallbackCharacter.name}」`);
    }

    normalizedShots.push({
      prompt,
      duration: clampInt(item.duration, opts.minShotSeconds, opts.maxShotSeconds, 6),
      characterIds,
      dialogue: text(item.dialogue, opts.maxDialogueChars),
      sound: text(item.sound ?? item.soundscape, opts.maxDialogueChars)
    });
  }

  const shrunk = normalizeDurations(normalizedShots, opts.maxProjectSeconds, opts.minShotSeconds);
  warnings.push(...shrunk.warnings);

  const firstLine = String(options.story ?? '').split(/\r?\n/).find((line) => line.trim()) ?? '';
  const title = text(raw.title, 120) || text(firstLine, 60) || '未命名短剧';

  return {
    title,
    synopsis: text(raw.synopsis ?? raw.summary, 1000),
    style: text(raw.style, 1000),
    shots: shrunk.shots,
    warnings
  };
}

/** Convenience wrapper used by routes: parse then validate. */
export function parseStoryboard(content, options) {
  return normalizeStoryboard(extractJson(content), options);
}

/** Validate an edited shot list (PATCH). Returns a normalized copy or throws. */
export function normalizeShotEdit(shot, { characters, existing = null, index = 0 } = {}) {
  const ids = new Set(characters.map((char) => char.id));
  const characterIds = Array.isArray(shot.characterIds)
    ? [...new Set(shot.characterIds.filter((id) => ids.has(id)))]
    : existing?.characterIds ?? [];
  const prompt = text(shot.prompt ?? existing?.prompt, DEFAULT_OPTIONS.maxPromptChars);
  if (!prompt) throw httpError(400, `第 ${index + 1} 个镜头缺少画面描述`);
  return {
    prompt,
    duration: clampInt(shot.duration ?? existing?.duration, DEFAULT_OPTIONS.minShotSeconds, DEFAULT_OPTIONS.maxShotSeconds, 6),
    characterIds,
    dialogue: text(shot.dialogue ?? existing?.dialogue, DEFAULT_OPTIONS.maxDialogueChars),
    sound: text(shot.sound ?? existing?.sound, DEFAULT_OPTIONS.maxDialogueChars),
    seed: shot.seed === undefined || shot.seed === null || shot.seed === ''
      ? existing?.seed ?? Math.floor(Math.random() * 2 ** 48)
      : Math.floor(clampInt(shot.seed, 0, 2 ** 48, 0))
  };
}
