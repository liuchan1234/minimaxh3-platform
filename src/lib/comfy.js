import { openAsBlob } from 'node:fs';
import fsp from 'node:fs/promises';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Flatten ComfyUI's `{nodeId: {class_type, errors:[{message, details}]}}`. */
function formatNodeErrors(nodeErrors) {
  return Object.entries(nodeErrors)
    .map(([id, info]) => {
      const label = info?.class_type ? `${info.class_type} ${id}` : `节点 ${id}`;
      const messages = (info?.errors ?? []).map((e) => e?.details ?? e?.message).filter(Boolean);
      return `${label}: ${messages.join('；') || '校验失败'}`;
    })
    .join('；');
}

/** Minimal ComfyUI HTTP client with small retries for proxy hiccups. */
export class Comfy {
  constructor(baseUrl) {
    if (!baseUrl) throw new Error('Comfy URL 未配置');
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  async raw(path, { method = 'GET', body, headers, timeout = 60_000, retries = 2 } = {}) {
    let lastError;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      try {
        const res = await fetch(`${this.baseUrl}${path}`, {
          method,
          headers,
          body,
          signal: AbortSignal.timeout(timeout)
        });
        if ([502, 503, 504].includes(res.status) && attempt < retries) {
          lastError = new Error(`ComfyUI ${path} -> ${res.status}`);
          await sleep(2000 * (attempt + 1));
          continue;
        }
        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(`ComfyUI ${method} ${path} -> ${res.status} ${text.slice(0, 300)}`);
        }
        return res;
      } catch (err) {
        lastError = err;
        const transient = err.name === 'TimeoutError' || err.name === 'TypeError' || /fetch failed|ECONN|ETIMEDOUT|socket/i.test(err.message);
        if (attempt >= retries || !transient) throw err;
        await sleep(2000 * (attempt + 1));
      }
    }
    throw lastError;
  }

  async json(path, options) {
    const res = await this.raw(path, options);
    return res.json();
  }

  async isReady() {
    try {
      const res = await this.raw('/system_stats', { timeout: 15_000, retries: 0 });
      return res.ok;
    } catch {
      return false;
    }
  }

  async stats() {
    return this.json('/system_stats', { timeout: 15_000, retries: 0 });
  }

  async upload(filePath, filename) {
    let blob;
    try {
      blob = await openAsBlob(filePath);
    } catch {
      blob = new Blob([await fsp.readFile(filePath)]);
    }
    return this.uploadBlob(blob, filename);
  }

  /** Same endpoint, but for bytes that never touch the local disk (R2 assets). */
  async uploadBlob(blob, filename) {
    const form = new FormData();
    form.append('image', blob, filename);
    form.append('overwrite', 'true');
    form.append('type', 'input');

    const res = await this.raw('/upload/image', {
      method: 'POST',
      body: form,
      timeout: 180_000,
      retries: 1
    });
    const data = await res.json();
    if (!data?.name) throw new Error('ComfyUI 上传未返回文件名');
    return data;
  }

  async submit(prompt, clientId = 'h3-platform') {
    const data = await this.json('/prompt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt, client_id: clientId }),
      timeout: 120_000
    });
    // ComfyUI can return 200 with a prompt_id *and* node_errors when only some
    // output branches validate: the rejected branches are skipped and the run
    // finishes instantly with empty outputs. This workflow has a single output
    // (364), so any node error means no clip will be written — fail loudly.
    const nodeErrors = data?.node_errors && Object.keys(data.node_errors).length ? data.node_errors : null;
    if (!data?.prompt_id) {
      const detail = nodeErrors ? JSON.stringify(nodeErrors).slice(0, 500) : JSON.stringify(data).slice(0, 300);
      throw new Error(`提交任务失败：${detail}`);
    }
    if (nodeErrors) throw new Error(`ComfyUI 拒绝了输出节点：${formatNodeErrors(nodeErrors)}`);
    return data.prompt_id;
  }

  async history(promptId) {
    return this.json(`/history/${encodeURIComponent(promptId)}`, { timeout: 30_000, retries: 1 });
  }

  /** Whole history, newest first, for finding a prompt by its filename prefix. */
  async historyRecent(maxItems = 200) {
    return this.json(`/history?max_items=${encodeURIComponent(maxItems)}`, { timeout: 30_000, retries: 1 });
  }

  async queue() {
    return this.json('/queue', { timeout: 20_000, retries: 1 });
  }

  async interrupt() {
    await this.raw('/interrupt', { method: 'POST', timeout: 20_000, retries: 0 });
  }

  viewUrl({ filename, subfolder = '', type = 'output' }) {
    const qs = new URLSearchParams({ filename, subfolder, type });
    return `/view?${qs.toString()}`;
  }

  async download({ filename, subfolder = '', type = 'output' }) {
    return this.raw(this.viewUrl({ filename, subfolder, type }), { timeout: 180_000, retries: 2 });
  }

  async objectInfo() {
    return this.json('/object_info', { timeout: 60_000, retries: 1 });
  }
}

export function comfyUrlFor({ podId, override }) {
  if (override) return override.replace(/\/+$/, '');
  if (podId) return `https://${podId}-8188.proxy.runpod.net`;
  return null;
}
