import crypto from 'node:crypto';
import path from 'node:path';
import {
  DEFAULT_VARIANT_ID,
  findLibraryVariant,
  imagesForVariant,
  mirrorPlanDefault,
  normalizePlanVariants,
  parseQualifiedSubjectKey,
  planVariantId,
  qualifySubjectKey
} from './character-variants.js';
import { projectStyle } from './styles.js';
import { DEFAULT_SIZES, normalizeImageSize } from './image-sizes.js';

// Re-exported so existing imports (and tests) keep working.
export { DEFAULT_SIZES, SHEET_SIZE } from './image-sizes.js';

const KIND_LABEL = { character: '角色', scene: '场景', prop: '道具' };

const VIEW_TEXT = {
  head_front: '头部正面',
  head_three_quarter: '头部四分之三侧脸',
  head_back: '头部背面',
  body_front: '全身正面',
  body_three_quarter: '全身四分之三姿态',
  body_back: '全身背面',
  wide_establishing: '广角建立镜头',
  reverse_wide: '反向广角',
  medium: '中景',
  detail: '细节特写'
};

const clean = (value) => String(value ?? '').trim();

/**
 * Asset order: characters first, and each used character must be 采用 before
 * any scene/prop is generated. Returns the looks still waiting for a still or
 * for the user to accept one; a default-only project yields one row per
 * character, exactly as before variants existed.
 */
export function pendingCharacterSubjects(plan) {
  const pending = [];
  for (const subject of plan?.subjects ?? []) {
    if (subject.kind !== 'character') continue;
    const rows = Array.isArray(subject.variants) && subject.variants.length
      ? subject.variants
      : [subject];
    for (const row of rows) {
      if (!row.used) continue;
      if (!row.hasImage || (row.approvalRequired && !row.approved)) pending.push(row);
    }
  }
  return pending;
}

/**
 * Which still an edit job should use as its reference. An explicit per-look id
 * wins; otherwise a named look borrows the default look's approved six-view
 * sheet (the face anchor), and the default look itself stays text-to-image.
 */
export function resolveLookReference(subject, variant, asset, { referenceImageId = '' } = {}) {
  if (!asset || !variant || (subject.kind ?? 'character') !== 'character') {
    return { image: null, mode: 'none' };
  }
  const images = Array.isArray(asset.images) ? asset.images : [];
  const explicitId = String(referenceImageId || variant.referenceImageId || '').trim();
  const explicit = explicitId ? images.find((image) => image.id === explicitId) ?? null : null;
  if (explicit) return { image: explicit, mode: 'manual' };
  if (variant.referenceDisabled) return { image: null, mode: 'none' };
  // The unnamed look is the identity's own anchor; editing it from itself adds
  // nothing and would just copy the picture it is about to generate.
  if (planVariantId(variant.id) === DEFAULT_VARIANT_ID) return { image: null, mode: 'none' };

  const def = normalizePlanVariants(subject)[0];
  const defLib = findLibraryVariant(asset, { variantId: def?.libraryVariantId, label: '' });
  const defImages = imagesForVariant(images, defLib?.id ?? DEFAULT_VARIANT_ID);
  const image = defImages.find((item) => item.id === def?.approvedImageId)
    ?? defImages[defImages.length - 1]
    ?? null;
  return image ? { image, mode: 'auto' } : { image: null, mode: 'none' };
}

function characterGateError(pending) {
  const names = pending.slice(0, 4).map((subject) => {
    const label = subject.variantLabel ? `（${subject.variantLabel}）` : '';
    return `「${subject.name}${label}」`;
  }).join('、');
  return Object.assign(new Error(
    `还有 ${pending.length} 个角色造型没有完成定妆图核验：${names}${pending.length > 4 ? '…' : ''}。`
    + '先生成并采用角色定妆图，再生成场景/道具。'
  ), { status: 400 });
}

/**
 * One Chinese prompt per subject kind. Qwen-Image reads Chinese natively, so the
 * description the storyboard LLM already wrote can be reused verbatim; the
 * framed boilerplate only pins the layout the platform expects (one sheet for
 * characters, one view per scene image).
 */
