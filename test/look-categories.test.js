import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BUILTIN_LOOK_CATEGORIES, LookCategories } from '../src/lib/look-categories.js';
import { Store } from '../src/lib/store.js';

async function setup() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-lookcat-'));
  const store = new Store(dir);
  await store.init();
  const categories = new LookCategories({ store });
  await categories.init();
  return { dir, store, categories, cleanup: () => fsp.rm(dir, { recursive: true, force: true }) };
}

test('内置分类齐全且可按 id / 标签查找', async () => {
  const { categories, cleanup } = await setup();
  const labels = categories.list().map((item) => item.label);
  assert.equal(labels.includes('仙子'), true);
  assert.equal(labels.includes('古风'), true);
  assert.equal(categories.get('xianxia').label, '仙子');
  assert.equal(categories.get(' 古风 ').id, 'gufeng');
  assert.equal(categories.get('不存在'), null);
  assert.equal(categories.list().length, BUILTIN_LOOK_CATEGORIES.length);
  await cleanup();
});

test('新增自定义分类并持久化，重复名称 409', async () => {
  const { categories, store, cleanup } = await setup();
  const added = await categories.add({ label: ' 蒸汽朋克 ', hint: '齿轮与黄铜' });
  assert.match(added.id, /^cat-/);
  assert.equal(added.label, '蒸汽朋克');
  assert.equal(categories.get('蒸汽朋克').id, added.id);
  await assert.rejects(() => categories.add({ label: '蒸汽朋克' }), (err) => err.status === 409);
  await assert.rejects(() => categories.add({ label: '仙子' }), (err) => err.status === 409);
  await assert.rejects(() => categories.add({ label: '  ' }), (err) => err.status === 400);

  const again = new LookCategories({ store });
  await again.init();
  assert.equal(again.get('蒸汽朋克').hint, '齿轮与黄铜');
  await cleanup();
});

test('只允许删除自定义分类', async () => {
  const { categories, cleanup } = await setup();
  const added = await categories.add({ label: '蒸汽朋克' });
  await categories.remove(added.id);
  assert.equal(categories.get('蒸汽朋克'), null);
  await assert.rejects(() => categories.remove('xianxia'), (err) => err.status === 400);
  await assert.rejects(() => categories.remove('cat-missing'), (err) => err.status === 404);
  await cleanup();
});

test('损坏的记录被忽略，内置标签不会被自定义覆盖', async () => {
  const { categories, store, cleanup } = await setup();
  await store.writeJson('look-categories.json', {
    version: 1,
    custom: [
      { id: 'cat-1', label: '仙子' },
      { id: 'bad', label: '蒸汽朋克' },
      { id: 'cat-2', label: '' },
      { id: 'cat-3', label: '蒸汽朋克', hint: 'x' }
    ]
  });
  await categories.init();
  assert.deepEqual(categories.list().filter((item) => item.custom).map((item) => item.label), ['蒸汽朋克']);
  await cleanup();
});
