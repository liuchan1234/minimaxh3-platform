import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import test from 'node:test';
import { ASPECT_FALLBACK, buildPrompt, canonicalAspect, extractVideoOutputs, normalizeParams, validatePrompt } from '../src/lib/workflow.js';

const template = JSON.parse(await fsp.readFile(new URL('../workflows/api-base.json', import.meta.url), 'utf8'));

const job = (overrides = {}) => ({
  prompt: '测试提示词',
  params: {},
  jobId: 'abcdef12-3456-7890',
  images: [],
  audios: [],
  video: null,
  ...overrides
});

const refKeys = (graph, prefix) =>
  Object.keys(graph['265'].inputs).filter((key) => key.startsWith(prefix));

test('模板自带的三张参考图会被清空', () => {
  const { prompt } = buildPrompt(template, job());
  assert.equal(prompt['49'], undefined);
  assert.equal(prompt['50'], undefined);
  assert.equal(prompt['51'], undefined);
  assert.deepEqual(refKeys(prompt, 'ref_images.'), []);
  assert.equal(validatePrompt(prompt), null);
});

test('模板本身不被修改', () => {
  buildPrompt(template, job({ images: ['a.png'] }));
  assert.ok(template['49']);
  assert.ok(template['265'].inputs['ref_images.ref_image_0']);
});

test('1 张参考图接到 265 的 ref_image_0', () => {
  const { prompt } = buildPrompt(template, job({ images: ['a.png'] }));
  const link = prompt['265'].inputs['ref_images.ref_image_0'];
  assert.deepEqual(link, ['500', 0]);
  assert.equal(prompt['500'].class_type, 'LoadImage');
  assert.equal(prompt['500'].inputs.image, 'a.png');
  assert.equal(validatePrompt(prompt), null);
});

test('9 张参考图编号连续', () => {
  const images = Array.from({ length: 9 }, (_, i) => `img${i}.png`);
  const { prompt } = buildPrompt(template, job({ images }));
  const keys = refKeys(prompt, 'ref_images.').sort();
  assert.equal(keys.length, 9);
  assert.deepEqual(keys, images.map((_, i) => `ref_images.ref_image_${i}`).sort());
  assert.equal(prompt['265'].inputs['ref_images.ref_image_8'][0], '508');
  assert.equal(validatePrompt(prompt), null);
});

test('超过 9 张参考图直接拒绝', () => {
  assert.throws(() => buildPrompt(template, job({ images: new Array(10).fill('x.png') })), /最多 9 张/);
});

test('3 个音频接到 ref_audio_0..2', () => {
  const { prompt } = buildPrompt(template, job({ audios: ['a.mp3', 'b.wav', 'c.flac'] }));
  assert.deepEqual(prompt['265'].inputs['ref_audios.ref_audio_2'], ['602', 0]);
  assert.equal(prompt['600'].class_type, 'LoadAudio');
  assert.equal(prompt['600'].inputs.audio, 'a.mp3');
  assert.equal(validatePrompt(prompt), null);
});

test('1 个视频接到 ref_video_0', () => {
  const { prompt } = buildPrompt(template, job({ video: 'clip.mp4' }));
  assert.deepEqual(prompt['265'].inputs['ref_videos.ref_video_0'], ['700', 0]);
  assert.equal(prompt['700'].class_type, 'VHS_LoadVideo');
  assert.equal(prompt['700'].inputs.video, 'clip.mp4');
  assert.equal(prompt['700'].inputs.force_rate, 0);
  assert.equal(validatePrompt(prompt), null);
});

test('三种素材可以同时使用，ID 不冲突', () => {
  const { prompt } = buildPrompt(template, job({
    images: ['a.png', 'b.png'],
    audios: ['c.mp3'],
    video: 'd.mp4'
  }));
  const ids = Object.keys(prompt);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(validatePrompt(prompt), null);
});

test('megapixels 1.5 被压到 1.0', () => {
  const { prompt, params } = buildPrompt(template, job({ params: { megapixels: 1.5 } }));
  assert.equal(params.megapixels, 1.0);
  assert.equal(prompt['252'].inputs.megapixels, 1.0);
  assert.equal(prompt['252'].inputs.multiple, 32);
});

