import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { canonicalAspect, normalizeParams } from './workflow.js';
import { DEFAULT_PACING, normalizePacing, normalizeShotEdit, shotDialogueLines } from './drama-schema.js';
import { assetSig, buildShotPrompt, resolveShotReferences } from './drama-refs.js';
import { directionSignature } from './prompt-director.js';
import { projectStyle, resolveStyle } from './styles.js';
import { buildSubjectPrompt } from './asset-images.js';
import { archiveFolderFor } from './drama-archive.js';

const ACTIVE = new Set(['queued', 'running', 'assembling']);
const EDITABLE = new Set(['draft', 'paused', 'failed', 'canceled']);
const SHOT_ACTIVE = new Set(['uploading', 'submitting', 'generating', 'downloading']);
const DEFAULT_ASPECT = '9:16 (Portrait Widescreen)';

/** Manual workbench stages, in order. Nothing advances without a click. */
export const STAGES = ['storyboard', 'assets', 'prompts', 'external', 'videos', 'assembling', 'done'];
export const MANUAL_START_ERROR = '手动模式不自动开始：可以在平台点「一次生成全部镜头」，也可以复制提示词到 AI 视频工具生成后上传';
const STAGE_INDEX = new Map(STAGES.map((stage, index) => [stage, index]));

const KIND_LABEL = { character: '角色', scene: '场景', prop: '道具' };

const bad = (status, message) => Object.assign(new Error(message), { status });

function normalizeProjectParams(input = {}) {
  const aspect = canonicalAspect(input.aspect_ratio, DEFAULT_ASPECT);
  const params = normalizeParams({ ...input, aspect_ratio: aspect, duration: 6 });
  return {
    aspect_ratio: params.aspect_ratio,
    megapixels: params.megapixels,
    steps: params.steps,
    scheduler: params.scheduler,
    sampler: params.sampler,
    lora1: params.lora1,
    lora2: params.lora2,
    tau: params.tau
  };
}

const randomSeed = () => Math.floor(Math.random() * 2 ** 48);

/** Fields a user can edit; used to decide whether a prompt record is stale. */
function shotSignature(shot) {
  return JSON.stringify([
    shot.prompt, shot.duration, shot.dialogue, shot.sound,
    shot.framing ?? '', shot.angle ?? '', shot.movement ?? '', shot.mood ?? '',
    shot.speakerId ?? '',
    shot.characterIds ?? [], shot.subjectKeys ?? [], shot.promptFinal ?? '',
    Array.isArray(shot.dialogueLines) ? shot.dialogueLines : null
  ]);
}

