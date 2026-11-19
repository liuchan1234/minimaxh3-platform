// The H3 shot-prompt template.
//
// One normalized model and one renderer, so the director path and the legacy
// fallback cannot drift into two different formats. The numbering of
// `<Picture N>` / `<Subject N>` / `<Audio N>` is decided by drama-refs.js and
// passed through unchanged: those numbers are what the ComfyUI reference slots
// are wired to.

import { MOVEMENT_LABELS, estimateSpeechSeconds } from './drama-schema.js';

export const H3_TEMPLATE_VERSION = 2;
// Matches normalizeShotEdit's promptFinal cap so a composed prompt can always
// be saved back through the normal edit path.
export const MAX_PROMPT_CHARS = 8000;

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

const GENRE_BY_PRESET = {
  real: 'live-action cinematic realism',
  donghua3d: '3D Chinese animation / xianxia CGI',
  guoman: 'Chinese painterly comic animation',
  anime: 'Japanese cel animation'
};

const STYLE_DEFAULTS = {
  lens: 'standard focal length, natural perspective',
  lighting: 'directional motivated light with natural contrast',
  color: 'natural color with restrained contrast',
  production: 'sets, props and surfaces consistent with the references'
};

const H3_LEVELS = [
  { attributes: 8, content: Infinity, style: Infinity, action: Infinity, performance: Infinity },
  { attributes: 6, content: 700, style: 200, action: 520, performance: 280 },
  { attributes: 4, content: 420, style: 140, action: 320, performance: 160 },
  { attributes: 2, content: 260, style: 100, action: 200, performance: 90 }
];

const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const sentence = (value) => {
  const text = clean(value);
  if (!text) return '';
  return /[.!?。！？]$/.test(text) ? text : `${text}.`;
};
const cut = (value, max) => {
  const text = clean(value);
  if (!max || !Number.isFinite(max) || text.length <= max) return text;
  return `${text.slice(0, max).trimEnd()}…`;
};
const joinList = (items) => {
  const list = items.map(clean).filter(Boolean);
  if (list.length <= 1) return list[0] ?? '';
  return `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`;
};

/** `MM:SS.sss`, e.g. 00:01.800. */
export function h3Timestamp(seconds) {
  const total = Math.max(0, Number(seconds) || 0);
  const minutes = Math.floor(total / 60);
  const rest = total - minutes * 60;
  return `${String(minutes).padStart(2, '0')}:${rest.toFixed(3).padStart(6, '0')}`;
}

/** `<Picture 1>` or `<Picture 1> to <Picture 2>`. */
export function h3PictureRange(subject) {
  const start = Number(subject?.pictureStart) || 1;
  const end = Number(subject?.pictureEnd) || start;
  return start === end
    ? `<Picture ${start}>`
    : `<Picture ${start}> to <Picture ${end}>`;
}

/** `9:16` from the canonical ComfyUI label, e.g. `9:16 (Portrait Widescreen)`. */
export function h3Ratio(project) {
  const ratio = String(project?.params?.aspect_ratio ?? '').trim().split(/\s+/)[0];
  return /^\d{1,2}:\d{1,2}$/.test(ratio) ? ratio : '16:9';
}

/** `single continuous take, locked-off camera` (or the shot's own move). */
export function h3Take(shot) {
  const movement = clean(shot?.movement);
  if (!movement || movement === '固定') return 'single continuous take, locked-off camera';
  const label = MOVEMENT_LABELS[movement] || movement;
  return `single continuous take, ${label}`;
}

/** Pull `35mm` out of the director's longer lens sentence. */
export function h3Lens(direction) {
  const match = String(direction?.look?.lens ?? '').match(/\b(\d{2,3})\s*mm\b/i);
  if (!match) return '';
  const mm = Number(match[1]);
  return mm >= 8 && mm <= 300 ? `${mm}mm` : '';
}

function h3Genre(project) {
  const preset = GENRE_BY_PRESET[String(project?.stylePreset ?? '').trim().toLowerCase()];
  if (preset) return preset;
  return 'cinematic live-action short drama';
}

function subjectViews(subject) {
  return (Array.isArray(subject?.sheetViews) ? subject.sheetViews : [])
    .map((view) => VIEW_LABEL[view] ?? view)
    .filter(Boolean)
    .join(' / ');
}

function subjectNumberMap(subjects) {
  return new Map(subjects.map((subject, index) => [subject.key, index + 1]));
}

