import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_PROMPTS,
  buildNovelMessages,
  countWords,
  novelVariables,
  parseChapterPlan,
  renderNovelTemplate
} from '../src/lib/novel-prompts.js';

function project(overrides = {}) {
  return {
    title: '逆袭总监',
    settings: {
      brief: '被裁员的女主从实习生逆袭',
      genre: '职场',
      audience: '女频',
      tone: '轻松幽默',
      styleSample: '',
      reference: '',
      protagonist: '林晚',
      mainline: '逆袭',
      hooks: ['打脸', '身份反转'],
      hookDensity: 2,
      romance: '20%',
      villainTiers: 3,
      taboos: '不写违法手段',
      pov: '第三人称',
      titleStyle: '悬念式',
      targetWords: 800_000,
      volumes: 8,
      chaptersPerVolume: 50,
      partsPerVolume: 2,
      wordsPerChapter: 3000,
      maxCharacters: 12,
      ...overrides
    },
    artifacts: {
      outline: { raw: '', updatedAt: 0 },
      characters: { raw: '', updatedAt: 0 },
      volume: { raw: '', volume: 1, updatedAt: 0 },
      chapterPlan: { raw: '', from: 1, to: 20, updatedAt: 0 }
    },
    chapters: Array.from({ length: 3 }, (_, position) => ({
      index: position + 1,
      title: '',
      plan: '',
      content: '',
      status: 'empty'
    })),
    promptOverrides: {}
  };
}

test('默认提示词保留人工调好的规则', () => {
  assert.match(DEFAULT_PROMPTS.outline, /网络热门\{\{genre\}\}类小说/);
  assert.match(DEFAULT_PROMPTS.outline, /爽点/);
  assert.match(DEFAULT_PROMPTS.characters, /以表格输出/);
  assert.match(DEFAULT_PROMPTS.volume, /每卷 \{\{chaptersPerVolume\}\} 章/);
  assert.match(DEFAULT_PROMPTS.chapterPlan, /爆款标题/);
  assert.match(DEFAULT_PROMPTS.chapter, /自动纠正/);
  assert.match(DEFAULT_PROMPTS.chapter, /结尾留有悬念/);
  assert.match(DEFAULT_PROMPTS.chapter, /分段输出/);
});

test('模板变量替换与空值处理', () => {
  assert.equal(
    renderNovelTemplate('第{{chapter}}章{{titleLine}}，写{{words}}字', { chapter: 2, titleLine: '标题', words: 3000 }),
    '第2章标题，写3000字'
  );
  assert.equal(renderNovelTemplate('前缀{{missing}}后缀', {}), '前缀后缀');
});

test('novelVariables 把设置换算成提示词变量', () => {
  const vars = novelVariables(project(), { chapter: 1 });
  assert.equal(vars.targetWordsWan, 80);
  assert.equal(vars.genre, '职场');
  assert.equal(vars.hooks, '打脸、身份反转');
  assert.equal(vars.chaptersPerPart, 25);
  assert.equal(vars.taboosLine, '- 不能写的内容：不写违法手段');
  assert.match(vars.openingNote, /第一章/);
});

test('章节消息链按聊天顺序重放前文', () => {
  const data = project();
  data.artifacts.outline.raw = '# 大纲';
  data.artifacts.characters.raw = '# 人物';
  data.artifacts.volume.raw = '# 第一卷';
  data.artifacts.chapterPlan.raw = '# 章纲';
  data.chapters[0].title = '开局';
  data.chapters[0].content = '第一章正文';
  data.chapters[1].title = '反击';
  data.chapters[1].plan = '第二章细纲';

  const messages = buildNovelMessages(data, 'chapter', { chapter: 2 });
  assert.deepEqual(messages.map((message) => message.role), [
    'user',
    'assistant',
    'user',
    'assistant',
    'user',
    'assistant',
    'user',
    'assistant',
    'user',
    'assistant',
    'user'
  ]);
  assert.equal(messages[1].content, '# 大纲');
  assert.equal(messages[3].content, '# 人物');
  assert.equal(messages[5].content, '# 第一卷');
  assert.equal(messages[7].content, '# 章纲');
  assert.equal(messages[9].content, '第一章正文');
  assert.equal(messages[9].chapter, 1);
  assert.match(messages[10].content, /输出第 2 章《反击》/);
  assert.match(messages[10].content, /第二章细纲/);
  assert.equal(messages[10].chapter, 2);
  assert.equal(messages[10].current, undefined);
});

test('断层的章节不会进入消息链', () => {
  const data = project();
  data.artifacts.outline.raw = '# 大纲';
  data.artifacts.characters.raw = '# 人物';
  data.artifacts.volume.raw = '# 第一卷';
  data.artifacts.chapterPlan.raw = '# 章纲';
  data.chapters[0].content = '第一章正文';
  data.chapters[2].content = '第三章正文';

  const messages = buildNovelMessages(data, 'chapter', { chapter: 3 });
  const assistantTexts = messages.filter((message) => message.role === 'assistant').map((message) => message.content);
  assert.deepEqual(assistantTexts, ['# 大纲', '# 人物', '# 第一卷', '# 章纲', '第一章正文']);
});

