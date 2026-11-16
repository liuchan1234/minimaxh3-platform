import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildEditPromptText,
  buildSubjectPrompt,
  DEFAULT_SIZES,
  resolveLookReference
} from '../src/lib/asset-images.js';
import { buildEditPrompt, buildImagePrompt, extractImageOutputs } from '../src/lib/image-workflow.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const template = JSON.parse(
  await fsp.readFile(path.join(here, '..', 'workflows', 'qwen-image-2512-api.json'), 'utf8')
);
const editTemplate = JSON.parse(
  await fsp.readFile(path.join(here, '..', 'workflows', 'qwen-image-edit-2509-api.json'), 'utf8')
);

const byClass = (graph, name) => Object.values(graph).filter((node) => node.class_type === name);

test('buildImagePrompt writes the prompt, size, seed and sampler knobs', () => {
  const { prompt, params } = buildImagePrompt(template, {
    prompt: '角色设定图',
    negative: '文字',
    width: 1024,
    height: 1536,
    seed: 42,
    steps: 8,
    cfg: 2.5
  });

  const encoders = byClass(prompt, 'CLIPTextEncode');
  assert.equal(encoders.length, 2);
  assert.ok(encoders.some((node) => node.inputs.text === '角色设定图'));
  assert.ok(encoders.some((node) => node.inputs.text === '文字'));

  const latent = byClass(prompt, 'EmptySD3LatentImage')[0];
  assert.equal(latent.inputs.width, 1024);
  assert.equal(latent.inputs.height, 1536);
  assert.equal(latent.inputs.batch_size, 1);

  const sampler = byClass(prompt, 'KSampler')[0];
  assert.equal(sampler.inputs.seed, 42);
  assert.equal(sampler.inputs.steps, 8);
  assert.equal(sampler.inputs.cfg, 2.5);

  assert.equal(params.seed, 42);
  assert.equal(params.width, 1024);
});

test('buildImagePrompt clamps and rounds the size to 16px', () => {
  const { params } = buildImagePrompt(template, { prompt: 'x', width: 1000, height: 9999 });
  assert.equal(params.width % 16, 0);
  assert.equal(params.height % 16, 0);
  assert.ok(params.height <= 2048);
  assert.ok(params.width >= 256);
});

test('an empty loraName removes the Lightning node and rewires the model', () => {
  const { prompt } = buildImagePrompt(template, { prompt: 'x', loraName: '' });
  assert.equal(byClass(prompt, 'LoraLoaderModelOnly').length, 0);

  const unetId = Object.entries(prompt).find(([, node]) => node.class_type === 'UNETLoader')[0];
  const sampling = byClass(prompt, 'ModelSamplingAuraFlow')[0];
  assert.deepEqual(sampling.inputs.model, [unetId, 0]);
});

test('buildImagePrompt rejects a graph without two text encoders', () => {
  const broken = JSON.parse(JSON.stringify(template));
  for (const [id, node] of Object.entries(broken)) {
    if (node.class_type === 'CLIPTextEncode') delete broken[id];
  }
  assert.throws(() => buildImagePrompt(broken, { prompt: 'x' }), /CLIPTextEncode/);
});

test('buildEditPrompt uploads the reference name into LoadImage and both encoders', () => {
  const { prompt, params } = buildEditPrompt(editTemplate, {
    prompt: '换成青灰色官服',
    negative: '文字',
    referenceNames: ['uploaded-ref.png'],
    width: 1024,
    height: 1536,
    seed: 7,
    steps: 8,
    cfg: 2
  });

  const load = byClass(prompt, 'LoadImage')[0];
  assert.equal(load.inputs.image, 'uploaded-ref.png');

  const encoders = byClass(prompt, 'TextEncodeQwenImageEditPlus');
  assert.equal(encoders.length, 2);
  assert.ok(encoders.some((node) => node.inputs.prompt === '换成青灰色官服'));
  assert.ok(encoders.some((node) => node.inputs.prompt === '文字'));
  for (const node of encoders) assert.deepEqual(node.inputs.image1, [Object.keys(prompt).find((id) => prompt[id] === load), 0]);

  const latent = byClass(prompt, 'EmptySD3LatentImage')[0];
  assert.equal(latent.inputs.width, 1024);
  assert.equal(latent.inputs.height, 1536);
  assert.equal(params.mode, 'edit');
  assert.equal(params.referenceCount, 1);
});

