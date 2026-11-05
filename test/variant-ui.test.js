import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_VARIANT_ID,
  activeVariantId,
  collectShotVariants,
  groupImagesByVariant,
  normalizeVariantLabel,
  planVariantId,
  planVariantRows,
  shotVariantOptions,
  shotVariantValue,
  subjectInShot,
  variantDisplayLabel,
  variantKey
} from '../public/variant-ui.js';

const rows = (labels) => labels.map((label, index) => ({
  variantId: label || DEFAULT_VARIANT_ID,
  variantLabel: label,
  variantKey: variantKey('character:苏念薇', label),
  name: '苏念薇',
  key: index === 0 ? 'character:苏念薇' : 'character:苏念薇',
  libraryId: 'lib-1'
}));

test('variant-ui: labels normalise like the server', () => {
  assert.equal(normalizeVariantLabel('  默认造型 '), '');
  assert.equal(normalizeVariantLabel('default'), '');
  assert.equal(normalizeVariantLabel('ＤＥＦＡＵＬＴ'), '');
  assert.equal(normalizeVariantLabel(' 古装::官服 '), '古装：官服');
  assert.equal(normalizeVariantLabel('古装　官服'), '古装 官服');
  assert.equal(normalizeVariantLabel('一'.repeat(60)).length, 40);
  assert.equal(variantDisplayLabel(''), '默认造型');
  assert.equal(variantDisplayLabel('古装官服'), '古装官服');
});

test('variant-ui: plan ids and qualified keys keep the default unqualified', () => {
  assert.equal(planVariantId(''), 'default');
  assert.equal(planVariantId('默认'), 'default');
  assert.equal(planVariantId('古装官服'), '古装官服');
  assert.equal(variantKey('character:苏念薇'), 'character:苏念薇');
  assert.equal(variantKey('character:苏念薇', 'default'), 'character:苏念薇');
  assert.equal(variantKey('character:苏念薇', '古装官服'), 'character:苏念薇::古装官服');
});

test('variant-ui: rows fall back to the subject for scenes and legacy payloads', () => {
  const subject = { key: 'scene:大殿', kind: 'scene', name: '大殿' };
  assert.deepEqual(planVariantRows(subject), [subject]);
  assert.deepEqual(planVariantRows(null), []);
  const character = rows(['', '古装官服']);
  assert.equal(planVariantRows({ key: 'character:苏念薇', variants: character }).length, 2);
});

test('variant-ui: the active look falls back to the first row', () => {
  const list = rows(['', '古装官服']);
  assert.equal(activeVariantId(list, '古装官服'), '古装官服');
  assert.equal(activeVariantId(list, '不存在'), DEFAULT_VARIANT_ID);
  assert.equal(activeVariantId(list, ''), DEFAULT_VARIANT_ID);
  assert.equal(activeVariantId([], '古装官服'), DEFAULT_VARIANT_ID);
});

test('variant-ui: images group by look, untagged as default, unknown kept last', () => {
  const list = [
    { id: 'a', variantId: 'default' },
    { id: 'b' },
    { id: 'c', variantId: 'var-2' },
    { id: 'd', variantId: 'var-gone' }
  ];
  const grouped = groupImagesByVariant(list, [
    { id: 'default', label: '' },
    { id: 'var-2', label: '古装官服' }
  ]);
  assert.deepEqual(grouped.map((bucket) => bucket.variantId), ['default', 'var-2', 'var-gone']);
  assert.deepEqual(grouped[0].images.map((image) => image.id), ['a', 'b']);
  assert.deepEqual(grouped[1].images.map((image) => image.id), ['c']);
  assert.deepEqual(grouped[2].images.map((image) => image.id), ['d']);
});

test('variant-ui: shot options appear only when a character has several looks', () => {
  const single = { key: 'character:苏念薇', variants: rows(['']) };
  assert.deepEqual(shotVariantOptions(single), []);
  const subject = { key: 'character:苏念薇', variants: rows(['', '古装官服']) };
  assert.deepEqual(shotVariantOptions(subject), [
    { id: 'default', label: '默认造型', variantKey: 'character:苏念薇' },
    { id: '古装官服', label: '古装官服', variantKey: 'character:苏念薇::古装官服' }
  ]);
});

test('variant-ui: shot look lookup is case-insensitive and normalised', () => {
  const shot = { characterVariants: { 'CHARACTER:苏念薇': ' 古装官服 ' } };
  assert.equal(shotVariantValue(shot, 'character:苏念薇'), '古装官服');
  assert.equal(shotVariantValue(shot, 'character:陆沉渊'), DEFAULT_VARIANT_ID);
  assert.equal(shotVariantValue({}, 'character:苏念薇'), DEFAULT_VARIANT_ID);
});

test('variant-ui: subjectInShot mirrors the shot checkboxes', () => {
  const subject = { key: 'character:苏念薇', libraryId: 'lib-1', variants: rows(['']) };
  assert.equal(subjectInShot({ subjectKeys: ['character:苏念薇'] }, subject), true);
  assert.equal(subjectInShot({ characterIds: ['lib-1'] }, subject), true);
  assert.equal(subjectInShot({ subjectKeys: [], characterIds: [] }, subject), false);
  const scene = { key: 'scene:大殿', libraryId: 'lib-2' };
  assert.equal(subjectInShot({ characterIds: ['lib-2'] }, scene), false);
});

test('variant-ui: only non-default looks of characters in the shot are collected', () => {
  const su = { key: 'character:苏念薇', libraryId: 'lib-1', variants: rows(['', '古装官服']) };
  const lu = {
    key: 'character:陆沉渊',
    libraryId: 'lib-2',
    variants: [
      { variantId: 'default', variantLabel: '' },
      { variantId: '黑衣', variantLabel: '黑衣' }
    ]
  };
  const shot = {
    subjectKeys: ['character:苏念薇'],
    characterIds: ['lib-1'],
    characterVariants: {
      'character:苏念薇': '古装官服',
      'character:陆沉渊': '黑衣',
      'character:路人': '便装'
    }
  };
  assert.deepEqual(collectShotVariants(shot, [su, lu]), {
    'character:苏念薇': '古装官服'
  });
  const defaultLook = { ...shot, characterVariants: { 'character:苏念薇': '' } };
  assert.deepEqual(collectShotVariants(defaultLook, [su, lu]), {});
  const unknownLook = { ...shot, characterVariants: { 'character:苏念薇': '已删除' } };
  assert.deepEqual(collectShotVariants(unknownLook, [su, lu]), {});
});
