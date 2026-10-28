import assert from 'node:assert/strict';
import test from 'node:test';
import {
  characterUploadName,
  composeShotPrompt,
  resolveShotReferences
} from '../src/lib/drama-refs.js';

const character = (id, name, count = 2) => ({
  id,
  name,
  description: `${name}的外形`,
  voice: `${name}的声音`,
  images: Array.from({ length: count }, (_, index) => ({
    id: `${id}-img-${index}`,
    storedName: `${id}-${index}.png`,
    ext: '.png'
  }))
});

const project = {
  synopsis: '雨夜急诊',
  style: '冷色电影感',
  characters: [
    character('a', '苏晚'),
    character('b', '陆沉'),
    character('c', '路人', 1)
  ]
};

const shot = (patch = {}) => ({
  id: 's1',
  index: 2,
  prompt: '走廊对峙',
  dialogue: '你走吧',
  sound: '雨声',
  characterIds: ['a', 'b'],
  ...patch
});

test('两角色各分配两张参考图，编号连续', () => {
  const refs = resolveShotReferences(project, shot());
  assert.equal(refs.images.length, 4);
  assert.deepEqual(refs.images.map((image) => image.characterId), ['a', 'a', 'b', 'b']);
  assert.deepEqual(
    refs.characters.map((char) => [char.id, char.pictureStart, char.pictureEnd]),
    [['a', 1, 2], ['b', 3, 4]]
  );
});

test('图片上限 3 时先保证人人一张', () => {
  const refs = resolveShotReferences(project, shot({ characterIds: ['a', 'b', 'c'] }), { maxImages: 3 });
  assert.equal(refs.images.length, 3);
  assert.deepEqual(refs.images.map((image) => image.characterId), ['a', 'b', 'c']);
  assert.deepEqual(refs.characters.map((char) => char.pictureEnd), [1, 2, 3]);
});

test('镜头没指定角色时用第一个有图角色兜底', () => {
  const refs = resolveShotReferences(project, shot({ characterIds: [] }));
  assert.deepEqual(refs.characterIds, ['a']);
  assert.equal(refs.warnings.length, 1);
});

test('没有图片的角色被跳过并记 warning', () => {
  const withEmpty = {
    ...project,
    characters: [character('a', '苏晚', 0), character('b', '陆沉', 1)]
  };
  const refs = resolveShotReferences(withEmpty, shot({ characterIds: ['a', 'b'] }));
  assert.deepEqual(refs.characterIds, ['b']);
  assert.equal(refs.images.length, 1);
  assert.equal(refs.warnings.some((w) => w.includes('定妆图')), true);
});

test('composeShotPrompt 的 S 编号与图片编号一致', () => {
  const refs = resolveShotReferences(project, shot());
  const prompt = composeShotPrompt(project, shot(), refs);

  assert.match(prompt, /S1 = 苏晚.*<Picture 1> 至 <Picture 2>/);
  assert.match(prompt, /S2 = 陆沉.*<Picture 3> 至 <Picture 4>/);
  assert.match(prompt, /\[Shot 2\]/);
  assert.match(prompt, /<d>（你走吧）<\/d>/);
  assert.match(prompt, /overall_soundscape: 雨声/);
  assert.match(prompt, /summary: 雨夜急诊/);
  assert.doesNotMatch(prompt, /S3/);
});

test('单张图片只写一个 Picture', () => {
  const refs = resolveShotReferences(project, shot({ characterIds: ['c'] }), { perCharacter: 2 });
  const prompt = composeShotPrompt(project, shot({ characterIds: ['c'] }), refs);
  assert.match(prompt, /S1 = 路人.*外形参考 <Picture 1>/);
  assert.doesNotMatch(prompt, /Picture 1> 至/);
});

test('上传文件名带项目/角色/图片短 id', () => {
  const name = characterUploadName(
    '12345678-aaaa-bbbb-cccc-1234567890ab',
    'abcdef12-0000-0000-0000-000000000000',
    { id: 'fedcba98-1111-2222-3333-444444444444', ext: 'png' }
  );
  assert.equal(name, 'drama_12345678_abcdef12_fedcba98.png');
});
