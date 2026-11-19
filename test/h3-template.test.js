import assert from 'node:assert/strict';
import test from 'node:test';
import {
  H3_TEMPLATE_VERSION,
  MAX_PROMPT_CHARS,
  composeH3Prompt,
  h3DialogueWindows,
  h3Lens,
  h3PictureRange,
  h3Ratio,
  h3Take,
  h3Timestamp,
  modelFromDirection,
  modelFromLegacy,
  renderH3Prompt
} from '../src/lib/h3-template.js';

const project = (patch = {}) => ({
  title: '测试剧',
  synopsis: '雨夜急诊',
  style: '冷色电影感',
  params: { aspect_ratio: '9:16 (Portrait Widescreen)' },
  ...patch
});

const shot = (patch = {}) => ({
  id: 's1',
  index: 1,
  prompt: '走廊对峙',
  mood: '压抑克制',
  sound: '雨声',
  duration: 6,
  ...patch
});

const refs = (patch = {}) => ({
  subjects: [{
    key: 'character:苏晚',
    kind: 'character',
    name: '苏晚',
    description: '苏晚的外形',
    sheet: false,
    sheetViews: [],
    cropView: null,
    pictureStart: 1,
    pictureEnd: 2
  }],
  audios: [],
  dialogueLines: [],
  ...patch
});

const headed = (prompt) => prompt.split('\n').filter((line) => line.startsWith('=== '));

test('SPEC 从项目和镜头派生时长、画幅、运镜和焦距', () => {
  assert.equal(h3Ratio(project()), '9:16');
  assert.equal(h3Ratio(project({ params: {} })), '16:9');
  assert.equal(h3Ratio(project({ params: { aspect_ratio: '21:9 (Cinema)' } })), '21:9');

  assert.equal(h3Take(shot()), 'single continuous take, locked-off camera');
  assert.equal(h3Take(shot({ movement: '固定' })), 'single continuous take, locked-off camera');
  assert.equal(h3Take(shot({ movement: '推近' })), 'single continuous take, dolly in');
  assert.equal(h3Take(shot({ movement: '未知运镜' })), 'single continuous take, 未知运镜');

  assert.equal(h3Lens({ look: { lens: 'A 35mm lens, shallow depth of field.' } }), '35mm');
  assert.equal(h3Lens({ look: { lens: '105 mm macro' } }), '105mm');
  assert.equal(h3Lens({ look: { lens: 'wide angle' } }), '');
  assert.equal(h3Lens({ look: { lens: '500mm telephoto' } }), '');
});

test('时间戳与图片区间格式', () => {
  assert.equal(h3Timestamp(0), '00:00.000');
  assert.equal(h3Timestamp(1.8), '00:01.800');
  assert.equal(h3Timestamp(72.45), '01:12.450');
  assert.equal(h3PictureRange({ pictureStart: 1, pictureEnd: 1 }), '<Picture 1>');
  assert.equal(h3PictureRange({ pictureStart: 1, pictureEnd: 2 }), '<Picture 1> to <Picture 2>');
});

test('对话时间窗：无台词、默认位置、导演给定、重叠顺延、末尾夹取', () => {
  assert.deepEqual(h3DialogueWindows(refs(), null, 6), []);

  const one = h3DialogueWindows(refs({
    dialogueLines: [{ index: 0, subjectNumber: 1, audioNumber: null, text: '你走吧', delivery: '' }]
  }), null, 6);
  assert.equal(one.length, 1);
  assert.equal(one[0].start, 0.3);
  assert.equal(one[0].end, 1.6);

  const directed = h3DialogueWindows(refs({
    dialogueLines: [
      { index: 0, subjectNumber: 1, audioNumber: null, text: '第一句。', delivery: '' },
      { index: 1, subjectNumber: 1, audioNumber: null, text: '第二句。', delivery: '' }
    ]
  }), {
    dialogueBeats: [
      { lineIndex: 0, at: 0.5, delivery: 'lowered voice' },
      { lineIndex: 1, at: 0.8, delivery: 'whisper' }
    ]
  }, 6);
  assert.equal(directed[0].start, 0.5);
  assert.equal(directed[0].delivery, 'lowered voice');
  // The second line cannot overlap the first; it is pushed behind it.
  assert.ok(directed[1].start >= directed[0].end + 0.2);
  assert.equal(directed[1].delivery, 'whisper');

  const clamped = h3DialogueWindows(refs({
    dialogueLines: [{ index: 0, subjectNumber: 1, audioNumber: null, text: '这句台词很长很长很长很长很长很长', delivery: '' }]
  }), { dialogueBeats: [{ lineIndex: 0, at: 5.5 }] }, 6);
  assert.equal(clamped[0].end, 6);
  assert.ok(clamped[0].end > clamped[0].start);
});

