// Reference-image allocation and final per-shot prompt assembly.
//
// The same `refs.images` array drives both the ComfyUI LoadImage nodes and the
// `<Picture N>` numbering in the prompt, so the two can never drift apart.
// Subjects are characters, scenes and props; a character is normally one
// six-view sheet image (not six files).

import {
  DEFAULT_VARIANT_ID,
  canonicalAssetKey,
  findLibraryVariant,
  imagesForVariant,
  normalizePlanVariants,
  planVariantId,
  qualifySubjectKey,
  shotVariantId
} from './character-variants.js';
import { MOVEMENT_LABELS, estimateSpeechSeconds, shotDialogueLines } from './drama-schema.js';
import { normalizeDirectionForPrompt } from './prompt-director.js';
import { LIMITS, normalizeParams } from './workflow.js';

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

/**
 * The look this shot uses for one identity. A plan subject carries its looks;
 * one without a plan entry falls back to the library record's default look, so
 * legacy projects (and shots that only name character ids) keep working.
 */
function lookForShot(key, planned, asset, shot) {
  const source = planned ?? {
    kind: 'character',
    name: asset?.name,
    description: asset?.description,
    imagePrompt: asset?.imagePrompt,
    sheetLayout: asset?.sheetLayout,
    sheetViews: asset?.sheetViews,
    variants: Array.isArray(asset?.variants) && asset.variants.length ? asset.variants : undefined
  };
  const variants = normalizePlanVariants(source);
  const wanted = planned ? shotVariantId(shot, key) : DEFAULT_VARIANT_ID;
  const variant = variants.find((item) => item.id === wanted) ?? variants[0];
  return { variant, variantCount: variants.length };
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

    const { variant, variantCount } = kind === 'character'
      ? lookForShot(key, planned, asset, shot)
      : { variant: null, variantCount: 0 };
    // The identity key stays the plan/shot key; only a non-default look adds
    // `::label`, so every existing prompt record keeps comparing equal.
    const subjectKey = qualifySubjectKey(key, variant?.id ?? DEFAULT_VARIANT_ID);
    const libraryLooks = Array.isArray(asset?.variants) && asset.variants.length > 0;
    const libVariant = kind === 'character' && libraryLooks
      ? findLibraryVariant(asset, {
        variantId: variant?.libraryVariantId,
        label: variant?.label ?? ''
      })
      : null;

    const approvedImageId = kind === 'character'
      ? (variant?.approvedImageId ?? null)
      : (planned?.approvedImageId ?? null);
    let images = Array.isArray(asset?.images) ? asset.images : [];
    if (kind === 'character' && asset) {
      if (libraryLooks) {
        // Only this shot's look may be handed to H3; another era's costume
        // would bleed into the frame otherwise.
        images = libVariant ? imagesForVariant(images, libVariant.id) : [];
      } else if (variant?.label) {
        // The plan asks for a look the library record does not have yet.
        images = [];
      }
    }
    // Once a project requires approval, a character contributes exactly the
    // one still the user picked. No approved image means no reference at all,
    // never a silent fallback to whatever was uploaded last. Approval lives on
    // plan subjects, so a character with no plan entry keeps the old behaviour.
    const approvalRequired = Boolean(project.assetApprovalRequired && kind === 'character' && planned);
    if (approvalRequired) {
      images = approvedImageId ? images.filter((image) => image.id === approvedImageId) : [];
    }
    // Scenes and props need no approval, but the card lets the user pick a
    // main image when there are several. Upload order used to decide silently,
    // so a better second take never reached the shot; float the pick to the
    // front and the pass loop below uses it first.
    if (kind !== 'character' && approvedImageId) {
      const chosen = images.findIndex((image) => image.id === approvedImageId);
      if (chosen > 0) {
        images = [images[chosen], ...images.slice(0, chosen), ...images.slice(chosen + 1)];
      }
    }
    subjects.push({
      key: subjectKey,
      identityKey: key,
      kind,
      name,
      variantId: variant?.id ?? DEFAULT_VARIANT_ID,
      variantLabel: variant?.label ?? '',
      variantCount,
      libraryId: asset?.id ?? planned?.libraryId ?? null,
      description: kind === 'character'
        // A named look must never borrow the default look's costume text: that
        // would describe the wrong clothes and make two looks read the same.
        ? (variant?.description
          || libVariant?.description
          || (variant && variant.id !== DEFAULT_VARIANT_ID ? '' : asset?.description)
          || '')
        : (planned?.description || asset?.description || ''),
      imagePrompt: kind === 'character'
        ? (variant?.imagePrompt || libVariant?.imagePrompt || '')
        : '',
      voice: asset?.voice || '',
      approvedImageId,
      approvalRequired,
      sheet: kind === 'character'
        ? Boolean(planned ? variant?.sheet : asset?.sheetLayout === '2x3')
        : Boolean(planned?.sheet ?? asset?.sheetLayout === '2x3'),
      sheetLayout: kind === 'character'
        ? (variant?.sheetLayout || asset?.sheetLayout || '')
        : (planned?.sheetLayout ?? asset?.sheetLayout ?? ''),
      sheetViews: kind === 'character'
        ? (variant?.sheetViews?.length ? variant.sheetViews : (asset?.sheetViews ?? []))
        : (planned?.sheetViews ?? asset?.sheetViews ?? []),
      requiredViews: kind === 'character'
        ? (variant?.requiredViews ?? [])
        : (planned?.requiredViews ?? []),
      images,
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
      const key = keyOf('character', fallback.name);
      const planned = (project.assetPlan?.subjects ?? []).find((subject) => subject.key === key);
      const approvedImageId = planned?.approvedImageId ?? null;
      const approvalRequired = Boolean(project.assetApprovalRequired && planned);
      let fallbackImages = fallback.images ?? [];
      const looks = Array.isArray(fallback.variants) && fallback.variants.length;
      if (looks) {
        const def = findLibraryVariant(fallback, { label: '' });
        fallbackImages = def ? imagesForVariant(fallbackImages, def.id) : [];
      }
      const images = approvalRequired
        ? fallbackImages.filter((image) => image.id === approvedImageId)
        : fallbackImages;
      subjects = [{
        key,
        identityKey: key,
        variantId: DEFAULT_VARIANT_ID,
        variantLabel: '',
        variantCount: looks ? fallback.variants.length : 1,
        kind: 'character',
        name: fallback.name,
        libraryId: fallback.id,
        description: fallback.description ?? '',
        voice: fallback.voice ?? '',
        approvedImageId,
        approvalRequired,
        sheet: fallback.sheetLayout === '2x3',
        sheetLayout: fallback.sheetLayout ?? '',
        sheetViews: fallback.sheetViews ?? [],
        requiredViews: fallback.sheetViews ?? [],
        images,
        audios: Array.isArray(fallback.audios) ? fallback.audios : []
      }];
      warnings.push(`镜头没有可用资产，已使用「${fallback.name}」的参考图`);
    }
  }

  const images = [];
  const used = [];
  for (const subject of subjects) {
    if (!subject.images.length) {
      const look = subject.variantLabel ? `（造型：${subject.variantLabel}）` : '';
      warnings.push(`${KIND_LABEL[subject.kind]}「${subject.name}」${look}还没有图片，已从本镜参考图中跳过`);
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
    const imageIds = [];
    for (const image of subject.images.slice(0, count)) {
      imageIds.push(image.id);
      images[cursor] = {
        characterId: subject.libraryId,
        subjectKey: subject.key,
        identityKey: subject.identityKey,
        subjectName: subject.name,
        variantId: subject.variantId,
        variantLabel: subject.variantLabel ?? '',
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
      identityKey: subject.identityKey ?? subject.key,
      name: subject.name,
      variantId: subject.variantId ?? DEFAULT_VARIANT_ID,
      variantLabel: subject.variantLabel ?? '',
      variantCount: subject.variantCount ?? 1,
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
      imageIds,
      audioNumbers: [],
      audioIds: []
    });
  }

  // Voice references: every line keeps its own speaker's clip, and a speaker
  // with no clip stays unvoiced rather than borrowing someone else's voice.
  // One clip per character, numbered in order of the speaker's first line.
  const lines = shotDialogueLines(shot);
  const audios = [];
  const labels = subjectLabels(resultSubjects);
  const presentCharacters = resultSubjects.filter((subject) => subject.kind === 'character');
  const characterById = new Map(
    presentCharacters.filter((subject) => subject.id).map((subject) => [subject.id, subject])
  );
  const characterByName = new Map(
    presentCharacters.map((subject) => [String(subject.name).trim().toLowerCase(), subject])
  );
  const subjectByKey = new Map((subjects ?? []).map((subject) => [subject.key, subject]));

  const voiceNumber = (speaker) => {
    if (!speaker) return null;
    if (speaker.audioNumbers.length) return speaker.audioNumbers[0];
    if (audios.length >= maxAudios) return null;
    const clip = (subjectByKey.get(speaker.key)?.audios ?? [])[0];
    if (!clip) return null;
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
    return audioNumber;
  };

  const dialogueLines = lines.map((line, index) => {
    let speaker = null;
    if (line.speakerId) {
      speaker = characterById.get(line.speakerId) ?? null;
    } else if (line.speakerName) {
      speaker = characterByName.get(line.speakerName.trim().toLowerCase()) ?? null;
    } else if (lines.length === 1) {
      // Legacy data: one unattributed line belongs to the shot's first character.
      speaker = presentCharacters[0] ?? null;
    }
    // An explicit speaker that is not in this shot must never be replaced.
    if (!speaker && (line.speakerId || line.speakerName)) {
      warnings.push('说话人不在本镜参考资产里，未附加角色参考音频');
    }
    return {
      index,
      text: line.text,
      delivery: line.delivery,
      speakerId: speaker?.id ?? null,
      speakerKey: speaker?.key ?? null,
      speakerName: speaker?.name ?? line.speakerName ?? '',
      subjectNumber: speaker ? resultSubjects.indexOf(speaker) + 1 : null,
      label: speaker ? labels.get(speaker.key) ?? null : null,
      audioNumber: voiceNumber(speaker)
    };
  });

  return {
    images,
    audios,
    subjects: resultSubjects,
    characters: resultSubjects, // legacy alias
    characterIds: resultSubjects.map((subject) => subject.id).filter(Boolean),
    dialogueLines,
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

/** Only a character with several looks is disambiguated in the prompt. */
function lookNote(subject) {
  return subject.variantCount > 1 && subject.variantLabel
    ? `（造型：${subject.variantLabel}）`
    : '';
}

function subjectSentence(subject, label) {
  const range = pictureRange(subject);
  const description = subject.description ? ` ${subject.description}` : '';
  const name = `${subject.name}${lookNote(subject)}`;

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
    return `<Subject ${label.slice(1)}> is ${name} from ${range}, one ${view} view cropped from a 2x3 six-view character sheet. This is the only character reference for this shot; keep the same face, hairstyle, body shape and costume as the sheet for the whole shot.${description}`;
  }
  if (subject.sheet && subject.pictureStart === subject.pictureEnd) {
    const views = viewList(subject.sheetViews) || 'head front / head three-quarter / head back / body front / body three-quarter / body back';
    return `<Subject ${label.slice(1)}> is ${name} from ${range}, one 2x3 six-view character sheet (${views}). Use only the view that matches this shot's framing and camera angle; keep the same face, hairstyle, body shape and costume as the sheet for the whole shot.${description}`;
  }
  return `<Subject ${label.slice(1)}> is ${name} from ${range}, a character reference. Keep face, hairstyle, body shape and costume identical within this shot.${description}`;
}

function retentionSentence(subject, label) {
  if (subject.kind === 'scene') {
    return `<Subject ${label.slice(1)}> (appears in [Shot 1]): fully_preserved - layout, furniture, set dressing and lighting direction stay identical.`;
  }
  if (subject.kind === 'prop') {
    return `<Subject ${label.slice(1)}> (appears in [Shot 1]): fully_preserved - shape, color, material and markings stay identical.`;
  }
  return `<Subject ${label.slice(1)}> (appears in [Shot 1]): fully_preserved - face, hairstyle, body shape and costume stay identical within this shot; identity comes from the reference, while lighting, color and atmosphere come from this shot's direction.`;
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
export function composeLegacyPrompt(project, shot, refs, { continuity = false, anchorPicture = 0 } = {}) {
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
    lines.push('Natural skin texture and visible pores, subtle film grain, directional motivated lighting with shadow falloff; no beauty retouching, no waxy or plastic skin. No readable text on signs, posters, screens or documents.');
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
    const dialogueLines = shotDialogueLines(shot);
    for (const line of dialogueLines) {
      const speaker = (line.speakerId
        ? subjects.find((subject) => subject.id && subject.id === line.speakerId)
        : subjects.find((subject) => subject.kind === 'character' && line.speakerName
          && String(subject.name).trim().toLowerCase() === line.speakerName.trim().toLowerCase()))
        // Legacy single line: keep attributing it to the first character.
        ?? (dialogueLines.length === 1 ? subjects.find((subject) => subject.kind === 'character') : null)
        ?? null;
      const label = speaker ? labels.get(speaker.key) : '';
      const voice = speaker
        ? audios.find((audio) => audio.subjectKey === speaker.key)
        : null;
      const using = voice ? `, using the vocal identity and timbre of <Audio ${voice.audioNumber}>,` : '';
      const prefix = label ? `<Subject ${label.slice(1)}> (${label})${using} says: ` : '';
      lines.push(`${prefix}<d>[Chinese] ${line.text}</d>`);
    }
    lines.push('Skin, hair, fabric and props keep real texture; lighting stays directional and motivated; no beauty filter and no readable text anywhere in frame.');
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

// ---------------------------------------------------------------------------
// Directed prompt (beat-level direction from prompt-director.js)
// ---------------------------------------------------------------------------

const timestamp = (seconds) => {
  const total = Math.max(0, Number(seconds) || 0);
  const minutes = Math.floor(total / 60);
  const rest = total - minutes * 60;
  return `${String(minutes).padStart(2, '0')}:${rest.toFixed(3).padStart(6, '0')}`;
};

const sentence = (value) => {
  const clean = String(value ?? '').trim();
  if (!clean) return '';
  return /[.!?。！？]$/.test(clean) ? clean : `${clean}.`;
};

const joinList = (items) => {
  const list = items.filter(Boolean);
  if (list.length <= 1) return list[0] ?? '';
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
};

const cut = (value, max) => {
  const text = String(value ?? '').trim();
  if (!max || !Number.isFinite(max) || text.length <= max) return text;
  return `${text.slice(0, max).trimEnd()}…`;
};

/** Per-level trims, from full text down to a skeleton that still fits 6000. */
const DIRECTION_LEVELS = [
  { attributes: 8, camera: Infinity, action: Infinity, performance: Infinity, summary: Infinity, soundscape: Infinity, tone: Infinity },
  { attributes: 4, camera: 220, action: 520, performance: 300, summary: 420, soundscape: 340, tone: 320 },
  { attributes: 3, camera: 130, action: 320, performance: 170, summary: 240, soundscape: 210, tone: 190 },
  { attributes: 2, camera: 75, action: 170, performance: 0, summary: 150, soundscape: 120, tone: 110 }
];

function directedSubjectSentence(subject, label, attributes) {
  const number = label.slice(1);
  const range = pictureRange(subject);
  const attrs = (Array.isArray(attributes) ? attributes : []).filter(Boolean);
  const description = subject.description ? ` ${subject.description}` : '';
  const preserve = attrs.length ? `, preserving ${joinList(attrs)}` : '';
  const name = `${subject.name}${lookNote(subject)}`;

  if (subject.kind === 'scene') {
    const views = viewList(subject.requiredViews?.length ? subject.requiredViews : subject.sheetViews);
    const viewNote = views ? ` The shot needs this view: ${views}.` : '';
    return `<Subject ${number}> is the scene ${subject.name} from ${range}, a location reference${preserve}. Keep the architecture, furniture, set dressing, wall colors and lighting direction identical.${viewNote}${description}`;
  }
  if (subject.kind === 'prop') {
    return `<Subject ${number}> is the prop ${subject.name} from ${range}, a clean prop reference${preserve}. Keep its shape, color, material, wear and markings identical.${description}`;
  }
  const costume = attrs.length ? ' and the costume shown' : '';
  if (subject.sheet && subject.cropView && subject.pictureStart === subject.pictureEnd) {
    const view = VIEW_LABEL[subject.cropView] ?? subject.cropView;
    return `<Subject ${number}> is ${name} from ${range}${preserve}${costume}. The reference is a 2x3 six-view character sheet; use the ${view} view cropped for this shot's framing, not the whole sheet as a composition. Do not copy the sheet's white background, flat studio lighting or mannequin pose; place the character in this shot's location and lighting.${description}`;
  }
  if (subject.sheet && subject.pictureStart === subject.pictureEnd) {
    return `<Subject ${number}> is ${name} from ${range}${preserve}${costume}. The reference is a 2x3 six-view character sheet; use only the view that matches this shot's framing and camera angle, not the whole sheet as a composition. Do not copy the sheet's white background, flat studio lighting or mannequin pose; place the character in this shot's location and lighting.${description}`;
  }
  return `<Subject ${number}> is ${name} from ${range}, a character reference${preserve}${costume}. Keep face, hairstyle, body shape and costume identical within this shot.${description}`;
}

function directedRetentionSentence(subject, label, appears) {
  if (subject.kind === 'scene') {
    return `<Subject ${label.slice(1)}> (appears in ${appears}): fully_preserved - layout, furniture, set dressing and lighting direction stay identical.`;
  }
  if (subject.kind === 'prop') {
    return `<Subject ${label.slice(1)}> (appears in ${appears}): fully_preserved - shape, color, material and markings stay identical.`;
  }
  return `<Subject ${label.slice(1)}> (appears in ${appears}): fully_preserved - face, hairstyle, body shape and costume stay identical within this shot; identity comes from the reference, while lighting, color and atmosphere come from this shot's direction.`;
}

/**
 * Beat-timed prompt. Every spoken line is rendered once, at its own beat and
 * timestamp, under its own speaker's `<Subject>`/`<Audio>`; the director only
 * chose where and how it is delivered, never the words.
 */
export function composeDirectedPrompt(project, shot, refs, { continuity = false, anchorPicture = 0, direction = null } = {}) {
  if (!direction) return null;
  const subjects = refs.subjects ?? [];
  const labels = subjectLabels(subjects);
  const audios = Array.isArray(refs.audios) ? refs.audios : [];
  const spoken = Array.isArray(refs.dialogueLines) ? refs.dialogueLines : [];
  const anchor = Number(anchorPicture) > 0 ? Number(anchorPicture) : null;
  const duration = Math.max(2, Number(shot.duration) || 6);
  const movement = String(shot.movement ?? '').trim();
  const attrByKey = new Map((direction.subjects ?? []).map((item) => [item.key, item.attributes]));
  const audioTarget = (audio) => {
    const label = labels.get(audio.subjectKey);
    return label ? `<Subject ${label.slice(1)}> (${label})` : null;
  };

  const build = (level = 0, actionBudget = Infinity) => {
    const sizes = DIRECTION_LEVELS[Math.min(level, DIRECTION_LEVELS.length - 1)];
    const lines = [];
    const attrsFor = (key) => (attrByKey.get(key) ?? []).slice(0, sizes.attributes);

    if (subjects.length || anchor) {
      lines.push('subject_definitions:');
      for (const subject of subjects) {
        lines.push(directedSubjectSentence(subject, labels.get(subject.key), attrsFor(subject.key)));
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
    const summaryText = cut(direction.summary || project.synopsis || project.title || '单镜头', sizes.summary)
      .replace(/[。．.!！?？]+$/u, '');
    lines.push('summary:');
    lines.push(`${audios.length ? '[reference generation + audio reference]' : '[reference generation]'} ${summaryText}。本镜 ${duration} 秒${framing}${angle}${movementNote}${style}。`);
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
      const appears = new Map();
      (direction.beats ?? []).forEach((beat, index) => {
        for (const key of beat.subjects ?? []) {
          if (!appears.has(key)) appears.set(key, new Set());
          appears.get(key).add(index + 1);
        }
      });
      for (const subject of subjects) {
        const shots = [...(appears.get(subject.key) ?? new Set([1]))].sort((a, b) => a - b);
        lines.push(directedRetentionSentence(
          subject,
          labels.get(subject.key),
          shots.map((number) => `[Shot ${number}]`).join(', ')
        ));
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
    const intro = [];
    if (direction.tone) intro.push(sentence(cut(direction.tone, sizes.tone)));
    if (project.style) intro.push(`Visual style: ${String(project.style).trim()}.`);
    const look = direction.look ?? {};
    const lookParts = [
      look.lens && sentence(`Lens: ${cut(look.lens, 120)}`),
      look.lighting && sentence(`Lighting: ${cut(look.lighting, 180)}`),
      look.color && sentence(`Color and grade: ${cut(look.color, 120)}`),
      look.production_design && sentence(`Production design: ${cut(look.production_design, 180)}`)
    ].filter(Boolean);
    if (lookParts.length) intro.push(lookParts.join(' '));
    intro.push('Natural skin texture and visible pores, subtle film grain, directional motivated lighting with shadow falloff; no beauty retouching, no waxy or plastic skin.');
    intro.push('No readable text anywhere in frame: no signage, posters, screens, documents, labels, captions or watermarks.');
    intro.push('All dialogue is performed with synchronized Mandarin lip movement.');
    lines.push(intro.filter(Boolean).join(' '));

    const beats = direction.beats ?? [];
    const placement = new Map();
    for (const item of direction.dialogueBeats ?? []) placement.set(item.lineIndex, item);
    const perBeat = beats.map(() => []);
    for (const line of spoken) {
      const chosen = placement.get(line.index);
      const beatIndex = chosen
        ? Math.min(beats.length - 1, Math.max(0, chosen.beatIndex))
        : beats.length - 1;
      perBeat[beatIndex].push({
        line,
        at: chosen ? chosen.at : null,
        loose: !chosen,
        delivery: chosen?.delivery || line.delivery || ''
      });
    }

    for (const [index, beat] of beats.entries()) {
      const parts = [`[Shot ${index + 1}]`, `At ${timestamp(beat.start)},`];
      if (beat.camera) parts.push(sentence(cut(beat.camera, sizes.camera)));
      if (beat.action && actionBudget > 0) {
        parts.push(sentence(cut(beat.action, Math.min(sizes.action, actionBudget))));
      }
      if (beat.performance && sizes.performance) {
        parts.push(sentence(cut(beat.performance, sizes.performance)));
      }
      let cursor = beat.start;
      // Placed lines keep their timestamp; lines the director missed are read
      // in order after whatever was already scheduled in this beat.
      const beatLines = perBeat[index].sort((a, b) => (a.loose ? Infinity : a.at) - (b.loose ? Infinity : b.at));
      for (const entry of beatLines) {
        const at = Math.min(beat.end, Math.max(beat.start, entry.loose ? cursor : Math.max(entry.at, 0)));
        const line = entry.line;
        const target = line.label ? `<Subject ${line.label.slice(1)}> (${line.label})` : '';
        const using = line.audioNumber
          ? `, using the vocal identity and timbre of <Audio ${line.audioNumber}>,`
          : '';
        const delivery = entry.delivery ? `, ${entry.delivery}` : '';
        const stamp = at > beat.start + 0.1 ? `At ${timestamp(at)}, ` : '';
        const text = `<d>[Chinese] ${line.text}</d>`;
        parts.push(target
          ? `${stamp}${target}${using} says${delivery}: ${text}`
          : `${stamp}${text}`);
        cursor = Math.max(cursor, at + estimateSpeechSeconds(line.text) + 0.2);
      }
      lines.push(parts.join(' '));
    }

    if (anchor) {
      lines.push(`The first frame of this shot must match <Picture ${anchor}> in framing, camera angle, character positions, lighting direction and set dressing; do not repeat that single frame's composition for the whole clip.`);
    }
    if (continuity) {
      lines.push('This shot continues directly from the previous shot; ref_video_0 is the previous clip. Keep character appearance, costume, lighting direction and set dressing consistent, and continue the action from the previous shot\'s final pose; do not copy its composition or camera movement.');
    }
    lines.push('Skin, hair, fabric and props keep real texture; lighting stays directional and motivated; no beauty filter and no readable text anywhere in frame.');
    lines.push('');

    lines.push('overall_soundscape:');
    lines.push(cut(direction.soundscape || shot.sound || '现场同期声，贴合画面动作与空间混响。', sizes.soundscape));
    if (audios.length) {
      lines.push('Generate physical sounds independently of the voice-reference recordings; do not copy their dialogue or background audio.');
    }
    lines.push('');
    lines.push('non_diegetic_music:');
    lines.push(cut(direction.music || 'N/A', 200));

    return lines.join('\n');
  };

  let prompt = build(0);
  for (let level = 1; level < DIRECTION_LEVELS.length && prompt.length > MAX_PROMPT_CHARS; level++) {
    prompt = build(level);
  }
  for (const budget of [520, 360, 240, 150, 90]) {
    if (prompt.length <= MAX_PROMPT_CHARS) break;
    prompt = build(DIRECTION_LEVELS.length - 1, budget);
  }
  return prompt.length > MAX_PROMPT_CHARS ? prompt.slice(0, MAX_PROMPT_CHARS) : prompt;
}

/**
 * Single entry point: use the director's beats when they still validate
 * against the current shot and refs, otherwise fall back to the legacy template.
 */
export function composeShotPrompt(project, shot, refs, options = {}) {
  if (options.direction) {
    const direction = normalizeDirectionForPrompt(options.direction, { shot, refs });
    if (direction) return composeDirectedPrompt(project, shot, refs, { ...options, direction });
  }
  return composeLegacyPrompt(project, shot, refs, options);
}

/**
 * Picture/audio numbering a stored prompt was built from; used to spot drift.
 * `imageIds` is optional so prompt records written before this field existed
 * do not suddenly look stale.
 */
export function assetSig(list, { imageIds = true } = {}) {
  return (Array.isArray(list) ? list : [])
    .map((item) => {
      const ids = item.imageIds ?? (Array.isArray(item.images) ? item.images.map((image) => image.id) : []);
      // `::default` is the unqualified key; canonicalising keeps prompt records
      // written before variants from looking stale.
      return [
        `${canonicalAssetKey(item.key)}:${item.pictureStart}-${item.pictureEnd}`,
        imageIds ? ids.join('+') : '',
        (item.audioNumbers ?? []).join('+'),
        (item.audioIds ?? []).join('+')
      ].join(':');
    })
    .join('|');
}

const IMAGE_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif'
};
const AUDIO_MIME = {
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg', '.flac': 'audio/flac', '.aac': 'audio/aac'
};
const mimeOf = (ext, table) => {
  const clean = String(ext ?? '').trim().toLowerCase();
  const suffix = clean.startsWith('.') ? clean : `.${clean || 'bin'}`;
  return table[suffix] ?? 'application/octet-stream';
};

/**
 * Read-only payload for "载入单镜工作台": prompt, params, every reference the
 * shot uses and every speaker's own audio. It never mutates the project.
 */
export function buildShotPrefill(project, shot, options = {}) {
  const refs = resolveShotReferences(project, shot, options);
  const warnings = [...refs.warnings];

  let prompt = String(shot.promptFinal ?? '').trim();
  let promptSource = 'stored';
  if (!prompt) {
    const direction = shot.direction
      ? normalizeDirectionForPrompt(shot.direction, { shot, refs })
      : null;
    prompt = direction
      ? composeDirectedPrompt(project, shot, refs, { ...options, direction })
      : composeLegacyPrompt(project, shot, refs, options);
    promptSource = direction ? 'direction' : 'composed';
    warnings.push('本镜还没有保存的最终提示词，已按当前资产即时生成');
  }

  const stored = Array.isArray(shot.promptAssets) ? shot.promptAssets : [];
  let assetsStale = false;
  if (stored.length) {
    const withImageIds = stored.every((asset) => Array.isArray(asset.imageIds));
    assetsStale = withImageIds
      ? assetSig(stored) !== assetSig(refs.subjects)
      : assetSig(stored, { imageIds: false }) !== assetSig(refs.subjects, { imageIds: false });
  }
  const timeStale = Boolean(shot.promptUpdatedAt && project.updatedAt
    && shot.promptUpdatedAt < project.updatedAt);
  if (shot.transition === 'continuous') {
    warnings.push('本镜与上一镜连续；单镜工作台不含上一镜末帧，开头画面可能接不上');
  }

  return {
    projectId: project.id,
    shot: { id: shot.id, index: shot.index, duration: shot.duration, transition: shot.transition ?? 'cut' },
    prompt,
    promptSource,
    stale: assetsStale || timeStale,
    images: refs.images.map((image, index) => ({
      picture: index + 1,
      subjectKey: image.subjectKey,
      identityKey: image.identityKey,
      subjectName: image.subjectName,
      variantId: image.variantId,
      variantLabel: image.variantLabel ?? '',
      name: characterUploadName(project.id, image.characterId, image),
      url: `/api/characters/${encodeURIComponent(image.characterId)}/images/${encodeURIComponent(image.storedName)}`,
      mime: mimeOf(image.ext, IMAGE_MIME)
    })),
    audios: refs.audios.map((audio) => ({
      audioNumber: audio.audioNumber,
      subjectName: audio.subjectName,
      name: characterAudioUploadName(project.id, audio),
      url: `/api/characters/${encodeURIComponent(audio.characterId)}/audios/${encodeURIComponent(audio.storedName)}`,
      mime: mimeOf(audio.ext, AUDIO_MIME)
    })),
    dialogueLines: (refs.dialogueLines ?? []).map((line) => ({
      index: line.index,
      speakerName: line.speakerName,
      speakerKey: line.speakerKey,
      text: line.text,
      delivery: line.delivery,
      audioNumber: line.audioNumber
    })),
    warnings: [...new Set(warnings)],
    params: normalizeParams({ ...(project.params ?? {}), duration: shot.duration, seed: shot.seed })
  };
}

/** Compose and return both the prompt and the picture-to-subject mapping. */
export function buildShotPrompt(project, shot, options = {}) {
  const refs = resolveShotReferences(project, shot, options);
  const imageIdsBySubject = new Map();
  for (const image of refs.images) {
    if (!imageIdsBySubject.has(image.subjectKey)) imageIdsBySubject.set(image.subjectKey, []);
    imageIdsBySubject.get(image.subjectKey).push(image.id);
  }
  return {
    promptFinal: composeShotPrompt(project, shot, refs, {
      continuity: options.continuity,
      anchorPicture: options.anchorPicture,
      direction: options.direction
    }),
    refs,
    assets: refs.subjects.map((subject) => ({
      key: subject.key,
      identityKey: subject.identityKey ?? subject.key,
      name: subject.name,
      kind: subject.kind,
      variantId: subject.variantId ?? DEFAULT_VARIANT_ID,
      variantLabel: subject.variantLabel ?? '',
      pictureStart: subject.pictureStart,
      pictureEnd: subject.pictureEnd,
      imageIds: [...(imageIdsBySubject.get(subject.key) ?? [])],
      audioNumbers: [...(subject.audioNumbers ?? [])],
      audioIds: [...(subject.audioIds ?? [])]
    }))
  };
}