/** Run `worker` over `items` with at most `limit` in flight. */
async function mapLimit(items, limit, worker) {
  const list = Array.isArray(items) ? items : [];
  const size = Math.max(1, Number(limit) || 1);
  const results = new Array(list.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(size, list.length) }, async () => {
    while (cursor < list.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(list[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

/** Same-name lookup used by approval and auto-approval. */
function assetForSubject(characters, subject) {
  if (!subject) return null;
  if (subject.libraryId) {
    const bound = characters.get(subject.libraryId);
    if (bound) return bound;
  }
  return characters.findByName(subject.name, subject.kind);
}

/**
 * Does any shot actually use this plan subject? The storyboard plan records
 * `usedInShots`, but plans built by older clients (or by hand) may only carry
 * the shot-side bindings, so fall back to those rather than treating a used
 * character as unused and skipping its still.
 */
function subjectUsed(project, subject, asset = null) {
  if ((subject?.usedInShots ?? []).length) return true;
  const ids = new Set([subject?.libraryId, asset?.id].filter(Boolean));
  for (const shot of project.shots ?? []) {
    if ((shot.subjectKeys ?? []).includes(subject.key)) return true;
    for (const id of ids) {
      if ((shot.characterIds ?? []).includes(id)) return true;
    }
  }
  return false;
}

/** Project persistence, state machine, run validation and restart reconciliation. */
export class DramaManager {
  constructor({ store, characters, config, promptDirector = null }) {
    this.store = store;
    this.characters = characters;
    this.config = config;
    this.drama = config.drama ?? {};
    this.promptDirector = promptDirector;
    this.projects = [];
  }

  async init() {
    await fsp.mkdir(this.store.path('drama', 'clips'), { recursive: true });
    await fsp.mkdir(this.store.path('drama', 'final'), { recursive: true });
    // Uploaded mp4s land here first; anything left is from a crashed request.
    await fsp.rm(this.store.path('drama', '.tmp'), { recursive: true, force: true });
    await fsp.mkdir(this.store.path('drama', '.tmp'), { recursive: true });
    const data = await this.store.readJson('drama.json', { projects: [] });
    this.projects = Array.isArray(data?.projects) ? data.projects : [];
    await this.reconcile();
  }

  /** H3 accepts at most three ref_audios; a disabled switch means none. */
  audioRefLimit() {
    return this.drama.voiceRefs === false ? 0 : 3;
  }

  /** After a restart, never auto-resume: mark projects paused and shots interrupted. */
  async reconcile() {
    let changed = false;
    for (const project of this.projects) {
      if (ACTIVE.has(project.status)) {
        project.status = 'paused';
        project.error = '服务重启，已暂停；点「继续」从未完成的镜头接着生成';
        project.jobId = null;
        changed = true;
      }
      for (const shot of project.shots ?? []) {
        if (SHOT_ACTIVE.has(shot.status)) {
          shot.status = 'interrupted';
          shot.error = '服务重启，等待继续';
          shot.finishedAt = null;
          changed = true;
        }
      }
    }
    if (changed) await this.persist();
  }

  persist() {
    return this.store.writeJson('drama.json', { version: 1, projects: this.projects });
  }

  get(id) {
    return this.projects.find((project) => project.id === id) ?? null;
  }

  list() {
    return [...this.projects]
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .map((project) => this.summary(project));
  }

  isCharacterReferenced(id) {
    return this.projects.some((project) => (
      (project.characterIds ?? []).includes(id)
      || (project.assetPlan?.subjects ?? []).some((subject) => subject.libraryId === id)
    ));
  }

  stageOf(project) {
    if (project.status === 'done' || project.result) return 'done';
    if (project.status === 'assembling') return 'assembling';
    return project.stage ?? 'storyboard';
  }

  totalDuration(project) {
    return (project.shots ?? []).reduce((sum, shot) => sum + (Number(shot.duration) || 0), 0);
  }

  progress(project) {
    const shots = project.shots ?? [];
    return {
      completed: shots.filter((shot) => shot.status === 'done').length,
      total: shots.length
    };
  }

  estimate(project) {
    const pending = (project.shots ?? []).filter((shot) => shot.status !== 'done');
    const gpuSeconds = pending.reduce((sum, shot) => sum + (Number(shot.duration) || 0) * 32 + 20, 0);
    const hourlyUsd = Number(this.config.hourlyUsd) || 0;
    return {
      gpuMinutes: Math.ceil(gpuSeconds / 60),
      usd: Number(((gpuSeconds / 3600) * hourlyUsd).toFixed(2))
    };
  }

  summary(project) {
    return {
      id: project.id,
      title: project.title,
      status: project.status,
      mode: project.mode === 'auto' ? 'auto' : 'manual',
      stage: this.stageOf(project),
      pacing: project.pacing ?? DEFAULT_PACING,
      estimatedSeconds: project.estimatedSeconds ?? null,
      error: project.error ?? null,
      progress: this.progress(project),
      totalDuration: this.totalDuration(project),
      estimate: this.estimate(project),
      hasFinal: Boolean(project.result),
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      finishedAt: project.finishedAt ?? null
    };
  }

  /** Pull the current library records into the project (uploads happen after create). */
  async refreshAssets(project) {
    const ids = new Set(project.characterIds ?? []);
    const max = this.drama.maxCharacters ?? 12;
    let approvalChanged = false;
    // An approved still that was deleted (or came from a record the subject
    // is no longer bound to) must be forgotten, or the shot would keep
    // referencing a picture that no longer exists.
    const keepApproval = (subject, asset) => {
      if (!subject.approvedImageId) return;
      if ((asset?.images ?? []).some((image) => image.id === subject.approvedImageId)) return;
      subject.approvedImageId = null;
      approvalChanged = true;
    };
    for (const subject of project.assetPlan?.subjects ?? []) {
      if (subject.libraryId) {
        const bound = this.characters.get(subject.libraryId);
        if (bound) {
          // The cap applies to newly discovered bindings only; projects created
          // before it was enforced keep the assets they already use.
          if (ids.has(subject.libraryId) || ids.size < max) ids.add(subject.libraryId);
          keepApproval(subject, bound);
          continue;
        }
        // The library record was deleted: drop the dangling id and try by name.
        subject.libraryId = null;
      }
      const match = this.characters.findByName(subject.name, subject.kind);
      if (match && (ids.has(match.id) || ids.size < max)) {
        subject.libraryId = match.id;
        ids.add(match.id);
      }
      keepApproval(subject, match);
    }

    const snapshot = this.characters.snapshot([...ids]);
    const signature = (list) => list
      .map((asset) => [
        `${asset.id}:${asset.kind}:${asset.sheetLayout}`,
        (asset.images ?? []).map((image) => image.id).join(','),
        (asset.audios ?? []).map((audio) => audio.id).join(',')
      ].join(':'))
      .join('|');
    if (!approvalChanged && signature(snapshot) === signature(project.characters ?? [])) return project;

    project.characters = snapshot;
    project.characterIds = [...ids].filter((id) => snapshot.some((asset) => asset.id === id));
    project.updatedAt = Date.now();
    await this.persist();
    return project;
  }

  /** Asset plan with live library matches, so uploads show up without re-analysis. */
  assetPlanView(project) {
    const assets = Array.isArray(project.characters) ? project.characters : [];
    const byId = new Map(assets.map((asset) => [asset.id, asset]));
    const byName = new Map(assets.map((asset) => [`${asset.kind}:${asset.name.toLowerCase()}`, asset]));
    const style = projectStyle(project);

    const subjects = (project.assetPlan?.subjects ?? []).map((subject) => {
      const asset = (subject.libraryId && byId.get(subject.libraryId))
        || byName.get(`${subject.kind}:${subject.name.toLowerCase()}`)
        || null;
      const images = (asset?.images ?? []).map((image) => ({
        id: image.id,
        view: image.view ?? '',
        originalName: image.originalName ?? '',
        url: `/api/characters/${asset.id}/images/${encodeURIComponent(image.storedName)}`
      }));
      const audios = (asset?.audios ?? []).map((audio) => ({
        id: audio.id,
        originalName: audio.originalName ?? '',
        url: `/api/characters/${asset.id}/audios/${encodeURIComponent(audio.storedName)}`
      }));
      const approved = Boolean(
        subject.approvedImageId && images.some((image) => image.id === subject.approvedImageId)
      );
      const used = subjectUsed(project, subject, asset);
      const item = {
        key: subject.key,
        kind: subject.kind,
        name: subject.name,
        description: subject.description ?? '',
        imagePrompt: subject.imagePrompt ?? '',
        // A deleted library record must not keep a dangling binding visible:
        // the UI would offer a checkbox the server would strip on save.
        libraryId: asset?.id ?? null,
        sheet: Boolean(subject.sheet),
        sheetLayout: subject.sheetLayout ?? '',
        sheetViews: subject.sheetViews ?? [],
        requiredViews: subject.requiredViews ?? [],
        usedInShots: subject.usedInShots ?? [],
        used,
        inLibrary: Boolean(asset),
        hasImage: images.length > 0,
        imageCount: images.length,
        hasAudio: audios.length > 0,
        audioCount: audios.length,
        missing: used && images.length === 0,
        approvalRequired: Boolean(project.assetApprovalRequired && subject.kind === 'character'),
        approvedImageId: approved ? subject.approvedImageId : null,
        approved,
        images,
        audios
      };
      // A per-project override wins verbatim; otherwise show the exact text
      // the image runner will submit, style line and layout boilerplate
      // included. The raw storyboard `imagePrompt` is only the per-subject
      // description, so it is not what the UI should present as "the prompt".
      const override = String(subject.promptOverride ?? '').trim();
      item.imagePromptFinal = override || buildSubjectPrompt(item, { style: style.text });
      item.imagePromptCustom = Boolean(override);
      item.imageNegative = style.negative;
      return item;
    });

    const missing = subjects.filter((subject) => subject.missing);
    // Legacy projects never required approval; only new ones block the gate.
    const unapproved = project.assetApprovalRequired
      ? subjects.filter((subject) => subject.approvalRequired && subject.hasImage
        && !subject.approved && subject.used)
      : [];
    return {
      subjects,
      missing,
      unapproved,
      summary: {
        total: subjects.length,
        withImage: subjects.filter((subject) => subject.hasImage).length,
        missing: missing.length,
        approved: subjects.filter((subject) => subject.approved).length,
        unapproved: unapproved.length
      }
    };
  }

  publicView(project) {
    const assets = Array.isArray(project.characters) ? project.characters : [];
    const shots = (project.shots ?? []).map((shot) => {
      const refs = resolveShotReferences(project, shot, {
        perCharacter: this.drama.characterImagesPerShot ?? 2,
        maxImages: 9,
        maxAudios: this.audioRefLimit()
      });
      const references = (refs.subjects ?? []).map((subject) => ({
        key: subject.key,
        name: subject.name,
        kind: subject.kind,
        pictureStart: subject.pictureStart,
        pictureEnd: subject.pictureEnd,
        images: refs.images
          .filter((image) => image.subjectKey === subject.key)
          .map((image) => ({
            id: image.id,
            url: image.characterId
              ? `/api/characters/${image.characterId}/images/${encodeURIComponent(image.storedName)}`
              : null
          }))
      }));
      const speaker = assets.find((asset) => asset.id === shot.speakerId);
      const storedAssets = Array.isArray(shot.promptAssets) ? shot.promptAssets : [];
      // Prompt records written before imageIds existed only carry numbering;
      // comparing them against ids would mark every old project stale.
      const assetsDrifted = storedAssets.length
        ? (storedAssets.every((asset) => Array.isArray(asset.imageIds))
          ? assetSig(storedAssets) !== assetSig(refs.subjects)
          : assetSig(storedAssets, { imageIds: false }) !== assetSig(refs.subjects, { imageIds: false }))
        : false;
      return {
        id: shot.id,
        index: shot.index,
        status: shot.status,
        prompt: shot.prompt,
        dialogue: shot.dialogue ?? '',
        dialogueLines: shotDialogueLines(shot).map((line, lineIndex) => ({
          ...line,
          index: lineIndex,
          speakerName: line.speakerName || assets.find((asset) => asset.id === line.speakerId)?.name || ''
        })),
        sound: shot.sound ?? '',
        duration: shot.duration,
        seed: shot.seed,
        framing: shot.framing ?? '',
        angle: shot.angle ?? '',
        movement: shot.movement ?? '',
        transition: shot.transition ?? '',
        mood: shot.mood ?? '',
        characterIds: shot.characterIds ?? [],
        subjectKeys: shot.subjectKeys ?? [],
        speakerId: shot.speakerId ?? null,
        speakerName: speaker?.name ?? '',
        characterNames: assets
          .filter((asset) => (shot.characterIds ?? []).includes(asset.id) && asset.kind === 'character')
          .map((asset) => asset.name),
        references,
        referenceWarnings: refs.warnings ?? [],
        promptFinal: shot.promptFinal ?? '',
        promptSource: shot.promptSource ?? null,
        promptUpdatedAt: shot.promptUpdatedAt ?? null,
        hasDirection: Boolean(shot.direction),
        directionUpdatedAt: shot.directionUpdatedAt ?? null,
        promptStale: Boolean(
          shot.promptFinal && shot.promptUpdatedAt
          && (
            shot.promptUpdatedAt < (shot.updatedAt ?? 0)
            // Adding or removing a reference image renumbers <Picture N>, so a
            // prompt built before that no longer matches the shot's refs.
            || assetsDrifted
          )
        ),
        promptAssets: shot.promptAssets ?? [],
        attempts: shot.attempts ?? 0,
        comfyPromptId: shot.comfyPromptId ?? null,
        error: shot.error ?? null,
        result: shot.result ?? null,
        streamUrl: shot.status === 'done' ? `/api/drama/projects/${project.id}/shots/${shot.id}/stream` : null,
        downloadUrl: shot.status === 'done' ? `/api/drama/projects/${project.id}/shots/${shot.id}/download` : null
      };
    });

    return {
      id: project.id,
      title: project.title,
      story: project.story,
      synopsis: project.synopsis,
      style: project.style,
      stylePreset: project.stylePreset ?? '',
      styleExtra: project.styleExtra ?? '',
      status: project.status,
      mode: project.mode === 'auto' ? 'auto' : 'manual',
      stage: this.stageOf(project),
      stages: STAGES,
      error: project.error ?? null,
      warnings: project.warnings ?? [],
      params: project.params,
      pacing: project.pacing ?? DEFAULT_PACING,
      estimatedSeconds: project.estimatedSeconds ?? null,
      targetSeconds: project.targetSeconds ?? null,
      characterIds: project.characterIds,
      characters: project.characters,
      assetApprovalRequired: Boolean(project.assetApprovalRequired),
      assetPlan: this.assetPlanView(project),
      shots,
      progress: this.progress(project),
      totalDuration: this.totalDuration(project),
      // Real length of what has actually been uploaded: per-shot tolerance in
      // clipProbeError is generous, so the sum can drift past maxProjectSeconds.
      uploadedDuration: Number(
        (project.shots ?? []).reduce(
          (sum, shot) => sum + (shot.status === 'done' ? Number(shot.result?.duration) || 0 : 0),
          0
        ).toFixed(2)
      ),
      estimate: this.estimate(project),
      runNumber: project.runNumber ?? 0,
      jobId: project.jobId ?? null,
      result: project.result ? {
        size: project.result.size,
        duration: project.result.duration,
        width: project.result.width,
        height: project.result.height,
        streamUrl: `/api/drama/projects/${project.id}/final/stream`,
        downloadUrl: `/api/drama/projects/${project.id}/final/download`
      } : null,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
      startedAt: project.startedAt ?? null,
      finishedAt: project.finishedAt ?? null
    };
  }

  async create({
    story,
    title = '',
    characterIds = [],
    params = {},
    storyboard,
    mode = 'auto',
    pacing = DEFAULT_PACING,
    targetSeconds = 0,
    stylePreset = '',
    styleExtra = ''
  } = {}) {
    const text = String(story ?? '').trim();
    const maxStory = this.config.maxStoryChars ?? 12_000;
    if (!text) throw bad(400, '故事文本不能为空');
    if (text.length > maxStory) throw bad(400, `故事长度超过 ${maxStory} 字`);

    const ids = [...new Set((Array.isArray(characterIds) ? characterIds : []).map(String))];
    if (ids.length > (this.config.drama?.maxCharacters ?? 6)) {
      throw bad(400, `最多选择 ${this.config.drama?.maxCharacters ?? 6} 个角色`);
    }
    for (const id of ids) {
      if (!this.characters.get(id)) throw bad(400, '选中的角色不存在，请刷新角色库');
    }

    const snapshot = this.characters.snapshot(ids);
    // A chosen preset wins over whatever the storyboard model wrote: the whole
    // episode (assets, shots, video) has to render in one look.
    const style = resolveStyle(stylePreset, styleExtra);
    const now = Date.now();
    const shots = (storyboard?.shots ?? []).map((shot, index) => ({
      id: crypto.randomUUID(),
      index: index + 1,
      status: 'pending',
      prompt: shot.prompt,
      dialogue: shot.dialogue ?? '',
      // New storyboards carry dialogueLines; a hand-written one that only has
      // `dialogue` becomes a single line instead of being read as "silent".
      dialogueLines: Array.isArray(shot.dialogueLines) && shot.dialogueLines.length
        ? shot.dialogueLines
        : (String(shot.dialogue ?? '').trim()
          ? [{ speakerId: shot.speakerId ?? null, speakerName: '', text: shot.dialogue, delivery: '' }]
          : []),
      sound: shot.sound ?? '',
      duration: shot.duration,
      seed: randomSeed(),
      framing: shot.framing ?? '',
      angle: shot.angle ?? '',
      movement: shot.movement ?? '',
      transition: shot.transition ?? '',
      mood: shot.mood ?? '',
      speakerId: shot.speakerId ?? null,
      characterIds: (shot.characterIds ?? []).filter((id) => snapshot.some((char) => char.id === id)),
      subjectKeys: Array.isArray(shot.subjectKeys) ? shot.subjectKeys : [],
      promptFinal: '',
      promptSource: null,
      promptUpdatedAt: null,
      promptAssets: [],
      direction: null,
      directionSig: null,
      directionUpdatedAt: null,
      attempts: 0,
      comfyPromptId: null,
      startedAt: null,
      finishedAt: null,
      error: null,
      result: null,
      updatedAt: now
    }));

    const wantedTitle = String(title ?? '').trim().slice(0, 60);
    const project = {
      id: crypto.randomUUID(),
      title: wantedTitle || storyboard?.title || text.slice(0, 60) || '未命名短剧',
      story: text,
      synopsis: storyboard?.synopsis ?? '',
      style: style.text || String(storyboard?.style ?? '').slice(0, 1000),
      // Kept so switching back to "智能" restores what the storyboard wrote.
      styleAuto: String(storyboard?.style ?? '').slice(0, 1000),
      stylePreset: style.presetId,
      styleExtra: style.extra,
      status: 'draft',
      mode: mode === 'auto' ? 'auto' : 'manual',
      stage: 'storyboard',
      pacing: normalizePacing(storyboard?.pacing ?? pacing),
      estimatedSeconds: Number(storyboard?.estimatedSeconds) > 0
        ? Math.round(Number(storyboard.estimatedSeconds))
        : null,
      targetSeconds: Number(targetSeconds) > 0 ? Math.min(Number(targetSeconds), this.drama.maxProjectSeconds ?? 120) : null,
      jobId: null,
      runNumber: 0,
      params: normalizeProjectParams(params),
      characterIds: ids,
      characters: snapshot,
      // New projects must accept one still per used character before prompts.
      // Projects created before this flag existed keep using every image.
      assetApprovalRequired: true,
      assetPlan: {
        subjects: Array.isArray(storyboard?.assetPlan?.subjects)
          ? storyboard.assetPlan.subjects
          : []
      },
      shots,
      warnings: storyboard?.warnings ?? [],
      result: null,
      error: null,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null
    };
    // Folder in the R2 library for this project's clips and final film. Stored
    // now so a later rename does not split the archive in two.
    archiveFolderFor(project);
    project.estimate = this.estimate(project);

    this.projects.push(project);
    await this.persist();
    return project;
  }

  assertEditable(project) {
    if (!EDITABLE.has(project.status)) {
      throw bad(409, '正在生成的项目不能编辑，请先取消');
    }
  }

  async update(project, patch = {}) {
    this.assertEditable(project);

    if (patch.title !== undefined) {
      const title = String(patch.title).trim().slice(0, 120);
      if (!title) throw bad(400, '标题不能为空');
      project.title = title;
    }
    if (patch.pacing !== undefined) project.pacing = normalizePacing(patch.pacing);
    if (patch.synopsis !== undefined) project.synopsis = String(patch.synopsis).trim().slice(0, 1000);
    if (patch.stylePreset !== undefined || patch.styleExtra !== undefined) {
      const style = resolveStyle(
        patch.stylePreset !== undefined ? patch.stylePreset : project.stylePreset,
        patch.styleExtra !== undefined ? patch.styleExtra : project.styleExtra
      );
      project.stylePreset = style.presetId;
      project.styleExtra = style.extra;
      // Empty preset text means "back to auto": restore what the storyboard wrote.
      project.style = style.text || project.styleAuto || '';
    }
    if (patch.style !== undefined) {
      // Editing the text itself is a custom style: drop the preset so the next
      // asset render cannot silently overwrite the user's wording.
      project.style = String(patch.style).trim().slice(0, 1000);
      project.stylePreset = '';
      project.styleExtra = '';
    }
    if (patch.params !== undefined) project.params = normalizeProjectParams({ ...project.params, ...patch.params });

    if (patch.characterIds !== undefined) {
      if ((project.shots ?? []).some((shot) => shot.status === 'done')) {
        throw bad(409, '已有完成的镜头，不能再修改角色');
      }
      const ids = [...new Set((Array.isArray(patch.characterIds) ? patch.characterIds : []).map(String))];
      if (ids.length > (this.drama.maxCharacters ?? 6)) {
        throw bad(400, `最多选择 ${this.drama.maxCharacters ?? 6} 个角色`);
      }
      for (const id of ids) {
        if (!this.characters.get(id)) throw bad(400, '选中的角色不存在，请刷新角色库');
      }
      project.characterIds = ids;
      project.characters = this.characters.snapshot(ids);
      const allowed = new Set(ids);
      for (const shot of project.shots ?? []) {
        shot.characterIds = (shot.characterIds ?? []).filter((id) => allowed.has(id));
      }
    }

    if (patch.shots !== undefined) {
      if (!Array.isArray(patch.shots) || patch.shots.length === 0) throw bad(400, '至少保留一个镜头');
      if (patch.shots.length > (this.drama.maxShots ?? 10)) {
        throw bad(400, `最多 ${this.drama.maxShots ?? 10} 个镜头`);
      }
      const byId = new Map((project.shots ?? []).map((shot) => [shot.id, shot]));
      const used = new Set();
      const next = [];

      for (const [index, incoming] of patch.shots.entries()) {
        if (!incoming || typeof incoming !== 'object') throw bad(400, `第 ${index + 1} 个镜头格式不正确`);
        const existing = incoming.id ? byId.get(incoming.id) : null;
        const normalized = normalizeShotEdit(incoming, {
          characters: project.characters,
          subjects: project.assetPlan?.subjects ?? [],
          existing,
          index,
          maxShotSeconds: this.drama.maxShotSeconds
        });

        if (existing?.status === 'done') {
          if (used.has(existing.id)) throw bad(400, '镜头重复');
          used.add(existing.id);
          next.push({ ...existing, index: index + 1 });
          continue;
        }

        const shot = existing ?? {
          id: crypto.randomUUID(),
          status: 'pending',
          attempts: 0,
          comfyPromptId: null,
          startedAt: null,
          finishedAt: null,
          error: null,
          result: null,
          promptFinal: '',
          promptSource: null,
          promptUpdatedAt: null,
          promptAssets: [],
          direction: null,
          directionSig: null,
          directionUpdatedAt: null
        };
        const before = shotSignature(shot);
        const previousFinal = shot.promptFinal ?? '';
        Object.assign(shot, normalized, {
          index: index + 1,
          status: 'pending',
          error: null,
          result: null
        });
        const now = Date.now();
        if (shotSignature(shot) !== before) {
          shot.updatedAt = now;
          // The beat sheet was written for the old text/duration/refs; keeping
          // it would silently describe a shot the user no longer has.
          shot.direction = null;
          shot.directionSig = null;
          shot.directionUpdatedAt = null;
        }
        if ((shot.promptFinal ?? '') !== previousFinal) {
          shot.promptSource = shot.promptFinal ? 'edited' : null;
          shot.promptUpdatedAt = shot.promptFinal ? now : null;
        }
        next.push(shot);
      }

      for (const shot of project.shots ?? []) {
        if (shot.status === 'done' && !used.has(shot.id)) {
          throw bad(409, '已完成的镜头不能删除');
        }
      }

      project.shots = next;
    }

    if (project.shots?.length > (this.drama.maxShots ?? 10)) {
      throw bad(400, `最多 ${this.drama.maxShots ?? 10} 个镜头`);
    }
    project.updatedAt = Date.now();
    project.estimate = this.estimate(project);
    await this.persist();
    return project;
  }

  /** Bind a plan subject to an existing library asset (确认映射). */
  async mapAsset(project, subjectKey, libraryId, { internal = false } = {}) {
    // Asset-image generation binds library records while a project is already
    // queued for the auto runner, which the normal edit guard would reject.
    if (!internal) this.assertEditable(project);
    const subject = (project.assetPlan?.subjects ?? []).find((item) => item.key === subjectKey);
    if (!subject) throw bad(404, '资产清单里没有这一项');

    if (libraryId === null || libraryId === '') {
      subject.libraryId = null;
      // The approved still belonged to the old record; it cannot carry over.
      subject.approvedImageId = null;
    } else {
      const asset = this.characters.get(libraryId);
      if (!asset) throw bad(400, '资产不存在，请刷新资产库');
      const kind = asset.kind ?? 'character';
      if (kind !== subject.kind) {
        throw bad(400, `「${asset.name}」是${KIND_LABEL[kind] ?? '资产'}，不能映射到${KIND_LABEL[subject.kind]}`);
      }
      if (subject.libraryId !== asset.id) subject.approvedImageId = null;
      const max = this.drama.maxCharacters ?? 12;
      if (!internal && !(project.characterIds ?? []).includes(asset.id) && (project.characterIds ?? []).length >= max) {
        throw bad(400, `最多 ${max} 个资产；先从项目里取消一个再映射`);
      }
      subject.libraryId = asset.id;
      if (!(project.characterIds ?? []).includes(asset.id)) {
        project.characterIds = [...(project.characterIds ?? []), asset.id];
      }
      project.characters = this.characters.snapshot(project.characterIds);
    }

    project.updatedAt = Date.now();
    await this.persist();
    return project;
  }

  /**
   * Replace the generated image prompt for one plan subject. Empty restores
   * the automatic prompt, which also means the full-film style applies again.
   */
  async saveAssetPrompt(project, subjectKey, promptOverride) {
    this.assertEditable(project);
    const subject = (project.assetPlan?.subjects ?? []).find((item) => item.key === subjectKey);
    if (!subject) throw bad(404, '资产清单里没有这一项');
    const prompt = String(promptOverride ?? '').trim().slice(0, 4000);
    if (prompt) subject.promptOverride = prompt;
    else delete subject.promptOverride;
    project.updatedAt = Date.now();
    await this.persist();
    return project;
  }

  /**
   * Accept one still as the character's look. Only that picture is handed to
   * H3 for this character, so a later upload cannot silently change the face.
   */
  async approveAssetImage(project, subjectKey, imageId, { internal = false } = {}) {
    if (!internal) this.assertEditable(project);
    const subject = (project.assetPlan?.subjects ?? []).find((item) => item.key === subjectKey);
    if (!subject) throw bad(404, '资产清单里没有这一项');
    const asset = assetForSubject(this.characters, subject);
    if (!asset) throw bad(400, '这个资产还没有绑定角色库记录，请先生成或上传图片');
    if (asset.kind !== subject.kind) {
      throw bad(400, `「${asset.name}」不是${KIND_LABEL[subject.kind] ?? '该类型资产'}`);
    }
    const image = (asset.images ?? []).find((item) => item.id === imageId);
    if (!image) throw bad(400, '这张图不属于该资产，请刷新后重试');

    subject.libraryId = asset.id;
    subject.approvedImageId = image.id;
    if (asset.kind === 'character' && !(project.characterIds ?? []).includes(asset.id)) {
      const max = this.drama.maxCharacters ?? 12;
      if ((project.characterIds ?? []).length >= max) {
        throw bad(400, `最多 ${max} 个资产；先从项目里取消一个再采用`);
      }
      project.characterIds = [...(project.characterIds ?? []), asset.id];
      project.characters = this.characters.snapshot(project.characterIds);
    }
    project.updatedAt = Date.now();
    await this.persist();
    return project;
  }

  /**
   * Auto mode has no human to click 采用: take the newest image for every used
   * character that still has none. Manual projects keep waiting for the click.
   */
  async ensureAutoApprovals(project) {
    if (project.mode !== 'auto' || !project.assetApprovalRequired) return project;
    let changed = false;
    for (const subject of project.assetPlan?.subjects ?? []) {
      if (subject.kind !== 'character') continue;
      const asset = assetForSubject(this.characters, subject);
      if (!subjectUsed(project, subject, asset)) continue;
      const images = asset?.images ?? [];
      if (!images.length) continue;
      if (images.some((image) => image.id === subject.approvedImageId)) continue;
      subject.libraryId = asset.id;
      subject.approvedImageId = images[images.length - 1].id;
      changed = true;
    }
    if (!changed) return project;
    project.updatedAt = Date.now();
    await this.persist();
    return project;
  }

  /** Compose and store final prompts for one shot or the whole project. */
  async generatePrompts(project, { shotId = null, force = false } = {}) {
    this.assertEditable(project);
    await this.refreshAssets(project);
    if (!force) {
      const { unapproved } = this.assetPlanView(project);
      if (unapproved.length) {
        const names = unapproved.slice(0, 4).map((subject) => `角色「${subject.name}」`).join('、');
        throw bad(400, `还有 ${unapproved.length} 个角色没有采用定妆图：${names}。先回到「角色与场景图」，点图片下的「用这张」`);
      }
    }

    const candidates = (project.shots ?? []);
    if (shotId) {
      const requested = candidates.find((shot) => shot.id === shotId);
      if (!requested) throw bad(404, '镜头不存在');
      // A shot with a returned clip is locked: README promises the prompt only
      // unlocks after the video is deleted, so the API must refuse as well.
      if (requested.status === 'done') {
        throw bad(409, '这一镜已经回传视频，提示词已锁定；先删除视频再重新生成');
      }
    }
    const shots = shotId
      ? candidates.filter((shot) => shot.id === shotId)
      : candidates.filter((shot) => shot.status !== 'done');
    if (!candidates.length) throw bad(404, '镜头不存在');

    const now = Date.now();
    const warnings = [];
    const directorOn = Boolean(this.promptDirector?.enabled);
    const prepared = shots.map((shot) => ({
      shot,
      refs: resolveShotReferences(project, shot, {
        perCharacter: this.drama.characterImagesPerShot ?? 2,
        maxImages: 9,
        maxAudios: this.audioRefLimit()
      })
    }));

    if (directorOn) {
      await mapLimit(prepared, this.drama.directorConcurrency ?? 2, async ({ shot, refs }) => {
        try {
          const direction = await this.promptDirector.direct({ project, shot, refs });
          shot.direction = direction;
          shot.directionSig = directionSignature(project, shot, refs);
          shot.directionUpdatedAt = Date.now();
        } catch (err) {
          shot.direction = null;
          shot.directionSig = null;
          shot.directionUpdatedAt = null;
          warnings.push(`第 ${shot.index} 镜导演稿生成失败，已回退模板：${err.message}`);
        }
      });
    }

    for (const { shot, refs } of prepared) {
      const built = buildShotPrompt(project, shot, {
        perCharacter: this.drama.characterImagesPerShot ?? 2,
        maxImages: 9,
        maxAudios: this.audioRefLimit(),
        direction: shot.direction ?? null
      });
      shot.promptFinal = built.promptFinal;
      shot.promptSource = shot.direction ? 'director' : 'auto';
      shot.promptUpdatedAt = now;
      shot.promptAssets = built.assets;
      warnings.push(...built.refs.warnings, ...(shot.direction?.warnings ?? []));
    }

    if (shots.length && (STAGE_INDEX.get(this.stageOf(project)) ?? 0) < (STAGE_INDEX.get('prompts') ?? 0)) {
      project.stage = 'prompts';
    }
    project.updatedAt = now;
    await this.persist();
    return { project, warnings: [...new Set(warnings)] };
  }

  /** Explicit stage confirmation; nothing advances on its own. */
  async confirmStage(project, stage, { force = false } = {}) {
    this.assertEditable(project);
    if (!STAGE_INDEX.has(stage)) throw bad(400, '未知的阶段');
    if (['assembling', 'done'].includes(stage)) {
      throw bad(400, '合成阶段由「合成成片」自动进入');
    }
    const target = STAGE_INDEX.get(stage);

    if (target >= STAGE_INDEX.get('assets') && !(project.shots ?? []).length) {
      throw bad(400, '还没有分镜');
    }
    if (target >= STAGE_INDEX.get('prompts') && !force) {
      const plan = this.assetPlanView(project);
      const missing = plan.missing;
      if (missing.length) {
        const names = missing.slice(0, 4)
          .map((subject) => `${KIND_LABEL[subject.kind] ?? '资产'}「${subject.name}」`)
          .join('、');
        throw bad(400, `还有 ${missing.length} 个资产没有图片：${names}。补齐后再确认`);
      }
      if (plan.unapproved.length) {
        const names = plan.unapproved.slice(0, 4)
          .map((subject) => `角色「${subject.name}」`)
          .join('、');
        throw bad(400, `还有 ${plan.unapproved.length} 个角色没有采用定妆图：${names}。先回到「角色与场景图」，点图片下的「用这张」`);
      }
    }
    if (target >= STAGE_INDEX.get('external') && !force) {
      const blank = (project.shots ?? []).filter((shot) => !shot.promptFinal?.trim());
      if (blank.length) {
        throw bad(400, `第 ${blank.map((shot) => shot.index).join('、')} 镜还没有生成提示词`);
      }
    }

    project.stage = stage;
    project.updatedAt = Date.now();
    await this.persist();
    return project;
  }

  /** Uploads/removals are only meaningful in the manual upload-video stage. */
  assertVideoEditable(project) {
    if (project.mode !== 'manual') throw bad(400, '只有精细审核项目可以上传视频');
    if (project.status === 'assembling') throw bad(409, '正在合成，请稍候');
    if (!EDITABLE.has(project.status)) {
      throw bad(409, '当前状态不能上传视频；已合成的项目请先点「重新剪辑视频」');
    }
    if (this.stageOf(project) !== 'videos') {
      throw bad(409, '请先确认提示词并进入「上传视频」这一步');
    }
  }

  /** Record an already-probed upload as this shot's finished clip. */
  async setShotVideo(project, shot, { probe, size = 0, originalName = '' } = {}) {
    this.assertVideoEditable(project);
    const now = Date.now();
    shot.status = 'done';
    shot.error = null;
    shot.finishedAt = now;
    shot.result = {
      storedName: `drama/clips/${project.id}/${shot.id}.mp4`,
      size: Number(size) || 0,
      duration: Number(probe?.duration) || 0,
      width: Number(probe?.width) || 0,
      height: Number(probe?.height) || 0,
      hasAudio: Boolean(probe?.hasAudio),
      source: 'upload',
      originalName: String(originalName ?? '').slice(0, 120),
      uploadedAt: now
    };
    if (project.result) {
      project.result = null;
      await fsp.rm(this.finalPath(project.id), { force: true }).catch(() => {});
    }
    project.status = 'draft';
    project.error = null;
    project.finishedAt = null;
    return this.touch(project);
  }

  /** Remove an uploaded clip so the shot can be edited and uploaded again. */
  async clearShotVideo(project, shot) {
    this.assertVideoEditable(project);
    shot.status = 'pending';
    shot.error = null;
    shot.finishedAt = null;
    shot.result = null;
    if (project.result) {
      project.result = null;
      await fsp.rm(this.finalPath(project.id), { force: true }).catch(() => {});
    }
    project.status = 'draft';
    project.error = null;
    project.finishedAt = null;
    await this.touch(project);
    await fsp.rm(this.clipPath(project.id, shot.id), { force: true });
    return project;
  }

  /** Finished project -> back to the upload stage; keeps every uploaded clip. */
  async reopen(project) {
    if (project.mode !== 'manual') throw bad(400, '只有精细审核项目需要重新剪辑视频');
    if (project.status !== 'done') throw bad(409, '只有已合成完成的项目可以重新剪辑视频');
    project.status = 'draft';
    project.stage = 'videos';
    project.result = null;
    project.error = null;
    project.finishedAt = null;
    await this.touch(project);
    await fsp.rm(this.finalPath(project.id), { force: true });
    return project;
  }

  /**
   * @param {object} [options]
   * @param {boolean} [options.allowMissingImages] auto mode fills the asset plan
   *   with the image pod before filming, so the pre-flight check does not apply.
   */
  validate(project, { allowMissingImages = false } = {}) {
    if (!EDITABLE.has(project.status)) return '当前状态不能开始生成';
    const shots = project.shots ?? [];
    if (!shots.length) return '还没有分镜';
    if (shots.length > (this.drama.maxShots ?? 10)) return `镜头超过 ${this.drama.maxShots ?? 10} 个`;
    if (this.totalDuration(project) > (this.drama.maxProjectSeconds ?? 120)) {
      return `总时长超过 ${this.drama.maxProjectSeconds ?? 120} 秒`;
    }

    const maxShotSeconds = this.drama.maxShotSeconds ?? 12;
    for (const shot of shots) {
      if (!shot.prompt?.trim()) return `第 ${shot.index} 个镜头缺少画面描述`;
      if (!(shot.duration >= 2 && shot.duration <= maxShotSeconds)) {
        return `第 ${shot.index} 个镜头时长必须是 2–${maxShotSeconds} 秒`;
      }
      if (project.characters?.length && !(shot.characterIds ?? []).length && !(shot.subjectKeys ?? []).length) {
        return `第 ${shot.index} 个镜头没有绑定角色或场景`;
      }
    }

    if (project.characters?.length && !allowMissingImages) {
      for (const character of project.characters) {
        if (!(character.images ?? []).length) {
          const label = KIND_LABEL[character.kind] ?? '资产';
          return `${label}「${character.name}」${character.kind === 'character' ? '还没有定妆图' : '还没有图片'}`;
        }
      }
    }
    return null;
  }

  async start(project, jobs, options = {}) {
    if (project.mode === 'manual') {
      throw bad(400, MANUAL_START_ERROR);
    }
    // Refresh first: a draft created before its images were uploaded should
    // pick them up now rather than fail validation against a stale snapshot.
    await this.refreshAssets(project);
    // Auto mode has nobody to press 采用, so it accepts the latest still.
    await this.ensureAutoApprovals(project);
    const error = this.validate(project, options);
    if (error) throw bad(400, error);
    const allDone = (project.shots ?? []).every((shot) => shot.status === 'done');
    if (!allDone) {
      project.result = null;
      for (const shot of project.shots) {
        if (shot.status === 'done') continue;
        Object.assign(shot, {
          status: 'pending',
          attempts: 0,
          comfyPromptId: null,
          error: null,
          result: null,
          startedAt: null,
          finishedAt: null
        });
      }
    }

    const previousStatus = project.status;
    project.status = 'queued';
    project.error = null;
    project.finishedAt = null;
    project.startedAt = Date.now();
    project.runNumber = (project.runNumber ?? 0) + 1;
    project.updatedAt = Date.now();
    project.estimate = this.estimate(project);
    await this.persist();

    try {
      const job = await jobs.createDrama({
        projectId: project.id,
        title: project.title,
        total: project.shots.length,
        mode: allDone ? 'assemble' : 'full'
      });
      project.jobId = job.id;
      project.updatedAt = Date.now();
      await this.persist();
      return job;
    } catch (err) {
      project.status = previousStatus;
      project.jobId = null;
      project.updatedAt = Date.now();
      await this.persist();
      throw err;
    }
  }

  /**
   * Queue a manual generation job. Only `targets` are reset, the project moves
   * into the backend `videos` stage, and every touched field is restored if the
   * queue refuses the job.
   */
  async queueManualJob(project, jobs, { mode, targets, shotId = null, seeds = null } = {}) {
    const previous = {
      status: project.status,
      stage: project.stage,
      jobId: project.jobId ?? null,
      error: project.error ?? null,
      finishedAt: project.finishedAt ?? null,
      startedAt: project.startedAt ?? null,
      runNumber: project.runNumber ?? 0,
      estimate: project.estimate ?? null,
      result: project.result ?? null,
      shots: targets.map((shot) => ({
        shot,
        state: {
          status: shot.status,
          attempts: shot.attempts,
          comfyPromptId: shot.comfyPromptId ?? null,
          error: shot.error ?? null,
          result: shot.result ?? null,
          startedAt: shot.startedAt ?? null,
          finishedAt: shot.finishedAt ?? null,
          seed: shot.seed
        }
      }))
    };

    await this.confirmStage(project, 'videos');
    if (project.result) {
      project.result = null;
      await fsp.rm(this.finalPath(project.id), { force: true }).catch(() => {});
    }
    for (const shot of targets) {
      Object.assign(shot, {
        status: 'pending',
        attempts: 0,
        comfyPromptId: null,
        error: null,
        result: null,
        startedAt: null,
        finishedAt: null
      });
      if (seeds?.has(shot.id)) shot.seed = seeds.get(shot.id);
    }
    project.status = 'queued';
    project.jobId = null;
    project.error = null;
    project.finishedAt = null;
    project.startedAt = Date.now();
    project.runNumber = (project.runNumber ?? 0) + 1;
    project.updatedAt = Date.now();
    project.estimate = this.estimate(project);
    await this.persist();

    try {
      const job = await jobs.createDrama({
        projectId: project.id,
        title: project.title,
        total: targets.length,
        mode,
        shotId,
        assemble: false
      });
      project.jobId = job.id;
      project.updatedAt = Date.now();
      await this.persist();
      return job;
    } catch (err) {
      Object.assign(project, {
        status: previous.status,
        stage: previous.stage,
        jobId: previous.jobId,
        error: previous.error,
        finishedAt: previous.finishedAt,
        startedAt: previous.startedAt,
        runNumber: previous.runNumber,
        estimate: previous.estimate,
        result: previous.result,
        updatedAt: Date.now()
      });
      for (const { shot, state } of previous.shots) Object.assign(shot, state);
      await this.persist();
      throw err;
    }
  }

  /** Manual project: generate every shot that does not have a video yet. */
  async generateAll(project, jobs) {
    if (project.mode !== 'manual') throw bad(400, '只有精细审核项目可以在平台批量生成');
    const stage = this.stageOf(project);
    if (!['external', 'videos'].includes(stage)) {
      throw bad(409, '请先确认提示词，进入「生成视频」这一步');
    }
    await this.refreshAssets(project);
    const error = this.validate(project);
    if (error) throw bad(400, error);

    const targets = (project.shots ?? []).filter((shot) => shot.status !== 'done');
    if (!targets.length) {
      throw bad(409, '所有镜头都已经有视频，要重做请用每镜的「重新生成视频」');
    }
    const blank = targets.filter((shot) => !shot.promptFinal?.trim());
    if (blank.length) {
      throw bad(400, `第 ${blank.map((shot) => shot.index).join('、')} 镜还没有生成提示词`);
    }
    return this.queueManualJob(project, jobs, {
      mode: 'manual-batch',
      targets,
      shotId: null
    });
  }

  /**
   * Manual project: regenerate exactly one shot, with a fresh seed by default.
   * Siblings keep their clips and are not queued.
   */
  async regenerateShot(project, shot, jobs, { seed } = {}) {
    if (project.mode !== 'manual') throw bad(400, '只有精细审核项目可以单镜重新生成');
    if (this.stageOf(project) !== 'videos') throw bad(409, '请先进入「检查视频」这一步');
    await this.refreshAssets(project);
    const error = this.validate(project);
    if (error) throw bad(400, error);
    if (!shot?.id || !(project.shots ?? []).some((item) => item.id === shot.id)) {
      throw bad(404, '镜头不存在');
    }
    if (!shot.promptFinal?.trim()) {
      throw bad(400, `第 ${shot.index} 镜还没有生成提示词`);
    }

    let nextSeed = randomSeed();
    if (seed !== undefined && seed !== null && seed !== '') {
      const value = Number(seed);
      if (!Number.isInteger(value) || value < 0) throw bad(400, '种子必须是非负整数');
      nextSeed = Math.min(value, 2 ** 48);
    }
    return this.queueManualJob(project, jobs, {
      mode: 'manual-shot',
      targets: [shot],
      shotId: shot.id,
      seeds: new Map([[shot.id, nextSeed]])
    });
  }

  async cancel(project, jobs) {
    if (project.jobId) {
      try {
        await jobs.cancel(project.jobId);
      } catch (err) {
        if (err.status !== 404) console.error('[drama] 取消 job 失败', err.message);
      }
    }
    if (!ACTIVE.has(project.status)) return project;
    for (const shot of project.shots ?? []) {
      if (SHOT_ACTIVE.has(shot.status)) {
        shot.status = 'pending';
        shot.error = null;
        shot.finishedAt = null;
      }
    }
    project.status = 'canceled';
    project.jobId = null;
    project.error = null;
    project.finishedAt = Date.now();
    project.updatedAt = Date.now();
    await this.persist();
    return project;
  }

  /** Persist shot-level changes without changing project status. */
  async touch(project) {
    project.updatedAt = Date.now();
    project.estimate = this.estimate(project);
    await this.persist();
    return project;
  }

  async setStatus(project, status, patch = {}) {
    project.status = status;
    Object.assign(project, patch);
    project.updatedAt = Date.now();
    project.estimate = this.estimate(project);
    await this.persist();
    return project;
  }

  clipDir(projectId) {
    return this.store.path('drama', 'clips', projectId);
  }

  clipPath(projectId, shotId) {
    return path.join(this.clipDir(projectId), `${shotId}.mp4`);
  }

  finalPath(projectId) {
    return this.store.path('drama', 'final', `${projectId}.mp4`);
  }

  characterImagePath(characterId, storedName) {
    return path.join(this.store.path('characters'), characterId, path.basename(storedName));
  }

  characterAudioPath(characterId, storedName) {
    return path.join(this.store.path('characters'), characterId, path.basename(storedName));
  }

  async remove(project) {
    if (ACTIVE.has(project.status)) throw bad(409, '运行中的项目不能删除');
    this.projects = this.projects.filter((item) => item.id !== project.id);
    await this.persist();
    await fsp.rm(this.clipDir(project.id), { recursive: true, force: true });
    await fsp.rm(this.finalPath(project.id), { force: true });
  }
}
