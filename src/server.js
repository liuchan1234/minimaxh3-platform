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
import { Assets } from './lib/assets.js';
import { Comfy, comfyUrlFor } from './lib/comfy.js';
import { JobManager } from './lib/jobs.js';
import { EXTENSIONS, decodeUploadName, looksLike, safeName } from './lib/media.js';
import { R2 } from './lib/r2.js';
import { RunPod } from './lib/runpod.js';
import { Store } from './lib/store.js';
import { ASPECT_FALLBACK, LIMITS } from './lib/workflow.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const env = process.env;

const config = {
  port: Number(env.PORT ?? 3000),
  dataDir: path.resolve(env.DATA_DIR ?? path.join(root, 'data')),
  publicDir: path.join(root, 'public'),
  templatePath: path.join(root, 'workflows', 'api-base.json'),
  payloadPath: path.resolve(env.POD_PAYLOAD_PATH ?? path.join(root, 'workflows', 'h3-gpu-pod.json')),
  apiKey: env.RUNPOD_API_KEY ?? '',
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

const runpod = config.apiKey ? new RunPod({ apiKey: config.apiKey, store, payloadPath: config.payloadPath }) : null;

const r2 = r2Configured ? new R2(config.r2) : null;
const assets = new Assets({ store, r2, maxBytes: config.maxUploadBytes });

const jobs = new JobManager({
  store,
  runpod,
  template,
  assets,
  comfyFactory: (url) => new Comfy(url),
  config: {
    ...config,
    podId: config.podId
  }
});

await store.init();
await jobs.init();
await assets.init();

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
  res.setHeader('X-Frame-Options', 'DENY');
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
      previewUrl: req.body.kind === 'image' ? `/api/uploads/${encodeURIComponent(req.file.filename)}` : null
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
    maxUploadMb: Math.round(config.maxUploadBytes / 1024 / 1024),
    limits: LIMITS
  });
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

    const pod = await runpod.getPod(podId);
    if (!pod) return res.json({ mode: 'managed', status: 'deleted', podId, url: null });

    // desiredStatus flips to RUNNING while the image is still booting, and REST
    // v1 leaves pod.runtime null even after the container is up, so the only
    // reliable "usable" signal is ComfyUI answering through the proxy.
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

app.post('/api/pod/start', requireAuth, async (req, res) => {
  if (config.comfyUrlOverride) return res.status(400).json({ error: '外部模式不支持启动 pod' });
  try {
    const podId = await runpod.ensureRunning(await currentPodId());
    const saved = await store.readJson('pod.json', {});
    if (saved.podId !== podId) await store.writeJson('pod.json', { podId, startedAt: Date.now(), updatedAt: Date.now() });
    res.json({ ok: true, podId });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.post('/api/pod/stop', requireAuth, async (req, res) => {
  if (config.comfyUrlOverride) return res.status(400).json({ error: '外部模式不支持停止 pod' });
  try {
    const podId = await currentPodId();
    if (!podId) return res.status(400).json({ error: '还没有 pod' });
    await runpod.stop(podId);
    res.json({ ok: true, podId });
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

    const lookupUpload = async (uploadId, kind) => {
      const files = await fsp.readdir(path.join(config.dataDir, 'uploads'));
      const match = files.find((f) => f.startsWith(`${uploadId}.`) || f.startsWith(`${path.parse(uploadId).name}.`));
      if (!match) throw Object.assign(new Error('上传文件不存在或已过期'), { status: 400 });
      const stat = await fsp.stat(path.join(config.dataDir, 'uploads', match));
      return { uploadId, storedName: match, originalName: match, kind, size: stat.size };
    };

    // An id is either a library asset (R2) or a legacy local upload. Assets win,
    // because a job may mix both when an R2 direct upload fell back to the relay.
    const resolve = async (id, kind) => {
      const asset = assets.get(id);
      if (asset) {
        if (asset.kind !== kind) {
          throw Object.assign(new Error('素材类型不符，请刷新素材库'), { status: 400 });
        }
        return { assetId: asset.id, key: asset.key, name: asset.name, kind, size: asset.size };
      }
      return lookupUpload(id, kind);
    };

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

// ---------------------------------------------------------------- static

app.get('/assets', (req, res) => res.sendFile(path.join(config.publicDir, 'assets.html')));
app.use(express.static(config.publicDir, { index: 'index.html', maxAge: '1h' }));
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
}
setInterval(sweep, 3600 * 1000).unref();
sweep();

app.listen(config.port, () => {
  console.log(`[server] listening on :${config.port}`);
  console.log(`[server] data dir ${config.dataDir}`);
  console.log(`[server] mode ${config.comfyUrlOverride ? 'external(COMFY_URL)' : config.apiKey ? 'managed(RunPod)' : 'unconfigured'}`);
  console.log(`[server] storage ${r2Configured ? `R2 ${config.r2.bucket}/${config.r2.prefix || ''}` : 'local volume'}`);
  console.log(`[server] limits ${JSON.stringify(LIMITS)}`);
});
