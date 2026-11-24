import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_SIZES,
  IMAGE_MAX,
  IMAGE_MIN,
  SHEET_SIZE,
  normalizeImageSize,
  normalizeImageSizes,
  normalizeSizePair
} from '../src/lib/image-sizes.js';
import { resolveAssetSize } from '../src/lib/asset-images.js';

const status400 = (err) => err.status === 400;

test('normalizeImageSizes 补齐三种类型并保留 null', () => {
  assert.deepEqual(normalizeImageSizes(undefined), { character: null, scene: null, prop: null });
  assert.deepEqual(normalizeImageSizes(null), { character: null, scene: null, prop: null });
  assert.deepEqual(normalizeImageSizes({ scene: { width: 1536, height: 864 } }), {
    character: null,
    scene: { width: 1536, height: 864 },
    prop: null
  });
});

test('尺寸夹到 256–2048 并对齐 16 的倍数', () => {
  assert.deepEqual(normalizeImageSize({ width: 250, height: 250 }), { width: 256, height: 256 });
  assert.deepEqual(normalizeImageSize({ width: 2050, height: 2050 }), { width: 2048, height: 2048 });
  assert.deepEqual(normalizeImageSize({ width: '1000', height: '1000' }), { width: 1008, height: 1008 });
  assert.deepEqual(normalizeImageSize({ width: 0, height: 0 }), { width: 256, height: 256 });
  assert.equal(normalizeImageSize(null), null);
  assert.equal(normalizeImageSize(undefined), null);
});

test('严格模式拒绝非法尺寸', () => {
  for (const value of [
    5,
    'wide',
    [],
    { width: 1024 },
    { width: 'abc', height: 1024 },
    { width: true, height: 1024 }
  ]) {
    assert.throws(() => normalizeImageSize(value), status400, JSON.stringify(value));
  }
  assert.throws(() => normalizeImageSizes({ foo: { width: 1024, height: 1024 } }), status400);
  assert.throws(() => normalizeImageSizes([]), status400);
  assert.throws(() => normalizeImageSizes('wide'), status400);
});

test('非严格模式（项目迁移）忽略坏值', () => {
  assert.deepEqual(
    normalizeImageSizes({ foo: 1, scene: 'bad', prop: { width: 1024, height: 1024 } }, { strict: false }),
    { character: null, scene: null, prop: { width: 1024, height: 1024 } }
  );
  assert.equal(normalizeImageSize({ width: 'wide', height: 1024 }, { strict: false }), null);
});

test('换装尺寸支持整对和默认值', () => {
  assert.deepEqual(normalizeSizePair(undefined, undefined, { fallback: SHEET_SIZE }), SHEET_SIZE);
  assert.equal(normalizeSizePair(undefined, undefined), null);
  assert.deepEqual(normalizeSizePair('1536', '864'), { width: 1536, height: 864 });
  assert.deepEqual(normalizeSizePair(1000, 1000), { width: 1008, height: 1008 });
  assert.throws(() => normalizeSizePair(1536, undefined), status400);
  assert.throws(() => normalizeSizePair(undefined, 864), status400);
  assert.throws(() => normalizeSizePair('wide', 864), status400);
});

test('素材尺寸：项目按类型覆盖，subject 宽高最优先', () => {
  assert.deepEqual(resolveAssetSize({}, {}, true), DEFAULT_SIZES.sheet);
  assert.deepEqual(resolveAssetSize({}, { kind: 'scene' }, false), DEFAULT_SIZES.scene);
  assert.deepEqual(resolveAssetSize({}, { kind: 'prop' }, false), DEFAULT_SIZES.prop);

  const project = { imageSizes: { character: null, scene: { width: 1536, height: 864 }, prop: null } };
  assert.deepEqual(resolveAssetSize(project, { kind: 'scene' }, false), { width: 1536, height: 864 });
  assert.deepEqual(
    resolveAssetSize(project, { kind: 'scene', width: 1024, height: 1024 }, false),
    { width: 1024, height: 1024 }
  );
  // An unknown plan kind is treated as a scene.
  assert.deepEqual(resolveAssetSize({}, { kind: 'other' }, false), DEFAULT_SIZES.scene);
});

test('内置默认尺寸都在生图允许范围内', () => {
  for (const size of [SHEET_SIZE, DEFAULT_SIZES.scene, DEFAULT_SIZES.prop]) {
    for (const value of [size.width, size.height]) {
      assert.equal(value % 16, 0);
      assert.equal(value >= IMAGE_MIN && value <= IMAGE_MAX, true);
    }
  }
});
