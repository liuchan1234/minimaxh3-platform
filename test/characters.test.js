import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CharacterLibrary, folderNameFor, safeFolderName } from '../src/lib/characters.js';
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

async function addImage(library, id, name = 'a.png', bytes = PNG, options = {}) {
  const temp = path.join(library.store.path('characters', '.tmp'), name);
  await fsp.writeFile(temp, bytes);
  return library.addImageFromPath(id, temp, name, options);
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

test('角色可以带多个造型，默认造型排第一', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({
    name: '苏念薇',
    description: '现代白领',
    variants: [
      { label: '古装官服', description: '仙界青灰官服', imagePrompt: '同一张脸' },
      { label: '现代职场', description: '白衬衫黑西裤' }
    ]
  });
  const view = library.publicView(character);
  assert.deepEqual(view.variants.map((variant) => variant.label), ['', '古装官服', '现代职场']);
  assert.equal(view.variants[0].description, '现代白领');
  assert.ok(view.variants[1].id.startsWith('var-'));
  const snapshot = library.snapshot([character.id])[0];
  assert.equal(snapshot.variants[1].label, '古装官服');
  await cleanup();
});

test('图片按造型分别计数并记录 variantId', async () => {
  const { library, cleanup } = await setup({ imagesPerCharacter: 1 });
  const character = await library.create({ name: '苏念薇', variants: [{ label: '古装官服' }] });
  const ancient = library.get(character.id).variants.find((variant) => variant.label === '古装官服');
  const first = await addImage(library, character.id);
  assert.equal(first.variantId, 'default');
  const second = await addImage(library, character.id, 'b.png', PNG, { variantId: ancient.id });
  assert.equal(second.variantId, ancient.id);
  // Each look has its own cap: the default look being full does not block this one.
  await assert.rejects(
    () => addImage(library, character.id, 'c.png', PNG, { variantId: ancient.id }),
    (err) => err.status === 409 && /每个造型/.test(err.message)
  );
  await cleanup();
});

test('上传到不存在的造型会被拒绝', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({ name: '苏念薇' });
  await assert.rejects(
    () => addImage(library, character.id, 'a.png', PNG, { variantId: 'var-nope' }),
    (err) => err.status === 400
  );
  await cleanup();
});

test('重复造型标签返回 409', async () => {
  const { library, cleanup } = await setup();
  await assert.rejects(
    () => library.create({ name: '苏念薇', variants: [{ label: '古装' }, { label: ' 古装 ' }] }),
    (err) => err.status === 409
  );
  const character = await library.create({ name: '陆沉渊' });
  await assert.rejects(
    () => library.update(character.id, { variants: [{ label: '古装' }, { label: '古装' }] }),
    (err) => err.status === 409
  );
  await cleanup();
});

test('有图片的造型不能删除，没图片的可以删', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({ name: '苏念薇', variants: [{ label: '古装' }, { label: '现代' }] });
  const ancient = library.get(character.id).variants.find((variant) => variant.label === '古装');
  await addImage(library, character.id, 'a.png', PNG, { variantId: ancient.id });
  await assert.rejects(
    () => library.update(character.id, { variants: [{ label: '' }, { label: '现代' }] }),
    (err) => err.status === 409 && /图片/.test(err.message)
  );
  await library.update(character.id, { variants: [{ label: '' }, { label: '古装', id: ancient.id }] });
  assert.deepEqual(
    library.publicView(library.get(character.id)).variants.map((variant) => variant.label),
    ['', '古装']
  );
  await cleanup();
});

test('改标签保留造型 id，顶层编辑写回默认造型', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({ name: '苏念薇', variants: [{ label: '古装' }] });
  const ancient = library.get(character.id).variants.find((variant) => variant.label === '古装');
  await library.update(character.id, { variants: [{ label: '' }, { id: ancient.id, label: '仙界官服' }] });
  assert.equal(library.get(character.id).variants[1].id, ancient.id);
  assert.equal(library.get(character.id).variants[1].label, '仙界官服');
  await library.update(character.id, { description: '现代白领', imagePrompt: '白衬衫' });
  const def = library.get(character.id).variants[0];
  assert.equal(def.description, '现代白领');
  assert.equal(def.imagePrompt, '白衬衫');
  await cleanup();
});

test('有非默认造型的角色不能直接改成场景', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({ name: '苏念薇', variants: [{ label: '古装' }] });
  await assert.rejects(
    () => library.update(character.id, { kind: 'scene' }),
    (err) => err.status === 409
  );
  // Deleting the extra look first is enough.
  await library.update(character.id, { variants: [] });
  await library.update(character.id, { kind: 'scene' });
  assert.equal(library.get(character.id).kind, 'scene');
  assert.equal(library.get(character.id).variants, undefined);
  await cleanup();
});

test('ensureVariant 幂等创建并复用造型', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({ name: '苏念薇' });
  const a = await library.ensureVariant(character.id, { label: '古装', description: '青灰官服' });
  const b = await library.ensureVariant(character.id, { label: ' 古装 ' });
  assert.equal(a.id, b.id);
  assert.equal(library.get(character.id).variants.length, 2);
  await cleanup();
});