test('时长越界被夹到 2–12 秒', () => {
  assert.equal(buildPrompt(template, job({ params: { duration: 99 } })).prompt['259'].inputs.value, 12);
  assert.equal(buildPrompt(template, job({ params: { duration: 15 } })).prompt['259'].inputs.value, 12);
  assert.equal(buildPrompt(template, job({ params: { duration: 0 } })).prompt['259'].inputs.value, 2);
  assert.equal(buildPrompt(template, job({ params: { duration: 7 } })).prompt['259'].inputs.value, 7);
});

test('参数覆盖落到正确的节点上', () => {
  const { prompt, params } = buildPrompt(template, job({
    params: { aspect_ratio: '9:16 (Portrait)', steps: 20, scheduler: 'beta', sampler: 'dpmpp_2m', seed: 42, lora1: 1.1, lora2: 0, tau: 2.2 }
  }));
  assert.equal(prompt['252'].inputs.aspect_ratio, '9:16 (Portrait Widescreen)');
  assert.equal(prompt['261'].inputs.steps, 20);
  assert.equal(prompt['261'].inputs.scheduler, 'beta');
  assert.equal(prompt['255'].inputs.sampler_name, 'dpmpp_2m');
  assert.equal(prompt['397'].inputs.seed, 42);
  assert.equal(prompt['53'].inputs.strength_model, 1.1);
  assert.equal(prompt['400'].inputs.strength_model, 0);
  assert.equal(prompt['332'].inputs['selection.tau'], 2.2);
  assert.equal(prompt['364'].inputs.filename_prefix, 'H3_abcdef12_');
  assert.equal(params.seed, 42);
});

test('画幅按比例映射到 ComfyUI 的枚举值', () => {
  // Labels stored by older projects use different suffix wording; ComfyUI
  // rejects anything outside its enum and silently drops the output.
  assert.equal(canonicalAspect('9:16 (Portrait)'), '9:16 (Portrait Widescreen)');
  assert.equal(canonicalAspect('3:4 (Portrait)'), '3:4 (Portrait Standard)');
  assert.equal(canonicalAspect('2:3 (Portrait)'), '2:3 (Portrait Photo)');
  assert.equal(canonicalAspect('3:2 (Landscape)'), '3:2 (Photo)');
  assert.equal(canonicalAspect('21:9 (Cinematic)'), '21:9 (Ultrawide)');
  assert.equal(canonicalAspect('16:9 (Widescreen)'), '16:9 (Widescreen)');
  assert.equal(canonicalAspect('unknown'), '16:9 (Widescreen)');
  assert.equal(normalizeParams({ aspect_ratio: '9:16 (Portrait)' }).aspect_ratio, '9:16 (Portrait Widescreen)');
  for (const label of ASPECT_FALLBACK) assert.equal(canonicalAspect(label), label);
});

test('留空种子每次随机', () => {
  const a = normalizeParams({}).seed;
  const b = normalizeParams({ seed: 'random' }).seed;
  assert.notEqual(a, b);
  assert.ok(Number.isInteger(a));
});

test('空提示词被拒绝', () => {
  assert.throws(() => buildPrompt(template, job({ prompt: '   ' })), /提示词不能为空/);
});

test('悬空引用能被发现', () => {
  const { prompt } = buildPrompt(template, job({ images: ['a.png'] }));
  delete prompt['500'];
  assert.match(validatePrompt(prompt), /悬空引用/);
});

test('占位媒体节点能被发现', () => {
  const { prompt } = buildPrompt(template, job({ images: ['a.png'] }));
  prompt['500'].inputs.image = 'None';
  assert.match(validatePrompt(prompt), /空占位/);
});

test('媒体槽位不连续能被发现', () => {
  const { prompt } = buildPrompt(template, job({ images: ['a.png'] }));
  prompt['265'].inputs['ref_images.ref_image_1'] = prompt['265'].inputs['ref_images.ref_image_0'];
  delete prompt['265'].inputs['ref_images.ref_image_0'];
  assert.match(validatePrompt(prompt), /不连续/);
});

test('extractVideoOutputs 从 VHS 的 gifs 取片', () => {
  const outputs = extractVideoOutputs({
    outputs: { '364': { gifs: [{ filename: 'H3_x_00001.mp4', subfolder: '', type: 'output' }] } }
  });
  assert.equal(outputs.length, 1);
  assert.equal(outputs[0].filename, 'H3_x_00001.mp4');
  assert.deepEqual(extractVideoOutputs({ outputs: {} }), []);
  assert.deepEqual(extractVideoOutputs(null), []);
});
