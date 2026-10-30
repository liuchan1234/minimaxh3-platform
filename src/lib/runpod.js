import fsp from 'node:fs/promises';

const DEFAULT_BASE = 'https://rest.runpod.io/v1';

/** Minimal RunPod REST client: pod lookup, start/stop, recreate. */
export class RunPod {
  constructor({ apiKey, baseUrl = DEFAULT_BASE, store, payloadPath, stateFile = 'pod.json' }) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.store = store;
    this.payloadPath = payloadPath;
    // Each GPU role keeps its own state file so the video pod and the image pod
    // never overwrite each other's id or start time.
    this.stateFile = stateFile;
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

  /** Delete the pod. The network volume and everything on it stays put. */
  async terminate(podId) {
    const { status } = await this.request(`/pods/${encodeURIComponent(podId)}`, { method: 'DELETE' });
    return status;
  }

  async create({ manual = false } = {}) {
    // A single create at a time: two concurrent jobs must not rent two GPUs.
    if (!this.createPromise) {
      this.createPromise = (async () => {
        // A deliberate click may bypass the hourly cap; background recovery may not.
        if (!manual) await this.assertCreateBudget();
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
    const current = await this.store.readJson(this.stateFile, {});
    await this.store.writeJson(this.stateFile, { ...current, podId, startedAt: current.podId === podId ? current.startedAt ?? Date.now() : Date.now(), updatedAt: Date.now() });
  }

  /** Host-capacity refusals are recoverable by renting a pod elsewhere. */
  static isCapacityError(err) {
    return /not enough free GPUs|no resources|does not have the resources|out of capacity/i.test(err?.message ?? '');
  }

  /**
   * Resolve the pod and make sure it is RUNNING.
   *
   * Resuming a stopped pod pins it to its old machine, which may have no free
   * GPU left. In that case the pod is deleted and a fresh one is rented on any
   * host in the data center that has capacity; the network volume reattaches.
   */
  async ensureRunning(podId, { manual = false } = {}) {
    let pod = podId ? await this.getPod(podId) : null;

    if (pod) {
      if (pod.desiredStatus === 'RUNNING') return podId;
      try {
        await this.start(podId);
        console.log(`[runpod] 已启动 pod ${podId}`);
        return podId;
      } catch (err) {
        if (!RunPod.isCapacityError(err)) throw err;
        console.log(`[runpod] ${podId} 所在机器没有空闲 GPU，删除后重新租用`);
        await this.terminate(podId).catch((e) => console.log('[runpod] 删除旧 pod 失败', e.message));
      }
    }

    const newId = await this.create({ manual });
    console.log(`[runpod] 已租用新 pod ${newId}`);
    if (this.store) await this.store.writeJson(this.stateFile, { podId: newId, startedAt: Date.now(), updatedAt: Date.now() });
    return newId;
  }

  static urlFor(podId) {
    return `https://${podId}-8188.proxy.runpod.net`;
  }
}
