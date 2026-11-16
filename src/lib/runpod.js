import fsp from 'node:fs/promises';

const DEFAULT_BASE = 'https://rest.runpod.io/v1';

/** Minimal RunPod REST client: pod lookup, start/stop, recreate. */
export class RunPod {
  constructor({
    apiKey,
    baseUrl = DEFAULT_BASE,
    store,
    payloadPath,
    stateFile = 'pod.json',
    // The dashboard polls pod status every few seconds. RunPod rate-limits the
    // REST API per minute, so one status read is shared by every caller in this
    // window; a stale read is still preferable to failing a job on a 429.
    cacheTtlMs = 10_000,
    staleTtlMs = 5 * 60_000
  }) {
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.store = store;
    this.payloadPath = payloadPath;
    // Each GPU role keeps its own state file so the video pod and the image pod
    // never overwrite each other's id or start time.
    this.stateFile = stateFile;
    this.createPromise = null;
    this.cacheTtlMs = cacheTtlMs;
    this.staleTtlMs = staleTtlMs;
    this.podCache = new Map();
    this.podInFlight = new Map();
    this.rateLimitedUntil = 0;
  }

  async request(path, { method = 'GET', body, timeout = 30_000 } = {}) {
    if (Date.now() < this.rateLimitedUntil) {
      const wait = Math.max(1, Math.ceil((this.rateLimitedUntil - Date.now()) / 1000));
      const err = new Error(`RunPod API 限流中，约 ${wait} 秒后恢复`);
      err.status = 429;
      err.retryAfter = wait;
      throw err;
    }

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
      let message = `RunPod ${method} ${path} -> ${res.status} ${String(text).slice(0, 200)}`;
      let retryAfter = 0;
      if (res.status === 429) {
        const header = Number(res.headers.get('retry-after'));
        retryAfter = Number.isFinite(header) && header > 0 ? header : 30;
        this.rateLimitedUntil = Date.now() + retryAfter * 1000;
        // RunPod enforces minute/hour/day windows and names the one that ran
        // out in these headers; without them a 1200s wait looks like a bug.
        const policy = res.headers.get('ratelimit-policy');
        const window = res.headers.get('ratelimit');
        console.warn(`[runpod] 429 限流：Retry-After ${retryAfter}s${policy ? `；policy ${policy}` : ''}${window ? `；${window}` : ''}`);
        message = `RunPod API 请求过于频繁（429），约 ${retryAfter} 秒后恢复`;
      }
      const err = new Error(message);
      err.status = res.status;
      if (retryAfter) err.retryAfter = retryAfter;
      throw err;
    }
    return { status: res.status, data };
  }

  /**
   * Pod lookup with a short shared cache. Concurrent callers share one
   * in-flight request, and a 429 falls back to the last known status instead of
   * failing an image job because the dashboard was polling too fast.
   */
  async getPod(podId, { fresh = false, ttlMs = this.cacheTtlMs } = {}) {
    const key = String(podId);
    const cached = this.podCache.get(key);
    if (!fresh && cached && Date.now() - cached.at < ttlMs) return cached.value;

    const running = this.podInFlight.get(key);
    if (running) return running;

    const promise = (async () => {
      try {
        const { status, data } = await this.request(`/pods/${encodeURIComponent(podId)}`);
        const value = status === 404 ? null : data;
        this.podCache.set(key, { at: Date.now(), value });
        return value;
      } catch (err) {
        const stale = this.podCache.get(key);
        const age = stale ? Date.now() - stale.at : Infinity;
        const usable = stale && age <= this.staleTtlMs
          // A fresh read is used to start or resume a pod; only trust a stale
          // RUNNING pod there, never a stale EXITED one.
          && (!fresh || stale.value?.desiredStatus === 'RUNNING');
        if (err.status === 429 && usable) {
          console.warn(`[runpod] ${podId} 状态查询被限流，沿用 ${Math.round(age / 1000)} 秒前的缓存`);
          return stale.value;
        }
        throw err;
      } finally {
        this.podInFlight.delete(key);
      }
    })();
    this.podInFlight.set(key, promise);
    return promise;
  }

  forgetPod(podId) {
    this.podCache.delete(String(podId));
  }

  /** ComfyUI answered on this pod, so it is running even if the control API is limited. */
  rememberRunning(podId) {
    const key = String(podId);
    const current = this.podCache.get(key)?.value;
    this.podCache.set(key, {
      at: Date.now(),
      value: { ...(current ?? {}), id: current?.id ?? podId, desiredStatus: 'RUNNING' }
    });
  }

  async start(podId) {
    const { data } = await this.request(`/pods/${encodeURIComponent(podId)}/start`, { method: 'POST' });
    this.forgetPod(podId);
    await this.markStarted(podId);
    return data;
  }

  async stop(podId) {
    const { data } = await this.request(`/pods/${encodeURIComponent(podId)}/stop`, { method: 'POST' });
    this.forgetPod(podId);
    return data;
  }

  /** Delete the pod. The network volume and everything on it stays put. */
  async terminate(podId) {
    const { status } = await this.request(`/pods/${encodeURIComponent(podId)}`, { method: 'DELETE' });
    this.forgetPod(podId);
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
   *
   * `probe` is used only when the control API is rate-limited: if ComfyUI is
   * already answering on the pod's proxy, the pod is running and the job can
   * proceed without a status read.
   */
  async ensureRunning(podId, { manual = false, probe = null } = {}) {
    let pod = null;
    try {
      pod = podId ? await this.getPod(podId) : null;
    } catch (err) {
      if (err.status === 429 && podId && probe && await probe(podId).catch(() => false)) {
        console.warn(`[runpod] 控制面被限流，但 ${podId} 的 ComfyUI 正常响应，继续使用该 pod`);
        this.rememberRunning(podId);
        return podId;
      }
      throw err;
    }

    if (pod) {
      if (pod.desiredStatus === 'RUNNING') return podId;
      try {
        await this.start(podId);
        console.log(`[runpod] 已启动 pod ${podId}`);
        return podId;
      } catch (err) {
        if (err.status === 429 && probe && await probe(podId).catch(() => false)) {
          console.warn(`[runpod] 启动接口被限流，但 ${podId} 的 ComfyUI 正常响应，继续使用该 pod`);
          this.rememberRunning(podId);
          return podId;
        }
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
