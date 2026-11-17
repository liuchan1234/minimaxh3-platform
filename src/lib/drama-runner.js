import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  characterAudioUploadName,
  characterUploadName,
  composeShotPrompt,
  resolveShotReferences,
  sceneKeys
} from './drama-refs.js';
import { directionSignature, neighborShots } from './prompt-director.js';
import { firstFrameArgs, isContinuation, lastFrameArgs, parseSsim, ssimArgs } from './frame-anchor.js';

/**
 * Executes one drama Job: wake the pod once, generate each unfinished shot with
 * the shared single-shot code path, persist after every shot, then concatenate.
 */
export class DramaRunner {
  constructor({ drama, characters, ffmpeg, config, assetImages = null, archive = null, promptDirector = null }) {
    this.drama = drama;
    this.characters = characters;
    this.ffmpeg = ffmpeg;
    this.config = config;
    this.dramaConfig = config.drama ?? {};
    // Optional: the Qwen image pod that fills the asset plan before filming.
    this.assetImages = assetImages;
    // Optional: R2 archiver for finished clips and the final film (best-effort).
    this.archive = archive;
    // Optional: expands each shot into beat-level H3 direction before filming.
    this.promptDirector = promptDirector;
  }

  async run(job, jobManager) {
    const project = this.drama.get(job.projectId);
    if (!project) throw new Error('短剧项目不存在');
    const manualJob = job.mode === 'manual-batch' || job.mode === 'manual-shot';

    // Pick up voice clips or images uploaded after the project was queued.
    await this.drama.refreshAssets(project).catch((err) => {
      console.warn(`[drama] 刷新项目资产失败：${err.message}`);
    });
    // Auto mode has no human to press 采用 before filming starts. Manual
    // projects already passed the approval step.
    if (!manualJob) {
      await this.drama.ensureAutoApprovals(project).catch((err) => {
        console.warn(`[drama] 自动采用定妆图失败：${err.message}`);
      });
    }

    if (job.cancelRequested) {
      await this.cancelProject(project, job, jobManager);
      return;
    }

    const ffmpegReady = await this.ffmpeg.isAvailable();
    if (!ffmpegReady) {
      await this.failProject(project, job, jobManager, '服务器未安装 ffmpeg，无法合成短剧');
      return;
    }

    if (this.assetImages?.enabled) {
      const missing = this.drama.assetPlanView(project).missing;
      if (missing.length) {
        console.log(`[drama] 先补 ${missing.length} 个资产图片：${missing.map((s) => s.name).join('、')}`);
        await jobManager.touch(job, { status: 'waking' });
        const tasks = await this.assetImages.fillMissing(project, {
          onProgress: ({ done, total }) => {
            job.progress = { completed: Math.min(done, project.shots?.length ?? 0), total: project.shots?.length ?? 0 };
          }
        });
        const failed = tasks.find((task) => task.status !== 'done');
        if (failed) {
          await this.failProject(project, job, jobManager, `资产「${failed.name}」生图失败：${failed.error ?? '未知错误'}`);
          return;
        }
        await this.drama.refreshAssets(project);
        // Newly generated stills are the latest look in auto mode.
        if (!manualJob) await this.drama.ensureAutoApprovals(project);
      }
    }

    const sortedShots = [...(project.shots ?? [])].sort((a, b) => a.index - b.index);
    let targets;
    if (manualJob) {
      if (job.shotId) {
        const target = sortedShots.find((shot) => shot.id === job.shotId);
        if (!target) {
          await this.failProject(project, job, jobManager, '要重做的镜头已经不存在');
          return;
        }
        targets = [target];
      } else {
        targets = sortedShots.filter((shot) => shot.status !== 'done');
      }
    } else {
      targets = sortedShots.filter((shot) => shot.status !== 'done');
    }
    // Manual jobs never assemble: the human reviews every clip first.
    const assemble = job.assemble !== false && !manualJob;
    const jobProgress = () => (manualJob
      ? {
          completed: targets.filter((shot) => shot.status === 'done').length,
          total: targets.length
        }
      : this.drama.progress(project));

    if (targets.length === 0) {
      if (!assemble) {
        await this.finishWithoutAssembly(project, job, jobManager, jobProgress());
        return;
      }
      await this.drama.setStatus(project, 'assembling');
      await jobManager.touch(job, { status: 'downloading' });
      try {
        await this.assembleProject(project);
      } catch (err) {
        if (err.canceled || project.status === 'canceled') {
          await jobManager.fail(job, '已取消', 'canceled');
          return;
        }
        await jobManager.fail(job, err.message);
        return;
      }
      await jobManager.touch(job, { status: 'done', finishedAt: Date.now(), error: null });
      return;
    }

    // Beat sheets are made while the pod wakes: the director only needs the
    // text, and a failure falls back to the template per shot. Manual jobs use
    // the saved prompt verbatim, so they skip this step.
    if (!manualJob) await this.prepareDirections(project, targets, job);

    const deadline = Date.now() + (this.dramaConfig.projectMaxRuntimeMs ?? 3 * 60 * 60 * 1000);
    await jobManager.touch(job, { status: 'waking', startedAt: Date.now() });
    const { comfy, podId } = await jobManager.resolvedComfy();
    jobManager.activeComfy = comfy;
    job.podId = podId;
    if (!(await comfy.isReady())) await jobManager.waitUntilReady(comfy, job);
    if (job.cancelRequested) {
      await this.cancelProject(project, job, jobManager);
      return;
    }

    await this.drama.setStatus(project, 'running', { startedAt: project.startedAt ?? Date.now() });
    await jobManager.touch(job, {
      status: 'generating',
      progress: jobProgress()
    });

    const uploadCache = new Map();
    const shots = manualJob ? targets : sortedShots;

    for (const shot of shots) {
      if (!manualJob && shot.status === 'done') continue;
      if (job.cancelRequested) {
        await this.cancelProject(project, job, jobManager);
        return;
      }
      if (Date.now() >= deadline) {
        await this.failProject(
          project,
          job,
          jobManager,
          `项目超时（${Math.round((this.dramaConfig.projectMaxRuntimeMs ?? 0) / 60000)} 分钟），已停止`
        );
        return;
      }

      const ok = await this.runShot(job, jobManager, comfy, project, shot, uploadCache, deadline);
      if (!ok) return;

      await jobManager.touch(job, { progress: jobProgress() });
    }

    if (job.cancelRequested) {
      await this.cancelProject(project, job, jobManager);
      return;
    }
    if (!assemble) {
      await this.finishWithoutAssembly(project, job, jobManager, jobProgress());
      return;
    }

    await this.drama.setStatus(project, 'assembling');
    await jobManager.touch(job, {
      status: 'downloading',
      progress: this.drama.progress(project)
    });
    try {
      await this.assembleProject(project);
    } catch (err) {
      if (err.canceled || project.status === 'canceled') {
        await jobManager.fail(job, '已取消', 'canceled');
        return;
      }
      await jobManager.fail(job, err.message);
      return;
    }
    await jobManager.touch(job, { status: 'done', finishedAt: Date.now(), error: null });
    console.log(`[drama] 完成 ${project.id}，${project.shots.length} 镜`);
  }