function audioSubjectNumbers(refs, subjects) {
  const numbers = subjectNumberMap(subjects);
  return (Array.isArray(refs?.audios) ? refs.audios : [])
    .map((audio) => ({ ...audio, subjectNumber: numbers.get(audio.subjectKey) ?? null }))
    .filter((audio) => audio.subjectNumber);
}

/**
 * Place every spoken line on the timeline. `at` comes from the director when it
 * exists; lines are then shifted forward so two utterances never overlap. The
 * window shown in the prompt is exactly what the model should lip-sync to.
 */
export function h3DialogueWindows(refs, direction, duration) {
  const lines = Array.isArray(refs?.dialogueLines) ? refs.dialogueLines : [];
  if (!lines.length) return [];
  const placement = new Map(
    (Array.isArray(direction?.dialogueBeats) ? direction.dialogueBeats : [])
      .map((item) => [item.lineIndex, item])
  );
  let cursor = 0.2;
  const placed = lines.map((line, index) => {
    const chosen = placement.get(line.index ?? index);
    const rawAt = chosen ? Number(chosen.at) : NaN;
    const start = Math.max(cursor, Number.isFinite(rawAt) ? rawAt : 0.3);
    const length = Math.max(0.4, estimateSpeechSeconds(line.text));
    const end = Math.min(duration, start + length);
    cursor = end + 0.2;
    return {
      ...line,
      start,
      end: Math.min(duration, Math.max(start + 0.2, end)),
      delivery: clean(chosen?.delivery || line.delivery || '')
    };
  });
  return placed.sort((a, b) => a.start - b.start);
}

function makeModel(project, shot, refs, direction, options) {
  const subjects = Array.isArray(refs?.subjects) ? refs.subjects : [];
  const audios = audioSubjectNumbers(refs, subjects);
  const duration = Math.max(2, Number(shot?.duration) || 6);
  return {
    version: H3_TEMPLATE_VERSION,
    duration,
    ratio: h3Ratio(project),
    take: h3Take(shot),
    // Set by the legacy adapter only: without a director there is no English
    // look text, so keep the user's original style sentence.
    visualStyle: '',
    lens: h3Lens(direction),
    subjects,
    audios,
    anchorPicture: Number(options?.anchorPicture) > 0 ? Number(options.anchorPicture) : null,
    continuity: Boolean(options?.continuity),
    direction
  };
}

/** Director data -> prompt model. Missing beats fall back to the legacy shape. */
export function modelFromDirection(project, shot, refs, direction, options = {}) {
  const model = makeModel(project, shot, refs, direction, options);
  const attrs = new Map((direction?.subjects ?? []).map((item) => [item.key, item.attributes ?? []]));
  model.subjectAttributes = attrs;
  model.content = clean(direction?.summary) || clean(project?.synopsis) || clean(project?.title) || 'A single dramatic shot.';
  model.tone = clean(direction?.tone);
  model.style = {
    genre: h3Genre(project),
    lens: clean(direction?.look?.lens) || STYLE_DEFAULTS.lens,
    lighting: clean(direction?.look?.lighting) || STYLE_DEFAULTS.lighting,
    color: clean(direction?.look?.color) || STYLE_DEFAULTS.color,
    production: clean(direction?.look?.production_design) || STYLE_DEFAULTS.production
  };
  model.phases = (Array.isArray(direction?.beats) ? direction.beats : [])
    .map((beat) => ({
      start: Math.max(0, Number(beat.start) || 0),
      end: Math.min(model.duration, Number(beat.end) || 0),
      camera: clean(beat.camera),
      action: clean(beat.action),
      performance: clean(beat.performance)
    }))
    .filter((beat) => beat.end > beat.start)
    .sort((a, b) => a.start - b.start);
  if (!model.phases.length) {
    model.phases = [{ start: 0, end: model.duration, camera: '', action: clean(shot?.prompt), performance: clean(shot?.mood) }];
  }
  model.utterances = h3DialogueWindows(refs, direction, model.duration);
  model.sound = {
    diegetic: clean(direction?.soundscape) || clean(shot?.sound) || 'Natural location ambience matched to the action.',
    music: clean(direction?.music) || 'N/A'
  };
  model.hasAudioRefs = model.audios.length > 0;
  return model;
}

