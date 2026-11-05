import crypto from 'node:crypto';
import { projectStyle } from './styles.js';

const KIND_LABEL = { character: '角色', scene: '场景', prop: '道具' };

/** 2x3 sheet: two columns, three rows — heads on top, full bodies below. */
export const SHEET_SIZE = { width: 1056, height: 1584 };
export const DEFAULT_SIZES = {
  sheet: SHEET_SIZE,
  scene: { width: 1536, height: 1024 },
  prop: { width: 1024, height: 1024 }
};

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
 * any scene/prop is generated. Returns the characters still waiting for a
 * still or for the user to accept one.
 */
export function pendingCharacterSubjects(plan) {
  return (plan?.subjects ?? []).filter((subject) => (
    subject.kind === 'character'
    && subject.used
    && (!subject.hasImage || (subject.approvalRequired && !subject.approved))
  ));
}

function characterGateError(pending) {
  const names = pending.slice(0, 4).map((subject) => `「${subject.name}」`).join('、');
  return Object.assign(new Error(
    `还有 ${pending.length} 个角色没有完成定妆图核验：${names}${pending.length > 4 ? '…' : ''}。`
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
  const styleLine = clean(style) ? `整体风格：${clean(style)}。` : '';

  if (kind === 'scene') {
    return [
      '电影级场景设定图，广角建立镜头，画面里没有人物，没有文字，没有水印。',
      `场景：${name}。${description}`,
      '交代空间结构、家具与陈设、材质、墙面颜色和主光方向；光线氛围与短剧整体一致。',
      styleLine,
      extra
    ].filter(Boolean).join('\n');
  }

  if (kind === 'prop') {
    return [
      '道具设定图，单个物体居中，浅灰纯色背景，没有人物，没有文字，没有水印，产品级布光。',
      `道具：${name}。${description}`,
      '完整展示轮廓、材质、颜色、磨损与标记细节，正面略侧的角度。',
      styleLine,
      extra
    ].filter(Boolean).join('\n');
  }

  const views = Array.isArray(subject.sheetViews) && subject.sheetViews.length
    ? subject.sheetViews
    : ['head_front', 'head_three_quarter', 'head_back', 'body_front', 'body_three_quarter', 'body_back'];
  const top = views.slice(0, 3).map((view) => VIEW_TEXT[view] ?? view);
  const bottom = views.slice(3, 6).map((view) => VIEW_TEXT[view] ?? view);

  return [
    '角色设定图，一张 2×3 六视图角色板，纯白背景，没有文字，没有水印，没有其他人物。',
    `第一行：${top.join(' / ')} 特写。第二行：${bottom.join(' / ')} 站姿，全身完整入画。`,
    '六个视图是同一个人：脸型、五官、发型、发色、身材比例、服装、配饰完全一致。',
    '摄影棚均匀柔光，中性表情，双手自然下垂。',
    `角色：${name}。${description}`,
    styleLine,
    extra
  ].filter(Boolean).join('\n');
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
 * Queues asset image generation for a project. One task runs at a time: the
 * image pod is a single GPU, and a second concurrent prompt would only lengthen
 * both. Results are written straight into the character library, so a browser
 * refresh (or a server restart between tasks) never loses a finished image.
 */
export class AssetImageRunner {
  constructor({ drama, characters, imageGen, store, archive = null, config = {} }) {
    this.drama = drama;
    this.characters = characters;
    this.imageGen = imageGen;
    this.store = store;
    // Optional R2 archiver; when present every finished image is copied there.
    this.archive = archive;
    this.config = config;
    this.tasks = [];
    this.active = null;
    this.drainScheduled = false;
  }

  get enabled() {
    return Boolean(this.imageGen?.enabled);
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

  /** Queue every subject that has no image yet (or only the named ones). */
  start(project, { subjectKeys = null, force = false } = {}) {
    if (!this.enabled) throw Object.assign(new Error('生图未配置（需要 IMAGE_POD_ID 或 IMAGE_COMFY_URL）'), { status: 503 });
    const plan = this.drama.assetPlanView(project);
    const explicit = Array.isArray(subjectKeys) && subjectKeys.length > 0;
    let wanted = explicit
      ? plan.subjects.filter((subject) => subjectKeys.includes(subject.key))
      : plan.subjects.filter((subject) => subject.missing || (force && !subject.hasImage));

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
      const running = this.tasks.find((task) => (
        task.projectId === project.id
        && task.subjectKey === subject.key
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
        subjectKey: subject.key,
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
      const queued = this.start(project, { subjectKeys: subjects.map((subject) => subject.key) });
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
    const subject = (project.assetPlan?.subjects ?? []).find((item) => item.key === task.subjectKey);
    if (!subject) {
      Object.assign(task, { status: 'failed', error: '资产清单里已经没有这一项', finishedAt: Date.now() });
      return;
    }

    const startedAt = Date.now();
    Object.assign(task, { status: 'running', startedAt, progress: 10 });
    try {
      const asset = await this.ensureAsset(project, subject, task);
      task.libraryId = asset.id;

      const style = projectStyle(project);
      const override = String(subject.promptOverride ?? '').trim();
      const prompt = override || buildSubjectPrompt(subject, { style: style.text });
      task.prompt = prompt;
      task.negative = style.negative;
      const size = DEFAULT_SIZES[subject.kind === 'character' ? 'sheet' : subject.kind] ?? DEFAULT_SIZES.scene;
      task.progress = 25;

      const result = await this.imageGen.generate({
        prompt,
        negative: style.negative,
        width: toInt(subject.width, size.width),
        height: toInt(subject.height, size.height),
        seed: subject.seed ?? undefined,
        steps: toInt(this.config.steps, undefined) || undefined,
        cfg: this.config.cfg ?? undefined,
        prefix: `qwen/drama_${String(project.id).slice(0, 8)}`,
        shouldCancel: () => task.cancelRequested
      });

      task.progress = 85;
      const image = await this.characters.addImageFromPath(asset.id, result.file, `${subject.name}.png`, {
        view: subject.kind === 'character' ? 'sheet' : 'main'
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
      if (project.mode === 'auto' && subject.kind === 'character') {
        await this.drama.approveAssetImage(project, subject.key, image.id, { internal: true })
          .catch((err) => console.warn(`[image] 自动采用「${subject.name}」失败：${err.message}`));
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

  /** Bind the plan subject to a library record, creating it when it is new. */
  async ensureAsset(project, subject, task) {
    if (subject.libraryId) {
      const existing = this.characters.get(subject.libraryId);
      if (existing) return existing;
      subject.libraryId = null;
    }
    const match = this.characters.findByName(subject.name, subject.kind);
    if (match) {
      await this.drama.mapAsset(project, subject.key, match.id, { internal: true });
      return match;
    }

    let name = subject.name;
    if (this.characters.characters.some((asset) => asset.name.toLowerCase() === name.toLowerCase())) {
      // assertName forbids duplicate names across kinds; a scene and a prop can
      // still legitimately share one, so qualify the library name instead.
      name = `${subject.name}（${KIND_LABEL[subject.kind] ?? '资产'}）`;
    }
    const asset = await this.characters.create({
      name,
      kind: subject.kind,
      description: subject.description,
      imagePrompt: subject.imagePrompt,
      sheetLayout: subject.kind === 'character' ? (subject.sheetLayout || '2x3') : '',
      sheetViews: subject.kind === 'character' ? subject.sheetViews : []
    });
    await this.drama.mapAsset(project, subject.key, asset.id, { internal: true });
    return asset;
  }
}
