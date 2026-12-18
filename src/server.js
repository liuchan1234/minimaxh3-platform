import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';

import {
  COOKIE_NAME,
  clearCookie,
  createLimiter,
  parseCookies,
  passwordMatches,
  safeEqualHost,
  sessionCookie,
  signSession,
  verifySession
} from './auth.js';
import { AssetImageRunner } from './lib/asset-images.js';
import { Assets } from './lib/assets.js';
import { mirrorPlanDefault, normalizePlanVariants, planVariantId } from './lib/character-variants.js';
import { CharacterLibrary, SCENE_VIEWS, SIX_VIEWS } from './lib/characters.js';
import { Comfy, comfyUrlFor } from './lib/comfy.js';
import { DramaRunner } from './lib/drama-runner.js';
import { DramaManager, MANUAL_START_ERROR, STAGES } from './lib/drama.js';
import {
  ANGLES,
  DEFAULT_PACING,
  FRAMINGS,
  MOVEMENTS,
  PACING_OPTIONS,
  TRANSITIONS,
  extractJson,
  normalizePacing,
  normalizeStoryboard,
  pacingRange
} from './lib/drama-schema.js';
import { buildShotPrefill } from './lib/drama-refs.js';
import { ensureStoryboardCharacters } from './lib/drama-cast.js';
import { DramaArchive } from './lib/drama-archive.js';
import { PromptDirector } from './lib/prompt-director.js';
import { Ffmpeg, clipProbeError } from './lib/ffmpeg.js';
import { ImageGate } from './lib/image-gate.js';
import { ImageGen } from './lib/image-gen.js';
import { normalizeImageSizes } from './lib/image-sizes.js';
import { ImageStudio } from './lib/image-studio.js';
import { JobManager } from './lib/jobs.js';
import { DeepSeekClient, buildStoryboardMessages } from './lib/llm.js';
import { LookCategories } from './lib/look-categories.js';
import { LookStudio } from './lib/look-studio.js';
import { NovelManager } from './lib/novel.js';
import { EXTENSIONS, MIME, decodeUploadName, looksLike, safeName } from './lib/media.js';
import { loadUploadNames, resolveMediaReference } from './lib/media-refs.js';
import { R2 } from './lib/r2.js';
import { Thumbs } from './lib/thumbs.js';
import { RunPod } from './lib/runpod.js';
import { ShotBatchRunner } from './lib/shot-batch-runner.js';
import { ShotBatchStudio } from './lib/shot-batches.js';
import { Store } from './lib/store.js';
import { resolveStyle, styleOptions } from './lib/styles.js';
import { ASPECT_FALLBACK, LIMITS } from './lib/workflow.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const env = process.env;

/**
 * Optional numeric env: a typo must fall back to the intended default instead
 * of NaN (which the workflow builder would silently replace with the template's
 * 4 steps / cfg 1, making the negative prompt inert again).
 */
const envNumber = (value, fallback) => {
  const n = Number(value);
  return value !== undefined && value !== '' && Number.isFinite(n) ? n : fallback;
};

/** DRAMA_CHAIN_MODE wins; the older DRAMA_CHAIN_SHOT_REFS=0 still means off. */
function resolveChainMode(source) {
  if ((source.DRAMA_CHAIN_SHOT_REFS ?? '1') === '0') return 'off';
  const mode = String(source.DRAMA_CHAIN_MODE ?? 'auto').trim().toLowerCase();
  return ['auto', 'frame', 'video', 'off'].includes(mode) ? mode : 'auto';
}

const imageEditWorkflowPath = String(
  env.IMAGE_EDIT_WORKFLOW_PATH ?? path.join(root, 'workflows', 'qwen-image-edit-2509-api.json')
).trim();

const config = {
  port: Number(env.PORT ?? 3000),
  dataDir: path.resolve(env.DATA_DIR ?? path.join(root, 'data')),
  publicDir: path.join(root, 'public'),
  templatePath: path.join(root, 'workflows', 'api-base.json'),
  payloadPath: path.resolve(env.POD_PAYLOAD_PATH ?? path.join(root, 'workflows', 'h3-gpu-pod.json')),
  apiKey: env.RUNPOD_API_KEY ?? '',
  // Escape hatch: if RunPod moves the control host again, point the app at the
  // new base without a deploy (default is the v2 API, v1 was retired).
  runpodBase: String(env.RUNPOD_API_BASE ?? '').trim(),
  podId: env.POD_ID ?? '',
  comfyUrlOverride: env.COMFY_URL ? env.COMFY_URL.replace(/\/+$/, '') : '',
  appPassword: env.APP_PASSWORD ?? '',
  sessionSecret: env.SESSION_SECRET || crypto.randomBytes(32).toString('base64url'),
  publicOrigin: env.PUBLIC_ORIGIN ?? '',
  maxUploadBytes: Number(env.MAX_UPLOAD_MB ?? 100) * 1024 * 1024,
  maxTotalUploadBytes: Number(env.MAX_TOTAL_UPLOAD_MB ?? 150) * 1024 * 1024,
  maxQueue: Number(env.MAX_QUEUE ?? 5),
  jobMaxRuntimeMs: Number(env.JOB_MAX_RUNTIME_MS ?? 20 * 60 * 1000),
  podWakeTimeoutMs: Number(env.POD_WAKE_TIMEOUT_MS ?? 20 * 60 * 1000),
  comfyPollMs: Number(env.COMFY_POLL_MS ?? 3000),
  hourlyUsd: Number(env.POD_HOURLY_USD ?? 0.89),
  maxStoryChars: Number(env.MAX_STORY_CHARS ?? 12_000),
  characterImagesMax: Number(env.CHARACTER_IMAGES_MAX ?? 6),
  characterAudiosMax: Number(env.CHARACTER_AUDIOS_MAX ?? 1),
  characterAudioMaxBytes: Number(env.CHARACTER_AUDIO_MAX_MB ?? 20) * 1024 * 1024,
  drama: {
    maxShots: Number(env.DRAMA_MAX_SHOTS ?? 10),
    maxProjectSeconds: Number(env.DRAMA_MAX_PROJECT_SECONDS ?? 120),
    // 12s is this H3 checkpoint's hard cap; the env var can only lower it.
    maxShotSeconds: Math.min(
      LIMITS.duration[1],
      Math.max(LIMITS.duration[0], Number(env.DRAMA_MAX_SHOT_SECONDS ?? LIMITS.duration[1]) || LIMITS.duration[1])
    ),
    // Library capacity is global (characters + scenes + props); the project
    // cast stays small because it goes into every shot prompt.
    maxCharacters: Number(env.DRAMA_MAX_CHARACTERS ?? 12),
    assetLibraryMax: Math.max(1, Number(env.ASSET_LIBRARY_MAX ?? 200) || 200),
    shotMaxRuntimeMs: Number(env.DRAMA_SHOT_MAX_RUNTIME_MS ?? 20 * 60 * 1000),
    projectMaxRuntimeMs: Number(env.DRAMA_PROJECT_MAX_RUNTIME_MS ?? 3 * 60 * 60 * 1000),
    characterImagesPerShot: Number(env.CHARACTER_IMAGES_PER_SHOT ?? 2),
    // Send the speaking character's voice clip as ref_audio. Off means never.
    voiceRefs: (env.DRAMA_VOICE_REFS ?? '1') !== '0',
    concatMode: env.DRAMA_FFMPEG_CONCAT_MODE ?? 'auto',
    // How a shot picks up the previous one inside the same scene:
    //   auto  — same framing/angle opens on the previous last frame (frame),
    //           otherwise feed the clip as ref_video_0 (video).
    //   frame / video — pin one behaviour. off — no cross-shot reference.
    chainMode: resolveChainMode(env),
    // Crop the six-view sheet down to the view a shot's framing needs.
    cropSheet: (env.DRAMA_CROP_SHEET ?? '1') !== '0',
    // Beat-level prompt direction. Each shot costs one DeepSeek call, so it
    // has its own kill switch and a fallback to the legacy template.
    promptDirector: (env.DRAMA_PROMPT_DIRECTOR ?? '1') !== '0',
    directorConcurrency: Math.max(1, Number(env.DRAMA_DIRECTOR_CONCURRENCY ?? 2)),
    directorTimeoutMs: Math.max(5_000, Number(env.DRAMA_DIRECTOR_TIMEOUT_MS ?? 45_000)),
    directorMaxTokens: Math.max(512, Number(env.DRAMA_DIRECTOR_MAX_TOKENS ?? 4096))
  },
  deepseek: {
    apiKey: env.DEEPSEEK_API_KEY ?? '',
    baseUrl: env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com',
    model: env.DEEPSEEK_MODEL ?? 'deepseek-chat',
    timeoutMs: Number(env.DEEPSEEK_TIMEOUT_MS ?? 90_000),
    // Storyboards with 8–10 detailed shots plus reasoning tokens can exceed
    // 4096; a truncated JSON forces a repair call that often truncates too.
    maxTokens: Math.max(1024, Number(env.DEEPSEEK_MAX_TOKENS ?? 8192))
  },
  // The novel workspace uses a smarter model and a much longer deadline than
  // storyboards: one chapter is 3000 Chinese characters, not a JSON blob.
  novel: {
    model: env.DEEPSEEK_NOVEL_MODEL ?? 'deepseek-v4-pro',
    temperature: Number(env.DEEPSEEK_NOVEL_TEMPERATURE ?? 1.1),
    outlineTemperature: Number(env.DEEPSEEK_NOVEL_OUTLINE_TEMPERATURE ?? 0.8),
    // v4-pro spends these tokens on thinking before it writes prose, so the
    // outline budget must cover both; the chapter budget covers ~3000 chars.
    maxTokens: Math.max(1024, Number(env.DEEPSEEK_NOVEL_MAX_TOKENS ?? 16384)),
    chapterMaxTokens: Math.max(1024, Number(env.DEEPSEEK_NOVEL_CHAPTER_MAX_TOKENS ?? 24576)),
    reasoningEffort: ['none', 'low', 'high', 'max'].includes(env.DEEPSEEK_NOVEL_REASONING_EFFORT)
      ? env.DEEPSEEK_NOVEL_REASONING_EFFORT
      : 'low',
    timeoutMs: Math.max(30_000, Number(env.DEEPSEEK_NOVEL_TIMEOUT_MS ?? 300_000)),
    // Long-range memory: keep the last N written chapters in full and compact
    // older ones into per-chapter summaries (backfilled automatically).
    recentChapters: Math.min(
      100,
      Math.max(1, Math.floor(Number(env.DEEPSEEK_NOVEL_RECENT_CHAPTERS ?? 10)) || 10)
    ),
    summaryMaxTokens: Math.min(
      8192,
      Math.max(128, Math.floor(Number(env.DEEPSEEK_NOVEL_SUMMARY_MAX_TOKENS ?? 800)) || 800)
    )
  },
  // Asset image generation runs on its own pod: one Qwen image takes seconds,
  // while an H3 clip takes minutes, so sharing a GPU would stall both.
  image: {
    podId: env.IMAGE_POD_ID ?? '',
    payloadPath: path.resolve(env.IMAGE_POD_PAYLOAD_PATH ?? path.join(root, 'workflows', 'qwen-image-gpu-pod.json')),
    workflowPath: path.resolve(env.IMAGE_WORKFLOW_PATH ?? path.join(root, 'workflows', 'qwen-image-2512-api.json')),
    // An explicit empty value turns reference-image generation off without
    // logging a read error for the default template.
    editWorkflowPath: imageEditWorkflowPath ? path.resolve(imageEditWorkflowPath) : '',
    comfyUrlOverride: env.IMAGE_COMFY_URL ? env.IMAGE_COMFY_URL.replace(/\/+$/, '') : '',
    stateFile: 'image-pod.json',
    hourlyUsd: Number(env.IMAGE_POD_HOURLY_USD ?? 0.89),
    pollMs: Number(env.IMAGE_POLL_MS ?? 3000),
    wakeTimeoutMs: Number(env.IMAGE_POD_WAKE_TIMEOUT_MS ?? 20 * 60 * 1000),
    runtimeMs: Number(env.IMAGE_MAX_RUNTIME_MS ?? 10 * 60 * 1000),
    // Free the image GPU when nothing has used it for a while; 0 disables.
    idleStopMs: Math.max(0, Number(env.IMAGE_IDLE_STOP_MINUTES ?? 15)) * 60 * 1000,
    // cfg <= 1 makes ComfyUI skip the unconditional branch, so a negative
    // prompt is silently ignored. The defaults therefore run the undistilled
    // model (no Lightning LoRA) at 30 steps / cfg 3.5: slower, but the style
    // presets' negative prompts actually take part in sampling. Setting
    // IMAGE_LORA opts into the ~10x faster Lightning draft, and then the step
    // and cfg defaults follow it to 4 / 1 (negatives inert again) so a lone
    // IMAGE_LORA cannot accidentally run the distilled model at cfg 3.5.
    steps: envNumber(env.IMAGE_STEPS, env.IMAGE_LORA ? 4 : 30),
    cfg: envNumber(env.IMAGE_CFG, env.IMAGE_LORA ? 1 : 3.5),
    unetName: env.IMAGE_UNET ?? '',
    clipName: env.IMAGE_CLIP ?? '',
    vaeName: env.IMAGE_VAE ?? '',
    // An unset IMAGE_LORA means "not distilled": the Lightning node is
    // bypassed. Set it to the safetensors name for the fast cfg-1 mode.
    loraName: env.IMAGE_LORA === undefined ? '' : env.IMAGE_LORA,
    loraStrength: env.IMAGE_LORA_STRENGTH ? Number(env.IMAGE_LORA_STRENGTH) : 1,
    // Qwen-Image-Edit overrides. Unset IMAGE_EDIT_LORA also bypasses its
    // Lightning node for the same cfg > 1 reason. The edit graph gets its own
    // step/cfg defaults so a distilled edit LoRA can stay at 4 / 1 without
    // dragging the undistilled text-to-image graph down with it.
    editUnetName: env.IMAGE_EDIT_UNET ?? '',
    editLoraName: env.IMAGE_EDIT_LORA === undefined ? '' : env.IMAGE_EDIT_LORA,
    editSteps: envNumber(
      env.IMAGE_EDIT_STEPS,
      env.IMAGE_EDIT_LORA ? 4 : envNumber(env.IMAGE_STEPS, 30)
    ),
    editCfg: envNumber(
      env.IMAGE_EDIT_CFG,
      env.IMAGE_EDIT_LORA ? 1 : envNumber(env.IMAGE_CFG, 3.5)
    ),
    editLoraStrength: env.IMAGE_EDIT_LORA_STRENGTH ? Number(env.IMAGE_EDIT_LORA_STRENGTH) : undefined,
    // Standalone image workbench: batch size, reference count, queue depth and
    // how much finished history stays on the volume.
    maxBatch: Math.min(4, Math.max(1, Number(env.IMAGE_MAX_BATCH ?? 4) || 4)),
    maxReferences: 3,
    maxQueued: Math.max(1, Number(env.IMAGE_MAX_QUEUE ?? 40) || 40),
    galleryMaxJobs: Math.max(20, Number(env.IMAGE_GALLERY_MAX ?? 300) || 300),
    galleryTtlMs: Math.max(1, Number(env.IMAGE_GALLERY_TTL_DAYS ?? 30) || 30) * 86400000,
    maxReferenceBytes: 20 * 1024 * 1024
  },
  // Quick-page multi-shot batches: one aggregate queue slot, sequential shots.
  shotBatch: {
    maxShots: Math.min(12, Math.max(1, Number(env.SHOT_BATCH_MAX_SHOTS ?? 12) || 12)),
    maxTotalRefs: Math.max(1, Number(env.SHOT_BATCH_MAX_TOTAL_REFS ?? 60) || 60),
    maxTotalRefBytes: Math.max(1, Number(env.SHOT_BATCH_MAX_REF_MB ?? 300) || 300) * 1024 * 1024,
    maxPromptChars: Math.max(1000, Number(env.SHOT_BATCH_MAX_PROMPT_CHARS ?? 8000) || 8000),
    shotMaxRuntimeMs: Math.max(60_000, Number(env.SHOT_BATCH_SHOT_MAX_RUNTIME_MS ?? 20 * 60 * 1000) || 20 * 60 * 1000),
    maxRuntimeMs: Math.max(60_000, Number(env.SHOT_BATCH_MAX_RUNTIME_MS ?? 4 * 60 * 60 * 1000) || 4 * 60 * 60 * 1000),
    maxConsecutiveFailures: Math.max(1, Number(env.SHOT_BATCH_MAX_CONSECUTIVE_FAILURES ?? 3) || 3),
    maxBatches: Math.max(1, Number(env.SHOT_BATCH_MAX_BATCHES ?? 30) || 30),
    ttlMs: Math.max(1, Number(env.SHOT_BATCH_TTL_DAYS ?? 30) || 30) * 86400000
  },
  ffmpeg: {
    bin: env.FFMPEG_BIN ?? 'ffmpeg',
    probeBin: env.FFPROBE_BIN ?? 'ffprobe',
    timeoutMs: Number(env.DRAMA_FFMPEG_TIMEOUT_MS ?? 10 * 60 * 1000)
  },
  r2: {
    accountId: env.R2_ACCOUNT_ID ?? '',
    accessKeyId: env.R2_ACCESS_KEY_ID ?? '',
    secretAccessKey: env.R2_SECRET_ACCESS_KEY ?? '',
    bucket: env.R2_BUCKET ?? '',
    endpoint: env.R2_ENDPOINT ?? '',
    prefix: env.R2_PREFIX ?? ''
  }
};

