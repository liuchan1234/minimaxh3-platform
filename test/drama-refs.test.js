import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildShotPrompt,
  characterUploadName,
  composeShotPrompt,
  resolveShotReferences,
  sceneKeys,
  sheetViewForShot,
  shotSubjects
} from '../src/lib/drama-refs.js';

const character = (id, name, count = 2, extra = {}) => ({
  id,
  name,
  kind: 'character',
  description: `${name}的外形`,
  voice: `${name}的声音`,
  images: Array.from({ length: count }, (_, index) => ({
    id: `${id}-img-${index}`,
    storedName: `${id}-${index}.png`,
    ext: '.png'
  })),
  ...extra
});

const project = {
  synopsis: '雨夜急诊',
  style: '冷色电影感',
  characters: [
    character('a', '苏晚'),
    character('b', '陆沉'),
    character('c', '路人', 1)
  ]
};

const shot = (patch = {}) => ({
  id: 's1',
  index: 2,
  prompt: '走廊对峙',
  dialogue: '你走吧',
  sound: '雨声',
  duration: 6,
  characterIds: ['a', 'b'],
  ...patch
});

test('两角色各分配两张参考图，编号连续', () => {
  const refs = resolveShotReferences(project, shot());
  assert.equal(refs.images.length, 4);
  assert.deepEqual(refs.images.map((image) => image.characterId), ['a', 'a', 'b', 'b']);
  assert.deepEqual(
    refs.subjects.map((subject) => [subject.name, subject.pictureStart, subject.pictureEnd]),
    [['苏晚', 1, 2], ['陆沉', 3, 4]]
  );
});

test('图片上限 3 时先保证人人一张', () => {
  const refs = resolveShotReferences(project, shot({ characterIds: ['a', 'b', 'c'] }), { maxImages: 3 });
  assert.equal(refs.images.length, 3);
  assert.deepEqual(refs.images.map((image) => image.characterId), ['a', 'b', 'c']);
  assert.deepEqual(refs.subjects.map((subject) => subject.pictureEnd), [1, 2, 3]);
});

test('镜头没指定角色时用第一个有图角色兜底', () => {
  const refs = resolveShotReferences(project, shot({ characterIds: [] }));
  assert.deepEqual(refs.characterIds, ['a']);
  assert.equal(refs.warnings.length, 1);
});

test('没有图片的资产被跳过并记 warning', () => {
  const withEmpty = {
    ...project,
    characters: [character('a', '苏晚', 0), character('b', '陆沉', 1)]
  };
  const refs = resolveShotReferences(withEmpty, shot({ characterIds: ['a', 'b'] }));
  assert.deepEqual(refs.characterIds, ['b']);
  assert.equal(refs.images.length, 1);
  assert.equal(refs.warnings.some((warning) => warning.includes('还没有图片')), true);
});

test('composeShotPrompt 使用 Subject / Picture 编号和六段式结构', () => {
  const refs = resolveShotReferences(project, shot());
  const prompt = composeShotPrompt(project, shot(), refs);

  assert.match(prompt, /subject_definitions:/);
  assert.match(prompt, /<Subject 1> is 苏晚 from <Picture 1> 至 <Picture 2>/);
  assert.match(prompt, /<Subject 2> is 陆沉 from <Picture 3> 至 <Picture 4>/);
  assert.match(prompt, /summary:/);
  assert.match(prompt, /retention_analysis:/);
  assert.match(prompt, /\[Shot 1\]/);
  assert.match(prompt, /<d>\[Chinese\] 你走吧<\/d>/);
  assert.match(prompt, /overall_soundscape:/);
  assert.match(prompt, /雨声/);
  assert.match(prompt, /non_diegetic_music:/);
  assert.doesNotMatch(prompt, /S3/);
});

test('summary 带景别/机位且不重复句号', () => {
  const withPeriod = { ...project, synopsis: '雨夜急诊。' };
  const framed = shot({ framing: '中景', angle: '平视' });
  const prompt = composeShotPrompt(withPeriod, framed, resolveShotReferences(withPeriod, framed));
  assert.match(prompt, /\[reference generation\] 雨夜急诊。本镜 6 秒，中景，平视/);
  assert.doesNotMatch(prompt, /。。/);
});

test('单张图片只写一个 Picture', () => {
  const refs = resolveShotReferences(project, shot({ characterIds: ['c'] }), { perCharacter: 2 });
  const prompt = composeShotPrompt(project, shot({ characterIds: ['c'] }), refs);
  assert.match(prompt, /<Subject 1> is 路人 from <Picture 1>/);
  assert.doesNotMatch(prompt, /Picture 1> 至/);
});

