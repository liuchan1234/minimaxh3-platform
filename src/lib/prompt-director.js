// Director pass: turns one storyboard shot into beat-level direction for the
// H3 prompt. The LLM never owns dialogue text — it only says which line lands
// on which beat and how it is delivered. Every number is re-validated against
// the shot and the resolved references before anything reaches the prompt.

import { extractJson, estimateSpeechSeconds, shotDialogueLines } from './drama-schema.js';
import { H3_TEMPLATE_VERSION } from './h3-template.js';

// Beats are timed performance phases inside ONE generation, not cuts. A 12s
// locked-off shot reads best with roughly one phase every 1.5s.
const MAX_BEATS = 8;
const MAX_ATTRIBUTES = 8;
const MAX_ATTRIBUTE_CHARS = 80;
const MAX_LOOK_CHARS = 260;
const CONTINUOUS_TRANSITION = 'continuous';
const isContinuous = (shot) => String(shot?.transition ?? '').trim().toLowerCase() === CONTINUOUS_TRANSITION;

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
 * Compact view of a neighbouring shot for the director. Only the fields that
 * inform coverage are included; the full prompt would swamp the context.
 */
function digestShot(shot) {
  if (!shot || typeof shot !== 'object') return null;
  return {
    index: shot.index ?? null,
    duration: Number(shot.duration) || 0,
    framing: shot.framing || '',
    angle: shot.angle || '',
    movement: shot.movement || '',
    transition: shot.transition || '',
    scene: shot.scene || '',
    visual_prompt: clean(shot.prompt, 500),
    dialogue: shotDialogueLines(shot).map((line) => clean(`${line.speakerName ? `${line.speakerName}: ` : ''}${line.text}`, 160))
  };
}

/**
 * Previous/next shot in storyboard order for the given shot. Used both to give
 * the director coverage context and to salt the direction signature, so a
 * changed neighbour invalidates a direction that was designed against it.
 */
export function neighborShots(project, shot) {
  const shots = [...(project?.shots ?? [])].sort((a, b) => (Number(a.index) || 0) - (Number(b.index) || 0));
  const position = shots.findIndex((item) => item.id === shot?.id);
  if (position < 0) return { previous: null, next: null };
  return {
    previous: shots[position - 1] ?? null,
    next: shots[position + 1] ?? null
  };
}

/**
 * Shape the director request. Dialogue is passed as data with an index and an
 * estimated duration; the model may place a line but may not rewrite it.
 */
