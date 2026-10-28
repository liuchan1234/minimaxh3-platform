import fsp from 'node:fs/promises';

const DEFAULT_BASE = 'https://rest.runpod.io/v1';

/** Minimal RunPod REST client: pod lookup, start/stop, recreate. */
export class RunPod {
  constructor({ apiKey, baseUrl = DEFAULT_BASE, store, payloadPath }) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.store = store;
    this.payloadPath = payloadPath;
    this.createPromise = null;
  }

  async request(path, { method = 'GET', body, timeout = 30_000 } = {}) {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeout)
    });

    if (res.status === 404) return { status: 404, data: null };

    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const err = new Error(`RunPod ${method} ${path} -> ${res.status} ${String(text).slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    return { status: res.status, data };
  }

  async getPod(podId) {
    const { status, data } = await this.request(`/pods/${encodeURIComponent(podId)}`);
    return status === 404 ? null : data;
  }

  async start(podId) {
    const { data } = await this.request(`/pods/${encodeURIComponent(podId)}/start`, { method: 'POST' });
    await this.markStarted(podId);
    return data;
  }

  async stop(podId) {
    const { data } = await this.request(`/pods/${encodeURIComponent(podId)}/stop`, { method: 'POST' });
    return data;
  }

  async create() {
    // A single create at a time: two concurrent jobs must not rent two GPUs.
    if (!this.createPromise) {
      this.createPromise = (async () => {
        await this.assertCreateBudget();
        const payload = JSON.parse(await fsp.readFile(this.payloadPath, 'utf8'));
        const { data } = await this.request('/pods', { method: 'POST', body: payload, timeout: 180_000 });
        if (!data?.id) throw new Error('RunPod 创建 pod 后没有返回 id');
        await this.recordCreate();
        return data.id;
      })().finally(() => {
        this.createPromise = null;
      });
    }
    return this.createPromise;
  }

  /** At most 2 pod creations per hour — a runaway loop must not rent GPUs forever. */
  async assertCreateBudget() {
    if (!this.store) return;
    const history = await this.store.readJson('creates.json', { stamps: [] });
    const cutoff = Date.now() - 60 * 60 * 1000;
    const recent = (history.stamps ?? []).filter((t) => t > cutoff);
    if (recent.length >= 2) {
      throw new Error('一小时内已重建过 2 次 pod，已暂停自动重建，请到 RunPod 控制台确认');
    }
  }

  async recordCreate() {
    if (!this.store) return;
    const history = await this.store.readJson('creates.json', { stamps: [] });
    const cutoff = Date.now() - 60 * 60 * 1000;
    const stamps = [...(history.stamps ?? []).filter((t) => t > cutoff), Date.now()];
    await this.store.writeJson('creates.json', { stamps });
  }

  async markStarted(podId) {
    if (!this.store) return;
    const current = await this.store.readJson('pod.json', {});
    await this.store.writeJson('pod.json', { ...current, podId, startedAt: current.podId === podId ? current.startedAt ?? Date.now() : Date.now(), updatedAt: Date.now() });
  }

  /** Resolve the pod (recreating when deleted) and make sure it is RUNNING. */
  async ensureRunning(podId) {
    let pod = podId ? await this.getPod(podId) : null;

    if (!pod) {
      const newId = await this.create();
      console.log(`[runpod] pod 不存在，已重建 ${newId}`);
      if (this.store) await this.store.writeJson('pod.json', { podId: newId, startedAt: Date.now(), updatedAt: Date.now() });
      return newId;
    }

    if (pod.desiredStatus !== 'RUNNING') {
      await this.start(podId);
      console.log(`[runpod] 已启动 pod ${podId}`);
    }
    return podId;
  }

  static urlFor(podId) {
    return `https://${podId}-8188.proxy.runpod.net`;
  }
}