test('六视图角色板是一张图，提示词说明视图用法', () => {
  const sheet = character('d', '医生', 1, {
    sheetLayout: '2x3',
    sheetViews: ['head_front', 'head_three_quarter', 'head_back', 'body_front', 'body_three_quarter', 'body_back']
  });
  const sheetProject = { ...project, characters: [sheet] };
  const refs = resolveShotReferences(sheetProject, shot({ characterIds: ['d'] }));
  const prompt = composeShotPrompt(sheetProject, shot({ characterIds: ['d'] }), refs);
  assert.match(prompt, /six-view character sheet/);
  assert.match(prompt, /body three-quarter/);
});

test('场景作为独立资产参与编号', () => {
  const scene = {
    id: 'scene1',
    name: '急诊走廊',
    kind: 'scene',
    description: '冷白灯管，尽头是抢救室',
    images: [{ id: 'sc-1', storedName: 'scene.png', ext: '.png' }],
    sheetLayout: '',
    sheetViews: []
  };
  const withScene = {
    ...project,
    characters: [character('a', '苏晚', 1), scene],
    assetPlan: {
      subjects: [
        { key: 'character:苏晚', kind: 'character', name: '苏晚', libraryId: 'a' },
        {
          key: 'scene:急诊走廊',
          kind: 'scene',
          name: '急诊走廊',
          libraryId: 'scene1',
          requiredViews: ['wide_establishing', 'medium']
        }
      ]
    }
  };
  const sceneShot = shot({
    characterIds: ['a'],
    subjectKeys: ['character:苏晚', 'scene:急诊走廊']
  });
  const subjects = shotSubjects(withScene, sceneShot);
  assert.deepEqual(subjects.map((subject) => subject.name), ['苏晚', '急诊走廊']);
  const refs = resolveShotReferences(withScene, sceneShot);
  const prompt = composeShotPrompt(withScene, sceneShot, refs);
  assert.match(prompt, /<Subject 2> is the scene 急诊走廊 from <Picture 2>/);
  assert.match(prompt, /wide establishing/);
});

test('按景别为六视图角色板挑单视图', () => {
  assert.equal(sheetViewForShot({ framing: '特写' }), 'head_front');
  assert.equal(sheetViewForShot({ framing: '中近景' }), 'head_three_quarter');
  assert.equal(sheetViewForShot({ framing: '近景' }), 'head_three_quarter');
  assert.equal(sheetViewForShot({ framing: '中景' }), 'body_three_quarter');
  assert.equal(sheetViewForShot({ framing: '全景' }), 'body_front');
  assert.equal(sheetViewForShot({ framing: 'medium close-up' }), 'head_three_quarter');
  assert.equal(sheetViewForShot({ framing: '' }), null);
  assert.equal(sheetViewForShot({ framing: '跟拍' }), null);
});

test('机位在角色背后时改用背面视图', () => {
  assert.equal(sheetViewForShot({ framing: '特写', angle: '背面' }), 'head_back');
  assert.equal(sheetViewForShot({ framing: '中景', angle: '背拍' }), 'body_back');
  assert.equal(sheetViewForShot({ framing: '全景', angle: '背面' }), 'body_back');
  // Over-the-shoulder still shows the face, so it stays front-facing.
  assert.equal(sheetViewForShot({ framing: '特写', angle: '过肩' }), 'head_front');
});

test('运镜和表演情绪写进提示词', () => {
  const prompt = composeShotPrompt(project, shot({ movement: '推近', mood: '压抑克制' }), resolveShotReferences(project, shot()));
  assert.match(prompt, /本镜 6 秒/);
  assert.match(prompt, /推近/);
  assert.match(prompt, /镜头运动：推近（dolly in）/);
  assert.match(prompt, /表演情绪：压抑克制/);

  // Unknown movement text still reaches the prompt, just without an English term.
  const custom = composeShotPrompt(
    project,
    shot({ movement: '缓慢横移' }),
    resolveShotReferences(project, shot())
  );
  assert.match(custom, /镜头运动：缓慢横移。/);
});

