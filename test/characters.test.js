import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CharacterLibrary } from '../src/lib/characters.js';
import { Store } from '../src/lib/store.js';

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(32, 1)
]);

async function setup(options = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-char-'));
  const store = new Store(dir);
  await store.init();
  const library = new CharacterLibrary({ store, imagesPerCharacter: 3, ...options });
  await library.init();
  return { dir, store, library, cleanup: () => fsp.rm(dir, { recursive: true, force: true }) };
}

async function addImage(library, id, name = 'a.png', bytes = PNG) {
  const temp = path.join(library.store.path('characters', '.tmp'), name);
  await fsp.writeFile(temp, bytes);
  return library.addImageFromPath(id, temp, name);
}

test('创建角色并拒绝重名', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({ name: '苏晚', description: '医生', voice: '低沉' });
  assert.equal(character.name, '苏晚');
  assert.deepEqual(library.list().map((item) => item.name), ['苏晚']);
  await assert.rejects(
    () => library.create({ name: '苏晚 ' }),
    (err) => err.status === 409
  );
  await cleanup();
});

test('上传图片并生成预览 URL', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({ name: '苏晚' });
  const image = await addImage(library, character.id);
  const view = library.publicView(library.get(character.id));
  assert.equal(view.images.length, 1);
  assert.equal(view.images[0].id, image.id);
  assert.match(view.images[0].url, new RegExp(`/api/characters/${character.id}/images/`));
  assert.equal((await fsp.stat(library.filePath(character.id, image.storedName))).size, PNG.length);
  await cleanup();
});

test('拒绝非图片扩展名和伪造内容', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({ name: '苏晚' });
  await assert.rejects(
    () => addImage(library, character.id, 'a.txt', PNG),
    (err) => err.status === 400
  );
  await assert.rejects(
    () => addImage(library, character.id, 'a.png', Buffer.from('not an image at all')),
    (err) => err.status === 400
  );
  await cleanup();
});

test('每个角色最多 3 张图', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({ name: '苏晚' });
  for (let i = 0; i < 3; i++) await addImage(library, character.id, `${i}.png`);
  await assert.rejects(
    () => addImage(library, character.id, 'extra.png'),
    (err) => err.status === 409
  );
  await cleanup();
});

test('snapshot 只保留下载需要的字段', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({ name: '苏晚', description: '医生' });
  await addImage(library, character.id);
  const [snapshot] = library.snapshot([character.id]);
  assert.equal(snapshot.name, '苏晚');
  assert.equal(snapshot.images.length, 1);
  assert.equal(snapshot.images[0].size, undefined);
  assert.ok(snapshot.images[0].storedName);
  await cleanup();
});

test('被引用的角色不能删除', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({ name: '苏晚' });
  await assert.rejects(
    () => library.remove(character.id, { isReferenced: () => true }),
    (err) => err.status === 409
  );
  await library.remove(character.id, { isReferenced: () => false });
  assert.equal(library.get(character.id), null);
  await cleanup();
});

test('从 uploads 目录接收图片', async () => {
  const { library, store, cleanup } = await setup();
  const character = await library.create({ name: '苏晚' });
  const uploadId = '11111111-2222-3333-4444-555555555555';
  await fsp.writeFile(store.path('uploads', `${uploadId}.png`), PNG);
  const image = await library.addImageFromUpload(character.id, uploadId);
  assert.equal(image.ext, '.png');
  assert.equal(library.get(character.id).images.length, 1);
  await cleanup();
});

test('filePath 拒绝目录穿越和未登记的图片', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({ name: '苏晚' });
  await addImage(library, character.id);
  assert.throws(() => library.filePath(character.id, '../characters.json'), (err) => err.status === 404);
  assert.throws(() => library.filePath('missing', 'a.png'), (err) => err.status === 404);
  await cleanup();
});
