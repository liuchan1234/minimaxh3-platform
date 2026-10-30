import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDirectorMessages,
  directionSignature,
  PromptDirector,
  validateDirection
} from '../src/lib/prompt-director.js';
import { composeShotPrompt, resolveShotReferences } from '../src/lib/drama-refs.js';

const character = (id, name, extra = {}) => ({
  id,
  name,
  kind: 'character',
  description: `${name}的外形`,
  voice: `${name}的声音`,
  images: [{ id: `${id}-img-0`, storedName: `${id}-0.png`, ext: '.png' }],
  audios: [{ id: `${id}-audio-0`, storedName: `${id}-0.mp3`, ext: '.mp3' }],
  ...extra
});

const project = {
  title: '雨夜急诊',
  synopsis: '雨夜急诊',
  style: '冷色电影感',
  characters: [character('a', '苏晚'), character('b', '陆沉')]
};

const shot = (patch = {}) => ({
  id: 's1',
  index: 2,
  prompt: '走廊对峙',
  sound: '雨声',
  duration: 6,
  framing: '中近景',
  angle: '平视',
  movement: '推近',
  characterIds: ['a', 'b'],
  dialogueLines: [
    { speakerId: 'a', speakerName: '苏晚', text: '你为什么要删掉那段监控？', delivery: '低声' },
    { speakerId: 'b', speakerName: '陆沉', text: '那段监控留着，会死更多人。', delivery: '几乎气声' }
  ],
  ...patch
});

function pair(patch = {}) {
  const s = shot(patch);
  return { shot: s, refs: resolveShotReferences(project, s) };
}

const section = (content, label) => {
  const parts = content.split('\n\n');
  const index = parts.findIndex((part) => part.startsWith(label));
  return index < 0 ? null : JSON.parse(parts[index + 1]);
};

test('导演请求把台词当数据给出，只暴露 lineIndex', () => {
  const { shot: s, refs } = pair();
  const [system, user] = buildDirectorMessages({ project, shot: s, refs });

  assert.match(system.content, /drama director and H3 prompt writer/);
  assert.match(system.content, /never repeat, translate, paraphrase or invent dialogue/);
  const lines = section(user.content, 'DIALOGUE_LINES');
  assert.equal(lines.length, 2);
  assert.deepEqual(lines.map((line) => line.lineIndex), [0, 1]);
  assert.equal(lines[0].speaker, '苏晚');
  assert.equal(lines[0].text, '你为什么要删掉那段监控？');
  assert.equal(lines[0].delivery_hint, '低声');
  assert.ok(lines[0].estimated_seconds > 0);
  const subjects = section(user.content, 'SUBJECTS');
  assert.deepEqual(subjects.map((subject) => subject.key), ['character:苏晚', 'character:陆沉']);
});

test('导演稿排序、夹取时长、丢弃未知主体和台词正文', () => {
  const { shot: s, refs } = pair();
  const direction = validateDirection({
    summary: '对峙',
    tone: '克制',
    subjects: [
      { key: 'character:苏晚', attributes: ['black bun', 'white coat'] },
      { key: 'character:不存在', attributes: ['x'] }
    ],
    beats: [
      { start: 3, end: 5.7, camera: 'close-up', action: 'he steps back', performance: 'uneven', subjects: ['character:苏晚', 'character:未知'] },
      { start: 0.2, end: 1.8, camera: 'medium', action: 'she grabs his wrist', subjects: ['character:陆沉'] }
    ],
    dialogue_beats: [
      { lineIndex: 0, beatIndex: 0, at: 1.2, delivery: 'low', text: '导演改写的台词' },
      { lineIndex: 0, beatIndex: 0, at: 4 },
      { lineIndex: 1, beatIndex: 9, at: 1 }
    ],
    soundscape: 'rain',
    music: ''
  }, { shot: s, refs });

  assert.ok(direction);
  assert.deepEqual(direction.subjects.map((item) => item.key), ['character:苏晚']);
  assert.deepEqual(direction.beats.map((beat) => beat.start), [0, 3]);
  assert.equal(direction.beats[0].start, 0);
  assert.equal(direction.beats.at(-1).end, 6);
  assert.deepEqual(direction.beats[1].subjects, ['character:苏晚']);
  assert.equal(direction.dialogueBeats.length, 1);
  assert.equal(direction.dialogueBeats[0].lineIndex, 0);
  assert.equal(direction.dialogueBeats[0].at, 1.2);
  assert.equal('text' in direction.dialogueBeats[0], false);
  // A speaking character is kept visible in its beat for retention_analysis.
  assert.ok(direction.beats[0].subjects.includes('character:苏晚'));
});

test('没有有效 beat 的导演稿返回 null', () => {
  const { shot: s, refs } = pair();
  assert.equal(validateDirection({ beats: [] }, { shot: s, refs }), null);
  assert.equal(validateDirection({ beats: [{ start: 2, end: 2, action: 'x' }] }, { shot: s, refs }), null);
  assert.equal(validateDirection('nope', { shot: s, refs }), null);
});

