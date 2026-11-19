import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildShotPrompt,
  characterAudioUploadName,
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

test('composeShotPrompt 使用 Subject / Picture 编号和八段式结构', () => {
  const refs = resolveShotReferences(project, shot());
  const prompt = composeShotPrompt(project, shot(), refs);

  assert.match(prompt, /^=== SPEC ===\nDuration: 6s \| Ratio: 16:9 \| Shot: single continuous take, locked-off camera/);
  assert.match(prompt, /=== SUBJECT DEFINITIONS ===/);
  assert.match(prompt, /<Subject 1> — identity and appearance reference from <Picture 1> to <Picture 2>/);
  assert.match(prompt, /<Subject 2> — identity and appearance reference from <Picture 3> to <Picture 4>/);
  assert.match(prompt, /=== CONTENT ===/);
  assert.match(prompt, /=== RETENTION ===/);
  assert.match(prompt, /=== STYLE ===/);
  assert.match(prompt, /=== SHOT 1 \(0\.0–6\.0s\) ===/);
  assert.match(prompt, /=== SOUND ===/);
  assert.match(prompt, /=== HARD CONSTRAINTS ===/);
  assert.match(prompt, /<d>\[Chinese\] 你走吧<\/d>/);
  assert.match(prompt, /雨声/);
  assert.match(prompt, /Non-diegetic: N\/A/);
  assert.match(prompt, /\n除了角色台词外，不许有中文$/);
  assert.doesNotMatch(prompt, /S3/);
  // The old keyed sections must not survive anywhere.
  assert.doesNotMatch(prompt, /subject_definitions:|retention_analysis:|overall_soundscape:|non_diegetic_music:|detailed_description:|\[reference generation\]/);
});

test('CONTENT 带项目简介且不重复句号', () => {
  const withPeriod = { ...project, synopsis: '雨夜急诊。' };
  const framed = shot({ framing: '中景', angle: '平视' });
  const prompt = composeShotPrompt(withPeriod, framed, resolveShotReferences(withPeriod, framed));
  assert.match(prompt, /=== CONTENT ===\n雨夜急诊。/);
  assert.match(prompt, /走廊对峙/);
  assert.doesNotMatch(prompt, /。。/);
});

