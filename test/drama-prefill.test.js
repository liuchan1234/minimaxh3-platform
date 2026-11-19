import assert from 'node:assert/strict';
import test from 'node:test';
import { buildShotPrefill, buildShotPrompt } from '../src/lib/drama-refs.js';

const character = (id, name, { images = 1, audio = false, extra = {} } = {}) => ({
  id,
  name,
  kind: 'character',
  description: `${name}的外形`,
  voice: `${name}的声音`,
  images: Array.from({ length: images }, (_, index) => ({
    id: `${id}-img-${index}`,
    storedName: index === 0 ? `${name} 定妆.png` : `${id}-${index}.png`,
    ext: '.png'
  })),
  audios: audio
    ? [{ id: `${id}-audio-0`, storedName: `${id}-0.mp3`, ext: '.mp3' }]
    : [],
  ...extra
});

function makeProject(overrides = {}) {
  return {
    id: 'p1',
    synopsis: '雨夜急诊',
    style: '冷色电影感',
    updatedAt: '2026-10-01T00:00:00.000Z',
    params: { aspect_ratio: '9:16 (Portrait)', steps: 8, seed: 7 },
    characters: [
      character('a', '苏晚', { audio: true }),
      character('b', '陆沉', { audio: true })
    ],
    ...overrides
  };
}

const shot = (patch = {}) => ({
  id: 's1',
  index: 2,
  prompt: '走廊对峙',
  sound: '雨声',
  duration: 6,
  framing: '中近景',
  characterIds: ['a', 'b'],
  dialogueLines: [
    { speakerId: 'a', speakerName: '苏晚', text: '你为什么要删掉那段监控？', delivery: '低声' },
    { speakerId: 'b', speakerName: '陆沉', text: '留着会死更多人。', delivery: '' }
  ],
  ...patch
});

test('有已保存提示词时直接取用，来源标记为 stored', () => {
  const project = makeProject();
  const s = shot({ promptFinal: 'SAVED PROMPT' });
  const prefill = buildShotPrefill(project, s);
  assert.equal(prefill.promptSource, 'stored');
  assert.equal(prefill.prompt, 'SAVED PROMPT');
  assert.equal(prefill.warnings.some((warning) => warning.includes('即时生成')), false);
  assert.deepEqual(prefill.shot, { id: 's1', index: 2, duration: 6, transition: 'cut' });
});

test('没有保存提示词时用已存导演稿即时合成并告警', () => {
  const project = makeProject();
  const s = shot({
    direction: {
      summary: 'A tense corridor confrontation.',
      beats: [{ start: 0, end: 6, camera: 'medium', action: 'she speaks', subjects: ['character:苏晚'] }],
      dialogue_beats: [{ lineIndex: 0, beatIndex: 0, at: 0.5 }]
    }
  });
  const prefill = buildShotPrefill(project, s);
  assert.equal(prefill.promptSource, 'direction');
  assert.match(prefill.prompt, /^=== SPEC ===/);
  assert.match(prefill.prompt, /0\.0–6\.0  medium\. she speaks\./);
  assert.match(prefill.prompt, /<d>\[Chinese\] 你为什么要删掉那段监控？<\/d>/);
  assert.equal(prefill.warnings.some((warning) => warning.includes('即时生成')), true);
});

test('没有导演稿时回退模板，同样即时合成', () => {
  const project = makeProject();
  const prefill = buildShotPrefill(project, shot());
  assert.equal(prefill.promptSource, 'composed');
  assert.match(prefill.prompt, /^=== SPEC ===/);
  assert.match(prefill.prompt, /=== SUBJECT DEFINITIONS ===/);
  const legacy = buildShotPrompt(project, shot()).promptFinal;
  assert.equal(prefill.prompt, legacy);
});

test('图片按 Picture 顺序、URL 编码、mime 正确', () => {
  const project = makeProject();
  const prefill = buildShotPrefill(project, shot());
  assert.deepEqual(prefill.images.map((image) => image.picture), [1, 2]);
  assert.deepEqual(prefill.images.map((image) => image.subjectName), ['苏晚', '陆沉']);
  assert.equal(
    prefill.images[0].url,
    `/api/characters/a/images/${encodeURIComponent('苏晚 定妆.png')}`
  );
  assert.match(prefill.images[0].url, /%E8%8B%8F/);
  assert.equal(prefill.images[0].mime, 'image/png');
  assert.equal(prefill.images[0].name.endsWith('.png'), true);
});

test('每个说话人只载入自己的音频，编号按首次出场', () => {
  const project = makeProject();
  const prefill = buildShotPrefill(project, shot());
  assert.deepEqual(prefill.audios.map((audio) => audio.audioNumber), [1, 2]);
  assert.deepEqual(prefill.audios.map((audio) => audio.subjectName), ['苏晚', '陆沉']);
  assert.equal(prefill.audios[0].url, '/api/characters/a/audios/a-0.mp3');
  assert.equal(prefill.audios[0].mime, 'audio/mpeg');
  assert.deepEqual(
    prefill.dialogueLines.map((line) => [line.speakerName, line.audioNumber]),
    [['苏晚', 1], ['陆沉', 2]]
  );
});