export function buildSubjectPrompt(subject, { style = '' } = {}) {
  const kind = subject.kind ?? 'character';
  const name = clean(subject.name);
  const description = clean(subject.description);
  const extra = clean(subject.imagePrompt);
  // Only a named look adds a line, so default-only characters read exactly as
  // they did before variants existed.
  const look = kind === 'character' ? clean(subject.variantLabel) : '';
  const styleLine = clean(style) ? `整体风格：${clean(style)}。` : '';

  // The style line leads every prompt. Text encoders weight the opening tokens
  // on the whole image's rendering domain (3D CG vs photography vs painting),
  // while a trailing style sentence is easily diluted by the long description.
  if (kind === 'scene') {
    return [
      styleLine,
      '电影级场景设定图，广角建立镜头，画面里没有人物，没有文字，没有水印。',
      `场景：${name}。${description}`,
      '交代空间结构、家具与陈设、材质、墙面颜色和主光方向；光线氛围与短剧整体一致。',
      extra
    ].filter(Boolean).join('\n');
  }

  if (kind === 'prop') {
    return [
      styleLine,
      '道具设定图，单个物体居中，浅灰纯色背景，没有人物，没有文字，没有水印，产品级布光。',
      `道具：${name}。${description}`,
      '完整展示轮廓、材质、颜色、磨损与标记细节，正面略侧的角度。',
      extra
    ].filter(Boolean).join('\n');
  }

  const views = Array.isArray(subject.sheetViews) && subject.sheetViews.length
    ? subject.sheetViews
    : ['head_front', 'head_three_quarter', 'head_back', 'body_front', 'body_three_quarter', 'body_back'];
  const top = views.slice(0, 3).map((view) => VIEW_TEXT[view] ?? view);
  const bottom = views.slice(3, 6).map((view) => VIEW_TEXT[view] ?? view);

  return [
    styleLine,
    '角色设定图，一张 2×3 六视图角色板，纯白背景，没有文字，没有水印，没有其他人物。',
    `第一行：${top.join(' / ')} 特写。第二行：${bottom.join(' / ')} 站姿，全身完整入画。`,
    '六个视图是同一个人：脸型、五官、发型、发色、身材比例、服装、配饰完全一致。',
    '均匀柔光，中性表情，双手自然下垂。',
    `角色：${name}。${description}`,
    look ? `造型：${look}。` : '',
    extra
  ].filter(Boolean).join('\n');
}

// Every sentence the edit wrapper adds. A prompt that was saved from an
// already-rendered edit prompt starts with these, and wrapping it again would
// duplicate the whole preamble (and the style line) twice.
const EDIT_PROMPT_PREAMBLE = [
  '参考图是同一角色的既有定妆资料，只作为人物身份依据。',
  '保持同一张脸：脸型、五官比例、年龄感、肤色、发际线都不变，不要换人。',
  '按下面的文字更换服装、发型和妆容；不要沿用参考图里的旧服装。',
  '输出同样是一张 2×3 六视图角色板，视角顺序、站姿和纯白背景与参考图一致。',
  '输出一张完整、清晰的定妆照，纯色背景，单人入画。',
  '没有文字，没有水印，没有其他人物。',
  '参考图是同一场景/道具的既有画面，只作为外观和风格依据。',
  '保持相同的结构、材质、颜色和光线方向，按下面的文字做改动。',
  '没有文字，没有水印。'
];

/**
 * Saved overrides are often the textarea's contents, and that textarea shows
 * the final prompt with the edit preamble already in it. Strip that outer
 * wrapper so re-composing the prompt stays idempotent.
 */
export function stripEditPromptWrapper(value) {
  let rest = String(value ?? '').trim();
  let changed = true;
  while (changed && rest) {
    changed = false;
    for (const line of EDIT_PROMPT_PREAMBLE) {
      if (!rest.startsWith(line)) continue;
      rest = rest.slice(line.length).replace(/^\s+/, '');
      changed = true;
    }
    const styleLine = rest.match(/^整体风格：[^\n]*(?:\n+|$)/);
    if (styleLine) {
      rest = rest.slice(styleLine[0].length).trim();
      changed = true;
    }
  }
  return rest;
}

/**
 * Prompt for Qwen-Image-Edit: the reference carries the identity, the text only
 * asks for the new costume/scene. Keeping the two instructions separate matters
 * — Qwen-Image-Edit tends to copy the reference's clothes when the prompt reads
 * like a fresh description of the whole person.
 */