  /** Manual job finished: keep the project editable and wait for review. */
  async finishWithoutAssembly(project, job, jobManager, progress) {
    if (job.cancelRequested || project.status === 'canceled') {
      await this.cancelProject(project, job, jobManager);
      return;
    }
    await this.drama.setStatus(project, 'draft', {
      stage: 'videos',
      jobId: null,
      error: null,
      finishedAt: null
    });
    await jobManager.touch(job, {
      status: 'done',
      progress,
      finishedAt: Date.now(),
      error: null
    });
    console.log(`[drama] 完成 ${project.id} 的手动生成，等待检查视频`);
  }

  /**
   * Decide how this shot picks up the previous one:
   *   frame — same scene, same framing/angle: open on the previous last frame.
   *   video — same scene, different framing: pass the clip for identity/motion,
   *           the model re-frames the shot itself.
   *   null  — different scene or no finished previous shot: no linkage at all.
   * DRAMA_CHAIN_MODE=frame|video pins one behaviour, off disables it.
   */
  async planChain(project, shot) {
    const configured = String(this.dramaConfig.chainMode ?? 'auto').toLowerCase();
    const mode = ['off', 'frame', 'video'].includes(configured) ? configured : 'auto';
    if (mode === 'off') return { mode: null, previous: null };

    const previous = (project.shots ?? [])
      .filter((candidate) => candidate.index < shot.index)
      .sort((a, b) => b.index - a.index)[0];
    if (!previous || previous.status !== 'done' || !previous.result) return { mode: null, previous: null };

    const scenes = sceneKeys(project, shot);
    if (!scenes.size) return { mode: null, previous: null };
    const shared = [...sceneKeys(project, previous)].some((key) => scenes.has(key));
    if (!shared) return { mode: null, previous: null };

    const clip = this.drama.clipPath(project.id, previous.id);
    const exists = await fsp.access(clip).then(() => true).catch(() => false);
    if (!exists) return { mode: null, previous: null };

    if (mode === 'frame' || mode === 'video') return { mode, previous };
    return { mode: isContinuation(previous, shot) ? 'frame' : 'video', previous };
  }