test('八段固定顺序，最后一行是中文禁令', () => {
  const prompt = composeH3Prompt(modelFromLegacy(project(), shot(), refs({
    dialogueLines: [{ index: 0, subjectNumber: 1, audioNumber: null, text: '你走吧', delivery: '' }]
  })));
  assert.deepEqual(headed(prompt), [
    '=== SPEC ===',
    '=== SUBJECT DEFINITIONS ===',
    '=== CONTENT ===',
    '=== RETENTION ===',
    '=== STYLE ===',
    '=== SHOT 1 (0.0–6.0s) ===',
    '=== SOUND ===',
    '=== HARD CONSTRAINTS ==='
  ]);
  assert.match(prompt, /\n除了角色台词外，不许有中文$/);
  assert.match(prompt, /=== SPEC ===\nDuration: 6s \| Ratio: 9:16 \| Shot: single continuous take, locked-off camera\n/);
});

test('legacy 兜底保留源文本，但结构仍是新模板', () => {
  const prompt = composeH3Prompt(modelFromLegacy(project(), shot(), refs()));
  assert.match(prompt, /=== CONTENT ===\n雨夜急诊/);
  assert.match(prompt, /Performance tone: 压抑克制/);
  assert.match(prompt, /Visual style: 冷色电影感/);
  assert.match(prompt, /0\.0–6\.0  走廊对峙\. 压抑克制\./);
  assert.match(prompt, /Diegetic: 雨声/);
  assert.doesNotMatch(prompt, /subject_definitions:|overall_soundscape:|non_diegetic_music:/);
});

test('导演稿驱动英文描述：属性、look、阶段和台词时间窗', () => {
  const direction = {
    formatVersion: H3_TEMPLATE_VERSION,
    summary: 'A tense corridor confrontation.',
    tone: 'Cold and restrained.',
    look: {
      lens: '35mm, shallow focus',
      lighting: 'low-key tungsten',
      color: 'desaturated teal',
      production_design: 'scuffed linoleum'
    },
    subjects: [{ key: 'character:苏晚', attributes: ['low black bun', 'white coat'] }],
    beats: [
      { start: 0, end: 2.5, camera: 'medium close-up', action: 'she holds his wrist', performance: 'jaw tight', subjects: ['character:苏晚'] },
      { start: 2.5, end: 6, camera: 'over-the-shoulder', action: 'he twists free', performance: 'uneven breathing', subjects: ['character:苏晚'] }
    ],
    dialogueBeats: [{ lineIndex: 0, at: 0.4, delivery: 'lowered voice' }],
    soundscape: 'rain on windows',
    music: 'N/A'
  };
  const directedRefs = refs({
    audios: [{ audioNumber: 1, subjectKey: 'character:苏晚' }],
    dialogueLines: [{
      index: 0,
      subjectNumber: 1,
      audioNumber: 1,
      text: '你走吧',
      delivery: ''
    }]
  });
  const prompt = composeH3Prompt(modelFromDirection(project(), shot(), directedRefs, direction));

  assert.match(prompt, /\| Lens: 35mm/);
  assert.match(prompt, /low black bun and white coat\. Face, hair, body shape and costume/);
  assert.match(prompt, /Lens: 35mm, shallow focus\n/);
  assert.match(prompt, /Lighting: low-key tungsten\n/);
  assert.match(prompt, /Color grade: desaturated teal\n/);
  assert.match(prompt, /Production design: scuffed linoleum\n/);
  assert.match(prompt, /0\.0–2\.5  medium close-up\. she holds his wrist\. jaw tight\./);
  assert.match(prompt, /2\.5–6\.0  over-the-shoulder\. he twists free\. uneven breathing\./);
  assert.match(prompt, /At 00:00\.400–00:01\.700, <Subject 1> says, lowered voice, using the vocal identity and timbre of <Audio 1>: <d>\[Chinese\] 你走吧<\/d>/);
  assert.equal(prompt.split('你走吧').length - 1, 1);
  // Only the dialogue is Chinese in the directed path.
  const outsideDialogue = prompt
    .replace(/<d>\[Chinese\][^<]*<\/d>/g, '')
    .replace('\n除了角色台词外，不许有中文', '');
  assert.doesNotMatch(outsideDialogue, /[㐀-鿿]/);
});