const r2Configured = Boolean(
  config.r2.bucket &&
  config.r2.accessKeyId &&
  config.r2.secretAccessKey &&
  (config.r2.endpoint || config.r2.accountId)
);
if (!r2Configured && (config.r2.bucket || config.r2.accessKeyId)) {
  console.error('[config] R2 变量不完整，素材库保持关闭（需要 R2_ACCOUNT_ID / ACCESS_KEY_ID / SECRET_ACCESS_KEY / BUCKET）');
}

if (!env.SESSION_SECRET) {
  console.warn('[config] SESSION_SECRET 未设置，已生成临时值（重启后所有登录失效）');
}
if (!config.appPassword) {
  console.error('[config] APP_PASSWORD 未设置，所有登录都会失败');
}
if (!config.apiKey && !config.comfyUrlOverride) {
  console.error('[config] 需要 RUNPOD_API_KEY 或 COMFY_URL 至少一个');
}

const store = new Store(config.dataDir);
const template = JSON.parse(await fsp.readFile(config.templatePath, 'utf8'));

// Asset images are optional: a missing or unreadable graph disables 生图 without
// taking the video workbench down with it.
let imageTemplate = null;
try {
  imageTemplate = JSON.parse(await fsp.readFile(config.image.workflowPath, 'utf8'));
} catch (err) {
  console.error(`[config] 生图工作流读取失败：${config.image.workflowPath}（${err.message}），生图已禁用`);
}

// The edit graph is optional: without it every look stays text-to-image, and
// the UI hides the reference picker instead of queuing jobs that would fail.
let imageEditTemplate = null;
if (config.image.editWorkflowPath) {
  try {
    imageEditTemplate = JSON.parse(await fsp.readFile(config.image.editWorkflowPath, 'utf8'));
  } catch (err) {
    console.warn(`[config] 参考图生图工作流读取失败：${config.image.editWorkflowPath}（${err.message}），参考图生图已禁用`);
  }
}

const runpodBase = config.runpodBase ? { baseUrl: config.runpodBase } : {};
const runpod = config.apiKey
  ? new RunPod({ apiKey: config.apiKey, ...runpodBase, store, payloadPath: config.payloadPath })
  : null;
const imageRunpod = config.apiKey
  ? new RunPod({ apiKey: config.apiKey, ...runpodBase, store, payloadPath: config.image.payloadPath, stateFile: config.image.stateFile })
  : null;

const r2 = r2Configured ? new R2(config.r2) : null;
const assets = new Assets({ store, r2, maxBytes: config.maxUploadBytes });

const characters = new CharacterLibrary({
  store,
  maxCharacters: config.drama.assetLibraryMax,
  imagesPerCharacter: config.characterImagesMax,
  maxImageBytes: Math.min(config.maxUploadBytes, 20 * 1024 * 1024),
  audiosPerCharacter: Math.max(0, config.characterAudiosMax),
  maxAudioBytes: Math.min(config.maxUploadBytes, config.characterAudioMaxBytes)
});
// The director must exist before the manager so prompt generation can use it.
const llm = new DeepSeekClient(config.deepseek);
const promptDirector = new PromptDirector({ llm, config: config.drama });

const drama = new DramaManager({ store, characters, config, promptDirector });
const ffmpeg = new Ffmpeg(config.ffmpeg);
const thumbs = new Thumbs({
  dir: path.join(config.dataDir, 'thumbs'),
  ffmpegBin: config.ffmpeg.bin
});

// Novel chapters are plain prose, so they get their own client: no JSON mode,
// a reasoning-capable model, and a deadline measured in minutes.
const novelLlm = new DeepSeekClient({
  apiKey: config.deepseek.apiKey,
  baseUrl: config.deepseek.baseUrl,
  model: config.novel.model,
  timeoutMs: config.novel.timeoutMs,
  maxTokens: config.novel.maxTokens
});
const novels = new NovelManager({ store, llm: novelLlm, config: config.novel });
await novels.init();

const imageGen = new ImageGen({
  runpod: imageRunpod,
  comfyFactory: (url) => new Comfy(url),
  template: imageTemplate,
  editTemplate: imageEditTemplate,
  config: config.image,
  store
});
const dramaArchive = new DramaArchive({ assets, characters, drama });
// Project asset images and library look jobs share one image pod, so they
// submit through one gate instead of racing each other for the GPU.
const imageGate = new ImageGate();
const lookCategories = new LookCategories({ store });
const assetImages = new AssetImageRunner({
  drama,
  characters,
  imageGen,
  store,
  archive: dramaArchive,
  config: config.image,
  gate: imageGate
});
const lookStudio = new LookStudio({
  characters,
  imageGen,
  llm,
  categories: lookCategories,
  store,
  config: { ...config.image, imagesPerCharacter: config.characterImagesMax },
  gate: imageGate
});
// Free-form image workbench: owns its own queue and gallery, but submits
// through the same gate so it never races the other two image flows.
const imageStudio = new ImageStudio({
  imageGen,
  assets,
  store,
  config: config.image,
  gate: imageGate
});

// Asset batches arrive in bursts: release the image GPU once the queue has been
// empty for IMAGE_IDLE_STOP_MINUTES (default 15, 0 disables).
imageGen.startIdleWatcher({
  isBusy: () => Boolean(assetImages.active)
    || assetImages.tasks.some((task) => task.status === 'queued')
    || lookStudio.busy
    || imageStudio.busy
});

const dramaRunner = new DramaRunner({
  drama,
  characters,
  ffmpeg,
  config,
  assetImages,
  archive: dramaArchive,
  promptDirector
});

// Multi-shot batches reuse the single video queue: one batch = one job slot.
const shotBatches = new ShotBatchStudio({
  store,
  assets,
  config: config.shotBatch
});
const shotBatchRunner = new ShotBatchRunner({
  studio: shotBatches,
  ffmpeg,
  config: config.shotBatch
});

const jobs = new JobManager({
  store,
  runpod,
  template,
  assets,
  dramaRunner,
  shotBatchRunner,
  comfyFactory: (url) => new Comfy(url),
  config: {
    ...config,
    podId: config.podId,
    // pod.json wins over the env id: renting a fresh pod changes the id.
    getPodId: currentPodId
  }
});
shotBatches.bindJobs(jobs);

await store.init();
await characters.init();
await lookCategories.init();
await drama.init(); // reconcile projects before jobs.init marks old jobs interrupted
await assets.init(); // resume may archive a recovered clip, so R2 must be ready first
await imageStudio.init(); // restore the gallery; never resumes interrupted GPU work
await shotBatches.init(); // settle batch records before jobs.init starts pumping
await jobs.init();

const ffmpegAvailable = await ffmpeg.isAvailable();
if (!ffmpegAvailable) {
  console.warn('[config] ffmpeg/ffprobe 不可用，短剧合成已禁用（生成仍可用但无法出片）');
}
if (!llm.enabled) {
  console.warn('[config] DEEPSEEK_API_KEY 未设置，自动拆镜已禁用（手工分镜仍可用）');
}

// Keep the runtime pod id in step with pod.json (it changes when a pod is recreated).
async function currentPodId() {
  const saved = await store.readJson('pod.json', {});
  return saved.podId || config.podId || '';
}

const r2Origin = r2Configured
  ? (config.r2.endpoint ? new URL(config.r2.endpoint).origin : `https://${config.r2.accountId}.r2.cloudflarestorage.com`)
  : '';
const cspR2 = r2Origin ? ` ${r2Origin}` : '';
const csp = [
  "default-src 'self'",
  `img-src 'self' blob: data:${cspR2}`,
  `media-src 'self' blob:${cspR2}`,
  `connect-src 'self'${cspR2}`,
  "style-src 'self'",
  "script-src 'self'",
  "base-uri 'none'",
  "form-action 'self'"
].join('; ');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Same-origin only: the shell embeds its own workspace pages in iframes.
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', csp);
  next();
});