test('导演稿输出六段、真实切镜时间轴和逐句音色归属', () => {
  const { shot: s, refs } = pair();
  const direction = validateDirection({
    summary: 'In a rain-soaked corridor, 苏晚 confronts 陆沉 about deleted footage.',
    tone: 'Cold, restrained, realistic.',
    subjects: [
      { key: 'character:苏晚', attributes: ['low black bun', 'white coat'] },
      { key: 'character:陆沉', attributes: ['damp black hair', 'navy jacket'] }
    ],
    beats: [
      { start: 0, end: 2.4, camera: 'medium close-up, eye level', action: 'she holds his wrist', performance: 'jaw tightens', subjects: ['character:苏晚', 'character:陆沉'] },
      { start: 2.4, end: 6, camera: 'over-the-shoulder medium', action: 'he twists free', performance: 'uneven breathing', subjects: ['character:苏晚', 'character:陆沉'] }
    ],
    dialogue_beats: [
      { lineIndex: 0, beatIndex: 0, at: 0.4, delivery: 'lowered voice' },
      { lineIndex: 1, beatIndex: 1, at: 2.8, delivery: 'barely above a whisper' }
    ],
    soundscape: 'rain on windows, fluorescent buzz',
    music: 'N/A'
  }, { shot: s, refs });
  assert.ok(direction);

  const prompt = composeShotPrompt(project, s, refs, { direction });
  for (const heading of ['subject_definitions:', 'summary:', 'retention_analysis:', 'detailed_description:', 'overall_soundscape:', 'non_diegetic_music:']) {
    assert.match(prompt, new RegExp(heading));
  }
  assert.match(prompt, /\[reference generation \+ audio reference\]/);
  assert.match(prompt, /preserving low black bun and white coat/);
  assert.match(prompt, /<Subject 1> \(appears in \[Shot 1\], \[Shot 2\]\)/);
  assert.match(prompt, /\[Shot 1\] At 00:00\.000/);
  assert.match(prompt, /\[Shot 2\] At 00:02\.400/);
  assert.match(prompt, /At 00:00\.400, <Subject 1> \(S1\), using the vocal identity and timbre of <Audio 1>, says, lowered voice: <d>\[Chinese\] 你为什么要删掉那段监控？<\/d>/);
  assert.match(prompt, /At 00:02\.800, <Subject 2> \(S2\), using the vocal identity and timbre of <Audio 2>, says, barely above a whisper: <d>\[Chinese\] 那段监控留着，会死更多人。<\/d>/);
  assert.equal(prompt.split('你为什么要删掉那段监控？').length - 1, 1);
  assert.equal(prompt.split('那段监控留着，会死更多人。').length - 1, 1);
  assert.doesNotMatch(prompt, /导演改写的台词/);
});

test('无效导演稿回退到与无导演稿逐字一致的老模板', () => {
  const { shot: s, refs } = pair();
  const legacy = composeShotPrompt(project, s, refs);
  const fallback = composeShotPrompt(project, s, refs, { direction: { beats: [] } });
  assert.equal(fallback, legacy);
});

test('同一角色的两句台词各挂同一音色，未分配句子按顺序落进最后一个节拍', () => {
  const s = shot({
    dialogueLines: [
      { speakerId: 'a', speakerName: '苏晚', text: '第一句。' },
      { speakerId: 'a', speakerName: '苏晚', text: '第二句。' }
    ]
  });
  const refs = resolveShotReferences(project, s);
  const direction = validateDirection({
    summary: '对峙',
    beats: [{ start: 0, end: 6, camera: 'medium', action: 'she speaks', subjects: ['character:苏晚'] }],
    dialogue_beats: [{ lineIndex: 0, beatIndex: 0, at: 0.5 }]
  }, { shot: s, refs });
  const prompt = composeShotPrompt(project, s, refs, { direction });
  assert.equal(prompt.split('第一句。').length - 1, 1);
  assert.equal(prompt.split('第二句。').length - 1, 1);
  // One speaker -> one audio clip, used by both lines; never a second voice.
  assert.equal(prompt.split('<Audio 1>').length - 1 >= 3, true);
  assert.doesNotMatch(prompt, /<Audio 2>/);
});

test('PromptDirector 失败重试一次后成功，仍失败则抛错', async () => {
  const { shot: s, refs } = pair();
  const good = JSON.stringify({
    summary: '对峙',
    beats: [{ start: 0, end: 6, camera: 'medium', action: 'she speaks', subjects: ['character:苏晚'] }],
    dialogue_beats: [{ lineIndex: 0, beatIndex: 0, at: 0.5 }]
  });
  const calls = [];
  const llm = {
    enabled: true,
    async complete({ messages, temperature }) {
      calls.push(temperature);
      return { content: calls.length === 1 ? 'not json' : good };
    }
  };
  const director = new PromptDirector({ llm, config: {} });
  const direction = await director.direct({ project, shot: s, refs });
  assert.ok(direction);
  assert.deepEqual(calls, [0.4, 0]);

  const broken = new PromptDirector({
    llm: { enabled: true, async complete() { return { content: '{}' }; } },
    config: {}
  });
  await assert.rejects(() => broken.direct({ project, shot: s, refs }), /beats/);

  const off = new PromptDirector({ llm, config: { promptDirector: false } });
  assert.equal(off.enabled, false);
  await assert.rejects(() => off.direct({ project, shot: s, refs }), /未启用/);
});

test('directionSignature 随台词和时长变化', () => {
  const first = pair();
  const same = pair();
  assert.equal(
    directionSignature(project, first.shot, first.refs),
    directionSignature(project, same.shot, same.refs)
  );
  const changedLine = pair({
    dialogueLines: [{ speakerId: 'a', speakerName: '苏晚', text: '换了一句。' }]
  });
  assert.notEqual(
    directionSignature(project, first.shot, first.refs),
    directionSignature(project, changedLine.shot, changedLine.refs)
  );
  const changedDuration = pair({ duration: 8 });
  assert.notEqual(
    directionSignature(project, first.shot, first.refs),
    directionSignature(project, changedDuration.shot, changedDuration.refs)
  );
});
