import assert from 'node:assert/strict';
import test from 'node:test';
import { collectCharacterNames, ensureStoryboardCharacters } from '../src/lib/drama-cast.js';

const UUID = '6f1c5c1e-7a0e-4f3a-9f2b-2a2b3c4d5e6f';

function fakeLibrary({ existing = [], max = 6, fail = [] } = {}) {
  const list = [...existing];
  const failing = new Set(fail);
  let seq = 0;
  return {
    characters: list,
    maxCharacters: max,
    findByName(name, kind) {
      return list.find((asset) => (
        asset.kind === kind && String(asset.name).toLowerCase() === String(name).toLowerCase()
      )) ?? null;
    },
    get(id) {
      return list.find((asset) => asset.id === id) ?? null;
    },
    list() {
      return list;
    },
    async create(input) {
      seq += 1;
      if (failing.has(input.name)) throw new Error('磁盘满了');
      const asset = { id: `new-${seq}`, ...input };
      list.push(asset);
      return asset;
    },
    snapshot(ids) {
      return ids.map((id) => list.find((asset) => asset.id === id)).filter(Boolean);
    }
  };
}

test('collectCharacterNames 覆盖角色、资产、镜头和两种台词字段', () => {
  const names = collectCharacterNames({
    characters: ['苏晚', { name: '陆沉' }, '苏晚'],
    assets: [
      { name: '急诊走廊', kind: 'scene' },
      { name: '旧角色', kind: 'character', libraryId: UUID },
      { name: '已绑定', kind: 'character', libraryId: 'abc' }
    ],
    shots: [
      { characters: ['苏晚', '路人'], speaker: '护士' },
      { dialogue_lines: [{ speaker: '陆沉' }], dialogueLines: [{ speakerName: '保安' }] }
    ]
  });
  // Scenes are not people; only character-kind assets contribute a name.
  assert.deepEqual(names, ['苏晚', '陆沉', '路人', '护士', '保安']);
});

test('UUID 不会被当成角色名', () => {
  assert.deepEqual(collectCharacterNames({ characters: [UUID], shots: [{ characters: [UUID] }] }), []);
});

test('同名角色复用库里的记录，不重复创建', async () => {
  const library = fakeLibrary({
    existing: [{ id: 'c1', name: '苏晚', kind: 'character' }]
  });
  const result = await ensureStoryboardCharacters({
    raw: { characters: [{ name: '苏晚' }], shots: [{ characters: ['苏晚'] }] },
    characters: library
  });
  assert.deepEqual(result.castIds, ['c1']);
  assert.equal(library.characters.length, 1);
  assert.equal(result.warnings.length, 0);
  assert.deepEqual(result.snapshot.map((asset) => asset.name), ['苏晚']);
});

test('自动创建缺失角色，沿用分镜给的外形与声音', async () => {
  const library = fakeLibrary();
  const result = await ensureStoryboardCharacters({
    raw: {
      characters: [{ name: '苏晚', visual: '白大褂、低发髻', voice: '低沉' }],
      shots: [{ dialogue_lines: [{ speaker: '陆沉', text: '别走' }] }]
    },
    characters: library
  });
  assert.deepEqual(result.castIds, ['new-1', 'new-2']);
  assert.deepEqual(library.characters.map((asset) => asset.name), ['苏晚', '陆沉']);
  assert.equal(library.characters[0].description, '白大褂、低发髻');
  assert.equal(library.characters[0].voice, '低沉');
  assert.equal(library.characters[0].sheetLayout, '2x3');
  assert.equal(library.characters[1].sheetLayout, '2x3');
});

test('达到资产上限时只告警，不创建', async () => {
  const library = fakeLibrary({
    existing: [
      { id: 'c1', name: '甲', kind: 'character' },
      { id: 'c2', name: '乙', kind: 'character' }
    ],
    max: 2
  });
  const result = await ensureStoryboardCharacters({
    raw: { characters: ['甲', '丙'] },
    characters: library
  });
  assert.deepEqual(result.castIds, ['c1']);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /已达 2 个上限/);
});

test('单个角色创建失败只记告警，其余继续', async () => {
  const library = fakeLibrary({ fail: ['丙'] });
  const result = await ensureStoryboardCharacters({
    raw: { characters: ['甲', '丙', '乙'] },
    characters: library
  });
  assert.deepEqual(result.castIds, ['new-1', 'new-3']);
  assert.equal(result.warnings.some((warning) => warning.includes('丙')), true);
  assert.deepEqual(library.characters.map((asset) => asset.name), ['甲', '乙']);
});

test('创建对话框里选的角色的 id 保留在演员表里', async () => {
  const library = fakeLibrary({
    existing: [{ id: 'c9', name: '导演客串', kind: 'character' }]
  });
  const result = await ensureStoryboardCharacters({
    raw: { characters: ['苏晚'] },
    characters: library,
    selectedIds: ['c9', 'not-found']
  });
  assert.deepEqual(result.castIds, ['new-1', 'c9']);
});
