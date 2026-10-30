// Reference-image allocation and final per-shot prompt assembly.
//
// The same `refs.images` array drives both the ComfyUI LoadImage nodes and the
// `<Picture N>` numbering in the prompt, so the two can never drift apart.
// Subjects are characters, scenes and props; a character is normally one
// six-view sheet image (not six files).

import { MOVEMENT_LABELS } from './drama-schema.js';
import { LIMITS } from './workflow.js';

const MAX_PROMPT_CHARS = 6000;

const KIND_LABEL = { character: '角色', scene: '场景', prop: '道具' };

/** Build the upload filename ComfyUI will see for one library image. */
export function characterUploadName(projectId, subjectId, image) {
  const project = String(projectId).replace(/-/g, '').slice(0, 8) || 'project';
  const subject = String(subjectId).replace(/-/g, '').slice(0, 8) || 'subject';
  const imageId = String(image.id).replace(/-/g, '').slice(0, 8) || 'image';
  const ext = String(image.ext || '.png').toLowerCase().startsWith('.')
    ? String(image.ext).toLowerCase()
    : `.${String(image.ext || 'png').toLowerCase()}`;
  return `drama_${project}_${subject}_${imageId}${ext}`;
}

/** Upload filename for one character voice clip (never images/audio collide). */
export function characterAudioUploadName(projectId, audio) {
  const project = String(projectId).replace(/-/g, '').slice(0, 8) || 'project';
  const character = String(audio.characterId ?? '').replace(/-/g, '').slice(0, 8) || 'voice';
  const audioId = String(audio.id ?? '').replace(/-/g, '').slice(0, 8) || 'audio';
  const ext = String(audio.ext || '.mp3').toLowerCase().startsWith('.')
    ? String(audio.ext).toLowerCase()
    : `.${String(audio.ext || 'mp3').toLowerCase()}`;
  return `drama_${project}_${character}_a${audioId}${ext}`;
}

/** Cell order of the platform's 2-column x 3-row character sheet. */
export const SHEET_VIEW_ORDER = [
  'head_front',
  'head_three_quarter',
  'head_back',
  'body_front',
  'body_three_quarter',
  'body_back'
];

/** Canonical framing -> the sheet cell a front-facing shot needs. */
const FRAMING_VIEW = {
  大特写: 'head_front',
  特写: 'head_front',
  近景: 'head_three_quarter',
  中近景: 'head_three_quarter',
  中景: 'body_three_quarter',
  全景: 'body_front',
  远景: 'body_front'
};

/** Same framing, but the camera is behind the character. */
const FRAMING_VIEW_BACK = {
  大特写: 'head_back',
  特写: 'head_back',
  近景: 'head_back',
  中近景: 'head_back',
  中景: 'body_back',
  全景: 'body_back',
  远景: 'body_back'
};

/**
 * Which sheet cell a shot needs. Canonical framings (the storyboard normaliser
 * folds free text into these) are looked up directly, including the back views
 * when the camera is behind the character. Unrecognised legacy text falls back
 * to the old keyword match, and still means "pass the whole sheet" if nothing
 * matches at all.
 */
export function sheetViewForShot(shot) {
  const framing = String(shot?.framing ?? '').trim();
  const angle = String(shot?.angle ?? '').trim();
  if (FRAMING_VIEW[framing]) {
    return /背面|背拍|back|rear|behind/i.test(angle) ? FRAMING_VIEW_BACK[framing] : FRAMING_VIEW[framing];
  }

  const text = `${framing} ${angle}`.toLowerCase();
  const fromBack = /背面|背拍|back|rear|behind/.test(text);
  if (/中近|medium close|mcu/.test(text)) return fromBack ? 'head_back' : 'head_three_quarter';
  if (/大特写|特写|close[- ]?up|\bcu\b/.test(text)) return fromBack ? 'head_back' : 'head_front';
  if (/近景/.test(text)) return fromBack ? 'head_back' : 'head_three_quarter';
  if (/中景|半身|medium|waist/.test(text)) return fromBack ? 'body_back' : 'body_three_quarter';
  if (/全景|远景|全身|wide|full|long shot/.test(text)) return fromBack ? 'body_back' : 'body_front';
  return null;
}

const normalizeKind = (value) => (['character', 'scene', 'prop'].includes(value) ? value : 'character');
const keyOf = (kind, name) => `${normalizeKind(kind)}:${String(name ?? '').trim().toLowerCase()}`;