export function buildEditPromptText(subject, { style = '', base = '' } = {}) {
  const kind = subject.kind ?? 'character';
  const looksLikeSheet = kind === 'character' && Boolean(subject.sheet);
  const instruction = kind === 'character'
    ? [
      '参考图是同一角色的既有定妆资料，只作为人物身份依据。',
      '保持同一张脸：脸型、五官比例、年龄感、肤色、发际线都不变，不要换人。',
      '按下面的文字更换服装、发型和妆容；不要沿用参考图里的旧服装。',
      looksLikeSheet
        ? '输出同样是一张 2×3 六视图角色板，视角顺序、站姿和纯白背景与参考图一致。'
        : '输出一张完整、清晰的定妆照，纯色背景，单人入画。',
      '没有文字，没有水印，没有其他人物。'
    ]
    : [
      '参考图是同一场景/道具的既有画面，只作为外观和风格依据。',
      '保持相同的结构、材质、颜色和光线方向，按下面的文字做改动。',
      '没有文字，没有水印。'
    ];
  // A hand-written prompt replaces the framed description, but must not drop
  // the project's style preset: without it the edit falls back to the reference
  // image's rendering style (often photoreal) instead of the chosen look.
  const custom = stripEditPromptWrapper(base);
  const body = custom
    ? [clean(style) ? `整体风格：${clean(style)}。` : '', custom].filter(Boolean).join('\n')
    : buildSubjectPrompt(subject, { style });
  return [...instruction, body].filter(Boolean).join('\n\n');
}

/**
 * Wait for a best-effort archive at most `timeoutMs`, then move on. The promise
 * itself keeps running (with its own catch), so a slow bucket costs latency, not
 * correctness: the object still lands and the image record still gets its key.
 */
