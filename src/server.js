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
import { Comfy, comfyUrlFor } from './lib/comfy.js';
import { JobManager } from './lib/jobs.js';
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
  hourlyUsd: Number(env.POD_HOURLY_USD ?? 0.89)
};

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

const jobs = new JobManager({
  store,
  runpod,
  template,
  comfyFactory: (url) => new Comfy(url),
  config: {
    ...config,
    podId: config.podId
  }
});

await store.init();
await jobs.init();

// Keep the runtime pod id in step with pod.json (it changes when a pod is recreated).
async function currentPodId() {
  const saved = await store.readJson('pod.json', {});
  return saved.podId || config.podId || '';
}

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; style-src 'self'; script-src 'self'; base-uri 'none'; form-action 'self'"
  );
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

app.get('/api/health', (req, res) => res.json({ ok: true }));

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

const EXTENSIONS = {
  image: new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']),
  audio: new Set(['.mp3', '.wav', '.flac', '.m4a', '.ogg', '.aac']),
  video: new Set(['.mp4', '.mov', '.webm', '.mkv', '.avi'])
};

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
      originalName: safeName(req.file.originalname),
      kind: req.body.kind,
      size: req.file.size,
      previewUrl: req.body.kind === 'image' ? `/api/uploads/${encodeURIComponent(req.file.filename)}` : null
    });
  } catch (err) {
    next(err);
  }
});

function looksLike(kind, head) {
  if (kind === 'image') {
    const png = head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const jpeg = head[0] === 0xff && head[1] === 0xd8;
    const gif = head.subarray(0, 3).toString('latin1') === 'GIF';
    const webp = head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP';
    return png || jpeg || gif || webp;
  }
  if (kind === 'video') {
    const ftyp = head.subarray(4, 8).toString('latin1') === 'ftyp';
    const matroska = head.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
    const riff = head.subarray(0, 4).toString('latin1') === 'RIFF';
    return ftyp || matroska || riff;
  }
  if (kind === 'audio') {
    const id3 = head.subarray(0, 3).toString('latin1') === 'ID3';
    const riff = head.subarray(0, 4).toString('latin1') === 'RIFF';
    const ftyp = head.subarray(4, 8).toString('latin1') === 'ftyp';
    const ogg = head.subarray(0, 4).toString('latin1') === 'OggS';
    const flac = head.subarray(0, 4).toString('latin1') === 'fLaC';
    const mp3 = head[0] === 0xff && (head[1] & 0xe0) === 0xe0;
    return id3 || riff || ftyp || ogg || flac || mp3;
  }
  return false;
}

const safeName = (name) => String(name).replace(/[^\w.\-一-龥]/g, '_').slice(0, 120);

app.get('/api/uploads/:file', requireAuth, async (req, res) => {
  const file = path.basename(req.params.file);
  if (file !== req.params.file) return res.status(400).end();
  res.sendFile(path.join(config.dataDir, 'uploads', file), (err) => {
    if (err) res.status(404).end();
  });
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
    const { prompt, params = {}, images = [], audios = [], video = null } = req.body ?? {};
    const lookup = async (uploadId, kind) => {
      const files = await fsp.readdir(path.join(config.dataDir, 'uploads'));
      const match = files.find((f) => f.startsWith(`${uploadId}.`) || f.startsWith(`${path.parse(uploadId).name}.`));
      if (!match) throw Object.assign(new Error('上传文件不存在或已过期'), { status: 400 });
      const stat = await fsp.stat(path.join(config.dataDir, 'uploads', match));
      return { uploadId, storedName: match, originalName: match, kind, size: stat.size };
    };

    const media = {
      images: await Promise.all(images.map((id) => lookup(id, 'image'))),
      audios: await Promise.all(audios.map((id) => lookup(id, 'audio'))),
      videos: video ? [await lookup(video, 'video')] : []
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

app.get('/api/jobs/:id/result', requireAuth, async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job?.result?.storedName) return res.status(404).json({ error: '还没有成片' });
  const file = path.join(config.dataDir, 'results', path.basename(job.result.storedName));
  res.setHeader('Content-Type', 'video/mp4');
  res.setHeader('Content-Disposition', `attachment; filename="h3-${job.id.slice(0, 8)}.mp4"`);
  res.sendFile(file, (err) => {
    if (err) res.status(404).end();
  });
});

app.get('/api/jobs/:id/stream', requireAuth, async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job?.result?.storedName) return res.status(404).json({ error: '还没有成片' });
  const file = path.join(config.dataDir, 'results', path.basename(job.result.storedName));
  res.setHeader('Content-Type', 'video/mp4');
  res.sendFile(file, (err) => {
    if (err) res.status(404).end();
  });
});

// ---------------------------------------------------------------- static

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
  console.log(`[server] limits ${JSON.stringify(LIMITS)}`);
});