test('buildEditPrompt wires a second reference into image2', () => {
  const { prompt } = buildEditPrompt(editTemplate, {
    prompt: 'x',
    referenceNames: ['a.png', 'b.png']
  });
  const loads = byClass(prompt, 'LoadImage');
  assert.equal(loads.length, 2);
  assert.deepEqual(loads.map((node) => node.inputs.image).sort(), ['a.png', 'b.png']);

  const encoders = byClass(prompt, 'TextEncodeQwenImageEditPlus');
  for (const node of encoders) {
    assert.ok(node.inputs.image1);
    assert.ok(node.inputs.image2);
  }
});

test('edit graph keeps ModelSampling in the chain and bypasses LoRA cleanly', () => {
  const normal = buildEditPrompt(editTemplate, { prompt: 'x', referenceNames: ['a.png'] }).prompt;
  const loraId = Object.keys(normal).find((id) => normal[id].class_type === 'LoraLoaderModelOnly');
  const samplingId = Object.keys(normal).find((id) => normal[id].class_type === 'ModelSamplingAuraFlow');
  assert.deepEqual(normal[samplingId].inputs.model, [loraId, 0]);
  assert.deepEqual(normal['10'].inputs.model, [samplingId, 0]);

  const bypassed = buildEditPrompt(editTemplate, {
    prompt: 'x',
    referenceNames: ['a.png'],
    loraName: ''
  }).prompt;
  assert.equal(byClass(bypassed, 'LoraLoaderModelOnly').length, 0);
  const unetId = Object.keys(bypassed).find((id) => bypassed[id].class_type === 'UNETLoader');
  assert.deepEqual(bypassed[samplingId].inputs.model, [unetId, 0]);
  assert.deepEqual(bypassed['10'].inputs.model, [samplingId, 0]);
});

test('buildEditPrompt requires a reference and the edit encoder nodes', () => {
  assert.throws(() => buildEditPrompt(editTemplate, { prompt: 'x' }), /参考图/);

  const broken = JSON.parse(JSON.stringify(editTemplate));
  for (const [id, node] of Object.entries(broken)) {
    if (node.class_type === 'TextEncodeQwenImageEditPlus') delete broken[id];
  }
  assert.throws(
    () => buildEditPrompt(broken, { prompt: 'x', referenceNames: ['a.png'] }),
    /TextEncodeQwenImageEditPlus/
  );
});

test('extractImageOutputs finds the saved image', () => {
  const images = extractImageOutputs({
    outputs: { 11: { images: [{ filename: 'a.png', subfolder: 'qwen', type: 'output' }] } }
  });
  assert.equal(images.length, 1);
  assert.equal(images[0].filename, 'a.png');
  assert.deepEqual(extractImageOutputs({ outputs: {} }), []);
});

const referenceSubject = {
  kind: 'character',
  name: '苏念薇',
  description: '二十五岁，女，眉眼清冷',
  sheet: true,
  variants: [
    { id: 'default', label: '', approvedImageId: 'img-default', sheet: true },
    { id: '古装官服', label: '古装官服', sheet: true }
  ]
};

const referenceAsset = {
  id: 'c1',
  kind: 'character',
  variants: [
    { id: 'default', label: '' },
    { id: 'var-x', label: '古装官服' }
  ],
  images: [
    { id: 'img-default', variantId: 'default' },
    { id: 'img-x', variantId: 'var-x' }
  ]
};

const lookVariant = (id) => referenceSubject.variants.find((item) => item.id === id);

test('非默认造型自动借用默认造型的采用图作为参考', () => {
  const ref = resolveLookReference(referenceSubject, lookVariant('古装官服'), referenceAsset);
  assert.equal(ref.mode, 'auto');
  assert.equal(ref.image.id, 'img-default');
});

test('默认造型自身不做参考图生图', () => {
  const ref = resolveLookReference(referenceSubject, lookVariant('default'), referenceAsset);
  assert.deepEqual(ref, { image: null, mode: 'none' });
});

