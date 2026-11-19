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
import { shotDialogueLines } from './drama-schema.js';
import { H3_TEMPLATE_VERSION, composeH3Prompt, modelFromDirection, modelFromLegacy } from './h3-template.js';
import { normalizeDirectionForPrompt } from './prompt-director.js';
import { LIMITS, normalizeParams } from './workflow.js';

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

/**
 * Compose the final H3 prompt for one shot. The template itself lives in
 * h3-template.js; this file only resolves references and adapts shot data.
 */
export function composeLegacyPrompt(project, shot, refs, { continuity = false, anchorPicture = 0 } = {}) {
  return composeH3Prompt(modelFromLegacy(project, shot, refs, { continuity, anchorPicture }));
}

/**
 * Beat-timed prompt. Every spoken line is rendered once, in its own window,
 * under its own speaker's <Subject>/<Audio>; the director never owns the words.
 */
export function composeDirectedPrompt(project, shot, refs, { continuity = false, anchorPicture = 0, direction = null } = {}) {
  if (!direction) return null;
  return composeH3Prompt(modelFromDirection(project, shot, refs, direction, { continuity, anchorPicture }));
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
    if (direction && direction.formatVersion !== H3_TEMPLATE_VERSION) {
      warnings.push('本镜保存的导演稿是旧版模板；点「生成全部提示词」可让导演按英文新模板重写');
    }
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
