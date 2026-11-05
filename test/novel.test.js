import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { NovelManager } from '../src/lib/novel.js';
import { Store } from '../src/lib/store.js';

class FakeLlm {
  constructor() {
    this.enabled = true;
    this.calls = [];
    this.replies = [];
    this.failSummaryChapters = new Set();
  }

  async complete(params) {
    this.calls.push(params);
    // Summaries are the only non-streaming novel calls.
    if (params.stream === false) {
      const prompt = params.messages?.[0]?.content ?? '';
      const index = Number(prompt.match(/第\s*(\d+)\s*章/)?.[1]) || 0;
      if (this.failSummaryChapters.has(index)) throw new Error('摘要调用失败');
      return {
        content: `第${index}章摘要`,
        usage: { prompt_tokens: 5, completion_tokens: 8 }
      };
    }
    return {
      content: this.replies.shift() ?? '默认生成内容',
      usage: { prompt_tokens: 10, completion_tokens: 20 }
    };
  }
}

const PLAN_TABLE = [
  '| 章 | 爆款标题 | 核心事件 | 结尾钩子 |',
  '| --- | --- | --- | --- |',
  '| 1 | 她重生了 | 回到入职第一天 | 门外站着总监 |',
  '| 2 | 第一次反击 | 当众拆穿假数据 | 录音笔亮了 |'
].join('\n');

async function setup(config = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-novel-'));
  const store = new Store(dir);
  await store.init();
  const llm = new FakeLlm();
  const manager = new NovelManager({ store, llm, config });
  await manager.init();
  return {
    dir, manager, llm,
    cleanup: () => fsp.rm(dir, { recursive: true, force: true })
  };
}

async function generateAllArtifacts(manager, llm) {
  llm.replies = ['# 大纲', '# 人物', '# 卷纲', PLAN_TABLE];
  await manager.generate(manager.projects[0].id, { node: 'outline' });
  await manager.generate(manager.projects[0].id, { node: 'characters' });
  await manager.generate(manager.projects[0].id, { node: 'volume' });
  return manager.generate(manager.projects[0].id, { node: 'chapterPlan' });
}

/** Hand-write chapters 1..count so no chapter-generation calls are consumed. */
async function seedChapters(manager, count) {
  const id = manager.projects[0].id;
  for (let index = 1; index <= count; index += 1) {
    await manager.saveChapter(id, index, {
      title: `第${index}章`,
      plan: `细纲${index}`,
      content: `第${index}章正文`
    });
  }
}

function planRows(from, to, label = '标题') {
  return [
    '| 章 | 爆款标题 | 核心事件 | 结尾钩子 |',
    '| --- | --- | --- | --- |',
    ...Array.from({ length: to - from + 1 }, (_, position) => {
      const index = from + position;
      return `| ${index} | ${label}${index} | 事件${index} | 钩子${index} |`;
    })
  ].join('\n');
}

/**
 * One project with two planned volumes. Volume 1 has a 1..N plan, volume 2
 * has an outline and a plan for the next N chapters. The current volume is 2.
 */
async function twoVolumeProject(manager, llm, chaptersPerVolume = 20) {
  const project = await manager.create({
    brief: '测试',
    volumes: 2,
    chaptersPerVolume
  });
  const id = project.id;
  llm.replies = ['# 大纲', '# 人物', '# 卷纲1', planRows(1, chaptersPerVolume)];
  await manager.generate(id, { node: 'outline' });
  await manager.generate(id, { node: 'characters' });
  await manager.generate(id, { node: 'volume' });
  await manager.generate(id, { node: 'chapterPlan' });

  await manager.createVolume(id);
  llm.replies = ['# 卷纲2'];
  await manager.generate(id, { node: 'volume', volume: 2 });
  const start = chaptersPerVolume + 1;
  llm.replies = [planRows(start, start + chaptersPerVolume - 1)];
  await manager.generate(id, { node: 'chapterPlan', volume: 2 });
  return { id, project: manager.require(id) };
}

test('新建项目初始化章节和阶段', async () => {
  const { manager, cleanup } = await setup();
  const project = await manager.create({
    title: '逆袭总监',
    brief: '被裁员的女主从实习生逆袭',
    targetWordsWan: 80,
    chaptersPerVolume: 5
  });
  assert.equal(project.title, '逆袭总监');
  assert.equal(project.stage, 'outline');
  assert.equal(project.settings.targetWords, 800_000);
  assert.equal(project.chapters.length, 5);
  assert.equal(project.chapters[0].index, 1);
  assert.deepEqual(project.progress, { written: 0, total: 5, words: 0 });
  await cleanup();
});