test('referenceDisabled 关闭自动参考，显式 id 优先', () => {
  const disabled = { ...lookVariant('古装官服'), referenceDisabled: true };
  assert.equal(resolveLookReference(referenceSubject, disabled, referenceAsset).mode, 'none');

  const manual = { ...lookVariant('古装官服'), referenceImageId: 'img-x' };
  const ref = resolveLookReference(referenceSubject, manual, referenceAsset);
  assert.equal(ref.mode, 'manual');
  assert.equal(ref.image.id, 'img-x');

  const forced = resolveLookReference(referenceSubject, disabled, referenceAsset, {
    referenceImageId: 'img-x'
  });
  assert.equal(forced.mode, 'manual');
});

test('非角色素材永远不走参考图生图', () => {
  const scene = { kind: 'scene', name: '办公室', variants: [] };
  assert.deepEqual(resolveLookReference(scene, { id: 'default' }, referenceAsset), {
    image: null,
    mode: 'none'
  });
});

test('buildEditPromptText keeps the face and asks for the new costume', () => {
  const text = buildEditPromptText(
    { ...referenceSubject, variantLabel: '古装官服', description: '青灰色官服' },
    { style: '古装职场轻喜剧', base: '换成青灰色官服，木构街署背景。' }
  );
  assert.match(text, /同一张脸/);
  assert.match(text, /不要换人/);
  assert.match(text, /不要沿用参考图里的旧服装/);
  assert.match(text, /2×3/);
  assert.match(text, /纯白背景/);
  assert.match(text, /换成青灰色官服/);
  // A custom prompt replaces the description but keeps the project style, and
  // the style leads the body so the edit does not inherit the reference's look.
  assert.match(text, /整体风格：古装职场轻喜剧/);
  assert.ok(text.indexOf('整体风格：古装职场轻喜剧') < text.indexOf('换成青灰色官服'));
});

test('buildEditPromptText falls back to the framed prompt without an override', () => {
  const text = buildEditPromptText({ ...referenceSubject, variantLabel: '古装官服' }, { style: '电影感' });
  assert.match(text, /角色：苏念薇/);
  assert.match(text, /造型：古装官服/);
  assert.match(text, /电影感/);
});

test('保存过的最终提示词再次渲染时不会重复整段编辑前言', () => {
  // The prompt textarea shows the rendered edit prompt; clicking 保存提示词
  // stores that text verbatim. Re-rendering it must not stack another wrapper.
  const subject = { ...referenceSubject, variantLabel: '仙界官服', description: '月白广袖云纹仙袍' };
  const first = buildEditPromptText(subject, {
    style: '中国3D动画电影CG渲染',
    base: '月白广袖云纹仙袍，青玉发冠与流苏长簪，衣袂无风微扬。'
  });
  const second = buildEditPromptText(subject, { style: '中国3D动画电影CG渲染', base: first });
  assert.equal(second, first);
  assert.equal((second.match(/参考图是同一角色的既有定妆资料/g) ?? []).length, 1);
  assert.equal((second.match(/整体风格：中国3D动画电影CG渲染/g) ?? []).length, 1);
  assert.match(second, /月白广袖云纹仙袍/);
});

test('character sheet prompt asks for six consistent views on white', () => {
  const prompt = buildSubjectPrompt({ kind: 'character', name: '林医生', description: '三十五岁外科医生，白大褂' });
  assert.match(prompt, /2×3/);
  assert.match(prompt, /头部正面/);
  assert.match(prompt, /全身背面/);
  assert.match(prompt, /完全一致/);
  assert.match(prompt, /林医生/);
  assert.equal(DEFAULT_SIZES.sheet.width < DEFAULT_SIZES.sheet.height, true);
});

test('scene and prop prompts rule out people and text', () => {
  const scene = buildSubjectPrompt({ kind: 'scene', name: '急诊走廊', description: '冷白灯' });
  assert.match(scene, /没有人物/);
  assert.match(scene, /寒|冷白灯/);

  const prop = buildSubjectPrompt({ kind: 'prop', name: '听诊器', description: '银色' });
  assert.match(prop, /没有文字/);
  assert.match(prop, /听诊器/);
});
