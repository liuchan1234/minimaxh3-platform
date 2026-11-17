import assert from 'node:assert/strict';
import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RunPod } from '../src/lib/runpod.js';

function memoryStore(initial = {}) {
  const data = { ...initial };
  return {
    readJson: async (name, fallback) => data[name] ?? fallback,
    writeJson: async (name, value) => {
      data[name] = value;
    },
    get data() {
      return data;
    }
  };
}

async function payloadFile() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-runpod-'));
  const file = path.join(dir, 'pod.json');
  await fsp.writeFile(file, JSON.stringify({ name: 'h3-test' }));
  return file;
}

/** Minimal RunPod REST stand-in; `routes[method path]` returns [status, body]. */
async function stubApi(routes) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const key = `${req.method} ${req.url}`;
    calls.push(key);
    const handler = routes[key];
    const [status, payload] = handler ? await handler(body) : [404, null];
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(payload ? JSON.stringify(payload) : '');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

test('a pod whose host has no free GPU is deleted and replaced', async () => {
  const api = await stubApi({
    'GET /pods/p1': () => [200, { id: 'p1', status: 'EXITED' }],
    'POST /pods/p1/action': () => [500, { error: 'start pod: There are not enough free GPUs on the host machine to start this pod.' }],
    'DELETE /pods/p1': () => [204, null],
    'POST /pods': () => [200, { id: 'p2' }]
  });
  const store = memoryStore();
  const runpod = new RunPod({ apiKey: 'test', baseUrl: api.baseUrl, store, payloadPath: await payloadFile() });
  try {
    const id = await runpod.ensureRunning('p1', { manual: true });
    assert.equal(id, 'p2');
    assert.deepEqual(api.calls, ['GET /pods/p1', 'POST /pods/p1/action', 'DELETE /pods/p1', 'POST /pods']);
    assert.equal(store.data['pod.json'].podId, 'p2');
  } finally {
    await api.close();
  }
});

test('a stopped pod that can start is reused, not replaced', async () => {
  let startBody = null;
  const api = await stubApi({
    'GET /pods/p1': () => [200, { id: 'p1', status: 'EXITED' }],
    // v2 starts a pod through the action endpoint, not POST /pods/{id}/start.
    'POST /pods/p1/action': (body) => {
      startBody = JSON.parse(body);
      return [200, { id: 'p1', status: 'RUNNING' }];
    }
  });
  const runpod = new RunPod({ apiKey: 'test', baseUrl: api.baseUrl, store: memoryStore(), payloadPath: await payloadFile() });
  try {
    assert.equal(await runpod.ensureRunning('p1'), 'p1');
    assert.deepEqual(api.calls, ['GET /pods/p1', 'POST /pods/p1/action']);
    assert.deepEqual(startBody, { action: 'start' });
  } finally {
    await api.close();
  }
});

test('v2 lifecycle and runtime fields are normalized for the rest of the app', async () => {
  const api = await stubApi({
    'GET /pods/p1': () => [200, {
      id: 'p1',
      status: 'RUNNING',
      runtime: { uptime: 125, ports: [] }
    }]
  });
  const runpod = new RunPod({ apiKey: 'test', baseUrl: api.baseUrl, store: memoryStore(), payloadPath: await payloadFile() });
  try {
    const pod = await runpod.getPod('p1');
    assert.equal(pod.status, 'RUNNING');
    assert.equal(pod.desiredStatus, 'RUNNING');
    assert.equal(pod.runtime.uptimeInSeconds, 125);
  } finally {
    await api.close();
  }
});

test('legacy v1 create payloads are translated to the v2 body', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-runpod-'));
  const file = path.join(dir, 'legacy.json');
  await fsp.writeFile(file, JSON.stringify({
    name: 'h3-test',
    imageName: 'python:3.12-slim',
    computeType: 'GPU',
    gpuTypeIds: ['NVIDIA GeForce RTX 4090'],
    gpuCount: 1,
    cloudType: 'SECURE',
    networkVolumeId: 'vol1',
    volumeMountPath: '/runpod-volume',
    containerDiskInGb: 30,
    ports: ['8188/http'],
    env: { PORT: '8188' },
    dockerStartCmd: ['bash', '-lc', 'echo hi']
  }));
  let posted = null;
  const api = await stubApi({
    'POST /pods': (body) => {
      posted = JSON.parse(body);
      return [200, { id: 'p9' }];
    }
  });
  const runpod = new RunPod({ apiKey: 'test', baseUrl: api.baseUrl, store: memoryStore(), payloadPath: file });
  try {
    assert.equal(await runpod.create({ manual: true }), 'p9');
    assert.deepEqual(posted, {
      name: 'h3-test',
      image: 'python:3.12-slim',
      gpu: { id: 'NVIDIA GeForce RTX 4090', count: 1 },
      cloud: 'SECURE',
      disk: 30,
      ports: ['8188/http'],
      env: { PORT: '8188' },
      mounts: { network: [{ volumeId: 'vol1', path: '/runpod-volume' }] },
      cmd: ['bash', '-lc', 'echo hi']
    });
  } finally {
    await api.close();
  }
});