export function buildDirectorMessages({ project, shot, refs, neighbors = null }) {
  const duration = Math.max(2, Number(shot.duration) || 6);
  const continuous = isContinuous(shot);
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

  const phaseTarget = Math.min(MAX_BEATS, Math.max(2, Math.round(duration / 1.5)));
  const beatRule = `- This generation is ONE continuous take, not a sequence of cuts. Beats are timed performance phases of that take: use 2-${phaseTarget} phases (absolute max ${MAX_BEATS}), cover 0 to ${duration} seconds with no gaps, and start the first phase at 0. Keep one camera setup, angle and location for the whole generation; a real cut belongs to a separate shot.${continuous ? ' This shot continues from the previous one; do not repeat its framing.' : ''}`;

  const system = `You are a drama director and H3 prompt writer. You plan ONE short vertical-video generation from a storyboard shot. Return one JSON object only, no Markdown, no commentary.

Rules:
- Write every descriptive field in English: summary, tone, look, attributes, camera, action, performance, soundscape and music. Do not write Chinese outside the dialogue text (which you never write at all). Before returning, verify there are no Han characters in any field you produce.
- Dialogue is data: never repeat, translate, paraphrase or invent dialogue text. Use lineIndex only.
- This generation lasts exactly ${duration} seconds. Every beat, timestamp, line and sentence must end by ${duration}s. Never state or imply a longer duration: no "N-second" phrases and no timestamps past ${duration}s.
${beatRule}
- camera: shot size, angle, lens/height, camera movement. action: only visible action. performance: facial expression, breathing, gaze, rhythm.
- Every subject that is visible in a beat must be listed in that beat's subjects, using its exact key.
- subjects[].attributes: 3-6 short, concrete, visible identity cues copied from the reference description (age, hair, clothing, build, distinguishing marks). Do not invent new costume or features.
- look is the photography of THIS shot, not a generic style. lens: focal length and depth of field. lighting: direction, quality, motivation and contrast. color: palette, temperature and grade. production_design: set dressing, props and surface texture. Write 1-2 concrete English sentences per field. Vary it from the neighbouring shots.
- Use NEIGHBORING_SHOTS to design coverage. Do not repeat the previous shot's framing + angle, and leave room for the next shot to cut. Shot/reverse-shot and inserts belong to separate shots; never add a cut inside this generation to fake them. This rule does not apply when this shot is continuous.
- dialogue_beats places each line once: lineIndex must be 0..${Math.max(0, lines.length - 1)}, beatIndex must point at an existing beat, at is seconds from the start of the generation. delivery is a short English performance note.
- summary is 1-2 English sentences; tone is the overall performance tone; soundscape is diegetic ambience; music is "N/A" unless non-diegetic music is explicitly required.
- No readable text anywhere in frame: no on-screen text, captions, subtitles, watermarks, signage, posters, screens, documents or labels. Keep walls and props free of lettering.

JSON shape:
{"summary":"...","tone":"...","look":{"lens":"...","lighting":"...","color":"...","production_design":"..."},"subjects":[{"key":"character:Name","attributes":["..."]}],"beats":[{"start":0,"end":3,"camera":"...","action":"...","performance":"...","subjects":["character:Name"]}],"dialogue_beats":[{"lineIndex":0,"beatIndex":0,"at":0.4,"delivery":"..."}],"soundscape":"...","music":"N/A"}`;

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
      transition: shot.transition || '',
      scene: shot.scene || '',
      props: Array.isArray(shot.props) ? shot.props : [],
      framing: shot.framing || '',
      angle: shot.angle || '',
      movement: shot.movement || '',
      mood: shot.mood || '',
      visual_prompt: shot.prompt || '',
      sound: shot.sound || ''
    }, null, 2),
    'NEIGHBORING_SHOTS',
    JSON.stringify({
      previous: digestShot(neighbors?.previous),
      next: digestShot(neighbors?.next)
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

  const rawLook = raw.look && typeof raw.look === 'object' && !Array.isArray(raw.look) ? raw.look : {};
  const look = {
    lens: clean(rawLook.lens ?? raw.lens, MAX_LOOK_CHARS),
    lighting: clean(rawLook.lighting ?? raw.lighting, MAX_LOOK_CHARS),
    color: clean(rawLook.color ?? rawLook.color_grade ?? raw.color ?? raw.color_grade, MAX_LOOK_CHARS),
    production_design: clean(
      rawLook.production_design ?? rawLook.productionDesign ?? raw.production_design ?? raw.productionDesign,
      MAX_LOOK_CHARS
    )
  };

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
    .sort((a, b) => a.start - b.start);

  if (!beats.length) return null;
  const rawBeatCount = beats.length;
  if (beats.length > MAX_BEATS) {
    // Merging the tail (instead of dropping it) keeps the prompt's timeline
    // covering the whole clip. Dropping beats would leave the final seconds
    // undescribed and silently shorten the action.
    const kept = beats.slice(0, MAX_BEATS);
    const tail = beats.slice(MAX_BEATS);
    const last = kept[kept.length - 1];
    for (const beat of tail) {
      last.end = Math.max(last.end, beat.end);
      if (beat.camera) last.camera = `${last.camera} ${beat.camera}`.trim();
      if (beat.action) last.action = `${last.action} ${beat.action}`.trim();
      if (beat.performance) last.performance = `${last.performance} ${beat.performance}`.trim();
      for (const key of beat.subjects) {
        if (!last.subjects.includes(key)) last.subjects.push(key);
      }
    }
    beats = kept;
    warnings.push(
      `第 ${shot?.index ?? '?'} 镜导演稿给了 ${rawBeatCount} 个时间阶段，已合并为 ${MAX_BEATS} 个，避免一镜内多次内切`
    );
  }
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
    // The director numbers beats in the reply, before any merge. A line that
    // sat in a merged tail beat moves to the last kept beat, keeping its time.
    if (beatIndex < 0 || beatIndex >= rawBeatCount) continue;
    const resolvedBeatIndex = Math.min(beatIndex, beats.length - 1);
    seen.add(lineIndex);
    const beat = beats[resolvedBeatIndex];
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
      beatIndex: resolvedBeatIndex,
      at: round3(at),
      delivery: clean(item.delivery, 200)
    });
  }
  dialogueBeats.sort((a, b) => a.lineIndex - b.lineIndex);

  const summary = clean(raw.summary, 500);
  const tone = clean(raw.tone, 500);
  const soundscape = clean(raw.soundscape, 400);
  const descriptive = [
    summary, tone, look.lens, look.lighting, look.color, look.production_design, soundscape,
    ...subjects.flatMap((item) => item.attributes),
    ...beats.flatMap((beat) => [beat.camera, beat.action, beat.performance])
  ];
  if (descriptive.some((value) => /[㐀-鿿]/.test(String(value ?? '')))) {
    warnings.push(`第 ${shot?.index ?? '?'} 镜导演稿的描述字段含中文，英文模板里会混入中文；建议重新生成提示词`);
  }

  return {
    formatVersion: Number(raw.formatVersion) || null,
    summary,
    tone,
    look,
    subjects,
    beats,
    dialogueBeats,
    soundscape,
    music: clean(raw.music, 200) || 'N/A',
    warnings
  };
}

