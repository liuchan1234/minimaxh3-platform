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
const MP3 = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(64, 1)]);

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

async function addAudio(library, id, name = 'a.mp3', bytes = MP3) {
  const temp = path.join(library.store.path('characters', '.tmp'), name);
  await fsp.writeFile(temp, bytes);
  return library.addAudioFromPath(id, temp, name);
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

test('老记录启动后补出 audios 空数组', async () => {
  const { store, cleanup } = await setup();
  await store.writeJson('characters.json', {
    characters: [{ id: 'old', name: '旧角色', images: [], createdAt: 1, updatedAt: 1 }]
  });
  const library = new CharacterLibrary({ store });
  await library.init();
  assert.deepEqual(library.get('old').audios, []);
  assert.equal(library.get('old').kind, 'character');
  await cleanup();
});

test('上传参考音频并生成预览 URL', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({ name: '苏晚' });
  const audio = await addAudio(library, character.id);
  const view = library.publicView(library.get(character.id));
  assert.equal(view.audios.length, 1);
  assert.equal(view.audios[0].id, audio.id);
  assert.match(view.audios[0].url, new RegExp(`/api/characters/${character.id}/audios/`));
  assert.equal((await fsp.stat(library.audioPath(character.id, audio.storedName))).size, MP3.length);
  await cleanup();
});

test('拒绝非音频扩展名、伪造内容和超大音频', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({ name: '苏晚' });
  await assert.rejects(
    () => addAudio(library, character.id, 'a.txt', MP3),
    (err) => err.status === 400
  );
  await assert.rejects(
    () => addAudio(library, character.id, 'a.mp3', PNG),
    (err) => err.status === 400
  );
  const { library: small, cleanup: cleanupSmall } = await setup({ maxAudioBytes: 8 });
  const second = await small.create({ name: '苏晚' });
  await assert.rejects(
    () => addAudio(small, second.id),
    (err) => err.status === 413
  );
  await cleanupSmall();
  await cleanup();
});

test('场景和道具不能设置参考音频', async () => {
  const { library, cleanup } = await setup();
  const scene = await library.create({ name: '医院走廊', kind: 'scene' });
  await assert.rejects(
    () => addAudio(library, scene.id),
    (err) => err.status === 400
  );
  await cleanup();
});

test('重新上传替换旧音频并删除旧文件', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({ name: '苏晚' });
  const first = await addAudio(library, character.id);
  const firstPath = library.audioPath(character.id, first.storedName);
  const second = await addAudio(library, character.id, 'b.mp3');
  const audios = library.get(character.id).audios;
  assert.equal(audios.length, 1);
  assert.equal(audios[0].id, second.id);
  await assert.rejects(() => fsp.stat(firstPath), (err) => err.code === 'ENOENT');
  await cleanup();
});

test('removeAudio 删除记录和文件，audioPath 拒绝穿越与未登记', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({ name: '苏晚' });
  const audio = await addAudio(library, character.id);
  const file = library.audioPath(character.id, audio.storedName);
  assert.throws(() => library.audioPath(character.id, '../characters.json'), (err) => err.status === 404);
  assert.throws(() => library.audioPath('missing', audio.storedName), (err) => err.status === 404);
  await library.removeAudio(character.id, audio.id);
  assert.equal(library.get(character.id).audios.length, 0);
  await assert.rejects(() => fsp.stat(file), (err) => err.code === 'ENOENT');
  await assert.rejects(
    () => library.removeAudio(character.id, audio.id),
    (err) => err.status === 404
  );
  await cleanup();
});

test('改成场景后清空参考音频', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({ name: '苏晚' });
  const audio = await addAudio(library, character.id);
  const file = library.audioPath(character.id, audio.storedName);
  await library.update(character.id, { kind: 'scene' });
  assert.equal(library.get(character.id).audios.length, 0);
  await assert.rejects(() => fsp.stat(file), (err) => err.code === 'ENOENT');
  await cleanup();
});

test('snapshot 带上参考音频', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({ name: '苏晚' });
  await addAudio(library, character.id);
  const [snapshot] = library.snapshot([character.id]);
  assert.equal(snapshot.audios.length, 1);
  assert.ok(snapshot.audios[0].storedName);
  assert.equal(snapshot.audios[0].size, undefined);
  await cleanup();
});