const isHttps = (req) => req.secure || req.headers['x-forwarded-proto'] === 'https';

app.use('/api', (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (!safeEqualHost(req.headers.origin, config.publicOrigin, req.headers.host)) {
    return res.status(403).json({ error: '请求来源不合法' });
  }
  next();
});

const requireAuth = (req, res, next) => {
  const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (!verifySession(config.sessionSecret, token)) return res.status(401).json({ error: '未登录' });
  next();
};

const loginLimiter = createLimiter({ limit: 5, windowMs: 15 * 60 * 1000 });
const uploadLimiter = createLimiter({ limit: 40, windowMs: 10 * 60 * 1000 });
const jobLimiter = createLimiter({ limit: 60, windowMs: 60 * 60 * 1000 });
const llmLimiter = createLimiter({ limit: 20, windowMs: 60 * 60 * 1000 });
// One workbench submission can create up to four images; the queue itself caps
// concurrent GPU work, so this only stops a runaway client from filling memory.
const imageLimiter = createLimiter({ limit: 120, windowMs: 60 * 60 * 1000 });
// One novel can legitimately call the model many times in a session (outline,
// cast, each volume, each 20-chapter plan segment, every chapter). Writing 400
// chapters takes hours, so 200/hour is a loop guard, not a realistic budget.
const novelLimiter = createLimiter({ limit: 200, windowMs: 60 * 60 * 1000 });

app.get('/api/health', (req, res) => res.json({ ok: true, storage: r2Configured ? 'r2' : 'local' }));

app.post('/api/login', async (req, res) => {
  const limit = loginLimiter(req.ip);
  if (!limit.ok) return res.status(429).set('Retry-After', String(limit.retryAfter)).json({ error: '尝试次数过多，请稍后再试' });

  if (!passwordMatches(req.body?.password, config.appPassword)) {
    await new Promise((r) => setTimeout(r, 250));
    return res.status(401).json({ error: '密码错误' });
  }
  res.setHeader('Set-Cookie', sessionCookie(signSession(config.sessionSecret), { secure: isHttps(req) }));
  return res.json({ ok: true });
});

app.post('/api/logout', (req, res) => {
  res.setHeader('Set-Cookie', clearCookie());
  res.json({ ok: true });
});

app.get('/api/me', (req, res) => {
  const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
  res.json({ authenticated: verifySession(config.sessionSecret, token) });
});

// ---------------------------------------------------------------- uploads

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, path.join(config.dataDir, 'uploads')),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `${crypto.randomUUID()}${ext}`);
    }
  }),
  limits: { fileSize: config.maxUploadBytes, files: 1 },
  fileFilter: (req, file, cb) => {
    const kind = String(req.body?.kind ?? '');
    const ext = path.extname(file.originalname).toLowerCase();
    const allowed = EXTENSIONS[kind];
    if (!allowed || !allowed.has(ext)) {
      return cb(Object.assign(new Error(`不支持的文件类型：${ext || '未知'}`), { status: 400 }));
    }
    cb(null, true);
  }
});

const characterUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, path.join(config.dataDir, 'characters', '.tmp')),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `${crypto.randomUUID()}${ext}`);
    }
  }),
  limits: {
    fileSize: Math.min(config.maxUploadBytes, 20 * 1024 * 1024),
    files: config.characterImagesMax
  },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!EXTENSIONS.image.has(ext)) {
      return cb(Object.assign(new Error(`不支持的文件类型：${ext || '未知'}`), { status: 400 }));
    }
    cb(null, true);
  }
});

/** Character voice clips: one audio file per upload, content sniffed later. */
const characterAudioUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, path.join(config.dataDir, 'characters', '.tmp')),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `${crypto.randomUUID()}${ext}`);
    }
  }),
  limits: {
    fileSize: Math.min(config.maxUploadBytes, config.characterAudioMaxBytes),
    files: Math.max(1, config.characterAudiosMax)
  },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!EXTENSIONS.audio.has(ext)) {
      return cb(Object.assign(new Error(`不支持的文件类型：${ext || '未知'}`), { status: 400 }));
    }
    cb(null, true);
  }
});

/** Manual-workbench shot clips: one mp4, probed before it is accepted. */
const videoUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, path.join(config.dataDir, 'drama', '.tmp')),
    filename: (req, file, cb) => cb(null, `${crypto.randomUUID()}.mp4`)
  }),
  limits: { fileSize: config.maxUploadBytes, files: 1 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (ext !== '.mp4') {
      return cb(Object.assign(new Error('只支持 mp4 视频'), { status: 400 }));
    }
    cb(null, true);
  }
});

app.post('/api/uploads', requireAuth, (req, res, next) => {
  const limit = uploadLimiter(req.ip);
  if (!limit.ok) return res.status(429).json({ error: '上传过于频繁' });
  next();
}, upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: '没有收到文件' });

    // The extension was checked in fileFilter; verify the bytes look plausible.
    const head = Buffer.alloc(16);
    const handle = await fsp.open(req.file.path, 'r');
    await handle.read(head, 0, 16, 0);
    await handle.close();
    if (!looksLike(req.body.kind, head)) {
      await fsp.rm(req.file.path, { force: true });
      return res.status(400).json({ error: '文件内容与类型不符' });
    }

    return res.json({
      uploadId: path.parse(req.file.filename).name,
      storedName: req.file.filename,
      originalName: safeName(decodeUploadName(req.file.originalname)),
      kind: req.body.kind,
      size: req.file.size,
      previewUrl: `/api/uploads/${encodeURIComponent(req.file.filename)}`
    });
  } catch (err) {
    next(err);
  }
});

app.get('/api/uploads/:file', requireAuth, async (req, res) => {
  const file = path.basename(req.params.file);
  if (file !== req.params.file) return res.status(400).end();
  res.sendFile(path.join(config.dataDir, 'uploads', file), (err) => {
    if (err) res.status(404).end();
  });
});

// ---------------------------------------------------------------- assets (R2)

app.get('/api/config', requireAuth, (req, res) => {
  res.json({
    r2: assets.enabled,
    resultFolder: assets.resultFolder,
    maxUploadMb: Math.round(config.maxUploadBytes / 1024 / 1024),
    limits: LIMITS,
    drama: {
      llm: llm.enabled,
      promptDirector: promptDirector.enabled,
      ffmpeg: ffmpegAvailable,
      maxShots: config.drama.maxShots,
      maxProjectSeconds: config.drama.maxProjectSeconds,
      maxShotSeconds: config.drama.maxShotSeconds,
      defaultPacing: DEFAULT_PACING,
      pacings: PACING_OPTIONS.map((item) => ({
        ...item,
        ...pacingRange(item.key, config.drama.maxProjectSeconds)
      })),
      framings: FRAMINGS,
      angles: ANGLES,
      movements: MOVEMENTS,
      transitions: TRANSITIONS,
      maxCharacters: config.drama.maxCharacters,
      assetLibraryMax: config.drama.assetLibraryMax,
      maxStoryChars: config.maxStoryChars,
      characterImagesMax: config.characterImagesMax,
      characterImagesPerShot: config.drama.characterImagesPerShot,
      characterAudiosMax: config.characterAudiosMax,
      chainMode: config.drama.chainMode,
      imageGen: assetImages.enabled,
      imageEdit: assetImages.editEnabled,
      lookStudio: { enabled: lookStudio.enabled },
      styles: styleOptions(),
      stages: STAGES,
      sheetViews: SIX_VIEWS,
      sceneViews: SCENE_VIEWS
    },
    image: {
      enabled: imageStudio.enabled,
      editEnabled: imageStudio.editEnabled,
      steps: config.image.steps,
      cfg: config.image.cfg,
      editSteps: config.image.editSteps,
      editCfg: config.image.editCfg,
      maxBatch: config.image.maxBatch,
      maxReferences: config.image.maxReferences,
      maxQueue: config.image.maxQueued
    },
    shotBatch: {
      enabled: true,
      maxShots: config.shotBatch.maxShots,
      maxImagesPerShot: LIMITS.images,
      maxPromptChars: config.shotBatch.maxPromptChars,
      maxBatches: config.shotBatch.maxBatches
    }
  });
});

// ---------------------------------------------------------------- settings

app.get('/api/settings', requireAuth, (req, res) => {
  res.json({ r2: assets.enabled, resultFolder: assets.resultFolder });
});

app.post('/api/settings', requireAuth, async (req, res, next) => {
  try {
    if (!assets.enabled) return res.status(400).json({ error: '没有配置 R2，成片只保存在服务器' });
    const folder = await assets.setResultFolder(req.body?.resultFolder);
    console.log(`[settings] 成片保存目录 -> results/${folder ? `${folder}/` : ''}`);
    res.json({ resultFolder: folder });
  } catch (err) {
    next(err);
  }
});

app.post('/api/assets/presign', requireAuth, (req, res, next) => {
  const limit = uploadLimiter(req.ip);
  if (!limit.ok) return res.status(429).json({ error: '上传过于频繁' });
  next();
}, async (req, res, next) => {
  try {
    const { name, kind, size, folder } = req.body ?? {};
    res.json(await assets.presign({ name, kind, size, folder }));
  } catch (err) {
    next(err);
  }
});

app.post('/api/assets/commit', requireAuth, (req, res, next) => {
  const limit = uploadLimiter(req.ip);
  if (!limit.ok) return res.status(429).json({ error: '上传过于频繁' });
  next();
}, async (req, res, next) => {
  try {
    const { assetId, kind, ext, name, folder } = req.body ?? {};
    res.json(await assets.commit({ assetId, kind, ext, name, folder }));
  } catch (err) {
    next(err);
  }
});

// Relay upload: used when the browser cannot PUT to R2 directly (no CORS on a
// shared bucket). The bytes land in R2 just like a direct upload, so the asset
// library behaves the same.
app.post('/api/assets/upload', requireAuth, (req, res, next) => {
  const limit = uploadLimiter(req.ip);
  if (!limit.ok) return res.status(429).json({ error: '上传过于频繁' });
  next();
}, upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: '没有收到文件' });
    const buffer = await fsp.readFile(req.file.path);
    const asset = await assets.upload({
      kind: String(req.body.kind ?? ''),
      name: decodeUploadName(req.file.originalname),
      folder: String(req.body.folder ?? ''),
      buffer
    });
    res.json(asset);
  } catch (err) {
    next(err);
  } finally {
    if (req.file?.path) await fsp.rm(req.file.path, { force: true }).catch(() => {});
  }
});

app.get('/api/assets', requireAuth, async (req, res, next) => {
  try {
    const int = (value, fallback) => {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? Math.floor(parsed) : fallback;
    };
    const page = await assets.list({
      kind: typeof req.query.kind === 'string' ? req.query.kind : '',
      folder: typeof req.query.folder === 'string' ? req.query.folder : undefined,
      q: typeof req.query.q === 'string' ? req.query.q.slice(0, 100) : '',
      offset: Math.max(0, int(req.query.offset, 0)),
      limit: Math.min(500, Math.max(1, int(req.query.limit, 200)))
    });
    res.json({
      ...page,
      folders: assets.listFolders(),
      root: assets.rootCounts(),
      totals: assets.totals()
    });
  } catch (err) {
    next(err);
  }
});

app.get('/api/assets/:id/thumb', requireAuth, async (req, res, next) => {
  try {
    if (!assets.enabled) return res.status(404).end();
    const item = assets.get(req.params.id);
    if (!item) return res.status(404).json({ error: '素材不存在' });
    if (item.kind !== 'image' && item.kind !== 'video') return res.status(404).end();
    const file = await thumbs.get(item, () => r2.presignGet(item.key, { expires: 900 }));
    if (file) {
      res.setHeader('Cache-Control', 'private, max-age=86400');
      res.type('image/jpeg');
      return res.sendFile(file);
    }
    // ffmpeg is unavailable or could not decode this object: still let a
    // plain image show up rather than leaving the card blank.
    if (item.kind === 'image') {
      return res.redirect(302, await r2.presignGet(item.key, { expires: 3600 }));
    }
    return res.status(404).end();
  } catch (err) {
    next(err);
  }
});

app.get('/api/assets/:id/download', requireAuth, async (req, res, next) => {
  try {
    if (!assets.enabled) return res.status(404).json({ error: '没有配置 R2' });
    const item = assets.get(req.params.id);
    if (!item) return res.status(404).json({ error: '素材不存在' });
    const url = await r2.presignGet(item.key, { filename: item.name, attachment: true });
    res.redirect(302, url);
  } catch (err) {
    next(err);
  }
});

