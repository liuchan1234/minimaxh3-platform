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
  }

  async complete(params) {
    this.calls.push(params);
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

async function setup() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-novel-'));
  const store = new Store(dir);
  await store.init();
  const llm = new FakeLlm();
  const manager = new NovelManager({ store, llm });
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