  /**
   * Cut the previous clip's last frame and upload it as this shot's opening
   * reference. Cached on disk by previous shot id; re-extracted when the clip
   * is newer, which covers a regenerated shot.
   */
  async prepareFrameAnchor(jobManager, comfy, project, previous, uploadCache) {
    const clip = this.drama.clipPath(project.id, previous.id);
    const file = this.drama.store.path('drama', 'frames', `${previous.id}-last.png`);
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const [clipStat, frameStat] = await Promise.all([
      fsp.stat(clip),
      fsp.stat(file).catch(() => null)
    ]);
    if (!frameStat || frameStat.mtimeMs < clipStat.mtimeMs) {
      await this.ffmpeg.run(this.ffmpeg.bin ?? 'ffmpeg', lastFrameArgs(clip, file), {
        timeoutMs: 30_000
      });
    }

    const cacheKey = `frame:${previous.id}`;
    let name = uploadCache.get(cacheKey);
    if (!name) {
      const project8 = String(project.id).replace(/-/g, '').slice(0, 8) || 'project';
      const shot8 = String(previous.id).replace(/-/g, '').slice(0, 8) || 'shot';
      name = await jobManager.uploadEntry(comfy, { filePath: file }, `drama_${project8}_${shot8}_last.png`);
      uploadCache.set(cacheKey, name);
    }
    console.log(`[drama] ${project.id} 下一镜用第 ${previous.index} 镜末帧开画`);
    return { file, name };
  }

  /** SSIM between the anchor and the generated clip's first frame (best effort). */
  async measureAnchor(project, shot, anchor, video) {
    if (!anchor) return video ? { mode: 'video' } : null;
    const first = this.drama.store.path('drama', 'frames', `${shot.id}-first.png`);
    await fsp.mkdir(path.dirname(first), { recursive: true });
    const bin = this.ffmpeg.bin ?? 'ffmpeg';
    await this.ffmpeg.run(bin, firstFrameArgs(this.drama.clipPath(project.id, shot.id), first), {
      timeoutMs: 30_000
    });
    const { stderr } = await this.ffmpeg.run(bin, ssimArgs(anchor.file, first), { timeoutMs: 30_000 });
    return { mode: 'frame', similarity: parseSsim(stderr) };
  }

