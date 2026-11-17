// Download the Qwen-Image model files into the shared RunPod network volume.
//
// RunPod pods have no exec API, so the download runs as a pod boot script
// (workflows/qwen-image-models.sh) that writes progress to the volume and
// serves it over HTTP. This script rents the pod, follows the log, and tears
// the pod down again. A pod reaped mid-download is recreated automatically;
// partial files live in ui-comfy-image/dl-cache and resume.
//
//   node scripts/download-qwen-models.mjs            # create, follow, delete
//   node scripts/download-qwen-models.mjs --keep     # leave the pod running
//   node scripts/download-qwen-models.mjs --pod xyz  # follow an existing pod
//
// Reads RUNPOD_API_KEY from the environment; never takes it as a flag.

import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toV2CreatePayload } from '../src/lib/runpod.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// RunPod retired rest.runpod.io/v1 on 2026-11-15; the control API is v2 now.
const API = process.env.RUNPOD_API_BASE || 'https://api.runpod.io/v2';
const POD_NAME = 'qwen-image-models-dl';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

const apiKey = process.env.RUNPOD_API_KEY;
if (!apiKey) {
  console.error('缺少 RUNPOD_API_KEY 环境变量');
  process.exit(1);
}

const keep = flag('--keep');
const maxMinutes = Number(value('--timeout-min') ?? 180);
const fixedPodId = value('--pod');

async function api(method, route, body) {
  const res = await fetch(`${API}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  if (res.status === 404) return null;
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(`${method} ${route} → ${res.status} ${text.slice(0, 300)}`);
  return data;
}

const proxy = (podId, file) => `https://${podId}-8188.proxy.runpod.net/${file}`;

async function getText(url, timeoutMs = 8000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  // Until the container listens, the RunPod proxy serves its own waiting page
  // with HTTP 200 — never mistake that for one of our files.
  const html = (res.headers.get('content-type') ?? '').includes('text/html');
  return { status: html ? 0 : res.status, text, html };
}

async function findPod() {
  if (fixedPodId) return fixedPodId;
  const response = await api('GET', '/pods?limit=100');
  // v2 wraps the list in { pods, pagination }; v1 returned a bare array.
  const pods = Array.isArray(response) ? response : response?.pods ?? [];
  const existing = pods.find((pod) => pod.name === POD_NAME);
  return existing?.id ?? null;
}

async function createPod() {
  const raw = JSON.parse(
    await fsp.readFile(path.join(root, 'workflows', 'qwen-image-download-pod.json'), 'utf8')
  );
  // The repo payload is still written in v1 terms; translate before sending.
  const payload = toV2CreatePayload(raw);
  const pod = await api('POST', '/pods', payload);
  console.log(`创建下载 pod ${pod.id}（${pod.cpu?.id ?? payload.cpu?.id ?? 'cpu'}，EU-RO-1）`);
  return pod.id;
}

async function deletePod(podId) {
  await api('DELETE', `/pods/${podId}`);
}

/** Recreate if the pod vanished (another actor on this account deletes pods). */
async function ensurePod(podId, attempts) {
  if (podId) {
    const pod = await api('GET', `/pods/${podId}`);
    if (pod) return podId;
    console.log(`pod ${podId} 已不存在（可能被账号上的其他自动化删除），重新创建`);
  }
  if (attempts >= 4) throw new Error('下载 pod 连续被删除，已放弃');
  return createPod();
}

let podId = await findPod();
if (!podId) podId = await createPod();
console.log(`pod: ${podId}`);
console.log(`日志: ${proxy(podId, 'dl.log')}`);

const deadline = Date.now() + maxMinutes * 60 * 1000;
let lastLine = '';
let recreated = 0;
let done = false;
let failed = null;

while (Date.now() < deadline) {
  try {
    const doneRes = await getText(proxy(podId, 'dl.done'));
    if (doneRes.status === 200) {
      done = true;
      break;
    }
    const status = await getText(proxy(podId, 'dl.status')).catch(() => null);
    if (status?.status === 200) {
      try {
        const state = JSON.parse(status.text);
        const gb = (bytes) => (bytes / 1e9).toFixed(2);
        const line = `${state.phase} ${state.file || ''} ${gb(state.done_bytes ?? 0)}/${gb(state.total_bytes ?? 0)} GB`;
        if (line !== lastLine) {
          console.log(line);
          lastLine = line;
        }
      } catch { /* partial write */ }
    } else {
      const log = await getText(proxy(podId, 'dl.log')).catch(() => null);
      if (log?.status === 200) {
        const tail = log.text.trim().split('\n').slice(-3).join(' | ');
        if (tail && tail !== lastLine) {
          console.log(`等待中: ${tail.slice(0, 240)}`);
          lastLine = tail;
        }
      }
    }
  } catch {
    /* pod still booting or gone */
    const pod = await api('GET', `/pods/${podId}`).catch(() => null);
    if (!pod) {
      podId = await ensurePod(null, recreated++);
      console.log(`新的 pod: ${podId}`);
      lastLine = '';
    }
  }
  await sleep(15000);
}

const failRes = await getText(proxy(podId, 'dl.failed')).catch(() => null);
if (failRes?.status === 200) failed = (await getText(proxy(podId, 'dl.log')))?.text ?? '';

if (done) {
  const manifest = await getText(proxy(podId, 'dl.done')).catch(() => null);
  if (manifest?.status === 200) {
    try {
      const files = JSON.parse(manifest.text);
      for (const [key, size] of Object.entries(files)) {
        console.log(`  ${key.padEnd(12)} ${(size / 1e9).toFixed(2)} GB`);
      }
    } catch { /* fall through to the log */ }
  }
  const log = await getText(proxy(podId, 'dl.log'));
  console.log('\n下载完成，尾部日志：');
  console.log(log.text.trim().split('\n').slice(-8).join('\n'));
} else {
  console.log(failed ? '下载失败（见下方日志）' : '超时，未完成');
  const log = await getText(proxy(podId, 'dl.log')).catch(() => null);
  if (log?.status === 200) {
    console.log(log.text.trim().split('\n').slice(-15).join('\n'));
  }
}

if (!keep) {
  await deletePod(podId).catch((err) => console.log('删除 pod 失败:', err.message));
  console.log('已删除下载 pod');
} else {
  console.log(`保留 pod ${podId}；用完请停止或删除`);
}

process.exit(done ? 0 : 1);