test('legacy v1 CPU payloads map the flavor and vCPU count under cpu', async () => {
  let posted = null;
  const api = await stubApi({
    'POST /pods': (body) => {
      posted = JSON.parse(body);
      return [200, { id: 'cpu1' }];
    }
  });
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-runpod-'));
  const file = path.join(dir, 'cpu.json');
  await fsp.writeFile(file, JSON.stringify({
    name: 'download',
    imageName: 'python:3.12-slim',
    computeType: 'CPU',
    cpuFlavorIds: ['cpu3c'],
    cpuFlavorPriority: 'availability',
    vcpuCount: 2,
    networkVolumeId: 'vol1',
    volumeMountPath: '/runpod-volume',
    containerDiskInGb: 10
  }));
  const runpod = new RunPod({ apiKey: 'test', baseUrl: api.baseUrl, store: memoryStore(), payloadPath: file });
  try {
    await runpod.create({ manual: true });
    assert.deepEqual(posted, {
      name: 'download',
      image: 'python:3.12-slim',
      cpu: { id: 'cpu3c', vcpuCount: 2 },
      disk: 10,
      mounts: { network: [{ volumeId: 'vol1', path: '/runpod-volume' }] }
    });
  } finally {
    await api.close();
  }
});

test('a DNS/network failure names the control host instead of "fetch failed"', async () => {
  // Bind and immediately close a port so nothing listens there.
  const server = http.createServer(() => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));

  const runpod = new RunPod({
    apiKey: 'test',
    baseUrl: `http://127.0.0.1:${port}`,
    store: memoryStore(),
    payloadPath: await payloadFile(),
    staleTtlMs: 0
  });
  await assert.rejects(
    runpod.getPod('p1'),
    (err) => {
      assert.equal(err.network, true);
      assert.match(err.message, /RunPod 控制接口连不上/);
      assert.match(err.message, new RegExp(`127\\.0\\.0\\.1:${port}`));
      assert.doesNotMatch(err.message, /^RunPod GET/);
      return true;
    }
  );
});

test('a deleted pod is recreated', async () => {
  const api = await stubApi({
    'GET /pods/gone': () => [404, null],
    'POST /pods': () => [200, { id: 'p3' }]
  });
  const runpod = new RunPod({ apiKey: 'test', baseUrl: api.baseUrl, store: memoryStore(), payloadPath: await payloadFile() });
  try {
    assert.equal(await runpod.ensureRunning('gone'), 'p3');
  } finally {
    await api.close();
  }
});

test('the hourly rebuild cap applies to background recovery but not a manual start', async () => {
  const api = await stubApi({ 'POST /pods': () => [200, { id: 'p4' }] });
  const now = Date.now();
  const store = memoryStore({ 'creates.json': { stamps: [now, now] } });
  const runpod = new RunPod({ apiKey: 'test', baseUrl: api.baseUrl, store, payloadPath: await payloadFile() });
  try {
    await assert.rejects(runpod.create(), /一小时内已重建过 2 次/);
    assert.equal(await runpod.create({ manual: true }), 'p4');
  } finally {
    await api.close();
  }
});

test('terminate accepts 204 and 404', async () => {
  const api = await stubApi({
    'DELETE /pods/p1': () => [204, null],
    'DELETE /pods/none': () => [404, null]
  });
  const runpod = new RunPod({ apiKey: 'test', baseUrl: api.baseUrl, store: memoryStore(), payloadPath: await payloadFile() });
  try {
    assert.equal(await runpod.terminate('p1'), 204);
    assert.equal(await runpod.terminate('none'), 404);
  } finally {
    await api.close();
  }
});

test('pod status reads are cached and concurrent reads share one request', async () => {
  const api = await stubApi({
    'GET /pods/p1': () => [200, { id: 'p1', desiredStatus: 'RUNNING' }]
  });
  const runpod = new RunPod({
    apiKey: 'test',
    baseUrl: api.baseUrl,
    store: memoryStore(),
    payloadPath: await payloadFile(),
    cacheTtlMs: 60_000
  });
  try {
    const [first, second] = await Promise.all([runpod.getPod('p1'), runpod.getPod('p1')]);
    assert.equal(first.desiredStatus, 'RUNNING');
    assert.equal(second.desiredStatus, 'RUNNING');
    await runpod.getPod('p1');
    assert.equal(api.calls.filter((call) => call === 'GET /pods/p1').length, 1);
  } finally {
    await api.close();
  }
});

