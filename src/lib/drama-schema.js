// Parsing and validation for the LLM storyboard.
//
// Everything here is pure so it can be unit-tested without a network or disk.
// The LLM is an untrusted source: names must map back to the user's character
// library, durations are clamped, and the total episode length is enforced.

import {
  DEFAULT_VARIANT_ID,
  cleanCharacterVariants,
  defaultPlanVariant,
  mergePlanVariants,
  mirrorPlanDefault,
  normalizePlanVariant,
  normalizePlanVariants,
  planVariantId,
  variantDisplayLabel
} from './character-variants.js';

/**
 * Pacing presets: the operator picks the storytelling rhythm, and the model
 * estimates the episode length from the story plus this preset. The ranges are
 * guidance for the prompt, not hard limits; `maxProjectSeconds` still caps the
 * episode.
 */
export const PACING_OPTIONS = [
  {
    key: '舒缓',
    label: '舒缓',
    description: '镜头更长、留白更多，适合情绪和氛围。',
    shotsHint: '6–10 镜',
    dialogueHint: '对白少而克制',
    minSeconds: 60,
    maxSeconds: 100
  },
  {
    key: '标准',
    label: '标准',
    description: '叙事与节奏平衡。',
    shotsHint: '4–8 镜',
    dialogueHint: '对白适中',
    minSeconds: 35,
    maxSeconds: 65
  },
  {
    key: '紧凑',
    label: '紧凑',
    description: '镜头更短、信息更密，适合强情节。',
    shotsHint: '3–6 镜',
    dialogueHint: '对白更密',
    minSeconds: 20,
    maxSeconds: 40
  }
];

export const DEFAULT_PACING = '标准';

const PACING_BY_KEY = new Map(PACING_OPTIONS.map((item) => [item.key, item]));
const PACING_ALIASES = new Map([
  ['舒缓', '舒缓'], ['relaxed', '舒缓'], ['slow', '舒缓'], ['loose', '舒缓'],
  ['标准', '标准'], ['standard', '标准'], ['normal', '标准'], ['default', '标准'],
  ['紧凑', '紧凑'], ['compact', '紧凑'], ['fast', '紧凑'], ['tight', '紧凑']
]);

export function normalizePacing(value) {
  const key = String(value ?? '').trim().toLowerCase();
  return PACING_ALIASES.get(key) ?? DEFAULT_PACING;
}

export function pacingOption(value) {
  return PACING_BY_KEY.get(normalizePacing(value)) ?? PACING_BY_KEY.get(DEFAULT_PACING);
}

/** Prompt guidance range, clamped to the configured episode cap. */
export function pacingRange(value, maxSeconds = 120) {
  const option = pacingOption(value);
  const cap = Number(maxSeconds) > 0 ? Number(maxSeconds) : 120;
  return {
    key: option.key,
    minSeconds: Math.min(option.minSeconds, cap),
    maxSeconds: Math.min(option.maxSeconds, cap)
  };
}

const DEFAULT_OPTIONS = {
  maxShots: 10,
  maxProjectSeconds: 120,
  targetSeconds: 0,
  pacing: DEFAULT_PACING,
  minShotSeconds: 2,
  // The H3 node generates at most ~12s; going longer either truncates or fails.
  maxShotSeconds: 12,
  maxPromptChars: 2000,
  maxDialogueChars: 1000,
  maxStoryChars: 12000,
  maxSubjects: 24
};

/** One H3 generation can carry a short exchange, not a whole scene of talk. */
export const MAX_DIALOGUE_LINES = 4;
export const MAX_DIALOGUE_LINE_CHARS = 60;

export const KINDS = ['character', 'scene', 'prop'];
export const SIX_VIEWS = [
  'head_front', 'head_three_quarter', 'head_back',
  'body_front', 'body_three_quarter', 'body_back'
];

// Controlled vocabularies for the shot sheet. Free text used to leak through,
// which silently disabled sheet cropping and frame continuity; every value is
// now folded to one of these (unknown input is kept as-is so nothing is lost).
export const FRAMINGS = ['大特写', '特写', '近景', '中近景', '中景', '全景', '远景'];
export const ANGLES = ['平视', '俯拍', '仰拍', '过肩', '侧面', '背面'];
export const MOVEMENTS = ['固定', '推近', '拉远', '左摇', '右摇', '上移', '下移', '跟拍', '手持', '环绕'];
export const TRANSITIONS = ['cut', 'continuous'];