test('folderNameFor 清洗可读目录名并保持唯一', () => {
  const used = new Set();
  const first = folderNameFor('苏念薇', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', used);
  assert.equal(first, '苏念薇-aaaaaaaa');
  assert.equal(folderNameFor('苏念薇', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', used), '苏念薇-aaaaaaaa-2');
  assert.match(folderNameFor('a/b:c*?', 'ffffffff-0000-0000-0000-000000000000'), /^a b c-/);
  assert.match(folderNameFor('CON', '12345678-0000-0000-0000-000000000000'), /^角色-CON-/);
  assert.equal(folderNameFor('   ', '12345678-0000-0000-0000-000000000000'), '角色-12345678');
});

test('safeFolderName 拒绝路径穿越和保留目录', () => {
  assert.equal(safeFolderName('../evil'), '');
  assert.equal(safeFolderName('..'), '');
  assert.equal(safeFolderName('.tmp'), '');
  assert.equal(safeFolderName('a/b'), '');
  assert.equal(safeFolderName(''), '');
  assert.equal(safeFolderName('苏念薇-12345678'), '苏念薇-12345678');
});

test('创建角色时生成可读目录，公开视图带 folder', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({ name: '苏念薇' });
  assert.match(character.folder, /^苏念薇-[a-z0-9]{8}$/);
  const view = library.publicView(library.get(character.id));
  assert.equal(view.folder, character.folder);
  assert.equal((await fsp.stat(library.dirFor(character.id))).isDirectory(), true);
  await cleanup();
});

test('旧 id 目录启动时迁移成可读目录且图片可读', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-char-folder-'));
  const store = new Store(dir);
  await store.init();
  const id = '11111111-2222-3333-4444-555555555555';
  const legacy = path.join(dir, 'characters', id);
  await fsp.mkdir(legacy, { recursive: true });
  await fsp.writeFile(path.join(legacy, 'a.png'), PNG);
  await store.writeJson('characters.json', {
    version: 2,
    characters: [{
      id,
      name: '苏念薇',
      kind: 'character',
      images: [{ id: 'img-1', storedName: 'a.png', ext: '.png', view: 'sheet' }],
      audios: [],
      createdAt: 1,
      updatedAt: 1
    }]
  });

  const library = new CharacterLibrary({ store });
  await library.init();
  const record = library.get(id);
  assert.match(record.folder, /^苏念薇-11111111$/);
  assert.equal((await fsp.stat(library.dirFor(id))).isDirectory(), true);
  assert.equal((await fsp.stat(library.filePath(id, 'a.png'))).size, PNG.length);
  await assert.rejects(fsp.access(legacy));
  assert.equal(record.updatedAt, 1);

  // A second boot must not migrate again or touch the record.
  const disk = await store.readJson('characters.json');
  const again = new CharacterLibrary({ store });
  await again.init();
  assert.deepEqual((await store.readJson('characters.json')).characters, disk.characters);
  await fsp.rm(dir, { recursive: true, force: true });
});

test('角色改名时目录跟着改，图片仍可读', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({ name: '苏念薇' });
  const image = await addImage(library, character.id);
  const before = library.dirFor(character.id);
  await library.update(character.id, { name: '林霜晚' });
  const record = library.get(character.id);
  assert.match(record.folder, /^林霜晚-[a-z0-9]{8}$/);
  assert.notEqual(library.dirFor(character.id), before);
  assert.equal((await fsp.stat(library.filePath(character.id, image.storedName))).size, PNG.length);
  await assert.rejects(fsp.access(before));
  await cleanup();
});

test('角色改成场景后目录不变，图片仍可读', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({ name: '牢房' });
  const image = await addImage(library, character.id);
  const before = library.dirFor(character.id);
  await library.update(character.id, { kind: 'scene' });
  assert.equal(library.dirFor(character.id), before);
  assert.equal((await fsp.stat(library.filePath(character.id, image.storedName))).size, PNG.length);
  await cleanup();
});

test('删除角色删除的是可读目录', async () => {
  const { library, cleanup } = await setup();
  const character = await library.create({ name: '苏念薇' });
  const dir = library.dirFor(character.id);
  await library.remove(character.id);
  await assert.rejects(fsp.access(dir));
  await cleanup();
});

test('旧 characters.json 启动时迁移到 v2 且不改时间戳', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-char-migrate-'));
  const store = new Store(dir);
  await store.init();
  const createdAt = 1_600_000_000_000;
  await store.writeJson('characters.json', {
    version: 1,
    characters: [{
      id: 'char-1',
      name: '苏念薇',
      kind: 'character',
      description: '现代白领',
      imagePrompt: '白衬衫',
      sheetLayout: '2x3',
      sheetViews: ['head_front'],
      images: [{ id: 'img-1', storedName: 'a.png', ext: '.png', view: 'sheet' }],
      audios: [],
      createdAt,
      updatedAt: createdAt
    }]
  });
  const library = new CharacterLibrary({ store });
  await library.init();
  const record = library.get('char-1');
  assert.equal(record.variants.length, 1);
  assert.equal(record.variants[0].id, 'default');
  assert.equal(record.images[0].variantId, 'default');
  assert.equal(record.updatedAt, createdAt);
  const disk = await store.readJson('characters.json');
  assert.equal(disk.version, 2);

  // A second boot sees an already-migrated file and leaves it alone.
  const again = new CharacterLibrary({ store });
  await again.init();
  assert.deepEqual((await store.readJson('characters.json')).characters, disk.characters);
  await fsp.rm(dir, { recursive: true, force: true });
});