  /**
   * The previous shot's finished clip, usable as ref_video_0 so the model keeps
   * faces, costume, lighting and blocking across the cut. Only within the same
   * scene: after a location change the old frame would leak into the new set.
   * Every check failing just means "no reference video", never a failed shot.
   */
  async continuityClip(jobManager, comfy, project, shot, previous, uploadCache) {
    const file = this.drama.clipPath(project.id, previous.id);
    const cacheKey = `clip:${previous.id}`;
    let uploaded = uploadCache.get(cacheKey);
    if (!uploaded) {
      const name = `drama_${String(project.id).replace(/-/g, '').slice(0, 8)}_${String(previous.id)
        .replace(/-/g, '')
        .slice(0, 8)}_prev.mp4`;
      uploaded = await jobManager.uploadEntry(comfy, { filePath: file }, name);
      uploadCache.set(cacheKey, uploaded);
    }
    console.log(`[drama] ${project.id} 第 ${shot.index} 镜承接第 ${previous.index} 镜参考视频`);
    return uploaded;
  }

  /**
   * Reuse a stored beat sheet when the shot has not changed; otherwise ask the
   * director. Never throws: a failed direction just means the legacy prompt.
   */
  async prepareDirections(project, shots, job) {
    if (!this.promptDirector?.enabled) return;
    for (const shot of shots) {
      if (job?.cancelRequested) return;
      try {
        const refs = resolveShotReferences(project, shot, {
          perCharacter: this.dramaConfig.characterImagesPerShot ?? 2,
          maxImages: 9,
          maxAudios: this.drama.audioRefLimit(),
          cropSheet: this.dramaConfig.cropSheet !== false
        });
        const neighbors = neighborShots(project, shot);
        const sig = directionSignature(project, shot, refs, neighbors);
        if (shot.direction && shot.directionSig === sig) continue;
        const direction = await this.promptDirector.direct({ project, shot, refs, neighbors });
        shot.direction = direction;
        shot.directionSig = sig;
        shot.directionUpdatedAt = Date.now();
        this.drama.addWarnings(project, direction.warnings ?? []);
        await this.drama.touch(project);
      } catch (err) {
        console.warn(`[drama] 第 ${shot.index} 镜导演稿失败，回退模板：${err.message}`);
        shot.direction = null;
        shot.directionSig = null;
        shot.directionUpdatedAt = null;
        this.drama.addWarnings(project, [`第 ${shot.index} 镜导演稿生成失败，已回退模板：${err.message}`]);
        await this.drama.touch(project).catch(() => {});
      }
    }
  }