/** English camera terms, appended in parentheses in the H3 prompt. */
export const MOVEMENT_LABELS = {
  固定: 'static camera',
  推近: 'dolly in',
  拉远: 'dolly out',
  左摇: 'pan left',
  右摇: 'pan right',
  上移: 'tilt up',
  下移: 'tilt down',
  跟拍: 'tracking shot',
  手持: 'handheld',
  环绕: 'orbit shot'
};

/**
 * Build a tolerant matcher: exact alias first, then the longest alias that the
 * text contains, so「中景（半身）」still resolves while「中近景」never collapses
 * into「近景」. Anything unrecognised is returned trimmed.
 */
function enumMatcher(aliasesByValue) {
  const flat = [];
  for (const [value, aliases] of Object.entries(aliasesByValue)) {
    for (const alias of aliases) flat.push([alias.toLowerCase(), value]);
  }
  flat.sort((a, b) => b[0].length - a[0].length);
  return (raw) => {
    const text = String(raw ?? '').trim();
    if (!text) return '';
    const lower = text.toLowerCase();
    for (const [alias, value] of flat) {
      if (lower === alias) return value;
    }
    for (const [alias, value] of flat) {
      // Short Latin aliases (cu, ls, ws) only match exactly; Chinese words are
      // dense enough that two characters are already unambiguous.
      const usable = alias.length >= 3 || /[一-鿿]/.test(alias);
      if (usable && lower.includes(alias)) return value;
    }
    return text;
  };
}

const normalizeFraming = enumMatcher({
  大特写: ['大特写', '极特写', 'extreme close-up', 'extreme close up', 'ecu'],
  特写: ['特写', 'close-up', 'close up', 'cu'],
  近景: ['近景', 'close shot'],
  中近景: ['中近景', '中近', 'medium close-up', 'medium close up', 'mcu'],
  中景: ['中景', '半身', '腰上景', '腰景', 'medium shot', 'ms'],
  全景: ['全景', '全身', 'full shot', 'wide shot', 'ws'],
  远景: ['远景', '大远景', 'long shot', 'extreme wide', 'ews', 'ls']
});

const normalizeAngle = enumMatcher({
  平视: ['平视', '正面平视', 'eye level', 'eye-level'],
  俯拍: ['俯拍', '俯视', '高角度', 'high angle', 'high-angle'],
  仰拍: ['仰拍', '仰视', '低角度', 'low angle', 'low-angle'],
  过肩: ['过肩', '过肩镜头', 'over the shoulder', 'over-the-shoulder', 'ots'],
  侧面: ['侧面', '侧拍', '侧向', 'side view', 'side angle', 'profile shot'],
  背面: ['背面', '背拍', '背后', '后方', 'back view', 'from behind', 'rear view']
});

const normalizeMovement = enumMatcher({
  固定: ['固定', '固定机位', '静止', 'static', 'fixed', 'locked off'],
  推近: ['推近', '推镜', '前推', 'dolly in', 'push in', 'zoom in'],
  拉远: ['拉远', '拉镜', '后拉', 'dolly out', 'pull out', 'pull back', 'zoom out'],
  左摇: ['左摇', '向左摇', '向左', 'pan left'],
  右摇: ['右摇', '向右摇', '向右', 'pan right'],
  上移: ['上移', '上摇', 'tilt up', 'crane up'],
  下移: ['下移', '下摇', 'tilt down', 'crane down'],
  跟拍: ['跟拍', '跟随', '跟镜', 'tracking shot', 'tracking'],
  手持: ['手持', 'handheld', 'hand-held'],
  环绕: ['环绕', '旋转', 'orbit shot', 'arc shot', 'orbit']
});

const normalizeTransition = enumMatcher({
  continuous: ['continuous', 'continue', '同一镜头', '连续', '连拍', '不断', '无缝'],
  cut: ['cut', '硬切', '切换', '剪辑', '新镜头']
});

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

/**
 * Canonical dialogue accessor. New projects store `shot.dialogueLines`; every
 * reader goes through here so one old `dialogue` string still behaves exactly
 * like one line (and an empty array means "this shot is silent").
 */
