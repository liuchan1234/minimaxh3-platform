import assert from 'node:assert/strict';
import test from 'node:test';
import { Assets } from '../src/lib/assets.js';

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(24)
]);
const MP4 = Buffer.concat([Buffer.from('\x00\x00\x00\x18ftypisom', 'latin1'), Buffer.alloc(24)]);

class FakeR2 {
  constructor() {
    this.objects = new Map();
  }

  async put(key, body) {
    this.objects.set(key, Buffer.from(body));
  }

  async get(key) {
    const body = this.objects.get(key);
    if (!body) throw new Error(`missing ${key}`);
    return body;
  }

  async copy(from, to) {
    const body = this.objects.get(from);
    if (!body) throw new Error(`missing ${from}`);
    this.objects.set(to, Buffer.from(body));
  }

  async delete(key) {
    this.objects.delete(key);
  }

  async head(key) {
    const body = this.objects.get(key);
    return body ? { size: body.length, contentType: '' } : null;
  }

  async head16(key) {
    return this.objects.get(key)?.subarray(0, 16) ?? null;
  }

  async presignGet(key) {
    return `https://example.test/${key}`;
  }

  async presignPut(key) {
    return `https://example.test/${key}?sig=1`;
  }
}

function memoryStore() {
  let data = { assets: [], folders: [] };
  return {
    readJson: async () => data,
    writeJson: async (_name, value) => {
      data = value;
    },
    get data() {
      return data;
    }
  };
}

async function setup() {
  const store = memoryStore();
  const r2 = new FakeR2();
  const assets = new Assets({ store, r2 });
  await assets.init();
  return { assets, r2, store };
}

const pathOf = (assets, id) => assets.get(id).key;

test('uploads land under the folder prefix and register ancestors', async () => {
  const { assets, r2 } = await setup();
  const asset = await assets.upload({ kind: 'image', name: '测试.png', folder: '人物/主角', buffer: PNG });

  assert.equal(asset.folder, '人物/主角');
  assert.match(pathOf(assets, asset.id), /^assets\/image\/人物\/主角\/[0-9a-f-]{36}\.png$/);
  assert.ok(r2.objects.has(pathOf(assets, asset.id)));

  const folders = assets.listFolders();
  assert.ok(folders.some((entry) => entry.path === '人物'));
  assert.ok(folders.some((entry) => entry.path === '人物/主角'));
  assert.equal(folders.find((entry) => entry.path === '人物').counts.image, 1);
  assert.equal(folders.find((entry) => entry.path === '人物/主角').counts.image, 1);
});

test('presign + commit honours the folder in the key', async () => {
  const { assets, r2 } = await setup();
  const presign = await assets.presign({ name: 'a.png', kind: 'image', size: PNG.length, folder: '场景' });
  assert.match(presign.key, /^assets\/image\/场景\/[0-9a-f-]{36}\.png$/);
  assert.equal(presign.folder, '场景');

  await r2.put(presign.key, PNG); // the browser's direct PUT

  const committed = await assets.commit({
    assetId: presign.assetId,
    kind: 'image',
    ext: '.png',
    name: 'a.png',
    folder: '场景'
  });
  assert.equal(committed.folder, '场景');
  assert.equal(pathOf(assets, presign.assetId), presign.key);
});

test('createFolder writes folder markers; deleteFolder only removes empty ones', async () => {
  const { assets, r2 } = await setup();
  await assets.createFolder('人物/主角');

  for (const base of ['assets/image', 'assets/audio', 'assets/video', 'results']) {
    assert.ok(r2.objects.has(`${base}/人物/主角/`), `${base} marker missing`);
  }

  await assets.createFolder('空文件夹');
  await assets.deleteFolder('空文件夹');
  assert.ok(!r2.objects.has('assets/image/空文件夹/'));

  // A parent with a registered child cannot be deleted even if it is empty.
  await assert.rejects(assets.deleteFolder('人物'), /子文件夹/);

  await assets.createFolder('素材');
  await assets.upload({ kind: 'image', name: 'a.png', folder: '素材', buffer: PNG });
  await assert.rejects(assets.deleteFolder('素材'), /还有素材/);
});

test('moving an asset copies then deletes the old object', async () => {
  const { assets, r2 } = await setup();
  const asset = await assets.upload({ kind: 'image', name: 'a.png', folder: '人物', buffer: PNG });
  const oldKey = pathOf(assets, asset.id);

  const moved = await assets.move(asset.id, '场景/白天');
  const newKey = pathOf(assets, asset.id);

  assert.equal(moved.asset.folder, '场景/白天');
  assert.match(newKey, /^assets\/image\/场景\/白天\//);
  assert.ok(!r2.objects.has(oldKey));
  assert.ok(r2.objects.has(newKey));
  assert.deepEqual(moved.relocated, [{ assetId: asset.id, key: newKey }]);
  assert.ok(assets.listFolders().some((entry) => entry.path === '场景'));
});

test('renaming a folder moves nested assets and folder entries', async () => {
  const { assets, r2 } = await setup();
  const a = await assets.upload({ kind: 'image', name: 'a.png', folder: '人物/主角', buffer: PNG });
  const b = await assets.upload({ kind: 'audio', name: 'b.mp3', folder: '人物/配角', buffer: Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.alloc(24)]) });
  const oldKeys = [pathOf(assets, a.id), pathOf(assets, b.id)];

  const result = await assets.renameFolder('人物', '角色');
  assert.equal(result.path, '角色');
  assert.match(pathOf(assets, a.id), /^assets\/image\/角色\/主角\//);
  assert.match(pathOf(assets, b.id), /^assets\/audio\/角色\/配角\//);

  assert.ok(!r2.objects.has(oldKeys[0]));
  assert.ok(!r2.objects.has(oldKeys[1]));
  assert.ok(r2.objects.has(pathOf(assets, a.id)));
  assert.ok(r2.objects.has(pathOf(assets, b.id)));

  const folderPaths = assets.listFolders().map((entry) => entry.path);
  assert.ok(folderPaths.includes('角色'));
  assert.ok(folderPaths.includes('角色/主角'));
  assert.ok(!folderPaths.includes('人物'));
  assert.ok(r2.objects.has('assets/image/角色/主角/'));
});

test('result clips can be categorised and report their new key', async () => {
  const { assets, r2 } = await setup();
  const saved = await assets.saveResult({ jobId: 'job-1', buffer: MP4, filename: 'out.mp4' });
  assert.equal(assets.get(saved.id).key, 'results/job-1.mp4');

  const moved = await assets.move(saved.id, '成片/广告');
  assert.equal(assets.get(saved.id).key, 'results/成片/广告/job-1.mp4');
  assert.deepEqual(moved.relocated, [{ assetId: saved.id, key: 'results/成片/广告/job-1.mp4' }]);
  assert.ok(!r2.objects.has('results/job-1.mp4'));
  assert.ok(r2.objects.has('results/成片/广告/job-1.mp4'));
});