  /** Returns true on success, false when the whole project stopped. */
  async runShot(job, jobManager, comfy, project, shot, uploadCache, deadline) {
    const manualJob = job.mode === 'manual-batch' || job.mode === 'manual-shot';
    // The reviewed prompt is already fully compiled. Using it verbatim keeps
    // this identical to the single-shot workbench, including no auto chain.
    const verbatimPrompt = manualJob && shot.promptFinal?.trim() ? shot.promptFinal.trim() : '';
    let chain = { mode: null, previous: null };
    if (!verbatimPrompt) {
      try {
        chain = await this.planChain(project, shot);
      } catch (err) {
        console.warn(`[drama] 第 ${shot.index} 镜衔接规划失败，按独立镜头生成：${err.message}`);
      }
    }

    const refs = resolveShotReferences(project, shot, {
      perCharacter: this.dramaConfig.characterImagesPerShot ?? 2,
      // The frame anchor occupies one reference slot, so it gets 8 subjects.
      maxImages: chain.mode === 'frame' ? 8 : 9,
      maxAudios: this.drama.audioRefLimit(),
      // A six-view sheet is one picture; crop the cell this shot needs so the
      // model is not asked to pick a view out of six on its own.
      cropSheet: this.dramaConfig.cropSheet !== false
    });

    let video = null;
    let anchor = null;
    if (chain.mode === 'video') {
      try {
        video = await this.continuityClip(jobManager, comfy, project, shot, chain.previous, uploadCache);
      } catch (err) {
        console.warn(`[drama] 第 ${shot.index} 镜参考视频上传失败，改为无参考生成：${err.message}`);
      }
    } else if (chain.mode === 'frame') {
      try {
        anchor = await this.prepareFrameAnchor(jobManager, comfy, project, chain.previous, uploadCache);
        anchor.picture = refs.images.length + 1;
        refs.images.push({
          kind: 'frame',
          id: `frame:${chain.previous.id}`,
          uploadedName: anchor.name,
          file: anchor.file,
          subjectName: '上一镜末帧'
        });
      } catch (err) {
        // Losing the anchor falls back to the clip, so the cut still holds together.
        anchor = null;
        console.warn(`[drama] 第 ${shot.index} 镜末帧参考失败，改用参考视频：${err.message}`);
        try {
          video = await this.continuityClip(jobManager, comfy, project, shot, chain.previous, uploadCache);
        } catch (inner) {
          console.warn(`[drama] 第 ${shot.index} 镜参考视频也失败，改为无参考生成：${inner.message}`);
        }
      }
    }

    let lastError = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (job.cancelRequested) {
        await this.cancelProject(project, job, jobManager);
        return false;
      }
      try {
        Object.assign(shot, {
          status: 'uploading',
          error: null,
          attempts: (shot.attempts ?? 0) + 1,
          comfyPromptId: null,
          startedAt: Date.now(),
          finishedAt: null,
          result: null
        });
        await this.drama.touch(project);

        const images = [];
        for (const image of refs.images) {
          // The frame anchor was already cut and uploaded before the loop.
          if (image.uploadedName) {
            images.push(image.uploadedName);
            continue;
          }
          // One sheet can be cropped to different views for different shots, so
          // the cache key and the ComfyUI filename both carry the view.
          const cacheKey = image.cropView ? `${image.id}:${image.cropView}` : image.id;
          let uploaded = uploadCache.get(cacheKey);
          if (!uploaded) {
            let file = this.drama.characterImagePath(image.characterId, image.storedName);
            await fsp.access(file).catch(() => {
              throw new Error(`角色定妆图丢失：${path.basename(file)}`);
            });
            if (image.cropView) {
              file = await this.cropSheetCell(image, file).catch((err) => {
                console.warn(`[drama] 裁切 ${image.cropView} 失败，改用整张角色板：${err.message}`);
                return this.drama.characterImagePath(image.characterId, image.storedName);
              });
            }
            const baseName = characterUploadName(project.id, image.characterId, image);
            const name = image.cropView
              ? baseName.replace(/(\.[^.]+)$/, `-${image.cropView}$1`)
              : baseName;
            uploaded = await jobManager.uploadEntry(comfy, { filePath: file }, name);
            uploadCache.set(cacheKey, uploaded);
          }
          images.push(uploaded);
        }

        // Voice references: one upload per clip per project. A missing file is
        // a real error (the project snapshot points at a deleted clip), so it
        // must not silently turn into an unconditional generation.
        const audios = [];
        for (const audio of refs.audios ?? []) {
          const cacheKey = `audio:${audio.id}`;
          let uploaded = uploadCache.get(cacheKey);
          if (!uploaded) {
            const file = this.drama.characterAudioPath(audio.characterId, audio.storedName);
            await fsp.access(file).catch(() => {
              throw new Error(`角色参考音频丢失：${path.basename(file)}`);
            });
            uploaded = await jobManager.uploadEntry(
              comfy,
              { filePath: file },
              characterAudioUploadName(project.id, audio)
            );
            uploadCache.set(cacheKey, uploaded);
          }
          audios.push(uploaded);
        }

        const prompt = verbatimPrompt || composeShotPrompt(project, shot, refs, {
          continuity: Boolean(video),
          anchorPicture: anchor?.picture ?? 0,
          // Validated against the refs that actually survived cropping/anchor.
          direction: shot.direction ?? null
        });
        const shotDeadline = Math.min(
          deadline,
          Date.now() + (this.dramaConfig.shotMaxRuntimeMs ?? 20 * 60 * 1000)
        );

        const result = await jobManager.generateClip({
          comfy,
          jobId: `${project.id.slice(0, 8)}-${shot.id.slice(0, 8)}`,
          prompt,
          images,
          audios,
          video,
          params: { ...project.params, duration: shot.duration, seed: shot.seed },
          deadline: shotDeadline,
          shouldCancel: () => job.cancelRequested,
          onStatus: async (status, patch = {}) => {
            shot.status = status;
            if (patch.comfyPromptId) shot.comfyPromptId = patch.comfyPromptId;
            await this.drama.touch(project);
          }
        });

        const file = await this.writeClip(project, shot, result.buffer);
        let probe = null;
        try {
          probe = await this.ffmpeg.probe(file);
        } catch (err) {
          console.warn(`[drama] 镜头探测失败 ${shot.id}: ${err.message}`);
        }
        if (probe && !probe.hasAudio) throw new Error('镜头没有音轨');

        let anchorInfo = null;
        if (anchor || video) {
          try {
            anchorInfo = await this.measureAnchor(project, shot, anchor, video);
          } catch (err) {
            console.warn(`[drama] 首帧比对失败 ${shot.id}: ${err.message}`);
            anchorInfo = anchor ? { mode: 'frame', similarity: null } : { mode: 'video' };
          }
        }

        shot.result = {
          storedName: path.relative(this.drama.store.dir, file).split(path.sep).join('/'),
          size: result.buffer.length,
          duration: probe?.duration ?? shot.duration,
          width: probe?.width ?? null,
          height: probe?.height ?? null,
          hasAudio: probe?.hasAudio ?? null,
          source: 'generated',
          anchor: anchorInfo
        };
        shot.status = 'done';
        shot.error = null;
        shot.finishedAt = Date.now();
        shot.videoStale = false;
        await this.drama.touch(project);
        console.log(`[drama] ${project.id} 第 ${shot.index}/${project.shots.length} 镜完成`);
        return true;
      } catch (err) {
        if (err.canceled || job.cancelRequested) {
          await this.cancelProject(project, job, jobManager);
          return false;
        }
        lastError = err;
        shot.error = String(err.message ?? err).slice(0, 500);
        shot.status = attempt < 2 ? 'pending' : 'failed';
        await this.drama.touch(project);
        console.error(`[drama] 第 ${shot.index} 镜第 ${attempt} 次失败：${shot.error}`);
      }
    }