export function shotDialogueLines(shot) {
  if (Array.isArray(shot?.dialogueLines)) {
    return shot.dialogueLines
      .filter((line) => line && typeof line === 'object' && text(line.text, MAX_DIALOGUE_LINE_CHARS))
      .slice(0, MAX_DIALOGUE_LINES)
      .map((line) => ({
        speakerId: line.speakerId ?? null,
        speakerName: text(line.speakerName, 40),
        text: text(line.text, MAX_DIALOGUE_LINE_CHARS),
        delivery: text(line.delivery, 200)
      }));
  }
  const dialogue = text(shot?.dialogue, DEFAULT_OPTIONS.maxDialogueChars);
  if (!dialogue) return [];
  return [{ speakerId: shot?.speakerId ?? null, speakerName: '', text: dialogue, delivery: '' }];
}

/** Rough Mandarin speaking time: ~4.5 characters per second plus a breath. */
export function estimateSpeechSeconds(value) {
  const clean = String(value ?? '').replace(/\s+/g, '');
  if (!clean) return 0;
  return Math.ceil(clean.length / 4.5) + 0.3;
}

/** Total speech time for one shot, including the gaps between lines. */
export function dialogueSpeechSeconds(lines) {
  const usable = (Array.isArray(lines) ? lines : []).filter((line) => text(line?.text, MAX_DIALOGUE_LINE_CHARS));
  if (!usable.length) return 0;
  const spoken = usable.reduce((sum, line) => sum + estimateSpeechSeconds(line.text), 0);
  return Math.round((spoken + 0.2 * (usable.length - 1)) * 10) / 10;
}

const deriveDialogueFields = (lines) => ({
  dialogue: lines.map((line) => line.text).join('\n').slice(0, DEFAULT_OPTIONS.maxDialogueChars),
  speakerId: lines[0]?.speakerId ?? null
});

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