// Folder routes must come before `/api/assets/:id` so "folders" is not read as
// an asset id. R2 stores folders as key prefixes; the API keeps them in sync.
app.post('/api/assets/folders', requireAuth, async (req, res, next) => {
  try {
    res.json(await assets.createFolder(req.body?.path));
  } catch (err) {
    next(err);
  }
});

app.patch('/api/assets/folders', requireAuth, async (req, res, next) => {
  try {
    const moved = await assets.renameFolder(req.body?.from, req.body?.to);
    await jobs.relocateResults(moved.relocated);
    res.json({ ok: true, path: moved.path, folders: assets.listFolders() });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/assets/folders', requireAuth, async (req, res, next) => {
  try {
    await assets.deleteFolder(req.query?.path);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

app.patch('/api/assets/:id', requireAuth, async (req, res, next) => {
  try {
    const { folder, name } = req.body ?? {};
    if (folder === undefined && name === undefined) {
      return res.status(400).json({ error: '没有要修改的内容' });
    }
    let asset = null;
    let relocated = [];
    if (name !== undefined) asset = await assets.rename(req.params.id, name);
    if (folder !== undefined) {
      const moved = await assets.move(req.params.id, folder);
      asset = moved.asset;
      relocated = moved.relocated;
    }
    await jobs.relocateResults(relocated);
    res.json({ asset });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/assets/:id', requireAuth, async (req, res, next) => {
  try {
    await assets.remove(req.params.id);
    await thumbs.remove(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------- options

let optionsCache = { at: 0, value: null };

app.get('/api/options', requireAuth, async (req, res) => {
  const fallback = {
    aspect_ratio: ASPECT_FALLBACK,
    sampler_name: ['euler', 'euler_ancestral', 'dpmpp_2m', 'dpmpp_sde'],
    scheduler: ['simple', 'normal', 'beta', 'karras'],
    source: 'fallback'
  };
  if (optionsCache.value && Date.now() - optionsCache.at < 10 * 60 * 1000) {
    return res.json(optionsCache.value);
  }
  try {
    const podId = await currentPodId();
    const url = comfyUrlFor({ podId, override: config.comfyUrlOverride });
    if (!url) return res.json(fallback);

    // Never block the first page load on a stopped or booting GPU.
    if (!config.comfyUrlOverride && runpod) {
      const pod = await runpod.getPod(podId).catch(() => null);
      if (!pod || pod.desiredStatus !== 'RUNNING' || !(Number(pod.runtime?.uptimeInSeconds) > 0)) {
        return res.json(fallback);
      }
    }

    const response = await fetch(`${url}/object_info`, { signal: AbortSignal.timeout(8000) });
    if (!response.ok) return res.json(fallback);
    const info = await response.json();
    const combo = (node, input) => {
      const spec = info?.[node]?.input?.required?.[input] ?? info?.[node]?.input?.optional?.[input];
      const options = spec?.[0];
      return Array.isArray(options) && options.every((v) => typeof v === 'string') ? options : undefined;
    };
    const value = {
      aspect_ratio: combo('ResolutionSelector', 'aspect_ratio') ?? ASPECT_FALLBACK,
      sampler_name: combo('KSamplerSelect', 'sampler_name') ?? fallback.sampler_name,
      scheduler: combo('BasicScheduler', 'scheduler') ?? fallback.scheduler,
      source: 'pod'
    };
    optionsCache = { at: Date.now(), value };
    return res.json(value);
  } catch {
    return res.json(fallback);
  }
});

app.get('/api/prompt-template', requireAuth, (req, res) => {
  res.json({ text: template['263']?.inputs?.text ?? '' });
});

// ---------------------------------------------------------------- pod

/** True when ComfyUI answers through the pod proxy. Short budget: this runs on every poll. */
async function comfyReachable(podId, timeoutMs = 3000) {
  try {
    const res = await fetch(`${RunPod.urlFor(podId)}/system_stats`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

app.get('/api/pod', requireAuth, async (req, res) => {
  if (config.comfyUrlOverride) {
    let ready = false;
    try {
      ready = await new Comfy(config.comfyUrlOverride).isReady();
    } catch {}
    return res.json({ mode: 'external', status: ready ? 'running' : 'unreachable', podId: null, url: config.comfyUrlOverride });
  }
  if (!runpod) return res.json({ mode: 'none', status: 'unconfigured', podId: null });

  try {
    const podId = await currentPodId();
    const saved = await store.readJson('pod.json', {});
    if (!podId) return res.json({ mode: 'managed', status: 'absent', podId: null, url: null });

    let pod;
    try {
      // The dashboard polls this every 5s. RunPod rate-limits the control API
      // by the minute and the hour, so a status read is shared for a minute;
      // ComfyUI is still probed live below, so "running" stays accurate.
      pod = await runpod.getPod(podId, { ttlMs: 60_000 });
    } catch (err) {
      // A 429 or an unreachable control host says nothing about the pod
      // itself. ComfyUI is served through the proxy, so a reachable
      // /system_stats proves the GPU is up and usable even then.
      if (err.status !== 429 && !err.network) throw err;
      const ready = await comfyReachable(podId);
      const startedAt = saved.podId === podId ? saved.startedAt ?? null : null;
      const runningHours = ready && startedAt ? (Date.now() - startedAt) / 3_600_000 : 0;
      return res.json({
        mode: 'managed',
        status: ready ? 'running' : 'limited',
        podId,
        url: RunPod.urlFor(podId),
        startedAt,
        runningHours: Number(runningHours.toFixed(2)),
        estimatedUsd: Number((runningHours * config.hourlyUsd).toFixed(2)),
        hourlyUsd: config.hourlyUsd,
        warning: err.message
      });
    }
    if (!pod) return res.json({ mode: 'managed', status: 'deleted', podId, url: null });

    // desiredStatus (v1) / status (v2) flips to RUNNING while the image is
    // still booting, so the only reliable "usable" signal is ComfyUI
    // answering through the proxy.
    const status = pod.desiredStatus !== 'RUNNING'
      ? 'stopped'
      : (await comfyReachable(podId)) ? 'running' : 'starting';
    const startedAt = saved.podId === podId ? saved.startedAt ?? null : null;
    const runningHours = status === 'running' && startedAt ? (Date.now() - startedAt) / 3_600_000 : 0;

    return res.json({
      mode: 'managed',
      status,
      podId,
      url: RunPod.urlFor(podId),
      startedAt,
      runningHours: Number(runningHours.toFixed(2)),
      estimatedUsd: Number((runningHours * config.hourlyUsd).toFixed(2)),
      hourlyUsd: config.hourlyUsd
    });
  } catch (err) {
    return res.status(502).json({ error: `查询 pod 失败：${err.message}` });
  }
});

app.get('/api/pod/stats', requireAuth, async (req, res) => {
  try {
    let base = config.comfyUrlOverride;
    let podId = null;
    if (!base) {
      if (!runpod) return res.json({ running: false });
      podId = await currentPodId();
      if (!podId) return res.json({ running: false });
      // Cheap pre-check so a stopped pod does not sit in a 5s proxy timeout.
      const pod = await runpod.getPod(podId).catch(() => null);
      if (!pod || pod.desiredStatus !== 'RUNNING') return res.json({ running: false, podId });
      base = RunPod.urlFor(podId);
    }

    const response = await fetch(`${base}/system_stats`, { signal: AbortSignal.timeout(5000) });
    if (!response.ok) return res.json({ running: true, ready: false, podId });
    const data = await response.json();
    const device = Array.isArray(data.devices) ? data.devices[0] : null;
    if (!device) return res.json({ running: true, ready: false, podId });

    const vramTotal = Number(device.vram_total) || 0;
    const vramFree = Number(device.vram_free) || 0;
    // "cuda:0 NVIDIA GeForce RTX 4090 : cudaMallocAsync" -> "NVIDIA GeForce RTX 4090"
    const name = String(device.name ?? '')
      .replace(/^cuda:\d+\s*/, '')
      .replace(/\s*:\s*[^:]+$/, '')
      .trim();

    res.json({
      running: true,
      ready: true,
      podId,
      device: { name, type: device.type ?? '', vramTotal, vramFree, vramUsed: Math.max(0, vramTotal - vramFree) },
      system: {
        os: data.system?.os ?? '',
        python: data.system?.python_version ?? '',
        torch: data.system?.pytorch_version ?? '',
        comfyui: data.system?.comfyui_version ?? ''
      }
    });
  } catch (err) {
    res.json({ running: true, ready: false, error: err.message });
  }
});

/**
 * Starting a stopped pod is itself a control-API call, so it cannot succeed
 * before RunPod resets the exhausted window. Say so instead of echoing a raw
 * countdown the user cannot act on.
 */
function sendRateLimitedStart(res, err) {
  const wait = err.retryAfter >= 60
    ? `约 ${Math.ceil(err.retryAfter / 60)} 分钟后`
    : err.retryAfter ? `约 ${err.retryAfter} 秒后` : '稍后';
  return res.status(429).json({
    error: `RunPod 控制接口限流中，${wait}才能启动 pod；这是 RunPod 侧的配额重置，正在运行的 pod 不受影响`
  });
}

app.post('/api/pod/start', requireAuth, async (req, res) => {
  if (config.comfyUrlOverride) return res.status(400).json({ error: '外部模式不支持启动 pod' });
  try {
    const podId = await runpod.ensureRunning(await currentPodId(), { manual: true });
    const saved = await store.readJson('pod.json', {});
    if (saved.podId !== podId) await store.writeJson('pod.json', { podId, startedAt: Date.now(), updatedAt: Date.now() });
    res.json({ ok: true, podId });
  } catch (err) {
    if (RunPod.isCapacityError(err)) {
      return res.status(503).json({ error: '当前数据中心没有空闲的 4090 可租，稍后再点一次启动（本次未产生 GPU 费用）' });
    }
    if (err.status === 429) return sendRateLimitedStart(res, err);
    res.status(502).json({ error: err.message });
  }
});

app.post('/api/pod/stop', requireAuth, async (req, res) => {
  if (config.comfyUrlOverride) return res.status(400).json({ error: '外部模式不支持停止 pod' });
  try {
    const podId = await currentPodId();
    if (!podId) return res.status(400).json({ error: '还没有 pod' });
    // Release the pod instead of leaving it bound to a host that may never free up.
    await runpod.terminate(podId);
    await store.writeJson('pod.json', { podId: '', stoppedAt: Date.now(), updatedAt: Date.now() });
    res.json({ ok: true, podId, released: true });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// ---------------------------------------------------------------- image pod

app.get('/api/image/pod', requireAuth, async (req, res) => {
  try {
    res.json(await imageGen.status());
  } catch (err) {
    res.status(502).json({ error: `查询生图 pod 失败：${err.message}` });
  }
});

app.post('/api/image/pod/start', requireAuth, async (req, res) => {
  if (config.image.comfyUrlOverride) return res.status(400).json({ error: '外部模式不支持启动 pod' });
  if (!imageRunpod) return res.status(400).json({ error: '未配置 RUNPOD_API_KEY' });
  try {
    const podId = await imageRunpod.ensureRunning(await imageGen.currentPodId(), { manual: true });
    // A manual start also resets the idle clock, so the pod is not reaped the
    // moment it comes up if it sat idle before.
    imageGen.touch();
    const saved = await store.readJson(config.image.stateFile, {});
    if (saved.podId !== podId) {
      await store.writeJson(config.image.stateFile, { podId, startedAt: Date.now(), updatedAt: Date.now() });
    }
    res.json({ ok: true, podId });
  } catch (err) {
    if (RunPod.isCapacityError(err)) {
      return res.status(503).json({ error: '当前数据中心没有空闲的 4090 可租，稍后再点一次启动（本次未产生 GPU 费用）' });
    }
    if (err.status === 429) return sendRateLimitedStart(res, err);
    res.status(502).json({ error: err.message });
  }
});

app.post('/api/image/pod/stop', requireAuth, async (req, res) => {
  if (config.image.comfyUrlOverride) return res.status(400).json({ error: '外部模式不支持停止 pod' });
  if (!imageRunpod) return res.status(400).json({ error: '未配置 RUNPOD_API_KEY' });
  // A queued or running image dies with the pod. The UI confirms and retries
  // with force; this guard also covers scripted callers.
  const pending = assetImages.tasks.filter((task) => ['queued', 'running'].includes(task.status)).length
    + imageStudio.queue.length
    + (imageStudio.active ? 1 : 0)
    + (lookStudio.busy ? 1 : 0);
  if (pending && req.body?.force !== true) {
    return res.status(409).json({
      error: `还有 ${pending} 个生图任务没完成，停止会中断它们`,
      pending
    });
  }
  try {
    const podId = await imageGen.currentPodId();
    if (!podId) return res.status(400).json({ error: '还没有生图 pod' });
    await imageRunpod.terminate(podId);
    imageGen.lastUsedAt = 0;
    await store.writeJson(config.image.stateFile, { podId: '', stoppedAt: Date.now(), updatedAt: Date.now() });
    res.json({ ok: true, podId, released: true });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// ---------------------------------------------------------------- jobs

app.post('/api/jobs', requireAuth, async (req, res) => {
  const limit = jobLimiter(req.ip);
  if (!limit.ok) return res.status(429).json({ error: '提交过于频繁' });
  try {
    const body = req.body ?? {};
    const { prompt, params = {} } = body;

    // One directory read per request instead of one per id.
    const uploads = await loadUploadNames(store);
    const resolve = (id, kind) => resolveMediaReference(id, kind, { assets, store, uploads });

    const list = body.assets ?? { images: body.images, audios: body.audios, video: body.video };
    const media = {
      images: await Promise.all((list.images ?? []).map((id) => resolve(id, 'image'))),
      audios: await Promise.all((list.audios ?? []).map((id) => resolve(id, 'audio'))),
      videos: list.video ? [await resolve(list.video, 'video')] : []
    };

    const job = await jobs.create({ prompt, params, media });
    res.status(201).json({ jobId: job.id, status: job.status });
  } catch (err) {
    res.status(err.status ?? 500).json({ error: err.message });
  }
});

app.get('/api/jobs', requireAuth, (req, res) => {
  res.json({ jobs: jobs.list(50), depth: jobs.queueDepth() });
});

app.get('/api/jobs/:id', requireAuth, (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: '任务不存在' });
  return res.json(jobs.publicView(job));
});

app.post('/api/jobs/:id/cancel', requireAuth, async (req, res) => {
  try {
    const job = await jobs.cancel(req.params.id);
    res.json({ ok: true, status: job.status });
  } catch (err) {
    res.status(err.status ?? 500).json({ error: err.message });
  }
});

app.delete('/api/jobs/:id', requireAuth, async (req, res) => {
  try {
    await jobs.remove(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    res.status(err.status ?? 500).json({ error: err.message });
  }
});

app.get('/api/jobs/:id/result', requireAuth, async (req, res, next) => {
  const job = jobs.get(req.params.id);
  if (!job?.result?.storedName) return res.status(404).json({ error: '还没有成片' });

  // R2 copy: hand the browser a short-lived signed URL so Railway never proxies the file.
  if (job.result.r2Key && assets.enabled) {
    try {
      const url = await r2.presignGet(job.result.r2Key, {
        filename: `h3-${job.id.slice(0, 8)}.mp4`,
        attachment: true
      });
      return res.redirect(302, url);
    } catch (err) {
      console.error('[result] 签名下载链接失败，回退本地文件', err.message);
    }
  }

  const file = path.join(config.dataDir, 'results', path.basename(job.result.storedName));
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Content-Disposition', `attachment; filename="h3-${job.id.slice(0, 8)}.mp4"`);
  res.sendFile(file, (err) => {
    if (err) res.status(404).end();
  });
});

app.get('/api/jobs/:id/stream', requireAuth, async (req, res, next) => {
  const job = jobs.get(req.params.id);
  if (!job?.result?.storedName) return res.status(404).json({ error: '还没有成片' });

  if (job.result.r2Key && assets.enabled) {
    try {
      const url = await r2.presignGet(job.result.r2Key, { expires: 3600 });
      return res.redirect(302, url);
    } catch (err) {
      console.error('[stream] 签名播放链接失败，回退本地文件', err.message);
    }
  }

  const file = path.join(config.dataDir, 'results', path.basename(job.result.storedName));
  res.setHeader('Content-Type', 'video/mp4');
  res.sendFile(file, (err) => {
    if (err) res.status(404).end();
  });
});

// ---------------------------------------------------------------- shot batches

app.get('/api/shot-batches', requireAuth, (req, res) => {
  res.json(shotBatches.list({ limit: Number(req.query.limit ?? 30) }));
});

app.post('/api/shot-batches', requireAuth, async (req, res) => {
  const limit = jobLimiter(req.ip);
  if (!limit.ok) return res.status(429).json({ error: '提交过于频繁' });
  try {
    const batch = await shotBatches.submit(req.body ?? {});
    res.status(202).json({ batch });
  } catch (err) {
    res.status(err.status ?? 500).json({ error: err.message });
  }
});

app.get('/api/shot-batches/:id', requireAuth, (req, res) => {
  const batch = shotBatches.get(req.params.id);
  if (!batch) return res.status(404).json({ error: '分镜批次不存在' });
  res.json({ batch: shotBatches.view(batch, { detail: true }) });
});

app.get('/api/shot-batches/:id/shots/:sid/file', requireAuth, (req, res) => {
  const batch = shotBatches.get(req.params.id);
  const shot = batch?.shots.find((item) => item.id === req.params.sid);
  if (!batch || !shot?.result) return res.status(404).json({ error: '这一镜还没有成片' });
  const file = shotBatches.clipPath(batch.id, shot.id);
  if (!file) return res.status(400).json({ error: '任务参数不正确' });
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  if (req.query.download !== undefined) {
    res.setHeader('Content-Disposition', `attachment; filename="sb-${batch.id.slice(0, 8)}-${shot.index}.mp4"`);
  }
  res.sendFile(file, (err) => {
    if (err) res.status(404).end();
  });
});

app.get('/api/shot-batches/:id/shots/:sid/refs/:rid', requireAuth, (req, res) => {
  const batch = shotBatches.get(req.params.id);
  const shot = batch?.shots.find((item) => item.id === req.params.sid);
  const ref = shot?.refs.find((item) => item.id === req.params.rid);
  if (!ref) return res.status(404).json({ error: '参考图不存在' });
  const file = shotBatches.refPath(batch.id, shot.id, ref.storedName);
  if (!file) return res.status(400).json({ error: '参考图路径不合法' });
  res.setHeader('Content-Type', MIME[ref.ext] ?? 'application/octet-stream');
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  res.sendFile(file, (err) => {
    if (err) res.status(404).end();
  });
});

app.post('/api/shot-batches/:id/cancel', requireAuth, async (req, res, next) => {
  try {
    res.json({ ok: true, batch: await shotBatches.cancel(req.params.id) });
  } catch (err) {
    next(err);
  }
});

app.post('/api/shot-batches/:id/retry', requireAuth, async (req, res, next) => {
  const limit = jobLimiter(req.ip);
  if (!limit.ok) return res.status(429).json({ error: '提交过于频繁' });
  try {
    const batch = await shotBatches.retry(req.params.id, req.body ?? {});
    res.status(202).json({ ok: true, batch });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/shot-batches/:id', requireAuth, async (req, res, next) => {
  try {
    await shotBatches.remove(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------- characters

app.get('/api/characters', requireAuth, (req, res) => {
  res.json({
    characters: characters.list(),
    maxImages: config.characterImagesMax,
    maxAudios: config.characterAudiosMax,
    maxCharacters: config.drama.assetLibraryMax,
    maxProjectCharacters: config.drama.maxCharacters
  });
});

app.post('/api/characters', requireAuth, async (req, res, next) => {
  try {
    const { name, description, voice, kind, sheetLayout, sheetViews, imagePrompt, variants } = req.body ?? {};
    const character = await characters.create({
      name, description, voice, kind, sheetLayout, sheetViews, imagePrompt, variants
    });
    res.status(201).json({ character: characters.publicView(character) });
  } catch (err) {
    next(err);
  }
});

app.patch('/api/characters/:id', requireAuth, async (req, res, next) => {
  try {
    const character = await characters.update(req.params.id, req.body ?? {});
    res.json({ character: characters.publicView(character) });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/characters/:id', requireAuth, async (req, res, next) => {
  try {
    await characters.remove(req.params.id, { isReferenced: (id) => drama.isCharacterReferenced(id) });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

app.post('/api/characters/:id/images', requireAuth, (req, res, next) => {
  const limit = uploadLimiter(req.ip);
  if (!limit.ok) return res.status(429).json({ error: '上传过于频繁' });
  next();
}, (req, res, next) => {
  characterUpload.array('files', config.characterImagesMax)(req, res, next);
}, async (req, res, next) => {
  const files = Array.isArray(req.files) ? req.files : [];
  try {
    const character = characters.get(req.params.id);
    if (!character) return res.status(404).json({ error: '角色不存在' });

    // Multipart fields arrive as strings; characters ignores variantId for
    // scenes/props and treats an empty value as the default look.
    const imageOptions = {
      view: req.body?.view ?? '',
      variantId: req.body?.variantId ?? ''
    };
    // Refuse a multi-file upload that would overflow one look halfway through,
    // instead of leaving half the batch on disk and erroring on the rest.
    if (files.length && (character.kind ?? 'character') === 'character') {
      const variant = characters.variantOf(character, imageOptions.variantId || 'default');
      if (!variant) return res.status(400).json({ error: '造型不存在，请刷新资产库' });
      const used = (character.images ?? [])
        .filter((image) => (image.variantId ?? 'default') === variant.id).length;
      if (used + files.length > config.characterImagesMax) {
        return res.status(409).json({ error: `每个造型最多 ${config.characterImagesMax} 张图` });
      }
    }
    const addedIds = [];
    if (files.length) {
      for (const file of files) {
        const image = await characters.addImageFromPath(
          req.params.id,
          file.path,
          decodeUploadName(file.originalname),
          imageOptions
        );
        await dramaArchive.assetImage({ asset: character, image });
        addedIds.push(image.id);
      }
    } else if (req.body?.uploadId) {
      const image = await characters.addImageFromUpload(req.params.id, req.body.uploadId, imageOptions);
      await dramaArchive.assetImage({ asset: character, image });
      addedIds.push(image.id);
    } else if (req.body?.assetId) {
      const image = await characters.addImageFromAsset(req.params.id, req.body.assetId, assets, imageOptions);
      await dramaArchive.assetImage({ asset: character, image });
      addedIds.push(image.id);
    } else {
      return res.status(400).json({ error: '请上传图片，或提供 uploadId / assetId' });
    }

    res.status(201).json({
      character: characters.publicView(characters.get(req.params.id)),
      added: addedIds.length,
      // The UI uses these to 采用 exactly the images it just uploaded.
      addedIds
    });
  } catch (err) {
    next(err);
  } finally {
    for (const file of files) await fsp.rm(file.path, { force: true }).catch(() => {});
  }
});

app.delete('/api/characters/:id/images/:imageId', requireAuth, async (req, res, next) => {
  try {
    await characters.removeImage(req.params.id, req.params.imageId);
    res.json({ character: characters.publicView(characters.get(req.params.id)) });
  } catch (err) {
    next(err);
  }
});

app.get('/api/characters/:id/images/:file', requireAuth, (req, res) => {
  const name = path.basename(req.params.file);
  if (name !== req.params.file) return res.status(400).end();
  let file;
  try {
    file = characters.filePath(req.params.id, name);
  } catch {
    return res.status(404).end();
  }
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.sendFile(file, (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});

app.post('/api/characters/:id/audios', requireAuth, (req, res, next) => {
  const limit = uploadLimiter(req.ip);
  if (!limit.ok) return res.status(429).json({ error: '上传过于频繁' });
  next();
}, (req, res, next) => {
  characterAudioUpload.array('files', Math.max(1, config.characterAudiosMax))(req, res, next);
}, async (req, res, next) => {
  const files = Array.isArray(req.files) ? req.files : [];
  try {
    const character = characters.get(req.params.id);
    if (!character) return res.status(404).json({ error: '角色不存在' });

    let added = 0;
    if (files.length) {
      for (const file of files) {
        const audio = await characters.addAudioFromPath(
          req.params.id,
          file.path,
          decodeUploadName(file.originalname)
        );
        await dramaArchive.assetAudio({ asset: character, audio });
        added += 1;
      }
    } else if (req.body?.uploadId) {
      const audio = await characters.addAudioFromUpload(req.params.id, req.body.uploadId);
      await dramaArchive.assetAudio({ asset: character, audio });
      added = 1;
    } else if (req.body?.assetId) {
      const audio = await characters.addAudioFromAsset(req.params.id, req.body.assetId, assets);
      await dramaArchive.assetAudio({ asset: character, audio });
      added = 1;
    } else {
      return res.status(400).json({ error: '请上传音频，或提供 uploadId / assetId' });
    }

    res.status(201).json({ character: characters.publicView(characters.get(req.params.id)), added });
  } catch (err) {
    next(err);
  } finally {
    for (const file of files) await fsp.rm(file.path, { force: true }).catch(() => {});
  }
});

app.delete('/api/characters/:id/audios/:audioId', requireAuth, async (req, res, next) => {
  try {
    await characters.removeAudio(req.params.id, req.params.audioId);
    res.json({ character: characters.publicView(characters.get(req.params.id)) });
  } catch (err) {
    next(err);
  }
});

app.get('/api/characters/:id/audios/:file', requireAuth, (req, res) => {
  const name = path.basename(req.params.file);
  if (name !== req.params.file) return res.status(400).end();
  let file;
  try {
    file = characters.audioPath(req.params.id, name);
  } catch {
    return res.status(404).end();
  }
  const type = MIME[path.extname(name).toLowerCase()];
  if (type) res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'private, max-age=3600');
  res.sendFile(file, (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});

// ------------------------------------------------------------ look studio

app.get('/api/look-categories', requireAuth, (req, res) => {
  res.json({ categories: lookCategories.list() });
});

app.post('/api/look-categories', requireAuth, async (req, res, next) => {
  try {
    const category = await lookCategories.add({
      label: req.body?.label,
      hint: req.body?.hint
    });
    res.status(201).json({ category });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/look-categories/:id', requireAuth, async (req, res, next) => {
  try {
    await lookCategories.remove(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

app.get('/api/characters/:id/look-jobs', requireAuth, (req, res) => {
  if (!characters.get(req.params.id)) return res.status(404).json({ error: '资产不存在' });
  res.json({ enabled: lookStudio.enabled, jobs: lookStudio.list(req.params.id) });
});

app.post('/api/characters/:id/look-prompt', requireAuth, async (req, res, next) => {
  const limit = llmLimiter(req.ip);
  if (!limit.ok) {
    return res.status(429)
      .set('Retry-After', String(limit.retryAfter))
      .json({ error: '生成提示词过于频繁，请稍后再试' });
  }
  try {
    const result = await lookStudio.prompt(req.params.id, {
      categoryId: req.body?.categoryId,
      extra: req.body?.extra
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

app.post('/api/characters/:id/look-jobs', requireAuth, (req, res, next) => {
  try {
    const job = lookStudio.start(req.params.id, {
      categoryId: req.body?.categoryId,
      prompt: req.body?.prompt,
      variantLabel: req.body?.variantLabel,
      description: req.body?.description,
      referenceImageId: req.body?.referenceImageId,
      width: req.body?.width,
      height: req.body?.height
    });
    res.status(202).json({ job });
  } catch (err) {
    next(err);
  }
});

app.get('/api/characters/:id/look-jobs/:jobId/preview', requireAuth, (req, res) => {
  const file = lookStudio.previewPath(req.params.id, req.params.jobId);
  if (!file) return res.status(404).end();
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(file, (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});

app.post('/api/characters/:id/look-jobs/:jobId/save', requireAuth, async (req, res, next) => {
  try {
    const job = await lookStudio.save(req.params.id, req.params.jobId, {
      variantLabel: req.body?.variantLabel,
      description: req.body?.description
    });
    const character = characters.get(req.params.id);
    const image = character.images.find((item) => item.id === job.savedImageId);
    // Same R2 archive every uploaded library image gets.
    if (image) await dramaArchive.assetImage({ asset: character, image });
    res.json({ job, character: characters.publicView(character) });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/characters/:id/look-jobs/:jobId', requireAuth, async (req, res, next) => {
  try {
    const job = await lookStudio.cancel(req.params.id, req.params.jobId);
    res.json({ job });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------- drama

/**
 * Parse one storyboard reply, creating any character it invented before the
 * normaliser (which deliberately drops unknown names) ever sees it.
 */
async function prepareStoryboard(content, options, selectedIds = []) {
  const raw = extractJson(content);
  const cast = await ensureStoryboardCharacters({
    raw,
    characters,
    selectedIds
  });
  const snapshot = cast.snapshot.length ? cast.snapshot : options.characters;
  const storyboard = normalizeStoryboard(raw, { ...options, characters: snapshot });
  storyboard.warnings = [...(storyboard.warnings ?? []), ...cast.warnings];
  return { storyboard, characterIds: cast.castIds, castWarnings: cast.warnings };
}

async function analyzeStory({ story, characterIds, params, pacing = DEFAULT_PACING, targetSeconds = 0, style = '' }) {
  if (!llm.enabled) {
    throw Object.assign(new Error('服务端未配置 DEEPSEEK_API_KEY，不能自动拆镜'), { status: 503 });
  }
  const snapshot = characters.snapshot(characterIds);
  const pace = normalizePacing(pacing);
  // `targetSeconds` is the legacy client's hard cap only; the model gets its
  // length guidance from the pacing preset.
  const target = Number(targetSeconds) > 0
    ? Math.min(Number(targetSeconds), config.drama.maxProjectSeconds)
    : 0;
  const options = {
    characters: snapshot,
    story,
    maxShots: config.drama.maxShots,
    maxProjectSeconds: config.drama.maxProjectSeconds,
    maxShotSeconds: config.drama.maxShotSeconds,
    pacing: pace,
    targetSeconds: target
  };
  const messages = buildStoryboardMessages({
    story,
    characters: snapshot,
    maxShots: options.maxShots,
    maxSeconds: options.maxProjectSeconds,
    maxShotSeconds: options.maxShotSeconds,
    pacing: pace,
    targetSeconds: target,
    aspectRatio: params?.aspect_ratio ?? '',
    style
  });

  let raw = null;
  try {
    const first = await llm.complete({ messages });
    raw = first.content;
    return await prepareStoryboard(first.content, options, characterIds);
  } catch (err) {
    if (!raw) throw err;
    const repair = [
      ...messages,
      { role: 'assistant', content: raw },
      { role: 'user', content: `上一次输出无法使用：${err.message}。请只输出修正后的 JSON 对象，不要解释。` }
    ];
    const second = await llm.complete({ messages: repair, temperature: 0 });
    return prepareStoryboard(second.content, options, characterIds);
  }
}

function projectOr404(req, res) {
  const project = drama.get(req.params.id);
  if (!project) {
    res.status(404).json({ error: '短剧项目不存在' });
    return null;
  }
  return project;
}

function sendVideo(res, file, downloadName = null) {
  try {
    return fsp.access(file).then(() => {
      res.setHeader('Content-Type', 'video/mp4');
      res.setHeader('Cache-Control', 'private, max-age=0, must-revalidate');
      if (downloadName) {
        res.setHeader('Content-Disposition', `attachment; filename="${downloadName}"`);
      }
      res.sendFile(file, (err) => {
        if (err && !res.headersSent) res.status(404).end();
      });
    }).catch(() => res.status(404).json({ error: '文件不存在' }));
  } catch {
    return res.status(404).json({ error: '文件不存在' });
  }
}

app.get('/api/drama/projects', requireAuth, (req, res) => {
  res.json({ projects: drama.list(), llm: llm.enabled, ffmpeg: ffmpegAvailable });
});

app.post('/api/drama/projects', requireAuth, async (req, res, next) => {
  try {
    const body = req.body ?? {};
    const story = String(body.story ?? '');
    // Validate before the (slow, paid) storyboard call.
    const imageSizes = normalizeImageSizes(body.imageSizes);
    const targetSeconds = Number(body.targetSeconds) > 0 ? Number(body.targetSeconds) : 0;
    const pacing = normalizePacing(body.pacing);
    const mode = body.mode === 'auto' ? 'auto' : 'manual';
    const characterIds = [...new Set((Array.isArray(body.characterIds) ? body.characterIds : []).map(String))];
    for (const id of characterIds) {
      if (!characters.get(id)) throw Object.assign(new Error('选中的资产不存在，请刷新资产库'), { status: 400 });
    }

    const style = resolveStyle(body.stylePreset, body.styleExtra);
    const storyboardOptions = {
      story,
      maxShots: config.drama.maxShots,
      maxProjectSeconds: config.drama.maxProjectSeconds,
      maxShotSeconds: config.drama.maxShotSeconds,
      pacing,
      targetSeconds
    };
    let storyboard;
    let castIds = [];
    if (body.storyboard) {
      // The client may post a storyboard it already has: same cast preparation
      // as the LLM path so characters it names become real library records.
      const prepared = await prepareStoryboard(
        JSON.stringify(body.storyboard),
        { ...storyboardOptions, characters: characters.snapshot(characterIds) },
        characterIds
      );
      storyboard = prepared.storyboard;
      castIds = prepared.characterIds;
    } else {
      const limit = llmLimiter(req.ip);
      if (!limit.ok) return res.status(429).json({ error: '拆镜太频繁，请稍后再试' });
      const analyzed = await analyzeStory({
        story,
        characterIds,
        params: body.params ?? {},
        pacing,
        targetSeconds,
        style: style.text
      });
      storyboard = analyzed.storyboard;
      castIds = analyzed.characterIds;
    }

    // The storyboard's own characters must be selectable on the project, or
    // create() filters their shots down to nobody.
    const allCharacterIds = [...new Set([...characterIds, ...castIds])]
      .filter((id) => characters.get(id))
      .slice(0, config.drama.maxCharacters);

    const project = await drama.create({
      story,
      title: String(body.title ?? '').trim(),
      characterIds: allCharacterIds,
      params: body.params ?? {},
      imageSizes,
      storyboard,
      mode,
      pacing,
      targetSeconds,
      stylePreset: body.stylePreset,
      styleExtra: body.styleExtra
    });
    await drama.refreshAssets(project);
    res.status(201).json(drama.publicView(project));
  } catch (err) {
    next(err);
  }
});

app.get('/api/drama/projects/:id', requireAuth, async (req, res, next) => {
  try {
    const project = projectOr404(req, res);
    if (!project) return;
    await drama.refreshAssets(project);
    res.json(drama.publicView(project));
  } catch (err) {
    next(err);
  }
});

// Read-only payload for 「载入单镜工作台」: never mutates the project.
app.get('/api/drama/projects/:id/shots/:sid/prefill', requireAuth, async (req, res, next) => {
  try {
    const project = projectOr404(req, res);
    if (!project) return;
    const shot = (project.shots ?? []).find((item) => item.id === req.params.sid);
    if (!shot) return res.status(404).json({ error: '镜头不存在' });
    await drama.refreshAssets(project);
    res.json(buildShotPrefill(project, shot, {
      perCharacter: config.drama.characterImagesPerShot ?? 2,
      maxImages: LIMITS.images,
      maxAudios: drama.audioRefLimit(),
      cropSheet: config.drama.cropSheet !== false
    }));
  } catch (err) {
    next(err);
  }
});

app.patch('/api/drama/projects/:id', requireAuth, async (req, res, next) => {
  try {
    const project = projectOr404(req, res);
    if (!project) return;
    await drama.update(project, req.body ?? {});
    await drama.refreshAssets(project);
    res.json(drama.publicView(project));
  } catch (err) {
    next(err);
  }
});

app.post('/api/drama/projects/:id/reanalyze', requireAuth, async (req, res, next) => {
  try {
    const project = projectOr404(req, res);
    if (!project) return;
    if (project.status !== 'draft') {
      return res.status(409).json({ error: '只有草稿状态可以重新拆镜' });
    }
    if (drama.stageOf(project) !== 'storyboard') {
      return res.status(409).json({ error: '已经确认过资产或提示词，不能再重新拆镜' });
    }
    const limit = llmLimiter(req.ip);
    if (!limit.ok) return res.status(429).json({ error: '拆镜太频繁，请稍后再试' });

    const pickedStyle = resolveStyle(project.stylePreset, project.styleExtra);
    const analyzed = await analyzeStory({
      story: project.story,
      characterIds: project.characterIds ?? [],
      params: project.params,
      pacing: project.pacing ?? DEFAULT_PACING,
      style: pickedStyle.text
    });
    const storyboard = analyzed.storyboard;
    const before = structuredClone({
      title: project.title,
      synopsis: project.synopsis,
      pacing: project.pacing,
      style: project.style,
      styleAuto: project.styleAuto,
      characterIds: project.characterIds,
      characters: project.characters,
      shots: project.shots,
      assetPlan: project.assetPlan,
      estimatedSeconds: project.estimatedSeconds,
      warnings: project.warnings,
      updatedAt: project.updatedAt
    });
    try {
      // The new plan must be installed before update() normalises the shots:
      // its shot editor validates look selections against the plan in place,
      // so an old plan would silently drop every look the model just chose.
      const previousSubjects = project.assetPlan?.subjects ?? [];
      const nextSubjects = (storyboard.assetPlan?.subjects ?? []).map((subject) => {
        if ((subject.kind ?? 'character') !== 'character') {
          const old = previousSubjects.find((item) => item.key === subject.key);
          return old?.promptOverride
            ? { ...subject, promptOverride: old.promptOverride }
            : subject;
        }
        const old = previousSubjects.find((item) => item.key === subject.key);
        if (!old) return subject;
        const oldLooks = normalizePlanVariants(old);
        const looks = normalizePlanVariants(subject).map((look) => {
          const match = oldLooks.find((item) => item.id === look.id)
            ?? oldLooks.find((item) => item.label && item.label === look.label);
          if (!match) return look;
          // A still, its approval and a custom prompt belong to the look with
          // the same label; the label is the plan's stable id across analysis.
          return {
            ...look,
            libraryVariantId: match.libraryVariantId ?? look.libraryVariantId,
            approvedImageId: match.approvedImageId ?? null,
            referenceImageId: match.referenceImageId ?? null,
            referenceDisabled: Boolean(match.referenceDisabled),
            ...(match.promptOverride ? { promptOverride: match.promptOverride } : {})
          };
        });
        const merged = { ...subject, variants: looks };
        return mirrorPlanDefault(merged);
      });
      const planByKey = new Map(nextSubjects.map((subject) => [subject.key, subject]));
      const oldShots = project.shots ?? [];
      const shots = storyboard.shots.map((shot, index) => {
        // New analysis wins; otherwise keep the previous shot's look when the
        // same label still exists. A vanished label falls back to default.
        const variants = { ...(shot.characterVariants ?? {}) };
        for (const [key, label] of Object.entries(oldShots[index]?.characterVariants ?? {})) {
          if (variants[key] !== undefined) continue;
          const subject = planByKey.get(key);
          if (!subject) continue;
          const wanted = planVariantId(label);
          if (normalizePlanVariants(subject).some((look) => look.id === wanted)) variants[key] = wanted;
        }
        return {
          prompt: shot.prompt,
          duration: shot.duration,
          characterIds: shot.characterIds,
          subjectKeys: shot.subjectKeys,
          speakerId: shot.speakerId,
          characterVariants: variants,
          dialogueLines: shot.dialogueLines,
          framing: shot.framing,
          angle: shot.angle,
          dialogue: shot.dialogue,
          sound: shot.sound
        };
      });

      project.assetPlan = { subjects: nextSubjects };
      // New characters must be in the project snapshot before update(), whose
      // shot normaliser filters characterIds against it.
      const castIds = [...new Set([...(project.characterIds ?? []), ...analyzed.characterIds])]
        .filter((id) => characters.get(id))
        .slice(0, config.drama.maxCharacters);
      project.characterIds = castIds;
      project.characters = characters.snapshot(castIds);
      project.styleAuto = String(storyboard.style ?? '').slice(0, 1000);
      await drama.update(project, {
        title: storyboard.title,
        synopsis: storyboard.synopsis,
        pacing: storyboard.pacing,
        // A locked preset must survive re-analysis; only an "auto" project takes
        // the style the model just wrote.
        ...(pickedStyle.text ? {} : { style: storyboard.style }),
        shots
      });
      project.estimatedSeconds = storyboard.estimatedSeconds ?? null;
      project.warnings = storyboard.warnings;
      await drama.refreshAssets(project);
      await drama.touch(project);
      res.json(drama.publicView(project));
    } catch (err) {
      // A failed analysis must not leave half the old plan replaced; put every
      // field update() may have touched back before reporting the error.
      Object.assign(project, before);
      await drama.persist().catch(() => {});
      throw err;
    }
  } catch (err) {
    next(err);
  }
});

app.patch('/api/drama/projects/:id/asset-plan', requireAuth, async (req, res, next) => {
  try {
    const project = projectOr404(req, res);
    if (!project) return;
    const { subjectKey, libraryId, approvedImageId, promptOverride, description, referenceImageId, variantId } = req.body ?? {};
    if (!subjectKey) return res.status(400).json({ error: '缺少 subjectKey' });
    // The default look is the historical behaviour, so an absent variantId
    // keeps old clients working unchanged.
    const look = variantId ? String(variantId) : 'default';
    if (description !== undefined) {
      // The costume/set text that the shot prompt itself copies.
      await drama.saveAssetDescription(project, subjectKey, description, look);
    } else if (promptOverride !== undefined) {
      await drama.saveAssetPrompt(project, subjectKey, promptOverride, look);
    } else if (approvedImageId !== undefined) {
      // 采用 one still as the character's look (资产验收).
      if (!approvedImageId) return res.status(400).json({ error: '缺少 approvedImageId' });
      await drama.approveAssetImage(project, subjectKey, String(approvedImageId), { variantId: look });
    } else if (referenceImageId !== undefined) {
      await drama.saveAssetReference(project, subjectKey, referenceImageId, look);
    } else {
      await drama.mapAsset(project, subjectKey, libraryId ?? null);
    }
    res.json(drama.publicView(project));
  } catch (err) {
    next(err);
  }
});

// Asset images: queue Qwen generations for missing plan subjects. The task list
// is in-memory, but a finished image is persisted into the character library,
// so a restart only loses the progress display, never the picture.
app.get('/api/drama/projects/:id/asset-images', requireAuth, (req, res) => {
  const project = projectOr404(req, res);
  if (!project) return;
  res.json({ enabled: assetImages.enabled, tasks: assetImages.list(project.id) });
});

app.post('/api/drama/projects/:id/asset-images', requireAuth, (req, res, next) => {
  const project = projectOr404(req, res);
  if (!project) return;
  if (!assetImages.enabled) {
    return res.status(503).json({
      error: '生图未启用：需要 RUNPOD_API_KEY（或 IMAGE_COMFY_URL），且启动日志里不能有「生图工作流读取失败」'
    });
  }
  try {
    const tasks = assetImages.start(project, {
      subjectKeys: Array.isArray(req.body?.subjectKeys) ? req.body.subjectKeys.map(String) : null,
      force: Boolean(req.body?.force)
    });
    res.status(202).json({ enabled: true, tasks });
  } catch (err) {
    next(err);
  }
});

app.post('/api/image/tasks/:id/cancel', requireAuth, (req, res) => {
  res.json({ ok: assetImages.cancel(req.params.id) });
});

// ---------------------------------------------------------------- image studio
// Free-form 生图 workbench. Every image is its own job; a batch shares one
// prompt and consecutive seeds.

app.get('/api/images/jobs', requireAuth, (req, res) => {
  res.json(imageStudio.list({
    limit: req.query.limit,
    status: typeof req.query.status === 'string' ? req.query.status : ''
  }));
});

app.post('/api/images/jobs', requireAuth, (req, res, next) => {
  const limit = imageLimiter(req.ip);
  if (!limit.ok) {
    return res.status(429)
      .set('Retry-After', String(limit.retryAfter))
      .json({ error: '生图请求过于频繁，请稍后再试' });
  }
  next();
}, async (req, res, next) => {
  try {
    const result = await imageStudio.submit(req.body ?? {});
    res.status(202).json(result);
  } catch (err) {
    next(err);
  }
});

app.get('/api/images/jobs/:id/file', requireAuth, (req, res) => {
  const job = imageStudio.get(req.params.id);
  if (!job || job.status !== 'done' || job.fileMissing) return res.status(404).end();
  const file = imageStudio.filePath(job);
  if (!file) return res.status(404).end();
  // Job ids are UUIDs and the file never changes, so the browser may cache it.
  res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
  res.setHeader('Content-Type', 'image/png');
  if (req.query.download) {
    return res.download(file, `image-${job.id.slice(0, 8)}.png`, (err) => {
      if (err && !res.headersSent) res.status(404).end();
    });
  }
  res.sendFile(file, (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
});

app.post('/api/images/jobs/:id/cancel', requireAuth, async (req, res, next) => {
  try {
    res.json({ job: await imageStudio.cancel(req.params.id) });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/images/jobs/:id', requireAuth, async (req, res, next) => {
  try {
    res.json(await imageStudio.remove(req.params.id));
  } catch (err) {
    next(err);
  }
});

app.post('/api/images/jobs/:id/save', requireAuth, async (req, res, next) => {
  try {
    const result = await imageStudio.save(req.params.id, {
      folder: req.body?.folder,
      name: req.body?.name
    });
    res.json(result);
  } catch (err) {
    // Anything without an explicit HTTP status here is an R2 failure.
    if (!err.status) err.status = 502;
    next(err);
  }
});

app.post('/api/drama/projects/:id/prompts', requireAuth, async (req, res, next) => {
  try {
    const project = projectOr404(req, res);
    if (!project) return;
    const result = await drama.generatePrompts(project, {
      shotId: req.body?.shotId ?? null,
      force: Boolean(req.body?.force),
      // Only meaningful together with shotId; ignored for bulk generation.
      allowLocked: Boolean(req.body?.allowLocked)
    });
    res.json({ ...drama.publicView(project), promptWarnings: result.warnings });
  } catch (err) {
    next(err);
  }
});

app.post('/api/drama/projects/:id/confirm', requireAuth, async (req, res, next) => {
  try {
    const project = projectOr404(req, res);
    if (!project) return;
    await drama.confirmStage(project, req.body?.stage, { force: Boolean(req.body?.force) });
    res.json(drama.publicView(project));
  } catch (err) {
    next(err);
  }
});

app.post('/api/drama/projects/:id/reopen', requireAuth, async (req, res, next) => {
  try {
    const project = projectOr404(req, res);
    if (!project) return;
    await drama.reopen(project);
    res.json(drama.publicView(project));
  } catch (err) {
    next(err);
  }
});

app.post('/api/drama/projects/:id/shots/:sid/video', requireAuth, (req, res, next) => {
  if (!ffmpegAvailable) return res.status(503).json({ error: '服务器未安装 ffmpeg，无法校验视频' });
  const limit = uploadLimiter(req.ip);
  if (!limit.ok) return res.status(429).json({ error: '上传过于频繁' });
  next();
}, (req, res, next) => {
  videoUpload.single('video')(req, res, next);
}, async (req, res, next) => {
  const file = req.file;
  try {
    if (!file) return res.status(400).json({ error: '请选择一个 mp4 视频' });
    const project = projectOr404(req, res);
    if (!project) return;
    const shot = shotOr404(project, req, res);
    if (!shot) return;

    drama.assertVideoEditable(project);

    let probe;
    try {
      probe = await ffmpeg.probe(file.path);
    } catch (err) {
      throw Object.assign(new Error(`无法读取这个视频：${err.message}`), { status: 400 });
    }
    const invalid = clipProbeError(probe, {
      duration: shot.duration,
      aspectRatio: project.params?.aspect_ratio
    });
    if (invalid) throw Object.assign(new Error(invalid), { status: 400 });

    await fsp.mkdir(drama.clipDir(project.id), { recursive: true });
    const target = drama.clipPath(project.id, shot.id);
    await fsp.rm(target, { force: true });
    await fsp.rename(file.path, target);

    await drama.setShotVideo(project, shot, {
      probe,
      size: file.size,
      originalName: safeName(file.originalname)
    });
    // Best-effort archive; a bucket failure must not reject a valid upload.
    await dramaArchive.shotClip(project, shot, target);
    res.json(drama.publicView(project));
  } catch (err) {
    next(err);
  } finally {
    if (file) await fsp.rm(file.path, { force: true }).catch(() => {});
  }
});

app.delete('/api/drama/projects/:id/shots/:sid/video', requireAuth, async (req, res, next) => {
  try {
    const project = projectOr404(req, res);
    if (!project) return;
    const shot = shotOr404(project, req, res);
    if (!shot) return;
    await drama.clearShotVideo(project, shot);
    await dramaArchive.removeShotClip(project, shot);
    res.json(drama.publicView(project));
  } catch (err) {
    next(err);
  }
});

app.post('/api/drama/projects/:id/generate', requireAuth, async (req, res, next) => {
  try {
    const project = projectOr404(req, res);
    if (!project) return;
    if (!ffmpegAvailable) {
      return res.status(503).json({ error: '服务器未安装 ffmpeg，无法生成视频' });
    }
    const job = await drama.generateAll(project, jobs);
    res.status(202).json({ project: drama.publicView(project), jobId: job.id });
  } catch (err) {
    next(err);
  }
});

app.post('/api/drama/projects/:id/shots/:sid/regenerate', requireAuth, async (req, res, next) => {
  try {
    const project = projectOr404(req, res);
    if (!project) return;
    const shot = shotOr404(project, req, res);
    if (!shot) return;
    if (!ffmpegAvailable) {
      return res.status(503).json({ error: '服务器未安装 ffmpeg，无法生成视频' });
    }
    const job = await drama.regenerateShot(project, shot, jobs, { seed: req.body?.seed });
    res.status(202).json({ project: drama.publicView(project), jobId: job.id });
  } catch (err) {
    next(err);
  }
});

app.post('/api/drama/projects/:id/start', requireAuth, async (req, res, next) => {
  try {
    const project = projectOr404(req, res);
    if (!project) return;
    if (project.mode === 'manual') {
      return res.status(400).json({ error: MANUAL_START_ERROR });
    }
    if (!ffmpegAvailable) {
      return res.status(503).json({ error: '服务器未安装 ffmpeg，无法合成短剧' });
    }
    const job = await drama.start(project, jobs, { allowMissingImages: assetImages.enabled });
    res.status(202).json({ project: drama.publicView(project), jobId: job.id });
  } catch (err) {
    next(err);
  }
});

app.post('/api/drama/projects/:id/resume', requireAuth, async (req, res, next) => {
  try {
    const project = projectOr404(req, res);
    if (!project) return;
    if (project.mode === 'manual') {
      return res.status(400).json({ error: MANUAL_START_ERROR });
    }
    if (!ffmpegAvailable) {
      return res.status(503).json({ error: '服务器未安装 ffmpeg，无法合成短剧' });
    }
    const job = await drama.start(project, jobs, { allowMissingImages: assetImages.enabled });
    res.status(202).json({ project: drama.publicView(project), jobId: job.id });
  } catch (err) {
    next(err);
  }
});

app.post('/api/drama/projects/:id/cancel', requireAuth, async (req, res, next) => {
  try {
    const project = projectOr404(req, res);
    if (!project) return;
    await drama.cancel(project, jobs);
    res.json(drama.publicView(project));
  } catch (err) {
    next(err);
  }
});

app.post('/api/drama/projects/:id/assemble', requireAuth, async (req, res, next) => {
  try {
    const project = projectOr404(req, res);
    if (!project) return;
    if (!ffmpegAvailable) {
      return res.status(503).json({ error: '服务器未安装 ffmpeg，无法合成短剧' });
    }
    if (['queued', 'running', 'assembling'].includes(project.status)) {
      return res.status(409).json({ error: '项目正在生成或合成中' });
    }
    if (!project.shots?.length || project.shots.some((shot) => shot.status !== 'done')) {
      return res.status(409).json({ error: '还有镜头没有生成完成' });
    }
    await drama.setStatus(project, 'assembling', { error: null });
    res.status(202).json({ ok: true });
    dramaRunner.assembleProject(project).catch((err) => {
      if (err.canceled) return;
      console.error('[drama] 重新合成失败', err.message);
    });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/drama/projects/:id', requireAuth, async (req, res, next) => {
  try {
    const project = projectOr404(req, res);
    if (!project) return;
    await drama.remove(project);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

function shotOr404(project, req, res) {
  const shot = (project.shots ?? []).find((item) => item.id === req.params.sid);
  if (!shot) {
    res.status(404).json({ error: '镜头不存在' });
    return null;
  }
  return shot;
}

app.get('/api/drama/projects/:id/shots/:sid/stream', requireAuth, (req, res) => {
  const project = projectOr404(req, res);
  if (!project) return;
  const shot = shotOr404(project, req, res);
  if (!shot) return;
  if (shot.status !== 'done') return res.status(404).json({ error: '镜头还没生成完成' });
  sendVideo(res, drama.clipPath(project.id, shot.id));
});

app.get('/api/drama/projects/:id/shots/:sid/download', requireAuth, (req, res) => {
  const project = projectOr404(req, res);
  if (!project) return;
  const shot = shotOr404(project, req, res);
  if (!shot) return;
  if (shot.status !== 'done') return res.status(404).json({ error: '镜头还没生成完成' });
  sendVideo(
    res,
    drama.clipPath(project.id, shot.id),
    `drama-${project.id.slice(0, 8)}-shot-${shot.index}.mp4`
  );
});

app.get('/api/drama/projects/:id/final/stream', requireAuth, async (req, res) => {
  const project = projectOr404(req, res);
  if (!project) return;
  if (!project.result) return res.status(404).json({ error: '还没有成片' });
  if (project.result.r2Key && assets.enabled) {
    try {
      const url = await r2.presignGet(project.result.r2Key, { expires: 3600 });
      return res.redirect(302, url);
    } catch (err) {
      console.error('[drama] 成片签名链接失败，回退本地文件', err.message);
    }
  }
  sendVideo(res, drama.finalPath(project.id));
});

app.get('/api/drama/projects/:id/final/download', requireAuth, async (req, res) => {
  const project = projectOr404(req, res);
  if (!project) return;
  if (!project.result) return res.status(404).json({ error: '还没有成片' });
  const filename = `drama-${project.id.slice(0, 8)}.mp4`;
  if (project.result.r2Key && assets.enabled) {
    try {
      const url = await r2.presignGet(project.result.r2Key, { filename, attachment: true });
      return res.redirect(302, url);
    } catch (err) {
      console.error('[drama] 成片签名下载失败，回退本地文件', err.message);
    }
  }
  sendVideo(res, drama.finalPath(project.id), filename);
});

// ---------------------------------------------------------------- novels

app.get('/api/novels', requireAuth, (req, res) => {
  res.json({ projects: novels.list(), config: novels.publicConfig() });
});

app.post('/api/novels', requireAuth, async (req, res, next) => {
  try {
    res.status(201).json({ project: await novels.create(req.body ?? {}) });
  } catch (err) {
    next(err);
  }
});

app.get('/api/novels/:id', requireAuth, (req, res, next) => {
  try {
    res.json({ project: novels.publicProject(novels.require(req.params.id)) });
  } catch (err) {
    next(err);
  }
});

app.patch('/api/novels/:id', requireAuth, async (req, res, next) => {
  try {
    res.json({ project: await novels.update(req.params.id, req.body ?? {}) });
  } catch (err) {
    next(err);
  }
});

app.delete('/api/novels/:id', requireAuth, async (req, res, next) => {
  try {
    await novels.remove(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

app.post('/api/novels/:id/volumes', requireAuth, async (req, res, next) => {
  try {
    res.status(201).json({ project: await novels.createVolume(req.params.id) });
  } catch (err) {
    next(err);
  }
});

app.patch('/api/novels/:id/artifacts/:key', requireAuth, async (req, res, next) => {
  try {
    res.json({
      project: await novels.saveArtifact(req.params.id, req.params.key, req.body?.raw ?? '', {
        volume: req.body?.volume ?? null,
        from: req.body?.from ?? null
      })
    });
  } catch (err) {
    next(err);
  }
});

app.get('/api/novels/:id/prompts', requireAuth, (req, res, next) => {
  try {
    res.json(novels.promptInfo(req.params.id));
  } catch (err) {
    next(err);
  }
});

app.patch('/api/novels/:id/prompts', requireAuth, async (req, res, next) => {
  try {
    res.json(await novels.savePrompt(req.params.id, req.body?.node, req.body?.template ?? ''));
  } catch (err) {
    next(err);
  }
});

app.patch('/api/novels/:id/chapters/:index', requireAuth, async (req, res, next) => {
  try {
    res.json({
      project: await novels.saveChapter(req.params.id, req.params.index, req.body ?? {})
    });
  } catch (err) {
    next(err);
  }
});

app.get('/api/novels/:id/context', requireAuth, (req, res, next) => {
  try {
    res.json(novels.context(req.params.id, {
      node: req.query.node ?? 'chapter',
      chapter: req.query.chapter ? Number(req.query.chapter) : null,
      volume: req.query.volume ? Number(req.query.volume) : null,
      from: req.query.from ? Number(req.query.from) : null
    }));
  } catch (err) {
    next(err);
  }
});

app.post('/api/novels/:id/generate', requireAuth, async (req, res, next) => {
  const limit = novelLimiter(req.ip);
  if (!limit.ok) {
    return res.status(429)
      .set('Retry-After', String(limit.retryAfter))
      .json({ error: '生成太频繁，请稍后再试' });
  }
  // A 3000-character chapter with reasoning can outlive Node's default
  // request timeout; this one route opts out instead of raising it globally.
  req.setTimeout(0);

  // A generation can stay silent for two minutes, and the browser→Railway
  // hop drops idle requests at ~50s (HTTP 499). Whitespace is legal before a
  // JSON body, so a periodic space keeps every hop alive without changing
  // the response shape. Set the type up front: once the first beat is written
  // the headers are gone and res.json() can no longer add Content-Length.
  res.set('Content-Type', 'application/json; charset=utf-8');
  let heartbeat = setInterval(() => {
    if (res.writable && !res.writableEnded && !res.destroyed) res.write(' ');
  }, 10_000);
  const stopHeartbeat = () => {
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
  };
  // The browser may have walked away; the work is saved either way.
  const finish = (body) => {
    if (!res.writableEnded && !res.destroyed) res.end(body);
  };

  try {
    const result = await novels.generate(req.params.id, req.body ?? {});
    stopHeartbeat();
    const target = [
      req.body?.volume ? `vol=${req.body.volume}` : '',
      req.body?.from ? `from=${req.body.from}` : '',
      req.body?.chapter ? `ch=${req.body.chapter}` : ''
    ].filter(Boolean).join(' ');
    console.log(`[novel] ${result.project.id.slice(0, 8)} ${req.body?.node ?? '?'}${target ? ` ${target}` : ''} ${result.elapsedMs}ms`);
    finish(JSON.stringify(result));
  } catch (err) {
    stopHeartbeat();
    if (!res.headersSent) {
      next(err);
      return;
    }
    // Headers are already on the wire, so report the failure in-band and let
    // the client rethrow it.
    finish(JSON.stringify({
      error: err.message || '生成失败',
      status: err.status ?? 500
    }));
  }
});

app.get('/api/novels/:id/export', requireAuth, (req, res, next) => {
  try {
    const { filename, markdown } = novels.exportProject(req.params.id);
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
    res.send(markdown);
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------- static

// The top-level routes all serve the single shell (index.html), which keeps
// the sidebar alive and opens the other workspaces in an embedded iframe
// (?embed=1) so switching modules never reloads the whole page. The embedded
// URLs still return the standalone page for that workspace.
const embeddedPages = { '/assets': 'assets.html', '/novel': 'novel.html', '/images': 'images.html' };
for (const [route, file] of Object.entries(embeddedPages)) {
  app.get(route, (req, res) => {
    const target = req.query.embed === '1' ? file : 'index.html';
    res.sendFile(path.join(config.publicDir, target));
  });
}
// The UI files have no content hashes, so a one-hour max-age kept operators on
// the previous build after a deploy. Revalidate instead (ETag → 304 is cheap).
app.use(express.static(config.publicDir, { index: 'index.html', maxAge: 0, etag: true }));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) return next();
  return res.sendFile(path.join(config.publicDir, 'index.html'));
});
app.use('/api', (req, res) => res.status(404).json({ error: '接口不存在' }));

app.use((err, req, res, next) => {
  if (err instanceof multer.MulterError) {
    const code = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    return res.status(code).json({ error: err.code === 'LIMIT_FILE_SIZE' ? `文件超过 ${Math.round(config.maxUploadBytes / 1024 / 1024)} MB` : err.message });
  }
  console.error('[http]', err);
  return res.status(err.status ?? 500).json({ error: err.message ?? '服务器错误' });
});

// ---------------------------------------------------------------- sweeper

async function sweep() {
  const now = Date.now();
  const dirs = [
    { dir: path.join(config.dataDir, 'uploads'), maxAge: 24 * 3600 * 1000 },
    { dir: path.join(config.dataDir, 'results'), maxAge: 7 * 24 * 3600 * 1000 }
  ];
  for (const { dir, maxAge } of dirs) {
    try {
      for (const name of await fsp.readdir(dir)) {
        const stat = await fsp.stat(path.join(dir, name));
        if (now - stat.mtimeMs > maxAge) await fsp.rm(path.join(dir, name), { force: true });
      }
    } catch {
      /* missing dir is fine */
    }
  }
  try {
    await imageStudio.prune();
  } catch (err) {
    console.error(`[sweep] 生图画廊清理失败：${err.message}`);
  }
  try {
    await shotBatches.prune();
  } catch (err) {
    console.error(`[sweep] 分镜记录清理失败：${err.message}`);
  }
}
setInterval(sweep, 3600 * 1000).unref();
sweep();

app.listen(config.port, () => {
  console.log(`[server] listening on :${config.port}`);
  console.log(`[server] data dir ${config.dataDir}`);
  console.log(`[server] mode ${config.comfyUrlOverride ? 'external(COMFY_URL)' : config.apiKey ? 'managed(RunPod)' : 'unconfigured'}`);
  console.log(`[server] storage ${r2Configured ? `R2 ${config.r2.bucket}/${config.r2.prefix || ''}` : 'local volume'}`);
  console.log(`[server] limits ${JSON.stringify(LIMITS)}`);
  if (config.drama.maxProjectSeconds < 120) {
    // Values are not secret, but only the effective cap is logged.
    console.warn(`[drama] 单集上限 ${config.drama.maxProjectSeconds} 秒：舒缓节奏会被压到该上限`);
  }
});
