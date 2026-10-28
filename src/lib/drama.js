import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ASPECT_FALLBACK, normalizeParams } from './workflow.js';
import { normalizeShotEdit } from './drama-schema.js';

const ACTIVE = new Set(['queued', 'running', 'assembling']);
const EDITABLE = new Set(['draft', 'paused', 'failed', 'canceled']);
const SHOT_ACTIVE = new Set(['uploading', 'submitting', 'generating', 'downloading']);
const DEFAULT_ASPECT = '9:16 (Portrait)';

const bad = (status, message) => Object.assign(new Error(message), { status });

function normalizeProjectParams(input = {}) {
  const aspect = ASPECT_FALLBACK.includes(input.aspect_ratio) ? input.aspect_ratio : DEFAULT_ASPECT;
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

/** Project persistence, state machine, run validation and restart reconciliation. */
export class DramaManager {
  constructor({ store, characters, config }) {
    this.store = store;
    this.characters = characters;
    this.config = config;
    this.drama = config.drama ?? {};
    this.projects = [];
  }

  async init() {
    await fsp.mkdir(this.store.path('drama', 'clips'), { recursive: true });
    await fsp.mkdir(this.store.path('drama', 'final'), { recursive: true });
    const data = await this.store.readJson('drama.json', { projects: [] });
    this.projects = Array.isArray(data?.projects) ? data.projects : [];
    await this.reconcile();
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
    return this.projects.some((project) => (project.characterIds ?? []).includes(id));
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

  publicView(project) {
    const shots = (project.shots ?? []).map((shot) => ({
      id: shot.id,
      index: shot.index,
      status: shot.status,
      prompt: shot.prompt,
      dialogue: shot.dialogue ?? '',
      sound: shot.sound ?? '',
      duration: shot.duration,
      seed: shot.seed,
      characterIds: shot.characterIds ?? [],
      characterNames: (project.characters ?? [])
        .filter((character) => (shot.characterIds ?? []).includes(character.id))
        .map((character) => character.name),
      attempts: shot.attempts ?? 0,
      comfyPromptId: shot.comfyPromptId ?? null,
      error: shot.error ?? null,
      result: shot.result ?? null,
      streamUrl: shot.status === 'done' ? `/api/drama/projects/${project.id}/shots/${shot.id}/stream` : null,
      downloadUrl: shot.status === 'done' ? `/api/drama/projects/${project.id}/shots/${shot.id}/download` : null
    }));

    return {
      id: project.id,
      title: project.title,
      story: project.story,
      synopsis: project.synopsis,
      style: project.style,
      status: project.status,
      error: project.error ?? null,
      warnings: project.warnings ?? [],
      params: project.params,
      characterIds: project.characterIds,
      characters: project.characters,
      shots,
      progress: this.progress(project),
      totalDuration: this.totalDuration(project),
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

  async create({ story, characterIds = [], params = {}, storyboard } = {}) {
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
    const now = Date.now();
    const shots = (storyboard?.shots ?? []).map((shot, index) => ({
      id: crypto.randomUUID(),
      index: index + 1,
      status: 'pending',
      prompt: shot.prompt,
      dialogue: shot.dialogue ?? '',
      sound: shot.sound ?? '',
      duration: shot.duration,
      seed: randomSeed(),
      characterIds: (shot.characterIds ?? []).filter((id) => snapshot.some((char) => char.id === id)),
      attempts: 0,
      comfyPromptId: null,
      startedAt: null,
      finishedAt: null,
      error: null,
      result: null
    }));

    const project = {
      id: crypto.randomUUID(),
      title: storyboard?.title || text.slice(0, 60) || '未命名短剧',
      story: text,
      synopsis: storyboard?.synopsis ?? '',
      style: storyboard?.style ?? '',
      status: 'draft',
      jobId: null,
      runNumber: 0,
      params: normalizeProjectParams(params),
      characterIds: ids,
      characters: snapshot,
      shots,
      warnings: storyboard?.warnings ?? [],
      result: null,
      error: null,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null
    };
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
    if (patch.synopsis !== undefined) project.synopsis = String(patch.synopsis).trim().slice(0, 1000);
    if (patch.style !== undefined) project.style = String(patch.style).trim().slice(0, 1000);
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
          existing,
          index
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
          result: null
        };
        Object.assign(shot, normalized, {
          index: index + 1,
          status: 'pending',
          error: null,
          result: null
        });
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

  validate(project) {
    if (!EDITABLE.has(project.status)) return '当前状态不能开始生成';
    const shots = project.shots ?? [];
    if (!shots.length) return '还没有分镜';
    if (shots.length > (this.drama.maxShots ?? 10)) return `镜头超过 ${this.drama.maxShots ?? 10} 个`;
    if (this.totalDuration(project) > (this.drama.maxProjectSeconds ?? 60)) {
      return `总时长超过 ${this.drama.maxProjectSeconds ?? 60} 秒`;
    }

    for (const shot of shots) {
      if (!shot.prompt?.trim()) return `第 ${shot.index} 个镜头缺少画面描述`;
      if (!(shot.duration >= 2 && shot.duration <= 15)) return `第 ${shot.index} 个镜头时长必须是 2–15 秒`;
      if (project.characters?.length && !(shot.characterIds ?? []).length) {
        return `第 ${shot.index} 个镜头没有绑定角色`;
      }
    }

    if (project.characters?.length) {
      for (const character of project.characters) {
        if (!(character.images ?? []).length) return `角色「${character.name}」还没有定妆图`;
      }
    }
    return null;
  }

  async start(project, jobs) {
    // Refresh first: a draft created before its portraits were uploaded should
    // pick them up now rather than fail validation against a stale snapshot.
    project.characters = this.characters.snapshot(project.characterIds ?? []);
    const error = this.validate(project);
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

  async remove(project) {
    if (ACTIVE.has(project.status)) throw bad(409, '运行中的项目不能删除');
    this.projects = this.projects.filter((item) => item.id !== project.id);
    await this.persist();
    await fsp.rm(this.clipDir(project.id), { recursive: true, force: true });
    await fsp.rm(this.finalPath(project.id), { force: true });
  }
}