function longProject(count) {
  const data = project();
  data.artifacts.outline.raw = '# 大纲';
  data.artifacts.characters.raw = '# 人物';
  data.artifacts.volume.raw = '# 第一卷';
  data.artifacts.chapterPlan.raw = '# 章纲';
  data.chapters = Array.from({ length: count }, (_, position) => ({
    index: position + 1,
    title: `标题${position + 1}`,
    plan: `细纲${position + 1}`,
    planSource: '',
    content: '',
    status: 'draft',
    updatedAt: 0,
    summary: '',
    summaryAt: 0
  }));
  return data;
}

test('超过窗口的章节按摘要重放，最近 10 章保留全文', () => {
  const data = longProject(14);
  for (let index = 1; index <= 13; index += 1) {
    data.chapters[index - 1].content = `第${index}章正文`;
  }
  data.chapters[0].summary = '第一章摘要';
  data.chapters[1].summary = '第二章摘要';
  // Chapter 3 has no summary yet: its plan is the fallback.

  const messages = buildNovelMessages(data, 'chapter', { chapter: 14 });
  // 8 artifact messages + 1 header + 3 summaries + 10 full pairs + target.
  assert.equal(messages.length, 33);
  assert.equal(messages[8].summary, true);
  assert.match(messages[8].content, /最近 10 章会以完整正文附在后面/);
  assert.deepEqual(
    messages.slice(9, 12).map((message) => message.chapter),
    [1, 2, 3]
  );
  assert.ok(messages.slice(9, 12).every((message) => message.summary === true));
  assert.match(messages[9].content, /【前情摘要】第 1 章《标题1》：第一章摘要/);
  assert.match(messages[10].content, /第二章摘要/);
  assert.match(messages[11].content, /（摘要待生成）本章细纲：细纲3/);
  assert.equal(messages[12].role, 'user');
  assert.equal(messages[13].content, '第4章正文');
  assert.equal(messages[13].chapter, 4);
  assert.equal(messages[13].summary, undefined);
  assert.ok(!messages.some((message) => message.content === '第1章正文'));
  assert.match(messages.at(-1).content, /输出第 14 章/);
});

test('recentChapters 可收紧到最近 2 章', () => {
  const data = longProject(5);
  for (let index = 1; index <= 4; index += 1) {
    data.chapters[index - 1].content = `第${index}章正文`;
  }
  data.chapters[0].summary = '摘要一';
  data.chapters[1].summary = '摘要二';

  const messages = buildNovelMessages(data, 'chapter', {
    chapter: 5,
    recentChapters: 2
  });
  const summaries = messages.filter((message) => message.summary && message.chapter);
  assert.deepEqual(summaries.map((message) => message.chapter), [1, 2]);
  const assistantTexts = messages
    .filter((message) => message.role === 'assistant')
    .map((message) => message.content);
  assert.equal(assistantTexts.at(-1), '第4章正文');
  assert.equal(assistantTexts.at(-2), '第3章正文');
  assert.ok(!assistantTexts.includes('第1章正文'));
});

test('窗口按已写章节的位置计算，断章不占位', () => {
  const data = longProject(7);
  for (const index of [1, 2, 5, 6]) {
    data.chapters[index - 1].content = `第${index}章正文`;
  }
  data.chapters[0].summary = '摘要一';
  data.chapters[1].summary = '摘要二';

  const messages = buildNovelMessages(data, 'chapter', {
    chapter: 7,
    recentChapters: 2
  });
  assert.deepEqual(
    messages.filter((message) => message.summary && message.chapter).map((message) => message.chapter),
    [1, 2]
  );
  const assistantTexts = messages
    .filter((message) => message.role === 'assistant')
    .map((message) => message.content);
  assert.deepEqual(assistantTexts.slice(-2), ['第5章正文', '第6章正文']);
});

test('项目级提示词覆盖会替换默认模板', () => {
  const data = project();
  data.promptOverrides.outline = '只写{{volumes}}卷的短大纲';
  const messages = buildNovelMessages(data, 'outline');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].content, '只写8卷的短大纲');
});

function multiVolumeProject() {
  const data = project();
  data.settings.planSegmentSize = 20;
  data.artifacts.outline.raw = '# 大纲';
  data.artifacts.characters.raw = '# 人物';
  data.volumes = [
    {
      number: 1,
      startChapter: 1,
      endChapter: 50,
      outline: { raw: '# 第一卷', updatedAt: 1 },
      segments: [
        { from: 1, to: 20, raw: '# 段1', updatedAt: 1 },
        { from: 21, to: 40, raw: '# 段21', updatedAt: 1 }
      ],
      createdAt: 0
    },
    {
      number: 2,
      startChapter: 51,
      endChapter: 100,
      outline: { raw: '# 第二卷', updatedAt: 1 },
      segments: [{ from: 51, to: 70, raw: '# 段51', updatedAt: 1 }],
      createdAt: 0
    }
  ];
  data.currentVolume = 2;
  data.currentSegmentFrom = 51;
  return data;
}