function normalizeDurations(shots, maxSeconds, minSeconds, maxShotSeconds = 12) {
  const warnings = [];
  // Speech has a floor: a 2s shot with 20 characters cannot be spoken, so the
  // storyboard is extended (up to the H3 cap) before any global compression.
  for (const [index, shot] of shots.entries()) {
    const need = dialogueSpeechSeconds(shot.dialogueLines);
    if (!need) continue;
    if (need > maxShotSeconds) {
      warnings.push(`第 ${index + 1} 镜台词约需 ${need} 秒，超过单镜 ${maxShotSeconds} 秒上限，可能说不完；建议拆镜`);
    }
    const target = Math.min(maxShotSeconds, Math.max(minSeconds, Math.ceil(need)));
    if (target > shot.duration) {
      warnings.push(`第 ${index + 1} 镜台词约需 ${need} 秒，已从 ${shot.duration} 秒延长到 ${target} 秒`);
      shot.duration = target;
    }
  }

  const floors = shots.map((shot) => {
    const need = dialogueSpeechSeconds(shot.dialogueLines);
    return Math.max(minSeconds, Math.min(maxShotSeconds, Math.ceil(need)));
  });
  let total = shots.reduce((sum, shot) => sum + shot.duration, 0);
  if (total <= maxSeconds) return { shots, warnings };

  // Not even the minimum length fits: drop trailing shots.
  const maxShotsByTime = Math.max(1, Math.floor(maxSeconds / minSeconds));
  if (shots.length > maxShotsByTime) {
    warnings.push(`镜头太多，已保留前 ${maxShotsByTime} 个以满足总时长上限`);
    shots = shots.slice(0, maxShotsByTime);
    total = shots.reduce((sum, shot) => sum + shot.duration, 0);
  }

  const shrinkable = shots.reduce(
    (sum, shot, index) => sum + Math.max(0, shot.duration - (floors[index] ?? minSeconds)),
    0
  );
  const excess = total - maxSeconds;
  if (excess > 0 && shrinkable > 0) {
    const factor = Math.max(0, (shrinkable - excess) / shrinkable);
    let remaining = excess;
    for (const [index, shot] of shots.entries()) {
      const floor = floors[index] ?? minSeconds;
      const room = Math.max(0, shot.duration - floor);
      if (!room) continue;
      const cut = Math.min(room, Math.round(room * (1 - factor)));
      shot.duration -= cut;
      remaining -= cut;
    }
    // Rounding can leave a second or two over; trim the longest shots.
    for (const shot of [...shots].sort((a, b) => b.duration - a.duration)) {
      if (remaining <= 0) break;
      const floor = floors[shots.indexOf(shot)] ?? minSeconds;
      const cut = Math.min(remaining, shot.duration - floor);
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
  // Library snapshot variants carry their generated id; LLM variants only have
  // a label. The plan links to the former and treats the latter as new looks.
  const variantInputOf = (raw = {}) => normalizePlanVariant({
    ...raw,
    libraryVariantId: raw.libraryVariantId
      ?? (raw.id && raw.id !== DEFAULT_VARIANT_ID ? String(raw.id) : null),
    sheet: raw.sheet ?? true,
    sheetLayout: raw.sheetLayout ?? '2x3'
  });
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
      if (!existing.approvedImageId && input.approvedImageId) existing.approvedImageId = input.approvedImageId;
      if (input.requiredViews?.length && !existing.requiredViews.length) {
        existing.requiredViews = uniqueViews(input.requiredViews);
      }
      if (kind === 'character' && Array.isArray(input.variants) && input.variants.length) {
        // The library record is authoritative for shared labels; the LLM may
        // add looks it invented, which stay plan-only until they are rendered.
        existing.variants = mergePlanVariants(
          normalizePlanVariants(existing),
          input.variants.map(variantInputOf)
        );
        mirrorPlanDefault(existing);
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
      // The one 定妆图 the user approved for this subject; null until chosen.
      approvedImageId: input.approvedImageId ?? null,
      sheet: sheetLayout === '2x3',
      sheetLayout,
      sheetViews,
      requiredViews: input.requiredViews?.length ? uniqueViews(input.requiredViews) : [...sheetViews],
      usedInShots: []
    };
    if (kind === 'character') {
      // Every look shares the identity's layout unless the source said
      // otherwise; the default look mirrors the top-level fields.
      subject.variants = [defaultPlanVariant(subject)];
      for (const raw of Array.isArray(input.variants) ? input.variants : []) {
        const variant = variantInputOf(raw);
        if (variant.id === DEFAULT_VARIANT_ID) continue;
        if (subject.variants.some((item) => item.id === variant.id)) continue;
        if (!variant.sheetViews.length) variant.sheetViews = [...sheetViews];
        if (!variant.requiredViews.length) variant.requiredViews = [...sheetViews];
        if (!variant.sheet) variant.sheet = sheetLayout === '2x3';
        subject.variants.push(variant);
      }
      mirrorPlanDefault(subject);
    }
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
      sheetViews: asset.sheetViews,
      variants: Array.isArray(asset.variants) ? asset.variants : []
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
      requiredViews: item.views ?? item.requiredViews,
      variants: Array.isArray(item.variants) ? item.variants : []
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

    // Which look of each on-screen character this shot uses. The key is the
    // character name (the JSON contract), but an identity subject key is also
    // accepted so hand-edited clients keep working.
    const characterVariants = {};
    const characterKeys = subjectKeys.filter((key) => subjectByKey.get(key)?.kind === 'character');
    const rawVariants = item.variants && typeof item.variants === 'object' && !Array.isArray(item.variants)
      ? item.variants
      : {};
    for (const [rawName, rawLabel] of Object.entries(rawVariants)) {
      const variantId = planVariantId(rawLabel);
      if (variantId === DEFAULT_VARIANT_ID) continue;
      const named = text(rawName, 80);
      if (!named) continue;
      const namePart = named.toLowerCase().startsWith('character:')
        ? named.slice('character:'.length)
        : named;
      const subject = subjectByName(namePart, 'character') ?? subjectByName(named, 'character');
      if (!subject || subject.kind !== 'character') {
        warnings.push(`第 ${index + 1} 镜为「${named}」指定了造型，但这个角色不在本镜里，已忽略`);
        continue;
      }
      if (!characterKeys.includes(subject.key)) {
        warnings.push(`第 ${index + 1} 镜为不在本镜的角色「${subject.name}」指定了造型，已忽略`);
        continue;
      }
      let variant = (subject.variants ?? []).find((entry) => entry.id === variantId);
      if (!variant) {
        variant = normalizePlanVariant({
          label: rawLabel,
          sheet: subject.sheet,
          sheetLayout: subject.sheetLayout,
          sheetViews: subject.sheetViews,
          requiredViews: subject.requiredViews
        });
        subject.variants = [...normalizePlanVariants(subject), variant];
        mirrorPlanDefault(subject);
        warnings.push(
          `第 ${index + 1} 镜引用了新造型「${variantDisplayLabel(rawLabel)}」`
          + `（角色「${subject.name}」），资产清单里已补一条，请补描述并生图`
        );
      }
      characterVariants[subject.key] = variant.id;
    }

    // Dialogue lines are the canonical form. Old payloads still carry one
    // `speaker` + `dialogue`; they collapse into a single line so downstream
    // code (refs, composer, runner) only ever sees one shape.
    const rawLines = Array.isArray(item.dialogue_lines)
      ? item.dialogue_lines
      : (Array.isArray(item.dialogueLines) ? item.dialogueLines : null);
    const dialogueLines = [];
    let dialogueChars = 0;
    if (rawLines) {
      for (const rawLine of rawLines) {
        if (!rawLine || typeof rawLine !== 'object') continue;
        if (dialogueLines.length >= MAX_DIALOGUE_LINES) {
          warnings.push(`第 ${index + 1} 镜台词超过 ${MAX_DIALOGUE_LINES} 句，已截断`);
          break;
        }
        const lineText = text(rawLine.text ?? rawLine.dialogue, MAX_DIALOGUE_LINE_CHARS);
        if (!lineText) continue;
        if (dialogueChars + lineText.length > opts.maxDialogueChars) {
          warnings.push(`第 ${index + 1} 镜台词总长超过 ${opts.maxDialogueChars} 字，已截断`);
          break;
        }
        const name = text(rawLine.speaker ?? rawLine.speakerName, 40);
        const hit = name ? charsByName.get(name.toLowerCase()) ?? null : null;
        if (name && !hit) {
          warnings.push(`第 ${index + 1} 镜的说话人「${name}」不在资产库里，已丢弃这句台词`);
          continue;
        }
        if (hit && !characterIds.includes(hit.id)) {
          characterIds = [...characterIds, hit.id];
          pushSubject(subjectByName(hit.name, 'character'));
        }
        dialogueLines.push({
          speakerId: hit?.id ?? characterIds[0] ?? null,
          speakerName: hit?.name ?? name,
          text: lineText,
          delivery: text(rawLine.delivery, 200)
        });
        dialogueChars += lineText.length;
      }
    } else {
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
      const legacyDialogue = text(item.dialogue, opts.maxDialogueChars);
      if (legacyDialogue) {
        dialogueLines.push({
          speakerId,
          speakerName,
          text: legacyDialogue,
          delivery: ''
        });
      }
    }

    const derived = deriveDialogueFields(dialogueLines);
    normalizedShots.push({
      prompt,
      duration: clampInt(item.duration, opts.minShotSeconds, opts.maxShotSeconds, 6),
      characterIds,
      subjectKeys,
      characterVariants,
      speakerId: derived.speakerId ?? characterIds[0] ?? null,
      framing: text(normalizeFraming(item.framing ?? item.shotSize), 40),
      angle: text(normalizeAngle(item.angle ?? item.camera), 40),
      movement: text(normalizeMovement(item.movement ?? item.cameraMove ?? item.camera_move), 40),
      transition: text(normalizeTransition(item.transition ?? item.transitionType), 40),
      mood: text(item.mood ?? item.emotion, 40),
      dialogueLines,
      dialogue: derived.dialogue,
      sound: text(item.sound ?? item.soundscape, opts.maxDialogueChars)
    });
  }

  const pacing = normalizePacing(opts.pacing);
  const cap = opts.targetSeconds > 0
    ? Math.min(opts.targetSeconds, opts.maxProjectSeconds)
    : opts.maxProjectSeconds;

  // The model decides the episode length from the story and pacing; the
  // platform only enforces the configured cap. Missing estimates fall back to
  // the shot durations the model actually wrote.
  const rawEstimated = clampInt(
    raw.estimatedSeconds ?? raw.estimated_seconds,
    0,
    Number.MAX_SAFE_INTEGER,
    0
  );
  if (rawEstimated > cap) {
    warnings.push(
      `内容偏长：按「${pacing}」节奏 AI 估算约 ${rawEstimated} 秒，超过单集上限 ${cap} 秒，`
      + '已按上限压缩；建议拆成多集。'
    );
  }
  const shotSum = normalizedShots.reduce((sum, shot) => sum + shot.duration, 0);
  const estimatedSeconds = Math.min(rawEstimated > 0 ? rawEstimated : shotSum, cap);
  // Never drop below the minimum feasible length just because the estimate is
  // unusually small; normalizeDurations needs room for at least 2s per shot.
  const floorSeconds = Math.min(cap, normalizedShots.length * opts.minShotSeconds);
  const maxSeconds = Math.max(floorSeconds, estimatedSeconds);
  const shrunk = normalizeDurations(normalizedShots, maxSeconds, opts.minShotSeconds, opts.maxShotSeconds);
  warnings.push(...shrunk.warnings);

  // Editorial continuity: a scene change cannot be one continuous take, and
  // two hard cuts with an identical setup read as an accidental jump.
  const sceneKeyOf = (shot) => (shot.subjectKeys ?? []).find((key) => key.startsWith('scene:'));
  shrunk.shots.forEach((shot, index) => {
    if (!index) return;
    const previous = shrunk.shots[index - 1];
    if (shot.transition === 'continuous') {
      const previousScene = sceneKeyOf(previous);
      const scene = sceneKeyOf(shot);
      if (previousScene && scene && previousScene !== scene) {
        shot.transition = 'cut';
        warnings.push(`第 ${index + 1} 镜换了场景，已把「连续」改为「切」`);
      }
    } else if (shot.transition === 'cut' && shot.framing && shot.angle
      && shot.framing === previous.framing && shot.angle === previous.angle) {
      warnings.push(`第 ${index + 1} 镜与上一镜景别、机位相同，剪辑点可能显得生硬`);
    }
  });

  shrunk.shots.forEach((shot, index) => {
    for (const key of shot.subjectKeys ?? []) {
      const subject = subjectByKey.get(key);
      if (!subject) continue;
      if (subject.kind === 'character' && Array.isArray(subject.variants) && subject.variants.length) {
        const chosen = planVariantId(shot.characterVariants?.[key] ?? DEFAULT_VARIANT_ID);
        const variant = subject.variants.find((entry) => entry.id === chosen) ?? subject.variants[0];
        if (!variant.usedInShots.includes(index + 1)) variant.usedInShots.push(index + 1);
        continue;
      }
      if (!subject.usedInShots.includes(index + 1)) subject.usedInShots.push(index + 1);
    }
  });
  // The identity-level usage is the union of every look.
  for (const subject of subjects) {
    if (subject.kind === 'character') mirrorPlanDefault(subject);
  }

  const firstLine = String(options.story ?? '').split(/\r?\n/).find((line) => line.trim()) ?? '';
  const title = text(raw.title, 120) || text(firstLine, 60) || '未命名短剧';

  return {
    title,
    synopsis: text(raw.synopsis ?? raw.summary, 1000),
    style: text(raw.style, 1000),
    pacing,
    estimatedSeconds,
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
export function normalizeShotEdit(shot, {
  characters,
  subjects = [],
  existing = null,
  index = 0,
  maxShotSeconds = DEFAULT_OPTIONS.maxShotSeconds
} = {}) {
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
  const planByKey = new Map();
  for (const subject of Array.isArray(subjects) ? subjects : []) {
    if (!subject || typeof subject !== 'object') continue;
    const key = subject.name
      ? subjectKey(kindOf(subject.kind), subject.name)
      : String(subject.key ?? '').trim().toLowerCase();
    if (!key) continue;
    knownKeys.add(key);
    planByKey.set(key, subject);
  }
  const subjectKeys = Array.isArray(shot.subjectKeys)
    ? [...new Set(shot.subjectKeys.map((key) => String(key).trim().toLowerCase()))]
      .filter((key) => knownKeys.has(key))
    : existing?.subjectKeys ?? [];

  // Keep a look only when this shot still lists that character and the plan
  // still knows that look. Unknown values are dropped, not errors: an old
  // client editing a shot must not fail because it never saw variants.
  const planVariantIds = (key, variantId) => (
    (planByKey.get(key)?.variants ?? []).some((variant) => variant.id === variantId)
  );
  const wantedVariants = cleanCharacterVariants(
    shot.characterVariants !== undefined ? shot.characterVariants : existing?.characterVariants
  );
  const characterVariants = {};
  for (const [key, variantId] of Object.entries(wantedVariants)) {
    const subject = planByKey.get(key);
    if (!subject || kindOf(subject.kind) !== 'character') continue;
    if (!subjectKeys.includes(key)) continue;
    if (!planVariantIds(key, variantId)) continue;
    characterVariants[key] = variantId;
  }

  // Dialogue editing accepts the canonical line array. A legacy client that
  // only posts `dialogue` is folded into one line; an explicit empty array
  // means the user deleted every line.
  const fallbackSpeaker = (shot.speakerId ?? existing?.speakerId ?? null);
  const defaultSpeaker = fallbackSpeaker && characterIds.includes(fallbackSpeaker)
    ? fallbackSpeaker
    : (characterIds[0] ?? null);
  const byName = new Map(characters.map((char) => [String(char.name).trim().toLowerCase(), char]));
  const dialogueLines = [];
  let dialogueChars = 0;
  const pushLine = (raw) => {
    if (dialogueLines.length >= MAX_DIALOGUE_LINES) return;
    const lineText = text(raw.text, MAX_DIALOGUE_LINE_CHARS);
    if (!lineText || dialogueChars + lineText.length > DEFAULT_OPTIONS.maxDialogueChars) return;
    let speaker = null;
    if (raw.speakerId) {
      if (!ids.has(raw.speakerId)) return; // unknown speaker: drop, never guess
      speaker = raw.speakerId;
    } else if (raw.speakerName) {
      speaker = byName.get(String(raw.speakerName).trim().toLowerCase())?.id ?? null;
      if (!speaker) return;
    } else {
      speaker = defaultSpeaker;
    }
    if (!speaker) return;
    if (!characterIds.includes(speaker)) characterIds.push(speaker);
    dialogueLines.push({
      speakerId: speaker,
      speakerName: characters.find((char) => char.id === speaker)?.name ?? '',
      text: lineText,
      delivery: text(raw.delivery, 200)
    });
    dialogueChars += lineText.length;
  };

  if (Array.isArray(shot.dialogueLines)) {
    for (const raw of shot.dialogueLines) {
      if (raw && typeof raw === 'object') pushLine(raw);
    }
  } else if (shot.dialogue !== undefined) {
    pushLine({ speakerId: defaultSpeaker, text: shot.dialogue });
  } else {
    for (const line of shotDialogueLines(existing ?? {})) pushLine(line);
  }

  const derived = deriveDialogueFields(dialogueLines);
  // Keep an explicit speaker even when the client sends no dialogue text
  // (old editors saved speakerId and dialogue as separate fields).
  const speakerId = derived.speakerId
    ?? (fallbackSpeaker && characterIds.includes(fallbackSpeaker) ? fallbackSpeaker : null)
    ?? characterIds[0] ?? null;
  const promptFinal = text(shot.promptFinal ?? existing?.promptFinal, 8000);

  return {
    prompt,
    duration: clampInt(shot.duration ?? existing?.duration, DEFAULT_OPTIONS.minShotSeconds, maxShotSeconds, 6),
    characterIds,
    subjectKeys,
    characterVariants,
    speakerId,
    framing: text(normalizeFraming(shot.framing ?? existing?.framing), 40),
    angle: text(normalizeAngle(shot.angle ?? existing?.angle), 40),
    movement: text(normalizeMovement(shot.movement ?? existing?.movement), 40),
    transition: text(normalizeTransition(shot.transition ?? existing?.transition), 40),
    mood: text(shot.mood ?? existing?.mood, 40),
    dialogueLines,
    dialogue: derived.dialogue,
    sound: text(shot.sound ?? existing?.sound, DEFAULT_OPTIONS.maxDialogueChars),
    promptFinal,
    seed: shot.seed === undefined || shot.seed === null || shot.seed === ''
      ? existing?.seed ?? Math.floor(Math.random() * 2 ** 48)
      : Math.floor(clampInt(shot.seed, 0, 2 ** 48, 0))
  };
}
