// Director pass: turns one storyboard shot into beat-level direction for the
// H3 prompt. The LLM never owns dialogue text — it only says which line lands
// on which beat and how it is delivered. Every number is re-validated against
// the shot and the resolved references before anything reaches the prompt.

import { extractJson, estimateSpeechSeconds, shotDialogueLines } from './drama-schema.js';

const MAX_BEATS = 4;
const MAX_ATTRIBUTES = 8;
const MAX_ATTRIBUTE_CHARS = 80;

const clean = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const number = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};
const round3 = (value) => Math.round(value * 1000) / 1000;

function attributeList(value) {
  const list = Array.isArray(value)
    ? value
    : String(value ?? '').split(/[,;；、\n]/);
  return [...new Set(list.map((item) => clean(item, MAX_ATTRIBUTE_CHARS)).filter(Boolean))]
    .slice(0, MAX_ATTRIBUTES);
}

/**
 * Shape the director request. Dialogue is passed as data with an index and an
 * estimated duration; the model may place a line but may not rewrite it.
 */
export function buildDirectorMessages({ project, shot, refs }) {
  const duration = Math.max(2, Number(shot.duration) || 6);
  const lines = Array.isArray(refs.dialogueLines) ? refs.dialogueLines : [];
  const subjects = (refs.subjects ?? []).map((subject) => ({
    key: subject.key,
    name: subject.name,
    kind: subject.kind,
    // The key already carries `::label` for a non-default look; the explicit
    // field tells the director the costume is fixed by this shot.
    variant: subject.variantLabel || '',
    description: subject.description || '',
    reference: subject.pictureStart === subject.pictureEnd
      ? `Picture ${subject.pictureStart}`
      : `Picture ${subject.pictureStart}-${subject.pictureEnd}`
  }));

  const system = `You are a drama director and H3 prompt writer. You plan ONE short vertical-video generation from a storyboard shot. Return one JSON object only, no Markdown, no commentary.

Rules:
- Write all descriptive fields in English. Dialogue is data: never repeat, translate, paraphrase or invent dialogue text. Use lineIndex only.
- Beats are cuts INSIDE this one generation. Use 1-${MAX_BEATS} beats, cover 0 to ${duration} seconds, no gaps, first beat starts at 0.
- camera: shot size, angle, lens/height, camera movement. action: only visible action. performance: facial expression, breathing, gaze, rhythm.
- Every subject that is visible in a beat must be listed in that beat's subjects, using its exact key.
- subjects[].attributes: 3-6 short, concrete, visible identity cues copied from the reference description (age, hair, clothing, build, distinguishing marks). Do not invent new costume or features.
- dialogue_beats places each line once: lineIndex must be 0..${Math.max(0, lines.length - 1)}, beatIndex must point at an existing beat, at is seconds from the start of the generation. delivery is a short English performance note.
- summary is 1-2 English sentences; tone is the overall performance/lighting tone; soundscape is diegetic ambience; music is "N/A" unless non-diegetic music is explicitly required.
- No on-screen text, captions, subtitles or watermarks.

JSON shape:
{"summary":"...","tone":"...","subjects":[{"key":"character:Name","attributes":["..."]}],"beats":[{"start":0,"end":3,"camera":"...","action":"...","performance":"...","subjects":["character:Name"]}],"dialogue_beats":[{"lineIndex":0,"beatIndex":0,"at":0.4,"delivery":"..."}],"soundscape":"...","music":"N/A"}`;

  const user = [
    'PROJECT',
    JSON.stringify({
      title: project.title,
      synopsis: project.synopsis || '',
      style: project.style || '',
      aspect_ratio: project.params?.aspect_ratio ?? ''
    }, null, 2),
    'SHOT',
    JSON.stringify({
      index: shot.index,
      duration,
      framing: shot.framing || '',
      angle: shot.angle || '',
      movement: shot.movement || '',
      mood: shot.mood || '',
      visual_prompt: shot.prompt || '',
      sound: shot.sound || ''
    }, null, 2),
    'SUBJECTS',
    JSON.stringify(subjects, null, 2),
    'DIALOGUE_LINES (data only; never rewrite)',
    JSON.stringify(lines.map((line, index) => ({
      lineIndex: index,
      speaker: line.speakerName || '',
      text: line.text,
      delivery_hint: line.delivery || '',
      estimated_seconds: estimateSpeechSeconds(line.text)
    })), null, 2),
    `dialogue_min_seconds: ${Math.max(0, lines.reduce((sum, line) => sum + estimateSpeechSeconds(line.text), 0)).toFixed(1)}`,
    'Return the JSON object now.'
  ].join('\n\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ];
}

/**
 * Validate and clamp a raw director reply. Returns a prompt-ready direction or
 * `null` when there is no usable beat. Unknown subject keys and any written
 * dialogue are discarded.
 */
export function validateDirection(raw, { shot, refs }) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const duration = Math.max(2, Number(shot?.duration) || 6);
  const known = new Map((refs?.subjects ?? []).map((subject) => [subject.key, subject]));
  const warnings = [];

  const subjects = [];
  for (const item of Array.isArray(raw.subjects) ? raw.subjects : []) {
    if (!item || typeof item !== 'object') continue;
    const key = clean(item.key, 120);
    if (!known.has(key)) continue;
    const attributes = attributeList(item.attributes);
    if (attributes.length) subjects.push({ key, attributes });
  }

  let beats = (Array.isArray(raw.beats) ? raw.beats : [])
    .map((item) => {
      if (!item || typeof item !== 'object') return null;
      const start = number(item.start);
      const end = number(item.end);
      if (start === null || end === null) return null;
      const action = clean(item.action, 600);
      const camera = clean(item.camera, 300);
      if (!action) return null;
      return {
        start: Math.min(duration, Math.max(0, start)),
        end: Math.min(duration, Math.max(0, end)),
        camera,
        action,
        performance: clean(item.performance, 400),
        subjects: [...new Set((Array.isArray(item.subjects) ? item.subjects : [])
          .map((key) => clean(key, 120))
          .filter((key) => known.has(key)))]
      };
    })
    .filter((beat) => beat && beat.end > beat.start)
    .sort((a, b) => a.start - b.start)
    .slice(0, MAX_BEATS);

  if (!beats.length) return null;
  if (beats[0].start > 0) beats[0].start = 0;
  if (duration - beats[beats.length - 1].end <= 0.5) beats[beats.length - 1].end = duration;

  const lines = Array.isArray(refs?.dialogueLines) ? refs.dialogueLines : [];
  const dialogueBeats = [];
  const seen = new Set();
  for (const item of Array.isArray(raw.dialogue_beats) ? raw.dialogue_beats
    : (Array.isArray(raw.dialogueBeats) ? raw.dialogueBeats : [])) {
    if (!item || typeof item !== 'object') continue;
    const lineIndex = number(item.lineIndex);
    const beatIndex = number(item.beatIndex);
    if (!Number.isInteger(lineIndex) || !Number.isInteger(beatIndex)) continue;
    if (lineIndex < 0 || lineIndex >= lines.length || seen.has(lineIndex)) continue;
    if (beatIndex < 0 || beatIndex >= beats.length) continue;
    seen.add(lineIndex);
    const beat = beats[beatIndex];
    const at = Math.min(beat.end, Math.max(beat.start, number(item.at) ?? beat.start));
    const line = lines[lineIndex];
    const spoken = estimateSpeechSeconds(line.text);
    if (at + spoken > beat.end + 0.15) {
      warnings.push(`第 ${shot?.index ?? '?'} 镜第 ${lineIndex + 1} 句约需 ${spoken.toFixed(1)} 秒，超出所在节拍`);
    }
    // A speaking character must stay declared in the beat for retention.
    if (line.speakerKey && known.has(line.speakerKey) && !beat.subjects.includes(line.speakerKey)) {
      beat.subjects.push(line.speakerKey);
    }
    dialogueBeats.push({
      lineIndex,
      beatIndex,
      at: round3(at),
      delivery: clean(item.delivery, 200)
    });
  }
  dialogueBeats.sort((a, b) => a.lineIndex - b.lineIndex);

  return {
    summary: clean(raw.summary, 500),
    tone: clean(raw.tone, 500),
    subjects,
    beats,
    dialogueBeats,
    soundscape: clean(raw.soundscape, 400),
    music: clean(raw.music, 200) || 'N/A',
    warnings
  };
}