test('同一角色说多句只载入一条音频', () => {
  const project = makeProject();
  const prefill = buildShotPrefill(project, shot({
    dialogueLines: [
      { speakerId: 'a', speakerName: '苏晚', text: '第一句。' },
      { speakerId: 'a', speakerName: '苏晚', text: '第二句。' }
    ]
  }));
  assert.equal(prefill.audios.length, 1);
  assert.deepEqual(prefill.dialogueLines.map((line) => line.audioNumber), [1, 1]);
});

test('没有说话人音频时 audios 为空，不借别人的音频', () => {
  const project = makeProject({
    characters: [character('a', '苏晚'), character('b', '陆沉', { audio: true })]
  });
  const prefill = buildShotPrefill(project, shot());
  assert.deepEqual(prefill.audios.map((audio) => audio.subjectName), ['陆沉']);
  assert.equal(prefill.audios[0].audioNumber, 1);
  assert.deepEqual(prefill.dialogueLines.map((line) => line.audioNumber), [null, 1]);
});

test('无台词镜头不载入音频', () => {
  const project = makeProject();
  const prefill = buildShotPrefill(project, shot({ dialogueLines: [] }));
  assert.deepEqual(prefill.audios, []);
  assert.deepEqual(prefill.dialogueLines, []);
});

test('参数带上本镜时长与种子，其余继承项目', () => {
  const project = makeProject();
  const prefill = buildShotPrefill(project, shot({ duration: 9, seed: 424242 }));
  assert.equal(prefill.params.duration, 9);
  assert.equal(prefill.params.seed, 424242);
  // Legacy label is normalized to the value ComfyUI accepts.
  assert.equal(prefill.params.aspect_ratio, '9:16 (Portrait Widescreen)');
  assert.equal(prefill.params.steps, 8);
});

test('资产或时间漂移会标记 stale，未改则不是', () => {
  const project = makeProject();
  const s = shot();
  const assets = buildShotPrompt(project, s).assets;
  const stored = shot({
    promptFinal: 'SAVED',
    promptAssets: assets,
    promptUpdatedAt: '2026-10-01T00:00:00.000Z'
  });
  assert.equal(buildShotPrefill(project, stored).stale, false);

  // A newer image on the same character changes the picture set.
  const grown = makeProject({
    characters: [character('a', '苏晚', { audio: true, images: 2 }), character('b', '陆沉', { audio: true })],
    updatedAt: '2026-10-01T00:00:00.000Z'
  });
  assert.equal(buildShotPrefill(grown, stored).stale, true);

  const newer = makeProject({ updatedAt: '2026-10-02T00:00:00.000Z' });
  assert.equal(buildShotPrefill(newer, stored).stale, true);
});

test('老 promptAssets 没有 imageIds 时不误报过期', () => {
  const project = makeProject();
  const legacyAssets = buildShotPrompt(project, shot()).assets.map(({ imageIds, ...rest }) => rest);
  const s = shot({
    promptFinal: 'SAVED',
    promptAssets: legacyAssets,
    promptUpdatedAt: '2026-10-01T00:00:00.000Z'
  });
  // Same picture count per character, so the numbering is unchanged; only the
  // underlying image ids differ. Legacy records never compared ids.
  const replaced = makeProject({
    characters: [
      character('a', '苏晚', { audio: true, extra: { images: [{ id: 'a-new-0', storedName: 'new.png', ext: '.png' }] } }),
      character('b', '陆沉', { audio: true })
    ]
  });
  assert.equal(buildShotPrefill(replaced, s).stale, false);
});

test('连续性镜头提示单镜工作台缺少上一镜末帧', () => {
  const project = makeProject();
  const prefill = buildShotPrefill(project, shot({ transition: 'continuous' }));
  assert.equal(prefill.shot.transition, 'continuous');
  assert.equal(prefill.warnings.some((warning) => warning.includes('上一镜末帧')), true);
});

test('预填只读，不修改项目和镜头', () => {
  const project = makeProject();
  const s = shot();
  const before = JSON.stringify({ project, s });
  buildShotPrefill(project, s);
  assert.equal(JSON.stringify({ project, s }), before);
});

test('返回项目 id 与台词正文，供单镜页校对', () => {
  const project = makeProject();
  const prefill = buildShotPrefill(project, shot());
  assert.equal(prefill.projectId, 'p1');
  assert.deepEqual(prefill.dialogueLines.map((line) => line.text), [
    '你为什么要删掉那段监控？',
    '留着会死更多人。'
  ]);
});
