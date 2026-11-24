import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ASSET_SIZE_KINDS,
  DEFAULT_PRESET,
  IMAGE_KIND_DEFAULT,
  IMAGE_SIZE_PRESETS,
  SIZE_DEFAULT_VALUE,
  imageSizeOptions,
  imageSizeValue,
  parseImageSizeValue,
  presetFor,
  presetKeyFor
} from '../public/image-sizes.js';
import { DEFAULT_SIZES } from '../src/lib/image-sizes.js';

test('工作台预设保持不变并提供 16:9', () => {
  assert.equal(DEFAULT_PRESET, '9:16');
  assert.equal(presetFor('9:16').width, 864);
  assert.equal(presetFor('9:16').height, 1536);
  assert.equal(presetFor('16:9').width, 1536);
  assert.equal(presetFor('16:9').height, 864);
  assert.equal(presetKeyFor(1024, 1024), '1:1');
  assert.equal(presetKeyFor(1000, 1000), '');
  for (const preset of IMAGE_SIZE_PRESETS) {
    assert.equal(preset.width % 16, 0, preset.key);
    assert.equal(preset.height % 16, 0, preset.key);
    assert.equal(preset.width >= 256 && preset.width <= 2048, true, preset.key);
    assert.equal(preset.height >= 256 && preset.height <= 2048, true, preset.key);
  }
});

test('imageSizeValue 把类型默认映射为 default', () => {
  assert.equal(imageSizeValue(null, 'character'), SIZE_DEFAULT_VALUE);
  assert.equal(imageSizeValue(undefined, 'scene'), SIZE_DEFAULT_VALUE);
  assert.equal(imageSizeValue({ width: 1056, height: 1584 }, 'character'), SIZE_DEFAULT_VALUE);
  assert.equal(imageSizeValue({ width: 1024, height: 1024 }, 'prop'), SIZE_DEFAULT_VALUE);
  assert.equal(imageSizeValue({ width: 1536, height: 864 }, 'character'), '1536x864');
  assert.equal(imageSizeValue({ width: 'bad' }, 'character'), SIZE_DEFAULT_VALUE);
});

test('parseImageSizeValue 只接受 default 和 WxH', () => {
  assert.equal(parseImageSizeValue('default'), null);
  assert.equal(parseImageSizeValue(''), null);
  assert.equal(parseImageSizeValue(null), null);
  assert.deepEqual(parseImageSizeValue('1536x864'), { width: 1536, height: 864 });
  assert.deepEqual(parseImageSizeValue({ width: 864, height: 1536 }), { width: 864, height: 1536 });
  assert.equal(parseImageSizeValue('1536×864'), null);
  assert.equal(parseImageSizeValue('abc'), null);
  assert.equal(parseImageSizeValue('-1x100'), null);
});

test('每个素材类型的下拉都含 16:9 且不重复默认比例', () => {
  for (const kind of ASSET_SIZE_KINDS) {
    const options = imageSizeOptions({ kind });
    assert.equal(options[0].value, SIZE_DEFAULT_VALUE);
    assert.equal(options[0].selected, true);
    assert.equal(options.some((option) => option.value === '1536x864'), true, `${kind} 缺少 16:9`);
    assert.equal(options.filter((option) => option.selected).length, 1, kind);
  }
  const character = imageSizeOptions({ kind: 'character' });
  assert.equal(character.some((option) => option.value === '1024x1536'), false);
  const scene = imageSizeOptions({ kind: 'scene' });
  assert.equal(scene.some((option) => option.value === '1536x1024'), false);
  const prop = imageSizeOptions({ kind: 'prop' });
  assert.equal(prop.some((option) => option.value === '1024x1024'), false);
});

test('非预设尺寸作为「自定义」选项回显', () => {
  const options = imageSizeOptions({ kind: 'character', value: '1232x688' });
  const custom = options[options.length - 1];
  assert.equal(custom.value, '1232x688');
  assert.equal(custom.selected, true);
  assert.match(custom.label, /自定义 · 1232×688/);
  assert.equal(options.filter((option) => option.selected).length, 1);

  // An unparseable value falls back to the default option instead of breaking.
  const broken = imageSizeOptions({ kind: 'character', value: 'nope' });
  assert.equal(broken[0].selected, true);
});

test('前端素材默认尺寸与服务端一致', () => {
  assert.deepEqual(
    { width: IMAGE_KIND_DEFAULT.character.width, height: IMAGE_KIND_DEFAULT.character.height },
    DEFAULT_SIZES.sheet
  );
  assert.deepEqual(
    { width: IMAGE_KIND_DEFAULT.scene.width, height: IMAGE_KIND_DEFAULT.scene.height },
    DEFAULT_SIZES.scene
  );
  assert.deepEqual(
    { width: IMAGE_KIND_DEFAULT.prop.width, height: IMAGE_KIND_DEFAULT.prop.height },
    DEFAULT_SIZES.prop
  );
});
