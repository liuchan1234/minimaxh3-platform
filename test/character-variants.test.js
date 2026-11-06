import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_VARIANT_ID,
  canonicalAssetKey,
  cleanCharacterVariants,
  findLibraryVariant,
  imagesForVariant,
  mergePlanVariants,
  mirrorDefaultLibraryVariant,
  mirrorPlanDefault,
  normalizeLibraryVariants,
  normalizePlanVariants,
  normalizeVariantLabel,
  parseQualifiedSubjectKey,
  planVariantId,
  qualifySubjectKey,
  resolvePlanVariant,
  shotVariantId,
  variantDisplayLabel
} from '../src/lib/character-variants.js';

test('标签归一化：全角、空白、:: 与默认别名', () => {
  assert.equal(normalizeVariantLabel('  古装   官服 '), '古装 官服');
  assert.equal(normalizeVariantLabel('ＡＢＣ'), 'ABC');
  assert.equal(normalizeVariantLabel('现代::职场'), '现代：职场');
  assert.equal(normalizeVariantLabel('默认'), '');
  assert.equal(normalizeVariantLabel('默认造型'), '');
  assert.equal(normalizeVariantLabel('Default'), '');
  assert.equal(normalizeVariantLabel('x'.repeat(60)).length, 40);
  assert.equal(variantDisplayLabel(''), '默认造型');
  assert.equal(variantDisplayLabel('古装官服'), '古装官服');
});

test('计划造型 id 等于归一化标签，空标签是 default', () => {
  assert.equal(planVariantId('古装官服'), '古装官服');
  assert.equal(planVariantId(''), DEFAULT_VARIANT_ID);
  assert.equal(planVariantId('默认'), DEFAULT_VARIANT_ID);
  assert.equal(planVariantId(' 现代  '), '现代');
});

test('旧角色记录没有 variants 时合成默认造型并保留顶层字段', () => {
  const variants = normalizeLibraryVariants({
    kind: 'character',
    description: '现代职场女性',
    imagePrompt: '白衬衫',
    sheetLayout: '2x3',
    sheetViews: ['head_front'],
    images: [{ id: 'img' }]
  });
  assert.equal(variants.length, 1);
  assert.equal(variants[0].id, DEFAULT_VARIANT_ID);
  assert.equal(variants[0].label, '');
  assert.equal(variants[0].description, '现代职场女性');
  assert.deepEqual(variants[0].sheetViews, ['head_front']);
});

test('库造型按标签去重、默认永远排第一、id 唯一', () => {
  const variants = normalizeLibraryVariants({
    kind: 'character',
    description: '默认描述',
    sheetLayout: '2x3',
    variants: [
      { id: 'var-a', label: '古装官服', description: '青灰官服', sheetLayout: '2x3' },
      { id: 'var-b', label: '古装官服', imagePrompt: '六视图' },
      { id: 'var-c', label: '现代', description: '白衬衫' }
    ]
  });
  assert.deepEqual(variants.map((variant) => variant.label), ['', '古装官服', '现代']);
  assert.equal(variants[0].description, '默认描述');
  assert.equal(variants[1].description, '青灰官服');
  assert.equal(variants[1].imagePrompt, '六视图');
  assert.notEqual(variants[1].id, variants[2].id);
});

test('带标签的造型不能占用 default id', () => {
  const variants = normalizeLibraryVariants({
    kind: 'character',
    variants: [{ id: 'default', label: '古装官服' }]
  });
  assert.equal(variants.length, 2);
  assert.equal(variants[0].id, DEFAULT_VARIANT_ID);
  assert.notEqual(variants[1].id, DEFAULT_VARIANT_ID);
});

test('场景和道具没有造型', () => {
  assert.deepEqual(normalizeLibraryVariants({ kind: 'scene', variants: [{ label: 'x' }] }), []);
  assert.deepEqual(normalizePlanVariants({ kind: 'prop' }), []);
});

test('把默认造型写回顶层字段', () => {
  const record = {
    kind: 'character',
    variants: [
      { id: 'default', label: '', description: '默认描述', sheetLayout: '2x3', sheetViews: ['body_front'] }
    ]
  };
  mirrorDefaultLibraryVariant(record);
  assert.equal(record.description, '默认描述');
  assert.equal(record.sheetLayout, '2x3');
  assert.deepEqual(record.sheetViews, ['body_front']);
});

test('按造型过滤图片，旧图片属于默认造型', () => {
  const images = [
    { id: 'a' },
    { id: 'b', variantId: 'var-x' },
    { id: 'c', variantId: 'default' },
    { id: 'd', variantId: 'var-y' }
  ];
  assert.deepEqual(imagesForVariant(images).map((image) => image.id), ['a', 'c']);
  assert.deepEqual(imagesForVariant(images, 'var-x').map((image) => image.id), ['b']);
  assert.deepEqual(imagesForVariant(images, 'var-z'), []);
});

test('库造型可以按 id 或标签查找，找不到标签回退默认', () => {
  const asset = {
    variants: [
      { id: 'default', label: '' },
      { id: 'var-a', label: '古装官服' }
    ]
  };
  assert.equal(findLibraryVariant(asset, { variantId: 'var-a' }).label, '古装官服');
  assert.equal(findLibraryVariant(asset, { label: '  古装官服 ' }).id, 'var-a');
  assert.equal(findLibraryVariant(asset, { label: '不存在' }), null);
});

test('计划造型：旧 subject 合成默认造型并镜像', () => {
  const subject = {
    kind: 'character',
    description: '现代白领',
    imagePrompt: '白衬衫',
    sheetLayout: '2x3',
    sheetViews: ['head_front'],
    approvedImageId: 'img-1',
    usedInShots: [2, 1]
  };
  const variants = normalizePlanVariants(subject);
  assert.equal(variants.length, 1);
  assert.equal(variants[0].id, DEFAULT_VARIANT_ID);
  assert.equal(variants[0].approvedImageId, 'img-1');
  assert.deepEqual(variants[0].usedInShots, [1, 2]);
});