test('a 429 pod read falls back to the last known running status', async () => {
  let limited = false;
  const api = await stubApi({
    'GET /pods/p1': () => limited
      ? [429, { error: 'rate limit exceeded for the minute window' }]
      : [200, { id: 'p1', desiredStatus: 'RUNNING' }]
  });
  const runpod = new RunPod({
    apiKey: 'test',
    baseUrl: api.baseUrl,
    store: memoryStore(),
    payloadPath: await payloadFile(),
    cacheTtlMs: 0
  });
  try {
    assert.equal((await runpod.getPod('p1')).desiredStatus, 'RUNNING');
    limited = true;
    const cached = await runpod.getPod('p1', { fresh: true });
    assert.equal(cached.desiredStatus, 'RUNNING');
    assert.equal(api.calls.filter((call) => call === 'GET /pods/p1').length, 2);
  } finally {
    await api.close();
  }
});

test('a status read can ask for a longer cache to spare the hourly quota', async () => {
  const api = await stubApi({
    'GET /pods/p1': () => [200, { id: 'p1', desiredStatus: 'RUNNING' }]
  });
  const runpod = new RunPod({
    apiKey: 'test',
    baseUrl: api.baseUrl,
    store: memoryStore(),
    payloadPath: await payloadFile(),
    cacheTtlMs: 0
  });
  try {
    await runpod.getPod('p1', { ttlMs: 60_000 });
    await runpod.getPod('p1', { ttlMs: 60_000 });
    assert.equal(api.calls.filter((call) => call === 'GET /pods/p1').length, 1);
    // The default TTL still applies to callers that need a fresh answer.
    await runpod.getPod('p1');
    assert.equal(api.calls.filter((call) => call === 'GET /pods/p1').length, 2);
  } finally {
    await api.close();
  }
});

test('a 429 does not let a fresh read trust a stale stopped pod', async () => {
  let limited = false;
  const api = await stubApi({
    'GET /pods/p1': () => limited
      ? [429, { error: 'rate limit exceeded for the minute window' }]
      : [200, { id: 'p1', desiredStatus: 'EXITED' }]
  });
  const runpod = new RunPod({
    apiKey: 'test',
    baseUrl: api.baseUrl,
    store: memoryStore(),
    payloadPath: await payloadFile(),
    cacheTtlMs: 0
  });
  try {
    assert.equal((await runpod.getPod('p1')).desiredStatus, 'EXITED');
    limited = true;
    await assert.rejects(runpod.getPod('p1', { fresh: true }), /限流|429/);
  } finally {
    await api.close();
  }
});

test('a rate-limited control API still reuses the pod when ComfyUI answers', async () => {
  const api = await stubApi({
    'GET /pods/p1': () => [429, { error: 'rate limit exceeded for the minute window' }]
  });
  const runpod = new RunPod({
    apiKey: 'test',
    baseUrl: api.baseUrl,
    store: memoryStore(),
    payloadPath: await payloadFile()
  });
  try {
    let probes = 0;
    const id = await runpod.ensureRunning('p1', {
      probe: async (podId) => {
        probes += 1;
        return podId === 'p1';
      }
    });
    assert.equal(id, 'p1');
    assert.equal(probes, 1);

    // Drop the RUNNING hint so the second call has to consult the limited API.
    runpod.forgetPod('p1');
    await assert.rejects(
      runpod.ensureRunning('p1', { probe: async () => false }),
      /限流|429/
    );
  } finally {
    await api.close();
  }
});

test('a rate-limited start still reuses the pod when ComfyUI answers', async () => {
  const api = await stubApi({
    'POST /pods/p1/action': () => [429, { error: 'rate limit exceeded for the minute window' }]
  });
  const runpod = new RunPod({
    apiKey: 'test',
    baseUrl: api.baseUrl,
    store: memoryStore(),
    payloadPath: await payloadFile(),
    cacheTtlMs: 60_000
  });
  runpod.podCache.set('p1', { at: Date.now(), value: { id: 'p1', desiredStatus: 'EXITED' } });
  try {
    assert.equal(await runpod.ensureRunning('p1', { probe: async () => true }), 'p1');
    assert.equal(runpod.podCache.get('p1').value.desiredStatus, 'RUNNING');
  } finally {
    await api.close();
  }
});