test('裁切开启时角色板只引用对应单元格，并在提示词里说明', () => {
  const sheet = character('d', '医生', 1, {
    sheetLayout: '2x3',
    sheetViews: ['head_front', 'head_three_quarter', 'head_back', 'body_front', 'body_three_quarter', 'body_back']
  });
  const sheetProject = { ...project, characters: [sheet] };
  const framed = shot({ characterIds: ['d'], framing: '近景' });

  const cropped = resolveShotReferences(sheetProject, framed, { cropSheet: true });
  assert.equal(cropped.subjects[0].cropView, 'head_three_quarter');
  assert.equal(cropped.subjects[0].cropCell, 1);
  assert.equal(cropped.images[0].cropCell, 1);
  const prompt = composeShotPrompt(sheetProject, framed, cropped);
  assert.match(prompt, /cropped from a 2x3 six-view character sheet/);
  assert.match(prompt, /head three-quarter view/);

  // Crop off (or no framing) keeps the whole sheet.
  const whole = resolveShotReferences(sheetProject, framed);
  assert.equal(whole.subjects[0].cropView, null);
  assert.match(composeShotPrompt(sheetProject, framed, whole), /one 2x3 six-view character sheet/);

  const noFraming = resolveShotReferences(sheetProject, shot({ characterIds: ['d'] }), { cropSheet: true });
  assert.equal(noFraming.subjects[0].cropView, null);
});

test('非角色板图片不会被裁切', () => {
  const single = character('e', '路人', 1);
  const singleProject = { ...project, characters: [single] };
  const refs = resolveShotReferences(singleProject, shot({ characterIds: ['e'], framing: '特写' }), {
    cropSheet: true
  });
  assert.equal(refs.subjects[0].cropView, null);
  assert.equal(refs.images[0].cropCell, null);
});

test('continuity 打开时在画面描述后追加承接参考视频的说明', () => {
  const refs = resolveShotReferences(project, shot());
  const plain = composeShotPrompt(project, shot(), refs);
  const chained = composeShotPrompt(project, shot(), refs, { continuity: true });
  assert.doesNotMatch(plain, /ref_video_0/);
  assert.match(chained, /ref_video_0/);
  // Still a valid six-section prompt, and the note sits inside detailed_description.
  const detail = chained.slice(chained.indexOf('detailed_description:'), chained.indexOf('overall_soundscape:'));
  assert.match(detail, /走廊对峙/);
  assert.match(detail, /ref_video_0/);
  assert.match(chained, /overall_soundscape:/);
});

test('sceneKeys 只收集场景资产', () => {
  const mixed = {
    ...project,
    characters: [
      ...project.characters,
      { id: 'scene1', name: '急诊走廊', kind: 'scene', images: [{ id: 'x', storedName: 'x.png' }] }
    ]
  };
  const keys = sceneKeys(mixed, shot({
    characterIds: ['a'],
    subjectKeys: ['character:苏晚', 'scene:急诊走廊']
  }));
  assert.deepEqual([...keys], ['scene:急诊走廊']);
});

test('说话人按 speakerId 标注，不再永远用第一个角色', () => {
  const refs = resolveShotReferences(project, shot({ speakerId: 'b' }));
  const prompt = composeShotPrompt(project, shot({ speakerId: 'b' }), refs);
  assert.match(prompt, /<Subject 2> \(S2\) says: <d>\[Chinese\] 你走吧<\/d>/);
});

test('buildShotPrompt 返回图片到资产的映射', () => {
  const built = buildShotPrompt(project, shot());
  assert.equal(built.assets.length, 2);
  assert.deepEqual(
    built.assets.map((asset) => [asset.name, asset.pictureStart, asset.pictureEnd]),
    [['苏晚', 1, 2], ['陆沉', 3, 4]]
  );
});

test('超长提示词只压缩画面描述，不切断六段结构', () => {
  const longShot = shot({ prompt: '走廊'.repeat(4000) });
  const refs = resolveShotReferences(project, longShot);
  const prompt = composeShotPrompt(project, longShot, refs);
  assert.ok(prompt.length <= 6000);
  assert.match(prompt, /^subject_definitions:/);
  assert.match(prompt, /detailed_description:/);
  assert.match(prompt, /overall_soundscape:/);
  assert.match(prompt, /non_diegetic_music:\nN\/A$/);
});

test('上传文件名带项目/资产/图片短 id', () => {
  const name = characterUploadName(
    '12345678-aaaa-bbbb-cccc-1234567890ab',
    'abcdef12-0000-0000-0000-000000000000',
    { id: 'fedcba98-1111-2222-3333-444444444444', ext: 'png' }
  );
  assert.equal(name, 'drama_12345678_abcdef12_fedcba98.png');
});