test('计划造型按标签合并，默认排第一', () => {
  const variants = normalizePlanVariants({
    kind: 'character',
    description: '默认',
    variants: [
      { label: '古装官服', description: '青灰官服', usedInShots: [2] },
      { label: '古装官服', imagePrompt: '同一张脸' },
      { label: '现代', description: '白衬衫', usedInShots: [1] }
    ]
  });
  assert.deepEqual(variants.map((variant) => variant.id), ['default', '古装官服', '现代']);
  assert.equal(variants[1].description, '青灰官服');
  assert.equal(variants[1].imagePrompt, '同一张脸');
  assert.deepEqual(variants[1].usedInShots, [2]);
});

test('mergePlanVariants 追加新造型并补齐空字段', () => {
  const base = normalizePlanVariants({ kind: 'character', description: '默认' });
  const merged = mergePlanVariants(base, [
    { label: '古装官服', description: '青灰官服' },
    { label: '现代', description: '白衬衫' }
  ]);
  assert.deepEqual(merged.map((variant) => variant.id), ['default', '古装官服', '现代']);

  const filled = mergePlanVariants(
    normalizePlanVariants({ kind: 'character', variants: [{ label: '古装官服' }] }),
    [{ label: '古装官服', description: '青灰官服' }]
  );
  assert.equal(filled[1].description, '青灰官服');
});

test('参考图字段随造型归一化与合并，disabled 优先清空', () => {
  const [variant] = normalizePlanVariants({
    kind: 'character',
    variants: [{ label: '古装官服', referenceImageId: 'img-9' }]
  }).slice(1);
  assert.equal(variant.referenceImageId, 'img-9');
  assert.equal(variant.referenceDisabled, false);

  const [disabled] = normalizePlanVariants({
    kind: 'character',
    variants: [{ label: '古装官服', referenceImageId: 'img-9', referenceDisabled: true }]
  }).slice(1);
  assert.equal(disabled.referenceImageId, null);
  assert.equal(disabled.referenceDisabled, true);

  const merged = mergePlanVariants(
    normalizePlanVariants({ kind: 'character', variants: [{ label: '古装官服' }] }),
    [{ label: '古装官服', referenceImageId: 'img-9' }]
  );
  assert.equal(merged[1].referenceImageId, 'img-9');
  assert.equal(merged[1].referenceDisabled, false);

  // Disabled means "no reference": the dangling id must not survive the round trip.
  const off = mergePlanVariants(
    normalizePlanVariants({ kind: 'character', variants: [{ label: '古装官服' }] }),
    [{ label: '古装官服', referenceImageId: 'img-9', referenceDisabled: true }]
  );
  assert.equal(off[1].referenceImageId, null);
  assert.equal(off[1].referenceDisabled, true);
});

test('mirrorPlanDefault 写回顶层并合并使用镜头', () => {
  const subject = {
    kind: 'character',
    description: '',
    variants: [
      { label: '古装官服', description: '青灰官服', usedInShots: [2] },
      { label: '', description: '默认描述', usedInShots: [1] }
    ]
  };
  mirrorPlanDefault(subject);
  assert.equal(subject.description, '默认描述');
  assert.deepEqual(subject.usedInShots, [1, 2]);
  assert.equal(subject.variants.length, 2);
});

test('resolvePlanVariant 未知 id 回退默认造型', () => {
  const subject = {
    kind: 'character',
    variants: normalizePlanVariants({ kind: 'character', description: '默认' })
  };
  assert.equal(resolvePlanVariant(subject, '古装官服').id, 'default');
  assert.equal(resolvePlanVariant(subject, '').id, 'default');
});

test('限定 key：默认造型不加后缀，非默认可解析', () => {
  assert.equal(qualifySubjectKey('character:苏念薇', 'default'), 'character:苏念薇');
  assert.equal(qualifySubjectKey('character:苏念薇', ''), 'character:苏念薇');
  assert.equal(qualifySubjectKey('character:苏念薇', '古装官服'), 'character:苏念薇::古装官服');
  assert.deepEqual(parseQualifiedSubjectKey('character:苏念薇'), {
    identityKey: 'character:苏念薇', variantId: 'default', qualified: false
  });
  assert.deepEqual(parseQualifiedSubjectKey('character:苏念薇::古装官服'), {
    identityKey: 'character:苏念薇', variantId: '古装官服', qualified: true
  });
  assert.equal(parseQualifiedSubjectKey('character:苏念薇::默认').variantId, 'default');
  assert.equal(canonicalAssetKey('character:苏念薇::default'), 'character:苏念薇');
  assert.equal(canonicalAssetKey('character:苏念薇::古装官服'), 'character:苏念薇::古装官服');
});

test('cleanCharacterVariants 丢弃空值和默认造型', () => {
  assert.deepEqual(cleanCharacterVariants({
    'character:苏念薇': '古装官服',
    'character:陆沉渊': '',
    'character:路人': '默认',
    '': '现代'
  }), { 'character:苏念薇': '古装官服' });
  assert.deepEqual(cleanCharacterVariants(null), {});
});

test('shotVariantId 大小写不敏感，缺省为默认', () => {
  const shot = { characterVariants: { 'character:苏念薇': '古装官服' } };
  assert.equal(shotVariantId(shot, 'CHARACTER:苏念薇'), '古装官服');
  assert.equal(shotVariantId(shot, 'character:陆沉渊'), 'default');
  assert.equal(shotVariantId({}, 'character:苏念薇'), 'default');
});
