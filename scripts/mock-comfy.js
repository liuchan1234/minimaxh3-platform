// Fake ComfyUI for local end-to-end runs without a GPU.
//
//   node scripts/mock-comfy.js            # listens on 8188
//   COMFY_URL=http://127.0.0.1:8188 npm run dev
//
// It accepts uploads, records submitted prompts, answers /history and serves a
// small fake mp4 from /view. It deliberately does NOT validate the graph — the
// real graph checks live in test/workflow.test.js.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const PORT = Number(process.env.MOCK_COMFY_PORT ?? 8188);
const DELAY_MS = Number(process.env.MOCK_COMFY_DELAY_MS ?? 1500);
const FFMPEG_BIN = process.env.FFMPEG_BIN ?? 'ffmpeg';

const submissions = new Map();
const uploads = new Map();

// A real h264/aac clip lets the drama pipeline exercise ffprobe and concat.
// Without ffmpeg, fall back to the synthetic bytes the single-shot smoke needs.
function makeFakeVideo() {
  const out = path.join(os.tmpdir(), `mock-h3-${process.pid}.mp4`);
  const result = spawnSync(FFMPEG_BIN, [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=24:duration=2.2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2.2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'ultrafast',
    '-c:a', 'aac', '-shortest', '-movflags', '+faststart', out
  ], { stdio: 'ignore' });
  if (result.status === 0) {
    const bytes = fs.readFileSync(out);
    fs.rmSync(out, { force: true });
    console.log(`[mock] serving a real ${bytes.length}-byte h264/aac clip`);
    return bytes;
  }
  console.warn('[mock] ffmpeg unavailable; /view serves synthetic mp4 bytes');
  const head = Buffer.alloc(32);
  head.writeUInt32BE(24, 0);
  head.write('ftypisom', 4, 'latin1');
  head.writeUInt32BE(0x200, 8);
  head.write('isomiso2avc1mp41', 12, 'latin1');
  const body = Buffer.alloc(4096);
  for (let i = 0; i < body.length; i += 1) body[i] = (i * 7) % 256;
  return Buffer.concat([head, body]);
}

const fakeVideo = makeFakeVideo();

// Asset-image jobs are recognised by their SaveImage node and get a real PNG,
// so the character library's magic-byte check accepts the download.
function makeFakePng() {
  const out = path.join(os.tmpdir(), `mock-qwen-${process.pid}.png`);
  const result = spawnSync(FFMPEG_BIN, [
    '-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x2dd4bf:s=64x64', '-frames:v', '1', out
  ], { stdio: 'ignore' });
  if (result.status === 0) {
    const bytes = fs.readFileSync(out);
    fs.rmSync(out, { force: true });
    console.log(`[mock] serving a real ${bytes.length}-byte png`);
    return bytes;
  }
  // 1x1 transparent PNG.
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64'
  );
}

const fakePng = makeFakePng();

const json = (res, status, body) => {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
};

const readBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  const path = url.pathname;

  if (path === '/system_stats') {
    // A fake 4090 whose VRAM usage drifts, so the GPU panel has something to draw.
    const total = 24 * 1024 ** 3;
    const used = (6 + 3 * Math.abs(Math.sin(Date.now() / 20_000))) * 1024 ** 3;
    return json(res, 200, {
      system: {
        os: 'posix',
        ram_total: 64 * 1024 ** 3,
        python_version: '3.12.3',
        pytorch_version: '2.6.0+cu124',
        comfyui_version: '0.3.37'
      },
      devices: [
        {
          name: 'cuda:0 NVIDIA GeForce RTX 4090 : cudaMallocAsync',
          type: 'cuda',
          index: 0,
          vram_total: total,
          vram_free: Math.round(total - used)
        }
      ]
    });
  }

  if (path === '/object_info') {
    return json(res, 200, {
      ResolutionSelector: { input: { required: { aspect_ratio: [['16:9 (Widescreen)', '9:16 (Portrait Widescreen)', '1:1 (Square)']] } } },
      KSamplerSelect: { input: { required: { sampler_name: [['euler', 'dpmpp_2m']] } } },
      BasicScheduler: { input: { required: { scheduler: [['simple', 'normal', 'beta']] } } }
    });
  }

  if (path === '/upload/image' && req.method === 'POST') {
    const body = await readBody(req);
    const text = body.toString('latin1');
    const match = /name="image";\s*filename="([^"]*)"/.exec(text) ?? /filename="([^"]*)"/.exec(text);
    const name = match?.[1] || `upload_${crypto.randomBytes(4).toString('hex')}.bin`;
    uploads.set(name, body.length);
    console.log(`[mock] upload ${name} (${body.length} bytes)`);
    return json(res, 200, { name, subfolder: '', type: 'input' });
  }

  if (path === '/prompt' && req.method === 'POST') {
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    const prompt = body.prompt ?? {};
    const promptId = crypto.randomUUID();

    const loaders = Object.values(prompt)
      .filter((node) => ['LoadImage', 'LoadAudio', 'VHS_LoadVideo'].includes(node?.class_type))
      .map((node) => node.inputs?.image ?? node.inputs?.audio ?? node.inputs?.video);
    const missing = loaders.filter((name) => !uploads.has(name));
    if (missing.length) {
      return json(res, 400, { error: 'uploaded file not found', node_errors: { refs: missing } });
    }

    const saveImage = Object.entries(prompt).find(([, node]) => node?.class_type === 'SaveImage');
    const isImage = Boolean(saveImage);
    const prefix = isImage
      ? saveImage[1].inputs?.filename_prefix ?? 'mock'
      : prompt['364']?.inputs?.filename_prefix ?? 'mock_';
    const filename = `${prefix}00001${isImage ? '.png' : '.mp4'}`;
    submissions.set(promptId, { prompt, filename, isImage, readyAt: Date.now() + DELAY_MS });
    console.log(`[mock] prompt ${promptId} accepted, ${loaders.length} media file(s)`);
    setTimeout(() => console.log(`[mock] prompt ${promptId} done -> ${filename}`), DELAY_MS);
    return json(res, 200, { prompt_id: promptId, number: submissions.size, node_errors: {} });
  }

  if (path.startsWith('/history/')) {
    const promptId = decodeURIComponent(path.slice('/history/'.length));
    const entry = submissions.get(promptId);
    if (!entry || Date.now() < entry.readyAt) return json(res, 200, {});
    const outputs = entry.isImage
      ? { '11': { images: [{ filename: entry.filename, subfolder: '', type: 'output' }] } }
      : { '364': { gifs: [{ filename: entry.filename, subfolder: '', type: 'output', format: 'video/h264-mp4' }] } };
    return json(res, 200, {
      [promptId]: {
        prompt: [0, promptId, entry.prompt, {}, []],
        status: { status_str: 'success', completed: true, messages: [] },
        outputs
      }
    });
  }

  if (path === '/view') {
    const file = url.searchParams.get('filename') ?? '';
    if (/\.png$/i.test(file)) {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': fakePng.length });
      return res.end(fakePng);
    }
    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': fakeVideo.length });
    return res.end(fakeVideo);
  }

  if (path === '/queue') {
    // Real ComfyUI entries are [number, prompt_id, prompt, extra_data, outputs].
    const pending = [...submissions.entries()]
      .filter(([, entry]) => Date.now() < entry.readyAt)
      .map(([promptId, entry], index) => [index + 1, promptId, entry.prompt, {}, []]);
    return json(res, 200, { queue_running: [], queue_pending: pending });
  }

  if (path === '/interrupt' && req.method === 'POST') {
    return json(res, 200, {});
  }

  if (path === '/debug/prompts') {
    return json(res, 200, [...submissions.entries()].map(([id, value]) => ({ id, filename: value.filename, prompt: value.prompt })));
  }

  json(res, 404, { error: `mock: unknown route ${req.method} ${path}` });
});

server.listen(PORT, () => console.log(`[mock] fake ComfyUI on http://127.0.0.1:${PORT}`));