test('角色板、场景和道具用各自的英文措辞', () => {
  const sheet = refs({
    subjects: [
      {
        key: 'character:d',
        kind: 'character',
        name: '医生',
        description: '',
        sheet: true,
        sheetViews: ['head_front', 'body_front'],
        cropView: 'head_front',
        pictureStart: 1,
        pictureEnd: 1
      },
      {
        key: 'scene:hall',
        kind: 'scene',
        name: '走廊',
        description: 'cold corridor',
        sheet: false,
        sheetViews: [],
        cropView: null,
        pictureStart: 2,
        pictureEnd: 2
      },
      {
        key: 'prop:file',
        kind: 'prop',
        name: '病历夹',
        description: 'worn folder',
        sheet: false,
        sheetViews: [],
        cropView: null,
        pictureStart: 3,
        pictureEnd: 3
      }
    ]
  });
  const prompt = renderH3Prompt(modelFromLegacy(project(), shot(), sheet));
  assert.match(prompt, /use ONLY the head front view, ignore the other five views/);
  assert.match(prompt, /location reference from <Picture 2>: cold corridor\./);
  assert.match(prompt, /<Subject 2>: fully preserved — layout, architecture/);
  assert.match(prompt, /prop reference from <Picture 3>: worn folder\./);
  assert.match(prompt, /<Subject 3>: fully preserved — shape, color, material/);
});

test('anchor 和 continuity 说明落在 SUBJECT DEFINITIONS / RETENTION / SHOT 段', () => {
  const model = modelFromLegacy(project(), shot(), refs(), { anchorPicture: 4, continuity: true });
  const prompt = composeH3Prompt(model);
  assert.match(prompt, /<Picture 4> is the last frame of the previous shot in the same scene/);
  assert.match(prompt, /<Picture 4>: opening frame only/);
  assert.match(prompt, /The first frame of this shot must match <Picture 4> in framing/);
  assert.match(prompt, /ref_video_0 is the previous clip/);
  const shotSection = prompt.slice(prompt.indexOf('=== SHOT 1'), prompt.indexOf('=== SOUND ==='));
  assert.match(shotSection, /ref_video_0/);
});

test('超长提示词压缩后仍保留 SOUND 和 HARD CONSTRAINTS', () => {
  const model = modelFromLegacy(project(), shot({ prompt: 'x'.repeat(20_000), mood: 'y'.repeat(2000) }), refs());
  const prompt = composeH3Prompt(model);
  assert.ok(prompt.length <= MAX_PROMPT_CHARS);
  assert.match(prompt, /=== SOUND ===/);
  assert.match(prompt, /=== HARD CONSTRAINTS ===/);
  assert.match(prompt, /\n除了角色台词外，不许有中文$/);
  assert.equal(prompt.split('=== HARD CONSTRAINTS ===').length - 1, 1);
});

test('没有台词时 HARD CONSTRAINTS 明确禁止说话', () => {
  const prompt = composeH3Prompt(modelFromLegacy(project(), shot(), refs()));
  assert.match(prompt, /This shot contains no human speech: there are no <d> tags\./);
  assert.doesNotMatch(prompt, /\[Chinese\]/);
  assert.match(prompt, /=== HARD CONSTRAINTS ===/);
});
