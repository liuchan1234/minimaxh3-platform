import assert from 'node:assert/strict';
import test from 'node:test';
import {
  dialogueSpeechSeconds,
  estimateSpeechSeconds,
  normalizeShotEdit,
  normalizeStoryboard,
  shotDialogueLines
} from '../src/lib/drama-schema.js';

const characters = [
  { id: 'c1', name: '苏晚', description: '医生', voice: '低沉' },
  { id: 'c2', name: '陆沉', description: '警察', voice: '沙哑' }
];

const shot = (patch = {}) => ({
  duration: 6,
  prompt: '雨夜走廊，人物快步走来',
  characters: ['苏晚'],
  sound: '雨声',
  ...patch
});

test('shotDialogueLines：新数组优先，空数组表示无台词，旧字段合成一句', () => {
  assert.deepEqual(shotDialogueLines({ dialogueLines: [] }), []);
  assert.deepEqual(
    shotDialogueLines({ dialogueLines: [{ speakerId: 'c1', text: '走吧' }] }).map((line) => line.text),
    ['走吧']
  );
  const legacy = shotDialogueLines({ dialogue: '别走', speakerId: 'c1' });
  assert.deepEqual(legacy, [{ speakerId: 'c1', speakerName: '', text: '别走', delivery: '' }]);
  // Four lines max, 60 characters each.
  const many = shotDialogueLines({
    dialogueLines: Array.from({ length: 6 }, (_, index) => ({ text: `${index}`.repeat(70) }))
  });
  assert.equal(many.length, 4);
  assert.equal(many[0].text.length, 60);
});

test('台词时长估算按 4.5 字/秒并计入句间停顿', () => {
  assert.equal(estimateSpeechSeconds(''), 0);
  assert.equal(estimateSpeechSeconds('你为什么要删掉那段监控？'), 3.3);
  assert.equal(dialogueSpeechSeconds([
    { text: '一句。' },
    { text: '又一句。' }
  ]), 2.8);
});

test('normalizeStoryboard 解析 dialogue_lines、补说话人、丢弃未知说话人', () => {
  const result = normalizeStoryboard({
    title: '测试',
    shots: [shot({
      dialogue: undefined,
      dialogue_lines: [
        { speaker: '苏晚', text: '你为什么要删掉那段监控？', delivery: '压低声音' },
        { speaker: '陆沉', text: '留着会死更多人。' },
        { speaker: '路人', text: '这句不该留下。' }
      ]
    })]
  }, { characters });

  const scene = result.shots[0];
  assert.deepEqual(scene.characterIds, ['c1', 'c2']);
  assert.deepEqual(scene.dialogueLines.map((line) => [line.speakerId, line.text, line.delivery]), [
    ['c1', '你为什么要删掉那段监控？', '压低声音'],
    ['c2', '留着会死更多人。', '']
  ]);
  assert.equal(scene.dialogue, '你为什么要删掉那段监控？\n留着会死更多人。');
  assert.equal(scene.speakerId, 'c1');
  assert.equal(result.warnings.some((warning) => warning.includes('路人')), true);
});

test('normalizeStoryboard 最多保留 4 句台词', () => {
  const result = normalizeStoryboard({
    shots: [shot({
      dialogue: undefined,
      dialogue_lines: Array.from({ length: 6 }, (_, index) => ({ speaker: '苏晚', text: `第${index}句。` }))
    })]
  }, { characters });
  assert.equal(result.shots[0].dialogueLines.length, 4);
  assert.equal(result.warnings.some((warning) => warning.includes('超过 4 句')), true);
});

test('台词太长时先拉长镜头时长，再提示说不完', () => {
  const result = normalizeStoryboard({
    shots: [shot({
      duration: 2,
      dialogue: undefined,
      dialogue_lines: [{ speaker: '苏晚', text: '删掉监控'.repeat(14) }]
    })]
  }, { characters, maxProjectSeconds: 60 });

  assert.equal(result.shots[0].duration, 12);
  assert.equal(result.warnings.some((warning) => warning.includes('延长到 12 秒')), true);
  assert.equal(result.warnings.some((warning) => warning.includes('超过单镜 12 秒上限')), true);
});

test('normalizeShotEdit 接受多句台词并校验说话人', () => {
  const edited = normalizeShotEdit({
    prompt: '走廊对峙',
    characterIds: ['c1'],
    dialogueLines: [
      { speakerId: 'c1', text: '第一句' },
      { speakerId: 'c2', text: '第二句', delivery: '低声' },
      { speakerId: 'ghost', text: '未知说话人' },
      { speakerId: 'c1', text: '' }
    ]
  }, { characters });

  assert.deepEqual(edited.dialogueLines.map((line) => [line.speakerId, line.text]), [
    ['c1', '第一句'],
    ['c2', '第二句']
  ]);
  // A speaker added by a line is bound to the shot as well.
  assert.deepEqual(edited.characterIds, ['c1', 'c2']);
  assert.equal(edited.dialogue, '第一句\n第二句');
  assert.equal(edited.speakerId, 'c1');
});

test('normalizeShotEdit 空数组表示删光台词，旧 dialogue 合成一句', () => {
  const cleared = normalizeShotEdit({
    prompt: '走廊对峙',
    characterIds: ['c1'],
    dialogueLines: []
  }, { characters, existing: { dialogueLines: [{ speakerId: 'c1', text: '旧台词' }] } });
  assert.deepEqual(cleared.dialogueLines, []);
  assert.equal(cleared.dialogue, '');

  const legacy = normalizeShotEdit({
    prompt: '走廊对峙',
    characterIds: ['c1'],
    speakerId: 'c1',
    dialogue: '旧客户端的一句台词'
  }, { characters });
  assert.deepEqual(legacy.dialogueLines, [{
    speakerId: 'c1',
    speakerName: '苏晚',
    text: '旧客户端的一句台词',
    delivery: ''
  }]);
});