/** Legacy shot data -> the same model. Source text may still be Chinese. */
export function modelFromLegacy(project, shot, refs, options = {}) {
  const model = makeModel(project, shot, refs, null, options);
  model.subjectAttributes = new Map();
  model.content = clean(project?.synopsis) || clean(project?.title) || 'A single dramatic shot.';
  model.tone = clean(shot?.mood);
  model.visualStyle = clean(project?.style);
  model.style = {
    genre: h3Genre(project),
    lens: STYLE_DEFAULTS.lens,
    lighting: STYLE_DEFAULTS.lighting,
    color: STYLE_DEFAULTS.color,
    production: STYLE_DEFAULTS.production
  };
  model.phases = [{
    start: 0,
    end: model.duration,
    camera: '',
    action: clean(shot?.prompt),
    performance: clean(shot?.mood)
  }];
  model.utterances = h3DialogueWindows(refs, null, model.duration);
  model.sound = {
    diegetic: clean(shot?.sound) || 'Natural location ambience matched to the action.',
    music: 'N/A'
  };
  model.hasAudioRefs = model.audios.length > 0;
  return model;
}

function subjectBlock(subject, number, attributes) {
  const range = h3PictureRange(subject);
  const attrs = joinList(attributes);
  const prose = attrs || clean(subject.description);

  if (subject.kind === 'scene') {
    return [
      `<Subject ${number}> — location reference from ${range}: ${sentence(prose) || 'the location shown in the reference.'}`,
      'Preserve exactly (visual constraint only — never spoken): the layout, architecture, set dressing, surface details, colors and lighting direction of the reference. Keep layout, set dressing and lighting direction identical; do not add or remove architecture, furniture or walls.'
    ];
  }
  if (subject.kind === 'prop') {
    return [
      `<Subject ${number}> — prop reference from ${range}: ${sentence(prose) || 'the prop shown in the reference.'}`,
      'Preserve its shape, color, material, wear and markings exactly (visual constraint only — never spoken); do not redesign or replace it.'
    ];
  }

  const lines = [];
  if (subject.sheet && subject.cropView && subject.pictureStart === subject.pictureEnd) {
    const view = VIEW_LABEL[subject.cropView] ?? subject.cropView;
    lines.push(`<Subject ${number}> — identity and appearance reference from ${range} (a 2x3 six-view character sheet; use ONLY the ${view} view, ignore the other five views).`);
  } else if (subject.sheet && subject.pictureStart === subject.pictureEnd) {
    const views = subjectViews(subject);
    lines.push(`<Subject ${number}> — identity and appearance reference from ${range} (a 2x3 six-view character sheet${views ? `: ${views}` : ''}; use ONLY the view that matches this shot's framing and camera angle, not the whole sheet as a composition).`);
  } else {
    lines.push(`<Subject ${number}> — identity and appearance reference from ${range}.`);
  }
  lines.push('Appearance to preserve (visual constraint only — never spoken, never narrated, never read aloud):');
  lines.push(`${sentence(prose) || 'The face, hairstyle, body shape and costume shown in the reference.'} Face, hair, body shape and costume must stay identical to the reference.`);
  if (subject.sheet) {
    lines.push("Do not copy the sheet's white background, flat studio lighting, grid lines, multi-view layout or mannequin pose.");
  }
  return lines;
}

function retentionLines(model) {
  const lines = [];
  model.subjects.forEach((subject, index) => {
    const number = index + 1;
    if (subject.kind === 'scene') {
      lines.push(`<Subject ${number}>: fully preserved — layout, architecture, set dressing, surface details and lighting direction remain identical throughout the shot; do not add or remove anything.`);
    } else if (subject.kind === 'prop') {
      lines.push(`<Subject ${number}>: fully preserved — shape, color, material, wear and markings remain identical throughout the shot.`);
    } else {
      lines.push(`<Subject ${number}>: fully preserved — face, hairstyle, body proportions and costume remain identical throughout the shot; identity comes from the reference, while light and color come from this shot's design.`);
    }
  });
  for (const audio of model.audios) {
    lines.push(`<Audio ${audio.audioNumber}>: retain the vocal identity and timbre of <Subject ${audio.subjectNumber}>; adapt emotion, speed and tone through delivery; do not copy the source dialogue or background audio.`);
  }
  return lines;
}

function phaseLines(model, sizes) {
  return model.phases.map((phase) => {
    const head = `${phase.start.toFixed(1)}–${phase.end.toFixed(1)}`;
    const parts = [];
    if (phase.camera) parts.push(sentence(cut(phase.camera, sizes.action)));
    if (phase.action) parts.push(sentence(cut(phase.action, sizes.action)));
    if (phase.performance) parts.push(sentence(cut(phase.performance, sizes.performance)));
    return `${head}  ${parts.filter(Boolean).join(' ') || 'The action follows the content above.'}`;
  });
}