/** Re-check a stored direction against the refs available right now. */
export function normalizeDirectionForPrompt(direction, { shot, refs }) {
  return validateDirection(direction, { shot, refs });
}

/**
 * Latest second mentioned anywhere in a raw director reply: beat ends,
 * dialogue timestamps, and timestamps/durations written into prose. The model
 * sometimes writes "a 14-second conclusion" into a 12-second shot; clamping
 * only the beat numbers leaves that prose intact, so the caller retries.
 */
export function latestScriptedSecond(raw) {
  if (!raw || typeof raw !== 'object') return 0;
  let latest = 0;
  const note = (value) => {
    if (Number.isFinite(value) && value >= 0 && value <= 1200) latest = Math.max(latest, value);
  };
  const texts = [raw.summary, raw.tone, raw.soundscape, raw.music];
  for (const beat of Array.isArray(raw.beats) ? raw.beats : []) {
    if (!beat || typeof beat !== 'object') continue;
    texts.push(beat.camera, beat.action, beat.performance);
  }
  for (const text of texts) {
    if (typeof text !== 'string') continue;
    for (const match of text.matchAll(/(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?/g)) {
      note(Number(match[1]) * 60 + Number(match[2]) + (match[3] ? Number(`0.${match[3]}`) : 0));
    }
    for (const match of text.matchAll(/(\d+(?:\.\d+)?)[\s-]*(?:seconds?|secs?|s)\b/gi)) {
      note(Number(match[1]));
    }
    for (const match of text.matchAll(/(\d+(?:\.\d+)?)\s*秒/g)) {
      note(Number(match[1]));
    }
  }
  for (const beat of Array.isArray(raw.beats) ? raw.beats : []) note(Number(beat?.end));
  const dialogue = Array.isArray(raw.dialogue_beats) ? raw.dialogue_beats
    : (Array.isArray(raw.dialogueBeats) ? raw.dialogueBeats : []);
  for (const line of dialogue) note(Number(line?.at));
  return latest;
}

const propSignature = (shot) => (Array.isArray(shot?.props) ? shot.props.join('|') : '');
const neighborSignature = (shot) => (shot
  ? [shot.index ?? '', shot.duration ?? '', shot.framing ?? '', shot.angle ?? '',
    shot.movement ?? '', shot.transition ?? '', shot.scene ?? '', propSignature(shot), shot.prompt ?? ''].join(':')
  : '');

/**
 * Identity of everything that makes a direction the right one for this shot.
 * A changed line (text or delivery), duration, reference range or neighbour
 * invalidates it, because coverage was designed against that context.
 */
export function directionSignature(project, shot, refs, neighbors = null) {
  return JSON.stringify([
    // Bumping the template invalidates every stored direction once, so old
    // Chinese director notes are re-written for the new structure.
    H3_TEMPLATE_VERSION,
    project?.style ?? '',
    project?.synopsis ?? '',
    shot?.prompt ?? '',
    Number(shot?.duration) || 0,
    shot?.framing ?? '',
    shot?.angle ?? '',
    shot?.movement ?? '',
    shot?.mood ?? '',
    shot?.transition ?? '',
    shot?.scene ?? '',
    propSignature(shot),
    neighborSignature(neighbors?.previous),
    neighborSignature(neighbors?.next),
    // The costume text is part of the input the director saw, and it may be
    // repeated in its subject attributes. A changed look therefore needs a new
    // pass instead of silently keeping the old clothes in the prompt.
    (refs?.subjects ?? []).map((subject) => [
      `${subject.key}:${subject.pictureStart}-${subject.pictureEnd}`,
      subject.description ?? ''
    ].join(':')).join('|'),
    shotDialogueLines(shot).map((line) => [line.speakerId ?? '', line.text, line.delivery ?? ''].join(':')).join('||')
  ]);
}

export class PromptDirector {
  constructor({ llm = null, config = {} } = {}) {
    this.llm = llm;
    this.enabled = Boolean(llm?.enabled) && config.promptDirector !== false;
    this.maxTokens = Number(config.directorMaxTokens) || 4096;
    this.timeoutMs = Number(config.directorTimeoutMs) || 45_000;
  }

  async direct({ project, shot, refs, neighbors = null }) {
    if (!this.enabled) throw Object.assign(new Error('导演稿功能未启用'), { status: 503 });
    const duration = Math.max(2, Number(shot?.duration) || 6);
    const messages = buildDirectorMessages({ project, shot, refs, neighbors });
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
              content: `上一次输出无法使用：${lastError?.message ?? '格式不正确'}。请只输出修正后的 JSON 对象，beats 必须覆盖 0 到 ${duration} 秒，任何时间戳、时长描述和台词都不得超过 ${duration} 秒，台词只能引用 lineIndex。`
            }
          ];
        const { content } = await this.llm.complete({
          messages: repair,
          temperature: attempt === 0 ? 0.4 : 0,
          maxTokens: this.maxTokens,
          timeoutMs: this.timeoutMs
        });
        lastContent = content;
        const raw = extractJson(content);
        const direction = validateDirection(raw, { shot, refs });
        if (!direction) throw new Error('导演稿没有可用的 beats');

        const overrun = latestScriptedSecond(raw) - duration;
        if (overrun > 0.25 && attempt === 0) {
          throw new Error(`时间轴写到 ${(duration + overrun).toFixed(1)} 秒，但本镜只有 ${duration} 秒`);
        }
        if (overrun > 0.25) {
          direction.warnings.push(
            `第 ${shot?.index ?? '?'} 镜导演稿写到 ${(duration + overrun).toFixed(1)} 秒，已按 ${duration} 秒截断`
          );
        }
        direction.formatVersion = H3_TEMPLATE_VERSION;
        return direction;
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError ?? new Error('导演稿生成失败');
  }
}