export async function archiveWithTimeout(promise, timeoutMs = 15_000) {
  if (!promise) return null;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(1000, Number(timeoutMs) || 15_000));
    if (typeof timer.unref === 'function') timer.unref();
  });
  try {
    return await Promise.race([Promise.resolve(promise).catch(() => null), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const toInt = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : fallback;
};

/**
 * Output size for one asset image. A plan subject's own width/height still win
 * (the old dead hook), then the project's per-kind choice, then the built-in
 * default. Read at run time, so prompts/styles/sizes all follow the live project.
 */
export function resolveAssetSize(project, subject, isCharacter) {
  const kind = isCharacter ? 'character' : (subject?.kind === 'prop' ? 'prop' : 'scene');
  const fallback = DEFAULT_SIZES[isCharacter ? 'sheet' : kind] ?? DEFAULT_SIZES.scene;
  const chosen = normalizeImageSize(project?.imageSizes?.[kind], { strict: false }) ?? fallback;
  return {
    width: toInt(subject?.width, chosen.width),
    height: toInt(subject?.height, chosen.height)
  };
}

/**
 * Queues asset image generation for a project. One task runs at a time: the
 * image pod is a single GPU, and a second concurrent prompt would only lengthen
 * both. Results are written straight into the character library, so a browser
 * refresh (or a server restart between tasks) never loses a finished image.
 */
export class AssetImageRunner {
  constructor({ drama, characters, imageGen, store, archive = null, config = {}, gate = null }) {
    this.drama = drama;
    this.characters = characters;
    this.imageGen = imageGen;
    this.store = store;
    // Optional R2 archiver; when present every finished image is copied there.
    this.archive = archive;
    this.config = config;
    // Shared with the look studio: the image pod is one GPU for both queues.
    this.gate = gate;
    this.tasks = [];
    this.active = null;
    this.drainScheduled = false;
  }

  get enabled() {
    return Boolean(this.imageGen?.enabled);
  }

  /** Whether looks may generate from a reference image. */
  get editEnabled() {
    return Boolean(this.imageGen?.editEnabled);
  }

  list(projectId = null) {
    const tasks = projectId
      ? this.tasks.filter((task) => task.projectId === projectId)
      : this.tasks;
    return tasks.map((task) => ({ ...task }));
  }

  find(id) {
    return this.tasks.find((task) => task.id === id) ?? null;
  }

  /**
   * Rows of the plan, one per look: a character contributes its looks, every
   * other subject contributes itself. Rows keep the identity key and carry
   * `variantId`/`variantKey`, so callers can address either granularity.
   */
  rowsOf(plan) {
    const rows = [];
    for (const subject of plan?.subjects ?? []) {
      if (subject.kind === 'character' && Array.isArray(subject.variants) && subject.variants.length) {
        rows.push(...subject.variants);
      } else {
        rows.push(subject);
      }
    }
    return rows;
  }

  /** Find the plan row for a requested key; plain keys mean the default look. */
  rowFor(plan, rawKey) {
    const parsed = parseQualifiedSubjectKey(rawKey);
    const subject = (plan?.subjects ?? []).find((item) => item.key === parsed.identityKey);
    if (!subject) return null;
    if (subject.kind !== 'character') return parsed.qualified ? null : subject;
    const rows = Array.isArray(subject.variants) && subject.variants.length ? subject.variants : [subject];
    return rows.find((row) => planVariantId(row.variantId) === parsed.variantId) ?? null;
  }

  /**
   * Queue looks that have no image yet (or only the named ones). `force` no
   * longer regenerates finished looks: a still the user accepted must not be
   * replaced by a queued retry.
   */
  start(project, { subjectKeys = null } = {}) {
    if (!this.enabled) throw Object.assign(new Error('生图未配置（需要 IMAGE_POD_ID 或 IMAGE_COMFY_URL）'), { status: 503 });
    const plan = this.drama.assetPlanView(project);
    const explicit = Array.isArray(subjectKeys) && subjectKeys.length > 0;
    let wanted = explicit
      ? [...new Map(subjectKeys
        .map((key) => this.rowFor(plan, key))
        .filter(Boolean)
        .map((row) => [row.variantKey ?? row.key, row])).values()]
      : plan.missing;

    // Characters are generated and verified first: scenes/props wait for every
    // used character to have an adopted still, and an unfiltered request only
    // ever starts the character batch until that gate clears.
    const pendingCharacters = pendingCharacterSubjects(plan);
    if (pendingCharacters.length) {
      if (explicit) {
        if (wanted.some((subject) => subject.kind !== 'character')) throw characterGateError(pendingCharacters);
      } else {
        wanted = wanted.filter((subject) => subject.kind === 'character');
        if (!wanted.length) throw characterGateError(pendingCharacters);
      }
    }

    if (!wanted.length) {
      throw Object.assign(new Error('没有需要生图的资产'), { status: 400 });
    }

    const created = [];
    for (const subject of wanted) {
      const variantId = planVariantId(subject.variantId);
      const variantKey = subject.variantKey ?? qualifySubjectKey(subject.key, variantId);
      const running = this.tasks.find((task) => (
        task.projectId === project.id
        && task.subjectKey === (subject.identityKey ?? subject.key)
        && planVariantId(task.variantId) === variantId
        && ['queued', 'running'].includes(task.status)
      ));
      if (running) {
        created.push(running);
        continue;
      }
      const task = {
        id: crypto.randomUUID(),
        projectId: project.id,
        projectTitle: project.title,
        subjectKey: subject.identityKey ?? subject.key,
        variantId,
        variantLabel: subject.variantLabel ?? '',
        variantKey,
        kind: subject.kind,
        name: subject.name,
        status: 'queued',
        progress: 0,
        prompt: '',
        error: null,
        imageId: null,
        libraryId: subject.libraryId ?? null,
        createdAt: Date.now(),
        startedAt: null,
        finishedAt: null,
        cancelRequested: false
      };
      this.tasks.push(task);
      created.push(task);
    }

    // Keep the list bounded: old finished tasks are only history.
    if (this.tasks.length > 200) this.tasks = this.tasks.slice(-200);
    this.schedule();
    return created.map((task) => ({ ...task }));
  }

  /**
   * Auto mode: generate every missing image and wait for the queue to drain.
   * Returns the finished tasks. A failure is left to the caller — the drama
   * runner turns it into a project error instead of filming without assets.
   */
  async fillMissing(project, { onProgress = () => {} } = {}) {
    if (!this.enabled) return [];
    const plan = this.drama.assetPlanView(project);
    const missing = plan.missing;
    if (!missing.length) return [];

    const characters = missing.filter((subject) => subject.kind === 'character');
    const others = missing.filter((subject) => subject.kind !== 'character');
    const total = missing.length;
    let doneBase = 0;
    const finished = [];

    const runBatch = async (subjects) => {
      if (!subjects.length) return true;
      const queued = this.start(project, {
        subjectKeys: subjects.map((subject) => subject.variantKey ?? subject.key)
      });
      const ids = new Set(queued.map((task) => task.id));
      while (true) {
        const pending = this.tasks.filter((task) => ids.has(task.id) && ['queued', 'running'].includes(task.status));
        const done = this.tasks.filter((task) => ids.has(task.id) && task.status === 'done').length;
        onProgress({ done: doneBase + done, total, pending: pending.length });
        if (!pending.length) break;
        await new Promise((resolve) => setTimeout(resolve, 2000));
      }
      const batch = this.tasks.filter((task) => ids.has(task.id));
      finished.push(...batch);
      doneBase += subjects.length;
      return batch.every((task) => task.status === 'done');
    };

    // Same order as the manual flow: character sheets, auto-采用, then the rest.
    if (!(await runBatch(characters))) return finished;
    if (characters.length) {
      await this.drama.ensureAutoApprovals(project).catch((err) => {
        console.warn(`[image] 自动采用角色定妆图失败：${err.message}`);
      });
    }
    if (pendingCharacterSubjects(this.drama.assetPlanView(project)).length) {
      console.warn('[image] 角色定妆图尚未全部采用，暂不生成场景/道具');
      return finished;
    }
    await runBatch(others);
    return finished;
  }

  cancel(id) {
    const task = this.find(id);
    if (!task || !['queued', 'running'].includes(task.status)) return false;
    task.cancelRequested = true;
    if (task.status === 'queued') {
      task.status = 'canceled';
      task.finishedAt = Date.now();
    }
    return true;
  }

  schedule() {
    if (this.drainScheduled || this.active) return;
    this.drainScheduled = true;
    setImmediate(() => {
      this.drainScheduled = false;
      this.drain().catch((err) => console.error('[image] 队列异常', err));
    });
  }

  async drain() {
    if (this.active) return;
    const next = this.tasks.find((task) => task.status === 'queued');
    if (!next) return;
    this.active = next;
    try {
      await this.runTask(next);
    } finally {
      this.active = null;
      setImmediate(() => this.drain().catch((err) => console.error('[image] 队列异常', err)));
    }
  }

  async runTask(task) {
    const project = this.drama.get(task.projectId);
    if (!project) {
      Object.assign(task, { status: 'failed', error: '项目已删除', finishedAt: Date.now() });
      return;
    }
    const parsed = parseQualifiedSubjectKey(task.subjectKey);
    const subject = (project.assetPlan?.subjects ?? []).find((item) => item.key === parsed.identityKey);
    if (!subject) {
      Object.assign(task, { status: 'failed', error: '资产清单里已经没有这一项', finishedAt: Date.now() });
      return;
    }
    const isCharacter = (subject.kind ?? 'character') === 'character';
    const variant = isCharacter ? this.planVariantForTask(subject, task) : null;
    if (isCharacter && !variant) {
      Object.assign(task, { status: 'failed', error: '这个造型已经不在资产清单里', finishedAt: Date.now() });
      return;
    }
    if (isCharacter) {
      task.variantId = variant.id;
      task.variantLabel = variant.label;
      task.variantKey = qualifySubjectKey(subject.key, variant.id);
    } else {
      task.variantId = DEFAULT_VARIANT_ID;
      task.variantKey = subject.key;
    }
    // Older queued tasks have no variant fields; the default look handles them.
    const lookLabel = isCharacter ? variant.label : '';

    const startedAt = Date.now();
    Object.assign(task, { status: 'running', startedAt, progress: 10 });
    try {
      const asset = await this.ensureAsset(project, subject, task);
      task.libraryId = asset.id;

      let reference = resolveLookReference(subject, variant, asset);
      task.referenceMode = reference.mode;
      task.referenceEffectiveImageId = reference.image?.id ?? null;
      if (reference.image && !this.editEnabled) {
        // An explicit choice must not silently degrade: the user asked for
        // this face. Auto mode falls back to text-to-image so old deployments
        // keep generating.
        if (reference.mode === 'manual') {
          throw new Error('参考图生图未配置：服务端缺少可用的编辑工作流');
        }
        task.referenceWarning = '编辑工作流未配置，本次按文生图生成';
        reference = { image: null, mode: 'none' };
        task.referenceMode = 'none';
        task.referenceEffectiveImageId = null;
      }

      const style = projectStyle(project);
      const override = String((isCharacter ? variant.promptOverride : subject.promptOverride) ?? '').trim();
      // The prompt keeps the identity name and layout but takes the look's
      // description, prompt and views; a default look adds no extra line.
      const promptSubject = isCharacter
        ? {
          ...subject,
          description: variant.description || subject.description,
          imagePrompt: variant.imagePrompt || subject.imagePrompt,
          sheet: Boolean(variant.sheet || subject.sheet),
          sheetLayout: variant.sheetLayout || subject.sheetLayout,
          sheetViews: variant.sheetViews?.length ? variant.sheetViews : subject.sheetViews,
          variantLabel: lookLabel
        }
        : subject;
      const basePrompt = override || buildSubjectPrompt(promptSubject, { style: style.text });
      const prompt = reference.image
        ? buildEditPromptText(promptSubject, { style: style.text, base: override })
        : basePrompt;
      task.prompt = prompt;
      task.negative = style.negative;
      const size = resolveAssetSize(project, subject, isCharacter);
      task.progress = 25;

      const references = reference.image
        ? [{
          filePath: this.characters.filePath(asset.id, reference.image.storedName),
          filename: `ref-${reference.image.id}${path.extname(reference.image.storedName) || '.png'}`
        }]
        : [];
      task.referenceUsed = references.length > 0;

      const generate = () => this.imageGen.generate({
        prompt,
        negative: style.negative,
        width: size.width,
        height: size.height,
        seed: subject.seed ?? undefined,
        // ImageGen picks the text-to-image or edit step/cfg defaults itself,
        // so reference-based jobs do not inherit the text graph's values.
        prefix: `qwen/drama_${String(project.id).slice(0, 8)}`,
        references,
        shouldCancel: () => task.cancelRequested
      });
      const result = this.gate ? await this.gate.run(generate) : await generate();

      task.progress = 85;
      const image = await this.characters.addImageFromPath(asset.id, result.file, `${subject.name}.png`, {
        view: isCharacter ? 'sheet' : 'main',
        variantId: isCharacter ? (task.libraryVariantId ?? DEFAULT_VARIANT_ID) : undefined
      });
      task.imageId = image.id;
      // Best-effort: archiving must neither fail the task nor stall the queue on
      // a slow bucket, so it gets its own deadline and keeps running after it.
      const archived = await archiveWithTimeout(
        this.archive?.assetImage({ subject, asset, image }),
        this.config.archiveTimeoutMs
      );
      if (archived?.key) task.r2Key = archived.key;
      await this.drama.refreshAssets(project);
      // Auto mode has nobody to accept the still; take the one just generated.
      // Manual projects keep it pending so the user can compare and choose.
      if (project.mode === 'auto' && isCharacter) {
        const label = lookLabel ? `「${subject.name}·${lookLabel}」` : `「${subject.name}」`;
        await this.drama.approveAssetImage(project, subject.key, image.id, {
          internal: true,
          variantId: variant.id
        }).catch((err) => console.warn(`[image] 自动采用${label}失败：${err.message}`));
      }
      task.progress = 100;
      Object.assign(task, { status: 'done', finishedAt: Date.now() });
    } catch (err) {
      const canceled = task.cancelRequested || err?.canceled;
      Object.assign(task, {
        status: canceled ? 'canceled' : 'failed',
        error: canceled ? '已取消' : String(err?.message ?? err).slice(0, 500),
        finishedAt: Date.now()
      });
      if (!canceled) console.error(`[image] ${task.name} 生图失败：${err?.message ?? err}`);
    }
  }

  /** The plan look a task targets; a missing id means the default look. */
  planVariantForTask(subject, task) {
    const variants = normalizePlanVariants(subject);
    const wanted = planVariantId(task.variantId);
    return variants.find((variant) => variant.id === wanted) ?? null;
  }

  /**
   * Make sure one look exists in the library record. Reuses a linked id first
   * (so a renamed label keeps its images), then the label, and only then
   * creates it. The chosen id lands on the task for the upload below.
   */
  async ensureLook(asset, variant) {
    if (!variant) return null;
    const hit = findLibraryVariant(asset, {
      variantId: variant.libraryVariantId,
      label: variant.label
    });
    if (hit) return hit;
    return this.characters.ensureVariant(asset.id, {
      label: variant.label,
      description: variant.description,
      imagePrompt: variant.imagePrompt,
      sheetLayout: variant.sheetLayout || '2x3',
      sheetViews: variant.sheetViews
    });
  }

  /**
   * Which library look a task should upload into. Read after the plan has been
   * re-linked, so a renamed label or a freshly created record resolves to the
   * id the upload is about to be tagged with.
   */
  linkedLook(project, subjectKey, variantId, asset) {
    const link = (project.assetPlan?.subjects ?? []).find((item) => item.key === subjectKey);
    const planVariant = link
      ? normalizePlanVariants(link).find((item) => item.id === planVariantId(variantId))
      : null;
    return findLibraryVariant(asset, {
      variantId: planVariant?.libraryVariantId ?? null,
      label: planVariant?.label ?? ''
    });
  }

  /** Bind the plan subject to a library record, creating it when it is new. */
  async ensureAsset(project, subject, task) {
    const isCharacter = (subject.kind ?? 'character') === 'character';
    const variant = isCharacter ? this.planVariantForTask(subject, task) : null;

    if (subject.libraryId) {
      const existing = this.characters.get(subject.libraryId);
      if (existing) {
        if (isCharacter) {
          const look = await this.ensureLook(existing, variant);
          task.libraryVariantId = look?.id ?? DEFAULT_VARIANT_ID;
        }
        return existing;
      }
      subject.libraryId = null;
    }
    const match = this.characters.findByName(subject.name, subject.kind);
    if (match) {
      if (isCharacter) await this.ensureLook(match, variant);
      await this.drama.mapAsset(project, subject.key, match.id, { internal: true });
      const refreshed = this.characters.get(match.id) ?? match;
      if (isCharacter) {
        task.libraryVariantId = this.linkedLook(project, subject.key, variant?.id, refreshed)?.id
          ?? DEFAULT_VARIANT_ID;
      }
      return refreshed;
    }

    let name = subject.name;
    if (this.characters.characters.some((asset) => asset.name.toLowerCase() === name.toLowerCase())) {
      // assertName forbids duplicate names across kinds; a scene and a prop can
      // still legitimately share one, so qualify the library name instead.
      name = `${subject.name}（${KIND_LABEL[subject.kind] ?? '资产'}）`;
    }
    // The library record's top level is the identity's default look; every
    // other look of the plan is installed as a named variant up front so the
    // project link resolves by label.
    const variants = isCharacter ? normalizePlanVariants(subject) : [];
    const base = variants[0] ?? null;
    const asset = await this.characters.create({
      name,
      kind: subject.kind,
      description: base?.description ?? subject.description,
      imagePrompt: base?.imagePrompt ?? subject.imagePrompt,
      sheetLayout: subject.kind === 'character'
        ? (base?.sheetLayout || subject.sheetLayout || '2x3')
        : '',
      sheetViews: subject.kind === 'character'
        ? (base?.sheetViews?.length ? base.sheetViews : subject.sheetViews)
        : [],
      variants: isCharacter
        ? variants.filter((item) => item.label).map((item) => ({
          label: item.label,
          description: item.description,
          imagePrompt: item.imagePrompt,
          sheetLayout: item.sheetLayout || '2x3',
          sheetViews: item.sheetViews
        }))
        : undefined
    });
    await this.drama.mapAsset(project, subject.key, asset.id, { internal: true });
    const refreshed = this.characters.get(asset.id) ?? asset;
    if (isCharacter) {
      task.libraryVariantId = this.linkedLook(project, subject.key, variant?.id, refreshed)?.id
        ?? DEFAULT_VARIANT_ID;
    }
    return refreshed;
  }
}