test('生成顺序被强制：人物设定需要先有总纲', async () => {
  const { manager, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', chaptersPerVolume: 3 });
  await assert.rejects(
    manager.generate(project.id, { node: 'characters' }),
    (err) => err.status === 409 && /故事总纲/.test(err.message)
  );
  await cleanup();
});

test('依次生成四个设定节点并写入阶段', async () => {
  const { manager, llm, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', chaptersPerVolume: 5 });

  llm.replies = ['# 大纲', '# 人物', '# 卷纲', PLAN_TABLE];
  let result = await manager.generate(project.id, { node: 'outline' });
  assert.equal(result.project.stage, 'characters');
  assert.equal(result.project.artifacts.outline.raw, '# 大纲');

  result = await manager.generate(project.id, { node: 'characters' });
  assert.equal(result.project.stage, 'volume');
  assert.equal(result.project.artifacts.characters.raw, '# 人物');

  result = await manager.generate(project.id, { node: 'volume' });
  assert.equal(result.project.stage, 'chapterPlan');

  result = await manager.generate(project.id, { node: 'chapterPlan' });
  assert.equal(result.project.stage, 'writing');
  assert.equal(result.project.artifacts.chapterPlan.from, 1);
  assert.equal(result.project.artifacts.chapterPlan.to, 5);
  assert.equal(result.project.chapters[0].title, '她重生了');
  assert.equal(result.project.chapters[0].plan, '回到入职第一天；门外站着总监');
  assert.equal(result.project.chapters[0].planSource, 'auto');
  assert.equal(result.project.usage.calls, 4);
  assert.equal(result.project.usage.promptTokens, 40);
  assert.equal(result.project.usage.completionTokens, 80);

  assert.ok(llm.calls.every((call) => call.json === false));
  assert.ok(llm.calls.every((call) => call.stream === true));
  assert.ok(llm.calls.every((call) => call.reasoningEffort === manager.config.reasoningEffort));
  assert.equal(llm.calls[0].temperature, manager.config.outlineTemperature);
  await cleanup();
});

test('写正文使用正文温度和更大输出上限', async () => {
  const { manager, llm, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', chaptersPerVolume: 3 });
  await generateAllArtifacts(manager, llm);

  llm.replies = ['第一章正文'.repeat(100)];
  const result = await manager.generate(project.id, { node: 'chapter', chapter: 1 });
  const call = llm.calls.at(-1);
  assert.equal(call.json, false);
  assert.equal(call.temperature, manager.config.temperature);
  assert.equal(call.maxTokens, manager.config.chapterMaxTokens);
  assert.equal(result.project.chapters[0].content, '第一章正文'.repeat(100));
  assert.equal(result.project.chapters[0].status, 'draft');
  assert.equal(result.project.progress.written, 1);
  assert.ok(result.project.progress.words > 0);
  assert.equal(result.summarized, 0);
  await cleanup();
});

test('生成章节前自动补齐窗口外章节摘要', async () => {
  const { dir, manager, llm, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', chaptersPerVolume: 14 });
  await generateAllArtifacts(manager, llm);
  await seedChapters(manager, 12);

  const result = await manager.generate(project.id, { node: 'chapter', chapter: 13 });
  assert.equal(result.summarized, 2);
  // Window is 10, so chapters 1-2 are summarized and 3-12 stay full text.
  assert.equal(result.project.chapters[0].summary, '第1章摘要');
  assert.equal(result.project.chapters[1].summary, '第2章摘要');
  assert.equal(result.project.chapters[2].summary, '');
  assert.ok(result.project.chapters[0].summaryAt > 0);

  const summaryCalls = llm.calls.filter((call) => call.stream === false);
  assert.equal(summaryCalls.length, 2);
  for (const call of summaryCalls) {
    assert.equal(call.json, false);
    assert.equal(call.reasoningEffort, 'none');
    assert.equal(call.temperature, 0.3);
    assert.equal(call.maxTokens, 800);
  }
  // Summaries run before the chapter itself.
  assert.equal(llm.calls.at(-1).stream, true);
  assert.ok(llm.calls.slice(-3, -1).every((call) => call.stream === false));
  assert.ok(summaryCalls.some((call) => call.messages[0].content.includes('第1章正文')));

  assert.equal(result.project.usage.calls, 7);
  assert.equal(result.project.usage.promptTokens, 60);
  assert.equal(result.project.usage.completionTokens, 116);

  const context = manager.context(project.id, { node: 'chapter', chapter: 13 });
  assert.equal(context.recentChapters, 10);
  const recapChapters = context.messages
    .filter((message) => message.summary && message.chapter)
    .map((message) => message.chapter);
  assert.deepEqual(recapChapters, [1, 2]);
  assert.match(context.messages.find((message) => message.chapter === 1).content, /第1章摘要/);
  assert.equal(llm.calls.filter((call) => call.stream === false).length, 2);

  const second = new NovelManager({ store: new Store(dir), llm: new FakeLlm() });
  await second.init();
  const loaded = second.require(project.id);
  assert.equal(loaded.chapters[0].summary, '第1章摘要');
  assert.equal(loaded.chapters[0].summaryAt, result.project.chapters[0].summaryAt);
  await cleanup();
});

test('修改正文会让摘要失效，只改标题不会', async () => {
  const { manager, llm, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', chaptersPerVolume: 14 });
  await generateAllArtifacts(manager, llm);
  await seedChapters(manager, 12);
  await manager.generate(project.id, { node: 'chapter', chapter: 13 });

  await manager.saveChapter(project.id, 1, { title: '新标题' });
  let chapter = manager.require(project.id).chapters[0];
  assert.equal(chapter.summary, '第1章摘要');

  await manager.saveChapter(project.id, 1, { content: '第1章改过的正文' });
  chapter = manager.require(project.id).chapters[0];
  assert.equal(chapter.summary, '');
  assert.equal(chapter.summaryAt, 0);

  const result = await manager.generate(project.id, { node: 'chapter', chapter: 13 });
  assert.equal(result.summarized, 1);
  assert.equal(result.project.chapters[0].summary, '第1章摘要');
  await cleanup();
});

test('重新生成正文会清空该章旧摘要', async () => {
  const { manager, llm, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', chaptersPerVolume: 14 });
  await generateAllArtifacts(manager, llm);
  await seedChapters(manager, 12);
  await manager.generate(project.id, { node: 'chapter', chapter: 13 });
  assert.equal(manager.require(project.id).chapters[1].summary, '第2章摘要');

  await manager.generate(project.id, { node: 'chapter', chapter: 2 });
  assert.equal(manager.require(project.id).chapters[1].summary, '');
  await cleanup();
});

test('摘要失败不阻断章节生成，上下文退回细纲', async () => {
  const { manager, llm, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', chaptersPerVolume: 14 });
  await generateAllArtifacts(manager, llm);
  await seedChapters(manager, 12);
  llm.failSummaryChapters.add(1);

  const result = await manager.generate(project.id, { node: 'chapter', chapter: 13 });
  assert.equal(result.summarized, 1);
  assert.equal(result.project.chapters[0].summary, '');
  assert.equal(result.project.chapters[1].summary, '第2章摘要');
  assert.equal(result.project.chapters[12].content, '默认生成内容');

  const context = manager.context(project.id, { node: 'chapter', chapter: 13 });
  const fallback = context.messages.find((message) => message.chapter === 1 && message.summary);
  assert.match(fallback.content, /（摘要待生成）本章细纲：细纲1/);
  await cleanup();
});

test('旧数据缺少摘要字段时载入为空', async () => {
  const { dir, manager, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', chaptersPerVolume: 3 });
  await manager.saveChapter(project.id, 1, { content: '正文' });

  const file = path.join(dir, 'novels.json');
  const data = JSON.parse(await fsp.readFile(file, 'utf8'));
  for (const chapter of data.projects[0].chapters) {
    delete chapter.summary;
    delete chapter.summaryAt;
  }
  await fsp.writeFile(file, JSON.stringify(data));

  const second = new NovelManager({ store: new Store(dir), llm: new FakeLlm() });
  await second.init();
  const loaded = second.require(project.id);
  assert.equal(loaded.chapters[0].summary, '');
  assert.equal(loaded.chapters[0].summaryAt, 0);
  await cleanup();
});

test('保存章节、定稿与自动保存状态', async () => {
  const { manager, llm, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', chaptersPerVolume: 3 });
  await generateAllArtifacts(manager, llm);

  let result = await manager.saveChapter(project.id, 1, {
    title: '开局',
    plan: '手写细纲',
    content: '这是第一章的正文。'
  });
  assert.equal(result.chapters[0].title, '开局');
  assert.equal(result.chapters[0].planSource, 'manual');
  assert.equal(result.chapters[0].status, 'draft');
  assert.equal(result.wordCount, 9);

  result = await manager.saveChapter(project.id, 1, { status: 'final' });
  assert.equal(result.chapters[0].status, 'final');

  result = await manager.saveChapter(project.id, 1, { content: '改过的正文。' });
  assert.equal(result.chapters[0].status, 'draft');
  assert.equal(result.chapters[0].content, '改过的正文。');
  await cleanup();
});

test('修改章节数会重建章节槽位并保留已有内容', async () => {
  const { manager, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', chaptersPerVolume: 5 });
  await manager.saveChapter(project.id, 2, { content: '第二章' });

  const updated = await manager.update(project.id, { settings: { chaptersPerVolume: 3 } });
  assert.equal(updated.chapters.length, 3);
  assert.equal(updated.chapters[1].content, '第二章');

  const expanded = await manager.update(project.id, { settings: { chaptersPerVolume: 6 } });
  assert.equal(expanded.chapters.length, 6);
  assert.equal(expanded.chapters[1].content, '第二章');
  assert.equal(expanded.chapters[5].content, '');
  await cleanup();
});

test('上下文重放前文，并遵循提示词覆盖', async () => {
  const { manager, llm, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', chaptersPerVolume: 3 });
  await generateAllArtifacts(manager, llm);
  llm.replies = ['第一章正文'];
  await manager.generate(project.id, { node: 'chapter', chapter: 1 });

  let context = manager.context(project.id, { node: 'chapter', chapter: 2 });
  const assistant = context.messages.filter((message) => message.role === 'assistant');
  assert.deepEqual(assistant.map((message) => message.content), ['# 大纲', '# 人物', '# 卷纲', PLAN_TABLE, '第一章正文']);
  assert.match(context.messages.at(-1).content, /输出第 2 章《第一次反击》/);
  assert.equal(context.messages.at(-1).current, true);

  await manager.savePrompt(project.id, 'chapter', '只写第{{chapter}}章');
  context = manager.context(project.id, { node: 'chapter', chapter: 2 });
  assert.equal(context.messages.at(-1).content, '只写第2章');
  await cleanup();
});

test('上游改动会标记下游过期', async () => {
  const { manager, llm, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', chaptersPerVolume: 3 });
  await generateAllArtifacts(manager, llm);

  await new Promise((resolve) => setTimeout(resolve, 5));
  const saved = await manager.saveArtifact(project.id, 'outline', '# 新大纲');
  assert.equal(saved.artifacts.outline.raw, '# 新大纲');
  assert.equal(saved.stale.characters, true);
  assert.equal(saved.stale.volume, true);
  assert.equal(saved.stale.chapterPlan, true);
  await cleanup();
});

test('导出包含设定与已写正文', async () => {
  const { manager, llm, cleanup } = await setup();
  const project = await manager.create({ title: '导出测试', brief: '一句话', chaptersPerVolume: 3 });
  await generateAllArtifacts(manager, llm);
  await manager.saveChapter(project.id, 1, { title: '开局', content: '第一章正文。' });

  const exported = manager.exportProject(project.id);
  assert.equal(exported.filename, '导出测试.md');
  assert.match(exported.markdown, /^# 导出测试/);
  assert.match(exported.markdown, /# 大纲/);
  assert.match(exported.markdown, /# 人物/);
  assert.match(exported.markdown, /# 卷纲/);
  assert.match(exported.markdown, /### 第1章 开局/);
  assert.match(exported.markdown, /第一章正文。/);
  await cleanup();
});

test('持久化后重新载入项目', async () => {
  const { dir, manager, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', chaptersPerVolume: 3 });
  await manager.saveChapter(project.id, 1, { content: '持久化正文' });

  const second = new NovelManager({
    store: new Store(dir),
    llm: new FakeLlm()
  });
  await second.init();
  const loaded = second.require(project.id);
  assert.equal(loaded.chapters[0].content, '持久化正文');
  assert.equal(loaded.settings.chaptersPerVolume, 3);
  await cleanup();
});

test('按卷懒建：默认只创建第一卷，下一卷手动创建', async () => {
  const { manager, llm, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', volumes: 2, chaptersPerVolume: 50 });
  assert.equal(project.volumes.length, 1);
  assert.equal(project.volumes[0].startChapter, 1);
  assert.equal(project.volumes[0].endChapter, 50);
  assert.equal(project.chapters.length, 50);
  assert.equal(project.settings.planSegmentSize, 20);

  llm.replies = ['# 大纲', '# 人物', '# 卷纲1', planRows(1, 20)];
  await manager.generate(project.id, { node: 'outline' });
  await manager.generate(project.id, { node: 'characters' });
  await manager.generate(project.id, { node: 'volume' });
  await manager.generate(project.id, { node: 'chapterPlan' });

  const second = await manager.createVolume(project.id);
  assert.equal(second.volumes.length, 2);
  assert.equal(second.volumes[1].startChapter, 51);
  assert.equal(second.volumes[1].endChapter, 100);
  assert.equal(second.currentVolume, 2);
  assert.equal(second.currentSegmentFrom, 51);
  assert.equal(second.stage, 'volume');
  assert.equal(second.chapters.length, 100);
  assert.equal(second.chapters[99].index, 100);

  await assert.rejects(
    manager.createVolume(project.id),
    (err) => err.status === 409 && /卷数上限/.test(err.message)
  );
  await cleanup();
});

test('卷切换会校验卷号并重算阶段', async () => {
  const { manager, llm, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', volumes: 2, chaptersPerVolume: 5 });
  llm.replies = ['# 大纲', '# 人物', '# 卷纲1', PLAN_TABLE];
  await manager.generate(project.id, { node: 'outline' });
  await manager.generate(project.id, { node: 'characters' });
  await manager.generate(project.id, { node: 'volume' });
  await manager.generate(project.id, { node: 'chapterPlan' });

  const second = await manager.createVolume(project.id);
  assert.equal(second.currentVolume, 2);
  assert.equal(second.stage, 'volume');

  const first = await manager.update(project.id, { currentVolume: 1 });
  assert.equal(first.currentVolume, 1);
  assert.equal(first.stage, 'writing');
  assert.equal(first.volumes[0].endChapter, 5);
  assert.equal(first.volumes[1].startChapter, 6);

  await assert.rejects(
    manager.update(project.id, { currentVolume: 9 }),
    (err) => err.status === 400
  );
  const back = await manager.update(project.id, { currentVolume: 2 });
  assert.equal(back.currentVolume, 2);
  assert.equal(back.stage, 'volume');
  await cleanup();
});

test('50 章卷按 20 章一段生成章纲', async () => {
  const { manager, llm, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', volumes: 1, chaptersPerVolume: 50 });
  const id = project.id;
  llm.replies = ['# 大纲', '# 人物', '# 卷纲'];
  await manager.generate(id, { node: 'outline' });
  await manager.generate(id, { node: 'characters' });
  await manager.generate(id, { node: 'volume' });

  llm.replies = [planRows(1, 20)];
  let result = await manager.generate(id, { node: 'chapterPlan' });
  assert.equal(result.project.artifacts.chapterPlan.from, 1);
  assert.equal(result.project.artifacts.chapterPlan.to, 20);
  assert.equal(result.project.chapters[0].title, '标题1');
  assert.equal(result.project.chapters[19].title, '标题20');
  assert.equal(result.project.chapters[20].title, '');

  llm.replies = [planRows(21, 40)];
  result = await manager.generate(id, { node: 'chapterPlan', from: 21 });
  assert.equal(result.project.chapters[20].title, '标题21');
  assert.equal(result.project.chapters[20].plan, '事件21；钩子21');
  assert.equal(result.project.chapters[39].title, '标题40');
  assert.equal(result.project.volumes[0].segments.length, 2);

  llm.replies = [planRows(41, 50)];
  result = await manager.generate(id, { node: 'chapterPlan', from: 41 });
  assert.equal(result.project.chapters[40].title, '标题41');
  assert.equal(result.project.chapters[49].title, '标题50');
  assert.equal(result.project.chapters.length, 50);
  assert.equal(result.project.volumes[0].segments.length, 3);
  assert.equal(result.project.volumes[0].segments[2].from, 41);
  assert.equal(result.project.volumes[0].segments[2].to, 50);
  assert.equal(result.project.currentSegmentFrom, 41);

  await assert.rejects(
    manager.generate(id, { node: 'chapterPlan' }),
    (err) => err.status === 409 && /全部分段/.test(err.message)
  );
  await cleanup();
});

test('模型按本段 1..N 编号时映射到全局章号', async () => {
  const { manager, llm, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', volumes: 1, chaptersPerVolume: 40 });
  const id = project.id;
  llm.replies = ['# 大纲', '# 人物', '# 卷纲', PLAN_TABLE];
  await manager.generate(id, { node: 'outline' });
  await manager.generate(id, { node: 'characters' });
  await manager.generate(id, { node: 'volume' });
  await manager.generate(id, { node: 'chapterPlan' });

  llm.replies = [planRows(1, 20, '局部')];
  const result = await manager.generate(id, { node: 'chapterPlan', from: 21 });
  assert.equal(result.project.chapters[20].title, '局部1');
  assert.equal(result.project.chapters[20].plan, '事件1；钩子1');
  assert.equal(result.project.chapters[39].title, '局部20');
  assert.equal(result.project.chapters[0].title, '她重生了');
  await cleanup();
});

test('重新生成分段不会覆盖手写细纲和别的段', async () => {
  const { manager, llm, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', volumes: 1, chaptersPerVolume: 40 });
  const id = project.id;
  llm.replies = ['# 大纲', '# 人物', '# 卷纲', planRows(1, 20)];
  await manager.generate(id, { node: 'outline' });
  await manager.generate(id, { node: 'characters' });
  await manager.generate(id, { node: 'volume' });
  await manager.generate(id, { node: 'chapterPlan' });
  llm.replies = [planRows(21, 40)];
  await manager.generate(id, { node: 'chapterPlan', from: 21 });

  await manager.saveChapter(id, 25, { plan: '手写25' });
  const firstRaw = manager.require(id).volumes[0].segments[0].raw;

  llm.replies = [planRows(1, 20, '重')];
  const regenerated = await manager.generate(id, { node: 'chapterPlan', from: 21 });
  const volume = regenerated.project.volumes[0];
  assert.equal(volume.segments[0].raw, firstRaw);
  assert.equal(regenerated.project.chapters[0].title, '标题1');
  assert.equal(regenerated.project.chapters[24].plan, '手写25');
  assert.equal(regenerated.project.chapters[24].planSource, 'manual');
  assert.equal(regenerated.project.chapters[25].plan, '事件6；钩子6');
  assert.equal(regenerated.project.chapters[25].planSource, 'auto');
  await cleanup();
});

test('未生成分段时需要先写手写细纲才能写正文', async () => {
  const { manager, llm, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', volumes: 2, chaptersPerVolume: 20 });
  const id = project.id;
  llm.replies = ['# 大纲', '# 人物', '# 卷纲1', planRows(1, 20)];
  await manager.generate(id, { node: 'outline' });
  await manager.generate(id, { node: 'characters' });
  await manager.generate(id, { node: 'volume' });
  await manager.generate(id, { node: 'chapterPlan' });
  await manager.createVolume(id);
  llm.replies = ['# 卷纲2'];
  await manager.generate(id, { node: 'volume', volume: 2 });

  await assert.rejects(
    manager.generate(id, { node: 'chapter', chapter: 21 }),
    (err) => err.status === 409 && /章纲/.test(err.message)
  );

  await manager.saveChapter(id, 21, { plan: '手写21' });
  llm.replies = ['第21章正文'];
  const written = await manager.generate(id, { node: 'chapter', chapter: 21 });
  assert.equal(written.project.chapters[20].content, '第21章正文');
  assert.equal(written.project.currentVolume, 2);

  llm.replies = [planRows(21, 40)];
  await manager.generate(id, { node: 'chapterPlan', volume: 2, from: 21 });
  llm.replies = ['第22章正文'];
  const next = await manager.generate(id, { node: 'chapter', chapter: 22 });
  assert.equal(next.project.chapters[21].content, '第22章正文');
  await cleanup();
});

test('跨卷正文上下文只带本卷卷纲和本段章纲', async () => {
  const { manager, llm, cleanup } = await setup();
  const { id } = await twoVolumeProject(manager, llm, 20);

  const context = manager.context(id, { node: 'chapter', chapter: 25 });
  const assistant = context.messages
    .filter((message) => message.role === 'assistant')
    .map((message) => message.content);
  assert.ok(assistant.includes('# 大纲'));
  assert.ok(assistant.includes('# 人物'));
  assert.ok(assistant.includes('# 卷纲2'));
  assert.ok(assistant.some((text) => text.includes('| 21 | 标题21 |')));
  assert.ok(!assistant.includes('# 卷纲1'));
  assert.ok(!assistant.some((text) => text.includes('| 20 | 标题20 |')));

  assert.ok(context.messages.some((message) => (
    message.node === 'volume' && message.volume === 2
  )));
  assert.ok(context.messages.some((message) => (
    message.node === 'chapterPlan' && message.volume === 2
      && message.from === 21 && message.to === 40
  )));
  assert.match(context.messages.at(-1).content, /输出第 25 章《标题25》/);
  await cleanup();
});

test('跨卷写作的摘要窗口仍按全书位置计算', async () => {
  const { manager, llm, cleanup } = await setup();
  const { id } = await twoVolumeProject(manager, llm, 12);
  await seedChapters(manager, 12);

  llm.replies = ['第13章正文'];
  const result = await manager.generate(id, { node: 'chapter', chapter: 13 });
  assert.equal(result.summarized, 2);
  assert.equal(result.project.chapters[0].summary, '第1章摘要');
  assert.equal(result.project.chapters[1].summary, '第2章摘要');
  assert.equal(result.project.chapters[2].summary, '');
  assert.equal(result.project.chapters[12].content, '第13章正文');
  assert.equal(result.project.currentVolume, 2);

  const summaryCalls = llm.calls.filter((call) => call.stream === false);
  assert.equal(summaryCalls.length, 2);
  assert.ok(summaryCalls.some((call) => call.messages[0].content.includes('第1章正文')));
  await cleanup();
});

test('第 2 卷卷纲重放第 1 卷卷纲和最后一段，缺上一卷时拒绝', async () => {
  const { manager, llm, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', volumes: 2, chaptersPerVolume: 50 });
  const id = project.id;
  llm.replies = ['# 大纲', '# 人物', '# 卷纲1', planRows(1, 50)];
  await manager.generate(id, { node: 'outline' });
  await manager.generate(id, { node: 'characters' });
  await manager.generate(id, { node: 'volume' });
  await manager.generate(id, { node: 'chapterPlan' });
  await manager.createVolume(id);

  llm.replies = ['# 卷纲2'];
  await manager.generate(id, { node: 'volume', volume: 2 });
  const call = llm.calls.at(-1);
  const texts = call.messages.map((message) => message.content);
  assert.ok(texts.includes('# 卷纲1'));
  assert.ok(texts.some((text) => text.includes('| 1 | 标题1 |')));
  assert.match(call.messages.at(-1).content, /本卷为全书第 51–100 章/);

  await manager.saveArtifact(id, 'volume', '', { volume: 1 });
  await assert.rejects(
    manager.generate(id, { node: 'volume', volume: 2 }),
    (err) => err.status === 409 && /上一卷卷纲/.test(err.message)
  );
  await cleanup();
});

test('旧格式数据迁移为第一卷并保留章节内容', async () => {
  const { dir, manager, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', chaptersPerVolume: 5 });
  await manager.saveChapter(project.id, 1, { plan: '旧细纲', content: '旧正文' });

  const file = path.join(dir, 'novels.json');
  const data = JSON.parse(await fsp.readFile(file, 'utf8'));
  const stored = data.projects.find((item) => item.id === project.id);
  delete stored.volumes;
  delete stored.currentVolume;
  delete stored.currentSegmentFrom;
  stored.artifacts.volume = { raw: '# 旧卷纲', volume: 1, updatedAt: 111 };
  stored.artifacts.chapterPlan = { raw: PLAN_TABLE, from: 1, to: 5, updatedAt: 222 };
  stored.chapters[0].summary = '旧摘要';
  stored.chapters[0].summaryAt = 333;
  stored.chapters[0].planSource = 'manual';
  await fsp.writeFile(file, JSON.stringify(data));

  const second = new NovelManager({ store: new Store(dir), llm: new FakeLlm() });
  await second.init();
  let loaded = second.require(project.id);
  assert.equal(loaded.volumes.length, 1);
  assert.equal(loaded.volumes[0].number, 1);
  assert.equal(loaded.volumes[0].startChapter, 1);
  assert.equal(loaded.volumes[0].endChapter, 5);
  assert.equal(loaded.volumes[0].outline.raw, '# 旧卷纲');
  assert.equal(loaded.volumes[0].segments.length, 1);
  assert.equal(loaded.volumes[0].segments[0].from, 1);
  assert.equal(loaded.volumes[0].segments[0].to, 5);
  assert.equal(loaded.currentVolume, 1);
  assert.equal(loaded.currentSegmentFrom, 1);
  assert.equal(loaded.chapters[0].content, '旧正文');
  assert.equal(loaded.chapters[0].summary, '旧摘要');
  assert.equal(loaded.chapters[0].summaryAt, 333);
  assert.equal(loaded.chapters[0].planSource, 'manual');
  assert.equal(loaded.artifacts.volume, undefined);
  assert.equal(loaded.artifacts.chapterPlan, undefined);

  const shown = second.publicProject(loaded);
  assert.equal(shown.artifacts.volume.raw, '# 旧卷纲');
  assert.equal(shown.artifacts.chapterPlan.raw, PLAN_TABLE);
  assert.equal(shown.artifacts.chapterPlan.from, 1);
  assert.equal(shown.artifacts.chapterPlan.to, 5);

  const third = new NovelManager({ store: new Store(dir), llm: new FakeLlm() });
  await third.init();
  loaded = third.require(project.id);
  assert.equal(loaded.volumes.length, 1);
  assert.equal(loaded.volumes[0].segments.length, 1);
  assert.equal(loaded.chapters[0].content, '旧正文');
  await cleanup();
});

test('修改设置只调整最后一卷，不丢有数据的章节', async () => {
  const { manager, llm, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', volumes: 2, chaptersPerVolume: 20 });
  const id = project.id;
  llm.replies = ['# 大纲', '# 人物', '# 卷纲1', planRows(1, 20)];
  await manager.generate(id, { node: 'outline' });
  await manager.generate(id, { node: 'characters' });
  await manager.generate(id, { node: 'volume' });
  await manager.generate(id, { node: 'chapterPlan' });
  await manager.createVolume(id);
  llm.replies = ['# 卷纲2'];
  await manager.generate(id, { node: 'volume', volume: 2 });

  let updated = await manager.update(id, { settings: { chaptersPerVolume: 10 } });
  assert.equal(updated.volumes[0].endChapter, 20);
  assert.equal(updated.volumes[1].endChapter, 30);
  assert.equal(updated.chapters.length, 30);

  updated = await manager.update(id, { settings: { chaptersPerVolume: 20 } });
  assert.equal(updated.volumes[1].endChapter, 40);
  assert.equal(updated.chapters.length, 40);

  await manager.saveChapter(id, 35, { content: '第三十五章' });
  updated = await manager.update(id, { settings: { chaptersPerVolume: 10 } });
  assert.equal(updated.volumes[0].endChapter, 20);
  assert.equal(updated.volumes[1].endChapter, 35);
  assert.equal(updated.chapters.length, 35);
  assert.equal(updated.chapters[34].content, '第三十五章');

  updated = await manager.update(id, { settings: { volumes: 1 } });
  assert.equal(updated.volumes.length, 2);
  assert.equal(updated.currentVolume, 2);
  await assert.rejects(
    manager.createVolume(id),
    (err) => err.status === 409 && /卷数上限/.test(err.message)
  );
  await cleanup();
});

test('过期标记按当前卷计算', async () => {
  const { manager, llm, cleanup } = await setup();
  const { id } = await twoVolumeProject(manager, llm, 20);

  let project = await manager.update(id, { currentVolume: 1 });
  assert.equal(project.stale.chapterPlan, false);
  assert.equal(project.stale.chapters, false);

  await manager.saveChapter(id, 1, { content: '第一卷正文' });
  await new Promise((resolve) => setTimeout(resolve, 5));
  project = await manager.saveArtifact(id, 'volume', '# 新卷纲1', { volume: 1 });
  assert.equal(project.currentVolume, 1);
  assert.equal(project.stale.volume, false);
  assert.equal(project.stale.chapterPlan, true);
  assert.equal(project.stale.chapters, true);

  project = await manager.update(id, { currentVolume: 2 });
  assert.equal(project.stale.volume, false);
  assert.equal(project.stale.chapterPlan, false);
  assert.equal(project.stale.chapters, false);
  await cleanup();
});

test('导出多卷卷纲、分段章纲与全局排序正文', async () => {
  const { manager, llm, cleanup } = await setup();
  const { id } = await twoVolumeProject(manager, llm, 20);
  await manager.saveChapter(id, 1, { content: '第一卷正文' });
  await manager.saveChapter(id, 25, { content: '第二卷正文' });

  const exported = manager.exportProject(id);
  assert.match(exported.markdown, /## 第1卷卷纲/);
  assert.match(exported.markdown, /## 第2卷卷纲/);
  assert.match(exported.markdown, /## 第1卷 第1[–-]20章章纲/);
  assert.match(exported.markdown, /## 第2卷 第21[–-]40章章纲/);
  assert.match(exported.markdown, /### 第1章 标题1/);
  assert.match(exported.markdown, /### 第25章 标题25/);
  assert.ok(exported.markdown.indexOf('### 第1章') < exported.markdown.indexOf('### 第25章'));
  await cleanup();
});

test('artifact 写入支持卷号与分段起点', async () => {
  const { manager, llm, cleanup } = await setup();
  const project = await manager.create({ brief: '测试', volumes: 2, chaptersPerVolume: 50 });
  const id = project.id;
  llm.replies = ['# 大纲', '# 人物', '# 卷纲1', planRows(1, 20)];
  await manager.generate(id, { node: 'outline' });
  await manager.generate(id, { node: 'characters' });
  await manager.generate(id, { node: 'volume' });
  await manager.generate(id, { node: 'chapterPlan' });

  let saved = await manager.saveArtifact(id, 'chapterPlan', planRows(1, 20, '局部'), {
    volume: 1,
    from: 21
  });
  assert.equal(saved.volumes[0].segments.length, 2);
  assert.equal(saved.volumes[0].segments[1].from, 21);
  assert.equal(saved.volumes[0].segments[1].to, 40);
  assert.equal(saved.currentSegmentFrom, 21);
  assert.equal(saved.chapters[20].title, '局部1');
  assert.equal(saved.chapters[20].plan, '事件1；钩子1');

  await assert.rejects(
    manager.saveArtifact(id, 'chapterPlan', planRows(21, 40), { volume: 1, from: 25 }),
    (err) => err.status === 400
  );

  saved = await manager.saveArtifact(id, 'volume', '# 新卷纲1', { volume: 1 });
  assert.equal(saved.volumes[0].outline.raw, '# 新卷纲1');

  await manager.createVolume(id);
  saved = await manager.saveArtifact(id, 'volume', '# 新卷纲2', { volume: 2 });
  assert.equal(saved.currentVolume, 2);
  assert.equal(saved.volumes[1].outline.raw, '# 新卷纲2');
  await cleanup();
});
