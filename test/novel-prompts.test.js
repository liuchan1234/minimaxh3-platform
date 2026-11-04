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

test('项目级提示词覆盖会替换默认模板', () => {
  const data = project();
  data.promptOverrides.outline = '只写{{volumes}}卷的短大纲';
  const messages = buildNovelMessages(data, 'outline');
  assert.equal(messages.length, 1);
  assert.equal(messages[0].content, '只写8卷的短大纲');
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