test('单张图片只写一个 Picture', () => {
  const refs = resolveShotReferences(project, shot({ characterIds: ['c'] }), { perCharacter: 2 });
  const prompt = composeShotPrompt(project, shot({ characterIds: ['c'] }), refs);
  assert.match(prompt, /<Subject 1> — identity and appearance reference from <Picture 1>\./);
  assert.doesNotMatch(prompt, /Picture 1> to/);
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
  assert.match(prompt, /<Subject 2> — location reference from <Picture 2>/);
  assert.match(prompt, /<Subject 2>: fully preserved — layout, architecture/);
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
  assert.match(prompt, /Duration: 6s \| Ratio: 16:9 \| Shot: single continuous take, dolly in/);
  assert.match(prompt, /Camera: dolly in\. One continuous take, no cuts\./);
  assert.match(prompt, /Performance tone: 压抑克制/);
  assert.match(prompt, /0\.0–6\.0  .*走廊对峙\./);
  assert.match(prompt, /0\.0–6\.0  .*压抑克制\./);

  // Unknown movement text still reaches the prompt, just without an English term.
  const custom = composeShotPrompt(
    project,
    shot({ movement: '缓慢横移' }),
    resolveShotReferences(project, shot())
  );
  assert.match(custom, /Shot: single continuous take, 缓慢横移/);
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
  assert.match(prompt, /a 2x3 six-view character sheet; use ONLY the head three-quarter view, ignore the other five views/);

  // Crop off (or no framing) keeps the whole sheet.
  const whole = resolveShotReferences(sheetProject, framed);
  assert.equal(whole.subjects[0].cropView, null);
  assert.match(composeShotPrompt(sheetProject, framed, whole), /a 2x3 six-view character sheet: head front \/ head three-quarter \/ head back \/ body front \/ body three-quarter \/ body back; use ONLY the view that matches/);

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

test('continuity 打开时在 SHOT 段追加承接参考视频的说明', () => {
  const refs = resolveShotReferences(project, shot());
  const plain = composeShotPrompt(project, shot(), refs);
  const chained = composeShotPrompt(project, shot(), refs, { continuity: true });
  assert.doesNotMatch(plain, /ref_video_0/);
  assert.match(chained, /ref_video_0/);
  // Still a valid eight-section prompt, and the note sits inside SHOT 1.
  const shotSection = chained.slice(chained.indexOf('=== SHOT 1'), chained.indexOf('=== SOUND ==='));
  assert.match(shotSection, /走廊对峙/);
  assert.match(shotSection, /ref_video_0/);
  assert.match(chained, /=== SOUND ===/);
});

test('场景和道具指定的主图排在参考图最前面', () => {
  const scene = {
    id: 'scene1',
    name: '急诊走廊',
    kind: 'scene',
    images: [
      { id: 'sc-1', storedName: 'a.png', ext: '.png' },
      { id: 'sc-2', storedName: 'b.png', ext: '.png' }
    ]
  };
  const prop = {
    id: 'prop1',
    name: '病历夹',
    kind: 'prop',
    images: [
      { id: 'pr-1', storedName: 'p1.png', ext: '.png' },
      { id: 'pr-2', storedName: 'p2.png', ext: '.png' }
    ]
  };
  const withAssets = {
    ...project,
    characters: [character('a', '苏晚', 1), scene, prop],
    assetPlan: {
      subjects: [
        { key: 'character:苏晚', kind: 'character', name: '苏晚', libraryId: 'a' },
        {
          key: 'scene:急诊走廊',
          kind: 'scene',
          name: '急诊走廊',
          libraryId: 'scene1',
          approvedImageId: 'sc-2'
        },
        {
          key: 'prop:病历夹',
          kind: 'prop',
          name: '病历夹',
          libraryId: 'prop1',
          approvedImageId: 'pr-2'
        }
      ]
    }
  };
  const refs = resolveShotReferences(withAssets, shot({
    characterIds: ['a'],
    subjectKeys: ['character:苏晚', 'scene:急诊走廊', 'prop:病历夹']
  }));
  const byKey = new Map(refs.subjects.map((subject) => [subject.key, subject.imageIds]));
  // The picked scene image leads; the rest of the scene's images follow.
  assert.deepEqual(byKey.get('scene:急诊走廊'), ['sc-2', 'sc-1']);
  // A prop still contributes only one picture, but it is the picked one.
  assert.deepEqual(byKey.get('prop:病历夹'), ['pr-2']);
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
  assert.match(prompt, /At 00:00\.300–00:01\.600, <Subject 2> says: <d>\[Chinese\] 你走吧<\/d>/);
  assert.doesNotMatch(prompt, /<Subject 1>[^\n]*你走吧/);
});

test('buildShotPrompt 返回图片到资产的映射', () => {
  const built = buildShotPrompt(project, shot());
  assert.equal(built.assets.length, 2);
  assert.deepEqual(
    built.assets.map((asset) => [asset.name, asset.pictureStart, asset.pictureEnd]),
    [['苏晚', 1, 2], ['陆沉', 3, 4]]
  );
});

test('超长提示词只压缩画面描述，不切断八段结构', () => {
  const longShot = shot({ prompt: '走廊'.repeat(4000) });
  const refs = resolveShotReferences(project, longShot);
  const prompt = composeShotPrompt(project, longShot, refs);
  assert.ok(prompt.length <= 8000);
  assert.match(prompt, /^=== SPEC ===/);
  assert.match(prompt, /=== SUBJECT DEFINITIONS ===/);
  assert.match(prompt, /=== SHOT 1 \(0\.0–6\.0s\) ===/);
  assert.match(prompt, /=== SOUND ===\nDiegetic: 雨声/);
  assert.match(prompt, /=== HARD CONSTRAINTS ===/);
  assert.match(prompt, /\n除了角色台词外，不许有中文$/);
  // Only one HARD CONSTRAINTS block survives — no concatenated rerender.
  assert.equal(prompt.split('=== HARD CONSTRAINTS ===').length - 1, 1);
});

test('上传文件名带项目/资产/图片短 id', () => {
  const name = characterUploadName(
    '12345678-aaaa-bbbb-cccc-1234567890ab',
    'abcdef12-0000-0000-0000-000000000000',
    { id: 'fedcba98-1111-2222-3333-444444444444', ext: 'png' }
  );
  assert.equal(name, 'drama_12345678_abcdef12_fedcba98.png');
});

test('音频上传文件名带 a 前缀，不会和图片撞名', () => {
  const name = characterAudioUploadName(
    '12345678-aaaa-bbbb-cccc-1234567890ab',
    {
      id: 'fedcba98-1111-2222-3333-444444444444',
      characterId: 'abcdef12-0000-0000-0000-000000000000',
      ext: '.mp3'
    }
  );
  assert.equal(name, 'drama_12345678_abcdef12_afedcba98.mp3');
});

const voiced = (id, name, extra = {}) => character(id, name, 2, {
  audios: [{ id: `${id}-voice`, storedName: `${id}-voice.mp3`, ext: '.mp3', originalName: ' voice.mp3' }],
  ...extra
});

const voicedProject = {
  ...project,
  characters: [
    voiced('a', '苏晚'),
    character('b', '陆沉'),
    character('c', '路人', 1)
  ]
};

test('只有说话人自己的音频被挂载，且编号从 1 开始', () => {
  const refs = resolveShotReferences(voicedProject, shot());
  assert.equal(refs.audios.length, 1);
  assert.equal(refs.audios[0].audioNumber, 1);
  assert.equal(refs.audios[0].characterId, 'a');
  assert.equal(refs.audios[0].subjectKey, 'character:苏晚');
  const su = refs.subjects.find((subject) => subject.name === '苏晚');
  const lu = refs.subjects.find((subject) => subject.name === '陆沉');
  assert.deepEqual(su.audioNumbers, [1]);
  assert.deepEqual(su.audioIds, ['a-voice']);
  assert.deepEqual(lu.audioNumbers, []);
});

test('说话人没有音频时不借用别人的声音', () => {
  const refs = resolveShotReferences(voicedProject, shot({ speakerId: 'b' }));
  assert.deepEqual(refs.audios, []);
  assert.deepEqual(refs.subjects.map((subject) => subject.audioNumbers), [[], []]);
});

test('没有台词的镜头不挂音频', () => {
  const refs = resolveShotReferences(voicedProject, shot({ dialogue: '' }));
  assert.deepEqual(refs.audios, []);
  const prompt = composeShotPrompt(voicedProject, shot({ dialogue: '' }), refs);
  assert.doesNotMatch(prompt, /<Audio/);
});

test('speakerId 指向不在场的角色时不挂音频并提示', () => {
  const refs = resolveShotReferences(voicedProject, shot({ speakerId: 'c' }));
  assert.deepEqual(refs.audios, []);
  assert.equal(refs.warnings.some((warning) => warning.includes('说话人不在本镜参考资产里')), true);
});

test('场景上的音频一律忽略', () => {
  const scene = {
    id: 'scene1',
    name: '急诊走廊',
    kind: 'scene',
    images: [{ id: 'sc-1', storedName: 'scene.png', ext: '.png' }],
    audios: [{ id: 'sc-voice', storedName: 'sc.mp3', ext: '.mp3' }]
  };
  const withScene = { ...voicedProject, characters: [voiced('a', '苏晚'), scene] };
  const sceneShot = shot({
    characterIds: ['a'],
    subjectKeys: ['character:苏晚', 'scene:急诊走廊']
  });
  const refs = resolveShotReferences(withScene, sceneShot);
  assert.equal(refs.audios.length, 1);
  assert.equal(refs.audios[0].characterId, 'a');
});

test('语音参考关闭（maxAudios=0）时不挂音频', () => {
  const refs = resolveShotReferences(voicedProject, shot(), { maxAudios: 0 });
  assert.deepEqual(refs.audios, []);
  assert.doesNotMatch(composeShotPrompt(voicedProject, shot(), refs), /<Audio/);
});

test('音频提示词按官方格式注明归属，情绪语速仍由描述控制', () => {
  const refs = resolveShotReferences(voicedProject, shot());
  const prompt = composeShotPrompt(voicedProject, shot(), refs);
  assert.match(prompt, /<Audio 1> is the voice-timbre reference for <Subject 1>\./);
  assert.match(prompt, /<Audio 1>: retain the vocal identity and timbre of <Subject 1>; adapt emotion, speed and tone through delivery; do not copy the source dialogue or background audio\./);
  assert.match(prompt, /At 00:00\.300–00:01\.600, <Subject 1> says, using the vocal identity and timbre of <Audio 1>: <d>\[Chinese\] 你走吧<\/d>/);
  assert.match(prompt, /Generate physical sounds independently of the voice-reference recordings; do not copy their dialogue or background audio\./);
  assert.match(prompt, /the speaker's timbre follows <Audio 1>/);
  // No other subject may be described as owning this voice.
  assert.doesNotMatch(prompt, /<Audio 1>[^\n]*<Subject 2>/);
});

test('无音频时不出现 Audio 段，台词仍带时间窗', () => {
  const refs = resolveShotReferences(project, shot());
  const prompt = composeShotPrompt(project, shot(), refs);
  assert.doesNotMatch(prompt, /<Audio/);
  assert.match(prompt, /<Subject 1> says: <d>\[Chinese\] 你走吧<\/d>/);
  assert.match(prompt, /=== HARD CONSTRAINTS ===[\s\S]*exactly one human utterance/);
});

test('buildShotPrompt 把音频编号和 id 带进 assets', () => {
  const built = buildShotPrompt(voicedProject, shot());
  assert.deepEqual(built.assets.map((asset) => asset.audioNumbers), [[1], []]);
  assert.deepEqual(built.assets.map((asset) => asset.audioIds), [['a-voice'], []]);
});

const plannedProject = (approvals = {}, patch = {}) => ({
  ...project,
  assetApprovalRequired: true,
  assetPlan: {
    subjects: project.characters.map((asset) => ({
      key: `character:${asset.name}`,
      kind: 'character',
      name: asset.name,
      libraryId: asset.id,
      approvedImageId: approvals[asset.name] ?? null
    }))
  },
  ...patch
});

test('采用定妆图后角色只引用这一张，未采用的角色不出图', () => {
  const approved = plannedProject({ 苏晚: 'a-img-0' });
  const refs = resolveShotReferences(approved, shot());
  assert.equal(refs.images.length, 1);
  assert.deepEqual(refs.images.map((image) => image.id), ['a-img-0']);
  assert.equal(refs.warnings.some((warning) => warning.includes('陆沉')), true);

  const prompt = composeShotPrompt(approved, shot(), refs);
  assert.match(prompt, /<Subject 1> — identity and appearance reference from <Picture 1>\./);
  assert.doesNotMatch(prompt, /Picture 1> to/);
  assert.doesNotMatch(prompt, /陆沉/);

  const built = buildShotPrompt(approved, shot());
  assert.deepEqual(built.assets.map((asset) => [asset.name, asset.imageIds]), [['苏晚', ['a-img-0']]]);
});

test('采用图被删后不会回退到别的图', () => {
  const approved = plannedProject({ 苏晚: 'gone-image' });
  const refs = resolveShotReferences(approved, shot());
  assert.deepEqual(refs.images, []);
});

test('老项目没有验收标记时即使写了采用图也用全部参考图', () => {
  const legacy = plannedProject({ 苏晚: 'a-img-0' }, { assetApprovalRequired: false });
  const refs = resolveShotReferences(legacy, shot());
  assert.equal(refs.images.length, 4);
});

test('验收项目里没有资产计划记录的角色沿用旧行为', () => {
  const noPlan = { ...project, assetApprovalRequired: true };
  const refs = resolveShotReferences(noPlan, shot());
  assert.equal(refs.images.length, 4);
});

test('一镜多句台词：每个说话人各挂自己的音频，编号按顺序', () => {
  const multi = {
    ...voicedProject,
    characters: [voiced('a', '苏晚'), voiced('b', '陆沉'), character('c', '路人', 1)]
  };
  const lines = [
    { speakerId: 'a', speakerName: '苏晚', text: '第一句。', delivery: '低声' },
    { speakerId: 'b', speakerName: '陆沉', text: '第二句。', delivery: '' }
  ];
  const refs = resolveShotReferences(multi, shot({ dialogueLines: lines }));
  assert.deepEqual(refs.audios.map((audio) => [audio.audioNumber, audio.characterId]), [[1, 'a'], [2, 'b']]);
  assert.deepEqual(refs.dialogueLines.map((line) => [line.speakerName, line.audioNumber]), [['苏晚', 1], ['陆沉', 2]]);
  const prompt = composeShotPrompt(multi, shot({ dialogueLines: lines }), refs);
  assert.match(prompt, /<Audio 1> is the voice-timbre reference for <Subject 1>/);
  assert.match(prompt, /<Audio 2> is the voice-timbre reference for <Subject 2>/);
  assert.match(prompt, /At 00:00\.300–00:01\.600, <Subject 1> says, 低声, using the vocal identity and timbre of <Audio 1>: <d>\[Chinese\] 第一句。<\/d>/);
  assert.match(prompt, /At 00:01\.800–00:03\.100, <Subject 2> says, using the vocal identity and timbre of <Audio 2>: <d>\[Chinese\] 第二句。<\/d>/);
  assert.equal(prompt.split('第一句。').length - 1, 1);
  assert.equal(prompt.split('第二句。').length - 1, 1);
});

test('多句台词里说话人没音频时只省略自己的音色', () => {
  const lines = [
    { speakerId: 'a', speakerName: '苏晚', text: '第一句。' },
    { speakerId: 'b', speakerName: '陆沉', text: '第二句。' }
  ];
  const refs = resolveShotReferences(voicedProject, shot({ dialogueLines: lines }));
  assert.deepEqual(refs.audios.map((audio) => audio.characterId), ['a']);
  const prompt = composeShotPrompt(voicedProject, shot({ dialogueLines: lines }), refs);
  assert.match(prompt, /<Subject 1> says, using the vocal identity and timbre of <Audio 1>[^\n]*第一句。/);
  assert.match(prompt, /<Subject 2> says: <d>\[Chinese\] 第二句。<\/d>/);
  assert.doesNotMatch(prompt, /<Audio 1>[^\n]*<Subject 2>/);
});