test('默认提示词包含卷范围与分段说明', () => {
  assert.match(
    DEFAULT_PROMPTS.volume,
    /本卷为全书第 \{\{volumeStartChapter\}\}[–-]\{\{volumeEndChapter\}\} 章/
  );
  assert.match(DEFAULT_PROMPTS.chapterPlan, /本段属于第 \{\{volume\}\} 卷/);
  assert.match(
    DEFAULT_PROMPTS.chapterPlan,
    /全书第 \{\{volumeStartChapter\}\}[–-]\{\{volumeEndChapter\}\} 章/
  );
});

test('novelVariables 产出目标卷范围和显式分段', () => {
  const data = multiVolumeProject();
  const vars = novelVariables(data, { volume: 2, from: 71, to: 90 });
  assert.equal(vars.volume, 2);
  assert.equal(vars.volumeStartChapter, 51);
  assert.equal(vars.volumeEndChapter, 100);
  assert.equal(vars.volumeChapters, 50);
  assert.equal(vars.fromChapter, 71);
  assert.equal(vars.toChapter, 90);

  const selected = novelVariables(data, { volume: 2 });
  assert.equal(selected.fromChapter, 51);
  assert.equal(selected.toChapter, 70);
});

test('第 2 卷章纲只重放本卷卷纲和前一段', () => {
  const data = multiVolumeProject();
  const messages = buildNovelMessages(data, 'chapterPlan', { volume: 2, from: 71 });
  const assistant = messages
    .filter((message) => message.role === 'assistant')
    .map((message) => message.content);
  assert.deepEqual(assistant, ['# 大纲', '# 人物', '# 第二卷', '# 段51']);
  assert.ok(!assistant.includes('# 第一卷'));
  assert.ok(!assistant.includes('# 段21'));

  const previousPlan = messages.find((message) => (
    message.node === 'chapterPlan' && message.from === 51 && message.role === 'assistant'
  ));
  assert.equal(previousPlan.content, '# 段51');
  assert.equal(previousPlan.to, 70);

  const target = messages.at(-1);
  assert.match(target.content, /输出第 71 到第 90 章/);
  assert.match(target.content, /本段属于第 2 卷（全书第 51–100 章）/);
  assert.equal(target.volume, 2);
  assert.equal(target.from, 71);
  assert.equal(target.to, 90);
});

test('第 2 卷正文只重放本卷卷纲和本章段纲', () => {
  const data = multiVolumeProject();
  const messages = buildNovelMessages(data, 'chapter', { chapter: 55 });
  const assistant = messages
    .filter((message) => message.role === 'assistant')
    .map((message) => message.content);
  assert.deepEqual(assistant, ['# 大纲', '# 人物', '# 第二卷', '# 段51']);
  assert.ok(!assistant.includes('# 第一卷'));
  assert.ok(!assistant.includes('# 段1'));

  const volumeMessage = messages.find((message) => message.node === 'volume');
  assert.equal(volumeMessage.volume, 2);
  const planMessage = messages.find((message) => message.node === 'chapterPlan');
  assert.equal(planMessage.from, 51);
  assert.equal(planMessage.to, 70);
  assert.match(messages.at(-1).content, /输出第 55 章/);
});

test('第 2 卷卷纲重放第 1 卷卷纲和最后一段', () => {
  const data = multiVolumeProject();
  const messages = buildNovelMessages(data, 'volume', { volume: 2 });
  const assistant = messages
    .filter((message) => message.role === 'assistant')
    .map((message) => message.content);
  assert.deepEqual(assistant, ['# 大纲', '# 人物', '# 第一卷', '# 段21']);

  const lastPlan = messages.find((message) => (
    message.node === 'chapterPlan' && message.from === 21
  ));
  assert.equal(lastPlan.volume, 1);
  assert.equal(lastPlan.to, 40);

  const target = messages.at(-1);
  assert.match(target.content, /请重新生成第 2 卷的大纲/);
  assert.match(target.content, /本卷为全书第 51–100 章（共 50 章）/);
});

test('parseChapterPlan 解析表格并跳过表头', () => {
  const rows = parseChapterPlan([
    '| 章 | 爆款标题 | 核心事件 | 结尾钩子 |',
    '| --- | --- | --- | --- |',
    '| 1 | 她重生了 | 回到入职第一天 | 门外站着总监 |',
    '| 2 | 第一次反击 | 当众拆穿假数据 | 录音笔亮了 |',
    '| 3 | — | 只用事件 | |'
  ].join('\n'));
  assert.deepEqual(rows, [
    { index: 1, title: '她重生了', detail: '回到入职第一天；门外站着总监' },
    { index: 2, title: '第一次反击', detail: '当众拆穿假数据；录音笔亮了' },
    { index: 3, title: '', detail: '只用事件' }
  ]);
});

test('parseChapterPlan 容忍编号列表', () => {
  assert.deepEqual(parseChapterPlan('1. 开端\n2、转折'), [
    { index: 1, title: '开端', detail: '' },
    { index: 2, title: '转折', detail: '' }
  ]);
});

test('countWords 按非空白字符计数', () => {
  assert.equal(countWords('你好，世界！\n\n第二段'), 9);
  assert.equal(countWords(''), 0);
});