function libraryIndex(project) {
  const byId = new Map();
  const byName = new Map();
  for (const asset of Array.isArray(project.characters) ? project.characters : []) {
    byId.set(asset.id, asset);
    byName.set(keyOf(asset.kind, asset.name), asset);
  }
  return { byId, byName };
}

/** Resolve the plan subjects a shot actually needs, in picture order. */
export function shotSubjects(project, shot) {
  const { byId, byName } = libraryIndex(project);
  const plan = new Map(
    (project.assetPlan?.subjects ?? []).map((subject) => [subject.key, subject])
  );

  const keys = [];
  if (Array.isArray(shot.subjectKeys) && shot.subjectKeys.length) {
    keys.push(...shot.subjectKeys);
  } else if (Array.isArray(shot.characterIds) && shot.characterIds.length) {
    for (const id of shot.characterIds) {
      const asset = byId.get(id);
      if (asset) keys.push(keyOf(asset.kind, asset.name));
    }
  }

  const seen = new Set();
  const subjects = [];
  for (const key of [...new Set(keys)]) {
    if (seen.has(key)) continue;
    seen.add(key);
    const planned = plan.get(key);
    const asset = planned?.libraryId
      ? byId.get(planned.libraryId)
      : byName.get(key);
    const kind = normalizeKind(planned?.kind ?? asset?.kind);
    const name = planned?.name ?? asset?.name;
    if (!name) continue;
    subjects.push({
      key,
      kind,
      name,
      libraryId: asset?.id ?? planned?.libraryId ?? null,
      description: planned?.description || asset?.description || '',
      voice: asset?.voice || '',
      sheet: Boolean(planned?.sheet ?? asset?.sheetLayout === '2x3'),
      sheetLayout: planned?.sheetLayout ?? asset?.sheetLayout ?? '',
      sheetViews: planned?.sheetViews ?? asset?.sheetViews ?? [],
      requiredViews: planned?.requiredViews ?? [],
      images: Array.isArray(asset?.images) ? asset.images : [],
      audios: kind === 'character' && Array.isArray(asset?.audios) ? asset.audios : []
    });
  }
  return subjects;
}

/**
 * Assign each subject at least one image before anyone gets a second. Ranges
 * stay contiguous per subject so `<Picture a> 至 <Picture b>` stays meaningful.
 */
