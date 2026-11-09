import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSubjectPrompt } from '../src/lib/asset-images.js';
import {
  getStylePreset,
  projectStyle,
  resolveStyle,
  STYLE_PRESETS,
  styleOptions
} from '../src/lib/styles.js';

test('预设风格拼上补充文字，并带上负向提示词', () => {
  const style = resolveStyle('donghua3d', '冷色调');
  assert.equal(style.presetId, 'donghua3d');
  assert.match(style.text, /中国3D动画/);
  assert.match(style.text, /非真人照片/);
  assert.match(style.text, /冷色调$/);
  assert.match(style.negative, /真人照片/);
  assert.match(style.label, /3D/);
});

test('未知或空的预设退回智能，不会报错', () => {
  assert.equal(getStylePreset('nope').id, '');
  assert.equal(getStylePreset(undefined).id, '');
  const style = resolveStyle('', '');
  assert.equal(style.text, '');
  assert.equal(style.negative, '');
});

test('只写补充文字等于自定义风格', () => {
  const style = resolveStyle('', '水墨留白');
  assert.equal(style.presetId, '');
  assert.equal(style.text, '水墨留白');
  assert.equal(style.negative, '');
});

test('项目没有预设时沿用存下来的 style 文本', () => {
  const style = projectStyle({ style: '冷色电影感' });
  assert.equal(style.text, '冷色电影感');
  assert.equal(style.negative, '');

  const preset = projectStyle({ stylePreset: 'anime', styleExtra: '' });
  assert.match(preset.text, /日系动画/);
  assert.match(preset.negative, /真人照片/);
});

test('前端拿到的预设列表包含智能选项和全部预设', () => {
  const list = styleOptions();
  assert.equal(list[0].id, '');
  for (const id of ['real', 'donghua3d', 'guoman', 'anime']) {
    assert.ok(list.some((item) => item.id === id), `缺少预设 ${id}`);
  }
});

test('每个画风预设都声明渲染媒介，并带针对性负向词', () => {
  for (const preset of STYLE_PRESETS.filter((item) => item.id)) {
    assert.ok(preset.prompt.length > 0, `${preset.id} 缺正向词`);
    assert.ok(preset.negative.length > 0, `${preset.id} 缺负向词`);
    assert.match(preset.prompt, /非真人照片|非CG/, `${preset.id} 没有排除实拍域`);
    // Every style except the photoreal one must actively push away from photos.
    if (preset.id !== 'real') assert.match(preset.negative, /真人照片/, `${preset.id} 负向词没有压真人照片`);
  }
  assert.match(resolveStyle('real', '').text, /非CG非插画非3D动画/);
  assert.match(resolveStyle('guoman', '').text, /二维手绘厚涂/);
  assert.match(resolveStyle('anime', '').text, /二维动画成片质感/);
});

test('风格会写进资产提示词，角色/场景/道具同一句', () => {
  const style = resolveStyle('real', '').text;
  for (const kind of ['character', 'scene', 'prop']) {
    const prompt = buildSubjectPrompt({ kind, name: '苏晚', description: '医生' }, { style });
    assert.match(prompt, /整体风格：真人实拍电影感/);
    // Leading the prompt keeps the rendering domain from being diluted by the
    // long description that follows.
    assert.ok(prompt.startsWith('整体风格：真人实拍电影感'), `${kind} 的风格句不在开头`);
  }
});