    await this.failProject(
      project,
      job,
      jobManager,
      `第 ${shot.index} 镜生成失败：${lastError?.message ?? '未知错误'}`
    );
    return false;
  }

  /**
   * Cut one cell out of a 2x3 character sheet with ffmpeg. Results are cached on
   * disk by image id + view, because the same view is usually needed many times.
   * The caller falls back to the full sheet when this throws.
   */
  async cropSheetCell(image, source) {
    const cell = Number(image.cropCell);
    if (!Number.isInteger(cell) || cell < 0 || cell > 5) return source;
    const out = this.drama.store.path('drama', 'crops', `${image.id}-${image.cropView}.png`);
    const cached = await fsp.access(out).then(() => true).catch(() => false);
    if (cached) return out;

    const col = cell % 2;
    const row = Math.floor(cell / 2);
    await fsp.mkdir(path.dirname(out), { recursive: true });
    const tmp = `${out}.${process.pid}.tmp.png`;
    try {
      await this.ffmpeg.run(this.ffmpeg.bin ?? 'ffmpeg', [
        '-y',
        '-i', source,
        '-vf', `crop=iw/2:ih/3:iw*${col}/2:ih*${row}/3`,
        '-frames:v', '1',
        tmp
      ], { timeoutMs: 30_000 });
      await fsp.rename(tmp, out);
      return out;
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  }

  async writeClip(project, shot, buffer) {
    const dir = this.drama.clipDir(project.id);
    await fsp.mkdir(dir, { recursive: true });
    const file = this.drama.clipPath(project.id, shot.id);
    const tmp = `${file}.tmp`;
    await fsp.writeFile(tmp, buffer);
    await fsp.rename(tmp, file);
    // Best-effort durability: a failed archive never fails the shot.
    await this.archive?.shotClip(project, shot, file);
    return file;
  }

  /** Concatenate finished clips into the final file; updates project status. */
  async assembleProject(project) {
    if (project.status === 'canceled') {
      throw Object.assign(new Error('已取消'), { canceled: true });
    }
    const shots = [...(project.shots ?? [])].sort((a, b) => a.index - b.index);
    if (!shots.length) throw new Error('项目没有镜头');
    if (shots.some((shot) => shot.status !== 'done' || !shot.result)) {
      throw new Error('还有镜头没有生成完成');
    }

    const clips = shots.map((shot) => this.drama.clipPath(project.id, shot.id));
    for (const clip of clips) {
      await fsp.access(clip).catch(() => {
        throw new Error(`镜头文件缺失：${path.basename(clip)}`);
      });
    }

    const first = shots.find((shot) => shot.result?.width && shot.result?.height)?.result;
    const out = this.drama.finalPath(project.id);
    const tmp = path.join(path.dirname(out), `.${project.id}.tmp.mp4`);
    await fsp.mkdir(path.dirname(out), { recursive: true });

    try {
      await this.drama.setStatus(project, 'assembling');
      const probe = await this.ffmpeg.assemble({
        clips,
        outPath: tmp,
        mode: this.dramaConfig.concatMode ?? 'auto',
        width: first?.width,
        height: first?.height
      });
      // Cancelling while ffmpeg runs cancels the project; do not resurrect it.
      if (project.status === 'canceled') {
        throw Object.assign(new Error('已取消'), { canceled: true });
      }
      const stat = await fsp.stat(tmp);
      await fsp.rename(tmp, out);
      project.result = {
        storedName: `drama/final/${project.id}.mp4`,
        size: stat.size,
        duration: probe.duration,
        width: probe.width,
        height: probe.height,
        hasAudio: probe.hasAudio
      };
      const archived = await this.archive?.final(project, out);
      if (archived?.key) project.result.r2Key = archived.key;
      await this.drama.setStatus(project, 'done', {
        finishedAt: Date.now(),
        error: null,
        jobId: null
      });
      return project.result;
    } catch (err) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      if (err.canceled || project.status === 'canceled') {
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), { canceled: true });
      }
      await this.drama.setStatus(project, 'failed', {
        error: `合成失败：${String(err.message ?? err).slice(0, 800)}`,
        finishedAt: Date.now(),
        jobId: null
      });
      throw err;
    }
  }

  async cancelProject(project, job, jobManager) {
    for (const shot of project.shots ?? []) {
      if (['uploading', 'submitting', 'generating', 'downloading'].includes(shot.status)) {
        shot.status = 'pending';
        shot.error = null;
        shot.finishedAt = null;
      }
    }
    await this.drama.setStatus(project, 'canceled', {
      jobId: null,
      error: null,
      finishedAt: Date.now()
    });
    await jobManager.fail(job, '已取消', 'canceled');
  }

  async failProject(project, job, jobManager, message) {
    await this.drama.setStatus(project, 'failed', {
      error: String(message).slice(0, 1000),
      jobId: null,
      finishedAt: Date.now()
    });
    await jobManager.fail(job, message);
  }
}