function utteranceLines(model) {
  return model.utterances.map((line) => {
    const number = line.subjectNumber;
    const target = number ? `<Subject ${number}>` : '';
    const using = line.audioNumber
      ? `, using the vocal identity and timbre of <Audio ${line.audioNumber}>`
      : '';
    const delivery = line.delivery ? `, ${line.delivery}` : '';
    const text = `<d>[Chinese] ${line.text}</d>`;
    return target
      ? `At ${h3Timestamp(line.start)}–${h3Timestamp(line.end)}, ${target} says${delivery}${using}: ${text}`
      : `At ${h3Timestamp(line.start)}–${h3Timestamp(line.end)}, ${text}`;
  });
}

function hardConstraints(model) {
  const lines = ['=== HARD CONSTRAINTS ==='];
  lines.push('[VOICE & SPEECH CONTROL — highest priority, overrides any conflicting wording above]');
  if (!model.utterances.length) {
    lines.push('This shot contains no human speech: there are no <d> tags. No character may speak, whisper, mouth words or form recognizable words; lips move only with natural breathing.');
  } else {
    const windows = model.utterances
      .map((line) => `${h3Timestamp(line.start)}–${h3Timestamp(line.end)}`)
      .join(', ');
    const count = model.utterances.length;
    lines.push(`This shot contains exactly ${count === 1 ? 'one human utterance' : `${count} human utterances`}: the Chinese ${count === 1 ? 'sentence' : 'sentences'} inside the ${count === 1 ? 'single <d> tag' : '<d> tags'} at ${windows}. Every other word in this prompt — appearance, age, height, skin tone, hair, costume, name, place name, scene description, style words, lens, lighting, camera and sound notes — is a visual constraint only and must never be spoken.`);
    lines.push('- No narration, no voice-over, no off-screen voice, no inner monologue, no read-aloud delivery.');
    lines.push('- The character must never introduce himself, describe his own looks, or state his own name.');
    lines.push('- Never read out, transcribe or paraphrase any text from SUBJECT DEFINITIONS, CONTENT, RETENTION or SHOT 1.');
    lines.push('- No second speaker. Background strollers may contribute blurred ambience but must not form recognizable words. No lyrics.');
    lines.push('- No lip-sync to any text outside the tagged window. No sub-vocalizing, no mouthing words, no subtitles, no captions.');
  }
  const audioNote = model.audios.length
    ? `; the speaker's timbre follows ${model.audios.map((audio) => `<Audio ${audio.audioNumber}>`).join(' and ')}`
    : '';
  lines.push(`- Voice quality: close-miked, natural Mandarin delivery${audioNote}; ambience sits behind the voice and never masks it.`);
  lines.push('[VISUAL]');
  lines.push('No multi-view collage, no grid lines or panel dividers from the reference sheet, no white studio background, no flat studio lighting, no T-pose or mannequin pose, no duplicated figures, no extra hands, no warped fingers.');
  lines.push('No readable text anywhere in frame: no signage, posters, screens, documents, labels, captions, subtitles or watermarks.');
  lines.push('No beauty filter, no plastic or waxy skin, no over-smoothing, no over-saturated color.');
  lines.push('除了角色台词外，不许有中文');
  return lines;
}

