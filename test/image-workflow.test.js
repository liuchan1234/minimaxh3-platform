import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildSubjectPrompt, DEFAULT_SIZES } from '../src/lib/asset-images.js';
import { buildImagePrompt, extractImageOutputs } from '../src/lib/image-workflow.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const template = JSON.parse(
  await fsp.readFile(path.join(here, '..', 'workflows', 'qwen-image-2512-api.json'), 'utf8')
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

test('extractImageOutputs finds the saved image', () => {
  const images = extractImageOutputs({
    outputs: { 11: { images: [{ filename: 'a.png', subfolder: 'qwen', type: 'output' }] } }
  });
  assert.equal(images.length, 1);
  assert.equal(images[0].filename, 'a.png');
  assert.deepEqual(extractImageOutputs({ outputs: {} }), []);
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
