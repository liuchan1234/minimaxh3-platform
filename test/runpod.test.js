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
    'GET /pods/p1': () => [200, { id: 'p1', desiredStatus: 'EXITED' }],
    'POST /pods/p1/start': () => [500, { error: 'start pod: There are not enough free GPUs on the host machine to start this pod.' }],
    'DELETE /pods/p1': () => [204, null],
    'POST /pods': () => [200, { id: 'p2' }]
  });
  const store = memoryStore();
  const runpod = new RunPod({ apiKey: 'test', baseUrl: api.baseUrl, store, payloadPath: await payloadFile() });
  try {
    const id = await runpod.ensureRunning('p1', { manual: true });
    assert.equal(id, 'p2');
    assert.deepEqual(api.calls, ['GET /pods/p1', 'POST /pods/p1/start', 'DELETE /pods/p1', 'POST /pods']);
    assert.equal(store.data['pod.json'].podId, 'p2');
  } finally {
    await api.close();
  }
});

test('a stopped pod that can start is reused, not replaced', async () => {
  const api = await stubApi({
    'GET /pods/p1': () => [200, { id: 'p1', desiredStatus: 'EXITED' }],
    'POST /pods/p1/start': () => [200, { id: 'p1', desiredStatus: 'RUNNING' }]
  });
  const runpod = new RunPod({ apiKey: 'test', baseUrl: api.baseUrl, store: memoryStore(), payloadPath: await payloadFile() });
  try {
    assert.equal(await runpod.ensureRunning('p1'), 'p1');
    assert.deepEqual(api.calls, ['GET /pods/p1', 'POST /pods/p1/start']);
  } finally {
    await api.close();
  }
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
