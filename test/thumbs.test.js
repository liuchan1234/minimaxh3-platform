import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Thumbs } from '../src/lib/thumbs.js';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);

function fakeSpawn({ output = JPEG, fail = false, calls = [] } = {}) {
  return (bin, args) => {
    calls.push({ bin, args });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      if (fail) {
        child.stderr.emit('data', Buffer.from('boom'));
        child.emit('close', 1);
      } else {
        child.stdout.emit('data', output);
        child.emit('close', 0);
      }
    });
    return child;
  };
}

async function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'h3-thumbs-'));
}

test('image thumbnails are generated once and then served from cache', async () => {
  const dir = await tempDir();
  const calls = [];
  const thumbs = new Thumbs({ dir, ffmpegBin: 'ffmpeg', spawnImpl: fakeSpawn({ calls }) });
  const item = { id: 'img-1', kind: 'image' };

  const first = await thumbs.get(item, () => 'https://r2/example.png');
  assert.ok(first);
  assert.equal(calls.length, 1);
  assert.deepEqual(await fs.readFile(first), JPEG);

  const second = await thumbs.get(item, () => 'https://r2/example.png');
  assert.equal(second, first);
  assert.equal(calls.length, 1);

  await fs.rm(dir, { recursive: true, force: true });
});

test('video thumbnails seek into the clip and fall back to frame zero', async () => {
  const dir = await tempDir();
  const calls = [];
  let attempt = 0;
  const spawnImpl = (bin, args) => {
    calls.push(args);
    attempt += 1;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      if (attempt === 1) child.emit('close', 1);
      else {
        child.stdout.emit('data', JPEG);
        child.emit('close', 0);
      }
    });
    return child;
  };
  const thumbs = new Thumbs({ dir, ffmpegBin: 'ffmpeg', spawnImpl });
  const out = await thumbs.get({ id: 'vid-1', kind: 'video' }, () => 'https://r2/clip.mp4');
  assert.ok(out);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].includes('-ss'));
  assert.ok(!calls[1].includes('-ss'));

  await fs.rm(dir, { recursive: true, force: true });
});

test('non-visual assets and ffmpeg failures return null without throwing', async () => {
  const dir = await tempDir();
  const thumbs = new Thumbs({ dir, spawnImpl: fakeSpawn({ fail: true }) });
  assert.equal(await thumbs.get({ id: 'a-1', kind: 'audio' }, () => 'x'), null);
  assert.equal(await thumbs.get({ id: 'img-2', kind: 'image' }, () => 'x'), null);
  // A failed job must not stick in the pending map.
  const calls = [];
  const ok = new Thumbs({ dir, spawnImpl: fakeSpawn({ calls }) });
  assert.ok(await ok.get({ id: 'img-2', kind: 'image' }, () => 'x'));
  assert.equal(calls.length, 1);
  await fs.rm(dir, { recursive: true, force: true });
});