export function resolveShotReferences(project, shot, options = {}) {
  const perSubject = Math.max(1, Number(options.perCharacter ?? options.perSubject) || 2);
  const maxImages = Math.max(1, Number(options.maxImages) || 9);
  const maxAudios = Math.max(0, Number(options.maxAudios ?? LIMITS.audios) || 0);
  // Cropping sends one clean cell instead of the whole sheet; off unless asked.
  const cropSheet = Boolean(options.cropSheet);
  const warnings = [];
  const wantedView = cropSheet ? sheetViewForShot(shot) : null;

  let subjects = shotSubjects(project, shot);
  if (!subjects.length) {
    const fallback = (Array.isArray(project.characters) ? project.characters : [])
      .find((asset) => normalizeKind(asset.kind) === 'character' && (asset.images ?? []).length > 0);
    if (fallback) {
      subjects = [{
        key: keyOf('character', fallback.name),
        kind: 'character',
        name: fallback.name,
        libraryId: fallback.id,
        description: fallback.description ?? '',
        voice: fallback.voice ?? '',
        sheet: fallback.sheetLayout === '2x3',
        sheetLayout: fallback.sheetLayout ?? '',
        sheetViews: fallback.sheetViews ?? [],
        requiredViews: fallback.sheetViews ?? [],
        images: fallback.images ?? [],
        audios: Array.isArray(fallback.audios) ? fallback.audios : []
      }];
      warnings.push(`镜头没有可用资产，已使用「${fallback.name}」的参考图`);
    }
  }

  const images = [];
  const used = [];
  for (const subject of subjects) {
    if (!subject.images.length) {
      warnings.push(`${KIND_LABEL[subject.kind]}「${subject.name}」还没有图片，已从本镜参考图中跳过`);
      continue;
    }
    used.push(subject);
  }

  // First pass: one image per subject; later passes top up characters/scenes.
  const counts = used.map(() => 0);
  let total = 0;
  for (let pass = 0; pass < perSubject; pass++) {
    for (const [index, subject] of used.entries()) {
      if (total >= maxImages) break;
      if (pass >= subject.images.length) continue;
      if (pass > 0 && subject.kind === 'prop') continue; // one prop image is enough
      counts[index] += 1;
      total += 1;
    }
  }

  const resultSubjects = [];
  let cursor = 0;
  for (const [index, subject] of used.entries()) {
    const count = counts[index];
    if (!count) continue;
    const start = cursor + 1;
    // A sheet is one picture, so "one picture for this subject" means we can
    // cut the needed cell out of it instead of handing over all six views.
    const views = subject.sheetViews?.length ? subject.sheetViews : SHEET_VIEW_ORDER;
    const cell = subject.sheet && count === 1 && wantedView ? views.indexOf(wantedView) : -1;
    const cropView = cell >= 0 ? wantedView : null;
    for (const image of subject.images.slice(0, count)) {
      images[cursor] = {
        characterId: subject.libraryId,
        subjectKey: subject.key,
        subjectName: subject.name,
        kind: subject.kind,
        id: image.id,
        storedName: image.storedName,
        ext: image.ext,
        view: image.view ?? '',
        cropView,
        cropCell: cropView ? cell : null
      };
      cursor += 1;
    }
    resultSubjects.push({
      id: subject.libraryId,
      key: subject.key,
      name: subject.name,
      kind: subject.kind,
      description: subject.description,
      voice: subject.voice,
      sheet: subject.sheet,
      sheetLayout: subject.sheetLayout,
      sheetViews: subject.sheetViews,
      requiredViews: subject.requiredViews,
      cropView,
      cropCell: cropView ? cell : null,
      pictureStart: start,
      pictureEnd: cursor,
      audioNumbers: [],
      audioIds: []
    });
  }

  // Voice references: only the shot's speaker may contribute, and never
  // another character's clip. The prompt ties each <Audio N> to that subject.
  const audios = [];
  if (String(shot.dialogue ?? '').trim() && maxAudios > 0) {
    const present = resultSubjects.filter((subject) => subject.kind === 'character');
    const speaker = shot.speakerId
      ? present.find((subject) => subject.id && subject.id === shot.speakerId) ?? null
      : present[0] ?? null;
    if (!speaker) {
      if (shot.speakerId) warnings.push('说话人不在本镜参考资产里，未附加角色参考音频');
    } else {
      const clips = (subjects.find((subject) => subject.key === speaker.key)?.audios ?? [])
        .slice(0, maxAudios);
      for (const clip of clips) {
        const audioNumber = audios.length + 1;
        audios.push({
          audioNumber,
          characterId: speaker.id,
          subjectKey: speaker.key,
          subjectName: speaker.name,
          id: clip.id,
          storedName: clip.storedName,
          ext: clip.ext
        });
        speaker.audioNumbers.push(audioNumber);
        speaker.audioIds.push(clip.id);
      }
    }
  }

  return {
    images,
    audios,
    subjects: resultSubjects,
    characters: resultSubjects, // legacy alias
    characterIds: resultSubjects.map((subject) => subject.id).filter(Boolean),
    warnings
  };
}

/** Scene subject keys a shot uses; two shots sharing one of them are同场景. */
export function sceneKeys(project, shot) {
  return new Set(
    shotSubjects(project, shot)
      .filter((subject) => subject.kind === 'scene')
      .map((subject) => subject.key)
  );
}

/** `S1`, `S2` ... in the order the subjects appear in the image list. */
function subjectLabels(subjects) {
  return new Map(subjects.map((subject, index) => [subject.key, `S${index + 1}`]));
}

function pictureRange(subject) {
  return subject.pictureStart === subject.pictureEnd
    ? `<Picture ${subject.pictureStart}>`
    : `<Picture ${subject.pictureStart}> 至 <Picture ${subject.pictureEnd}>`;
}

const VIEW_LABEL = {
  head_front: 'head front',
  head_three_quarter: 'head three-quarter',
  head_back: 'head back',
  body_front: 'body front',
  body_three_quarter: 'body three-quarter',
  body_back: 'body back',
  wide_establishing: 'wide establishing',
  reverse_wide: 'reverse wide',
  medium: 'medium',
  detail: 'detail'
};

function viewList(views) {
  return (Array.isArray(views) ? views : [])
    .map((view) => VIEW_LABEL[view] ?? view)
    .filter(Boolean)
    .join(' / ');
}