/** Re-check a stored direction against the refs available right now. */
export function normalizeDirectionForPrompt(direction, { shot, refs }) {
  return validateDirection(direction, { shot, refs });
}

/**
 * Identity of everything that makes a direction the right one for this shot.
 * A changed line (text or delivery), duration or reference range invalidates it.
 */
export function directionSignature(project, shot, refs) {
  return JSON.stringify([
    project?.style ?? '',
    project?.synopsis ?? '',
    shot?.prompt ?? '',
    Number(shot?.duration) || 0,
    shot?.framing ?? '',
    shot?.angle ?? '',
    shot?.movement ?? '',
    shot?.mood ?? '',
    (refs?.subjects ?? []).map((subject) => `${subject.key}:${subject.pictureStart}-${subject.pictureEnd}`).join('|'),
    shotDialogueLines(shot).map((line) => [line.speakerId ?? '', line.text, line.delivery ?? ''].join(':')).join('||')
  ]);
}

export class PromptDirector {
  constructor({ llm = null, config = {} } = {}) {
    this.llm = llm;
    this.enabled = Boolean(llm?.enabled) && config.promptDirector !== false;
    this.maxTokens = Number(config.directorMaxTokens) || 3072;
    this.timeoutMs = Number(config.directorTimeoutMs) || 30_000;
  }

  async direct({ project, shot, refs }) {
    if (!this.enabled) throw Object.assign(new Error('导演稿功能未启用'), { status: 503 });
    const messages = buildDirectorMessages({ project, shot, refs });
    let lastError = null;
    let lastContent = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const repair = attempt === 0 || !lastContent
          ? messages
          : [
            ...messages,
            { role: 'assistant', content: lastContent },
            {
              role: 'user',
              content: `上一次输出无法使用：${lastError?.message ?? '格式不正确'}。请只输出修正后的 JSON 对象，beats 必须覆盖整段时长，台词只能引用 lineIndex。`
            }
          ];
        const { content } = await this.llm.complete({
          messages: repair,
          temperature: attempt === 0 ? 0.4 : 0,
          maxTokens: this.maxTokens,
          timeoutMs: this.timeoutMs
        });
        lastContent = content;
        const direction = validateDirection(extractJson(content), { shot, refs });
        if (!direction) throw new Error('导演稿没有可用的 beats');
        return direction;
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError ?? new Error('导演稿生成失败');
  }
}