/** Render the full template at the given trim level. */
export function renderH3Prompt(model, sizes = H3_LEVELS[0]) {
  const lines = [];

  lines.push('=== SPEC ===');
  lines.push(`Duration: ${model.duration}s | Ratio: ${model.ratio} | Shot: ${model.take}${model.lens ? ` | Lens: ${model.lens}` : ''}`);
  lines.push('');

  lines.push('=== SUBJECT DEFINITIONS ===');
  if (!model.subjects.length) {
    lines.push('No external subject references.');
  } else {
    model.subjects.forEach((subject, index) => {
      const attributes = (model.subjectAttributes?.get(subject.key) ?? []).slice(0, sizes.attributes);
      lines.push(...subjectBlock(subject, index + 1, attributes));
    });
  }
  for (const audio of model.audios) {
    lines.push(`<Audio ${audio.audioNumber}> is the voice-timbre reference for <Subject ${audio.subjectNumber}>.`);
  }
  if (model.anchorPicture) {
    lines.push(`<Picture ${model.anchorPicture}> is the last frame of the previous shot in the same scene. It fixes this shot's opening frame: framing, camera angle, character positions, lighting direction and set dressing must all match it at frame one.`);
  }
  lines.push('');

  lines.push('=== CONTENT ===');
  lines.push(cut(model.content, sizes.content) || 'A single dramatic shot.');
  if (model.tone) lines.push(`Performance tone: ${cut(model.tone, 200)}`);
  lines.push('');

  lines.push('=== RETENTION ===');
  const retention = retentionLines(model);
  lines.push(...(retention.length ? retention : ['No external references to preserve.']));
  if (model.anchorPicture) {
    lines.push(`<Picture ${model.anchorPicture}>: opening frame only — match it exactly on the first frame, then let the action move on; never loop, freeze or copy its composition for the whole clip.`);
  }
  lines.push('');

  lines.push('=== STYLE ===');
  lines.push(`Genre: ${model.style.genre}`);
  if (model.visualStyle) lines.push(`Visual style: ${cut(model.visualStyle, sizes.style)}`);
  lines.push(`Lens: ${cut(model.style.lens, sizes.style) || STYLE_DEFAULTS.lens}`);
  lines.push(`Lighting: ${cut(model.style.lighting, sizes.style) || STYLE_DEFAULTS.lighting}`);
  lines.push(`Color grade: ${cut(model.style.color, sizes.style) || STYLE_DEFAULTS.color}`);
  lines.push(`Production design: ${cut(model.style.production, sizes.style) || STYLE_DEFAULTS.production}`);
  lines.push('Skin keeps real texture and visible pores, subtle film grain, directional motivated light with natural shadow falloff; no beauty retouching, no waxy or plastic skin.');
  lines.push('No signage, no writing on any surface.');
  lines.push('');

  lines.push(`=== SHOT 1 (0.0–${model.duration.toFixed(1)}s) ===`);
  lines.push(model.take.endsWith('locked-off camera')
    ? 'Camera locked off, no movement. Handheld-free, tripod-steady.'
    : `Camera: ${model.take.replace(/^single continuous take, /, '')}. One continuous take, no cuts.`);
  lines.push(...phaseLines(model, sizes));
  const utterances = utteranceLines(model);
  if (utterances.length) {
    lines.push(...utterances);
    lines.push(`Lip movement occurs only within ${utterances.length === 1 ? 'this window' : 'these windows'} and matches Mandarin pronunciation. Outside ${utterances.length === 1 ? 'it' : 'them'} the lips stay closed or move only with natural breathing.`);
  }
  if (model.anchorPicture) {
    lines.push(`The first frame of this shot must match <Picture ${model.anchorPicture}> in framing, camera angle, character positions, lighting direction and set dressing; do not repeat that single frame's composition for the whole clip.`);
  }
  if (model.continuity) {
    lines.push("This shot continues directly from the previous shot; ref_video_0 is the previous clip. Keep character appearance, costume, lighting direction and set dressing consistent, and continue the action from the previous shot's final pose; do not copy its composition or camera movement.");
  }
  lines.push('');

  lines.push('=== SOUND ===');
  lines.push(`Diegetic: ${cut(model.sound.diegetic, 400)}`);
  if (model.audios.length) {
    lines.push('Generate physical sounds independently of the voice-reference recordings; do not copy their dialogue or background audio.');
  }
  lines.push(`Non-diegetic: ${cut(model.sound.music, 200) || 'N/A'}`);
  lines.push('');

  lines.push(...hardConstraints(model));
  return lines.join('\n');
}

/**
 * Compose, then trim optional prose until it fits. Never slice the assembled
 * prompt in the normal path: that would remove SOUND / HARD CONSTRAINTS.
 */
export function composeH3Prompt(model) {
  let prompt = renderH3Prompt(model);
  for (let level = 1; level < H3_LEVELS.length && prompt.length > MAX_PROMPT_CHARS; level++) {
    prompt = renderH3Prompt(model, H3_LEVELS[level]);
  }
  for (const budget of [180, 120, 80]) {
    if (prompt.length <= MAX_PROMPT_CHARS) break;
    prompt = renderH3Prompt(model, { ...H3_LEVELS.at(-1), content: budget });
  }
  return prompt.length > MAX_PROMPT_CHARS ? prompt.slice(0, MAX_PROMPT_CHARS) : prompt;
}