function subjectSentence(subject, label) {
  const range = pictureRange(subject);
  const description = subject.description ? ` ${subject.description}` : '';

  if (subject.kind === 'scene') {
    const views = viewList(subject.requiredViews?.length ? subject.requiredViews : subject.sheetViews);
    const viewNote = views ? ` The shot needs this view: ${views}.` : '';
    return `<Subject ${label.slice(1)}> is the scene ${subject.name} from ${range}, a location reference. Keep the architecture, furniture, set dressing, wall colors and lighting direction identical.${viewNote}${description}`;
  }
  if (subject.kind === 'prop') {
    return `<Subject ${label.slice(1)}> is the prop ${subject.name} from ${range}, a clean prop reference. Keep its shape, color, material, wear and markings identical.${description}`;
  }
  if (subject.sheet && subject.cropView && subject.pictureStart === subject.pictureEnd) {
    const view = VIEW_LABEL[subject.cropView] ?? subject.cropView;
    return `<Subject ${label.slice(1)}> is ${subject.name} from ${range}, one ${view} view cropped from a 2x3 six-view character sheet. This is the only character reference for this shot; keep the same face, hairstyle, body shape and costume as the sheet.${description}`;
  }
  if (subject.sheet && subject.pictureStart === subject.pictureEnd) {
    const views = viewList(subject.sheetViews) || 'head front / head three-quarter / head back / body front / body three-quarter / body back';
    return `<Subject ${label.slice(1)}> is ${subject.name} from ${range}, one 2x3 six-view character sheet (${views}). Use only the view that matches this shot's framing and camera angle; keep the same face, hairstyle, body shape and costume as the sheet.${description}`;
  }
  return `<Subject ${label.slice(1)}> is ${subject.name} from ${range}, a character reference. Keep face, hairstyle, body shape and costume identical.${description}`;
}

function retentionSentence(subject, label) {
  if (subject.kind === 'scene') {
    return `<Subject ${label.slice(1)}> (appears in [Shot 1]): fully_preserved - layout, furniture, set dressing and lighting direction stay identical.`;
  }
  if (subject.kind === 'prop') {
    return `<Subject ${label.slice(1)}> (appears in [Shot 1]): fully_preserved - shape, color, material and markings stay identical.`;
  }
  return `<Subject ${label.slice(1)}> (appears in [Shot 1]): fully_preserved - face, hairstyle, body shape and costume stay identical to the reference sheet.`;
}

/**
 * Compose the final H3 prompt for one shot in the user's six-section format:
 * subject_definitions / summary / retention_analysis / detailed_description /
 * overall_soundscape / non_diegetic_music.
 *
 * `continuity` adds the ref_video_0 note; `anchorPicture` names the extra
 * picture that carries the previous shot's last frame and pins this shot's
 * opening frame to it. The two are never used together.
 */
export function composeShotPrompt(project, shot, refs, { continuity = false, anchorPicture = 0 } = {}) {
  const subjects = refs.subjects ?? refs.characters ?? [];
  const labels = subjectLabels(subjects);
  const audios = Array.isArray(refs.audios) ? refs.audios : [];
  const anchor = Number(anchorPicture) > 0 ? Number(anchorPicture) : null;
  const movement = String(shot.movement ?? '').trim();
  const mood = String(shot.mood ?? '').trim();

  const audioTarget = (audio) => {
    const label = labels.get(audio.subjectKey);
    return label ? `<Subject ${label.slice(1)}> (${label})` : null;
  };

  const build = (description) => {
    const lines = [];

    if (subjects.length || anchor) {
      lines.push('subject_definitions:');
      for (const subject of subjects) {
        lines.push(subjectSentence(subject, labels.get(subject.key)));
      }
      for (const audio of audios) {
        const target = audioTarget(audio);
        if (target) {
          lines.push(`<Audio ${audio.audioNumber}> is the voice-timbre reference for ${target}.`);
        }
      }
      if (anchor) {
        lines.push(`<Picture ${anchor}> is the last frame of the previous shot in the same scene. It fixes this shot's opening frame: framing, camera angle, character positions, lighting direction and set dressing must all match it at frame one.`);
      }
      lines.push('');
    }

    const framing = shot.framing ? `，${shot.framing}` : '';
    const angle = shot.angle ? `，${shot.angle}` : '';
    const movementNote = movement ? `，${movement}` : '';
    const style = project.style ? `；风格：${project.style}` : '';
    const synopsis = String(project.synopsis || project.title || '单镜头')
      .trim()
      .replace(/[。．.!！?？]+$/u, '');
    lines.push('summary:');
    lines.push(`${audios.length ? '[reference generation + audio reference]' : '[reference generation]'} ${synopsis}。本镜 ${shot.duration ?? 6} 秒${framing}${angle}${movementNote}${style}。`);
    if (audios.length) {
      const owners = audios
        .map((audio) => {
          const target = audioTarget(audio);
          return target ? `${target} follows <Audio ${audio.audioNumber}>` : '';
        })
        .filter(Boolean)
        .join('; ');
      lines.push(`All spoken lines follow their own subject's voice-timbre reference: ${owners}. Emotion, speed and tone follow the performance direction, but the speaker's voice never changes.`);
    }
    lines.push('');

    if (subjects.length || anchor) {
      lines.push('retention_analysis:');
      for (const subject of subjects) {
        lines.push(retentionSentence(subject, labels.get(subject.key)));
      }
      for (const audio of audios) {
        const target = audioTarget(audio);
        if (target) {
          lines.push(`<Audio ${audio.audioNumber}>: reference - retain ${target}'s vocal identity and timbre; adapt emotion, speed and tone through delivery without changing the speaker's voice; source dialogue and background sounds are not copied.`);
        }
      }
      if (anchor) {
        lines.push(`<Picture ${anchor}> (appears in [Shot 1]): opening_frame_only - match it exactly on the first frame, then let the action move on; never loop, freeze or copy its composition for the whole clip.`);
      }
      lines.push('');
    }

    lines.push('detailed_description:');
    lines.push('[Shot 1]');
    const direction = [];
    if (movement) {
      const label = MOVEMENT_LABELS[movement];
      direction.push(`镜头运动：${movement}${label ? `（${label}）` : ''}`);
    }
    if (mood) direction.push(`表演情绪：${mood}`);
    if (direction.length) lines.push(`${direction.join('；')}。`);
    lines.push(description);
    if (anchor) {
      lines.push(`本镜第一个画面必须与 <Picture ${anchor}>（上一镜末帧）对齐：机位、人物位置、光线方向和空间陈设一致，动作从这里自然展开；不要在整段里重复这一帧的构图。`);
    }
    if (continuity) {
      lines.push('本镜紧跟上一镜，参考视频 ref_video_0 是上一镜的成片：保持人物外观、服装、光线方向和空间陈设一致，动作从上一镜结尾的姿态自然延续；不要复刻参考视频里的构图和运镜。');
    }
    if (shot.dialogue) {
      const speaker = subjects.find((subject) => subject.id && subject.id === shot.speakerId)
        ?? subjects.find((subject) => subject.kind === 'character')
        ?? null;
      const label = speaker ? labels.get(speaker.key) : '';
      const voice = speaker
        ? audios.find((audio) => audio.subjectKey === speaker.key)
        : null;
      const using = voice ? `, using the vocal identity and timbre of <Audio ${voice.audioNumber}>,` : '';
      const prefix = label ? `<Subject ${label.slice(1)}> (${label})${using} says: ` : '';
      lines.push(`${prefix}<d>[Chinese] ${shot.dialogue}</d>`);
    }
    lines.push('');

    lines.push('overall_soundscape:');
    lines.push(shot.sound || '现场同期声，贴合画面动作与空间混响。');
    if (audios.length) {
      lines.push('Generate physical sounds independently of the voice-reference recordings; do not copy their dialogue or background audio.');
    }
    lines.push('');
    lines.push('non_diegetic_music:');
    lines.push('N/A');

    return lines.join('\n');
  };

  let prompt = build(shot.prompt);
  if (prompt.length <= MAX_PROMPT_CHARS) return prompt;

  // Cutting the tail would drop overall_soundscape / non_diegetic_music and
  // leave a malformed six-section prompt, so shorten the shot description
  // instead and rebuild the whole thing.
  const overflow = prompt.length - MAX_PROMPT_CHARS;
  const body = String(shot.prompt ?? '');
  const keep = Math.max(0, body.length - overflow - 8);
  if (keep > 0) prompt = build(`${body.slice(0, keep).trimEnd()}…`);
  return prompt.length > MAX_PROMPT_CHARS ? prompt.slice(0, MAX_PROMPT_CHARS) : prompt;
}

/** Compose and return both the prompt and the picture-to-subject mapping. */
export function buildShotPrompt(project, shot, options = {}) {
  const refs = resolveShotReferences(project, shot, options);
  return {
    promptFinal: composeShotPrompt(project, shot, refs),
    refs,
    assets: refs.subjects.map((subject) => ({
      key: subject.key,
      name: subject.name,
      kind: subject.kind,
      pictureStart: subject.pictureStart,
      pictureEnd: subject.pictureEnd,
      audioNumbers: [...(subject.audioNumbers ?? [])],
      audioIds: [...(subject.audioIds ?? [])]
    }))
  };
}
