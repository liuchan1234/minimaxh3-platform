import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CharacterLibrary, SIX_VIEWS } from '../src/lib/characters.js';
import { LookCategories } from '../src/lib/look-categories.js';
import {
  LookStudio,
  buildLookPromptMessages,
  parseLookPrompt
} from '../src/lib/look-studio.js';
import { Store } from '../src/lib/store.js';

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(32, 1)
]);

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function addImage(library, store, characterId, name = 'a.png', options = {}) {
  const temp = store.path('characters', '.tmp', `${crypto.randomUUID()}-${name}`);
  await fsp.writeFile(temp, PNG);
  return library.addImageFromPath(characterId, temp, name, options);
}

function fakeImageGen(store, { editEnabled = true, generate = null } = {}) {
  const calls = [];
  return {
    calls,
    editEnabled,
    generate: generate ?? (async (params) => {
      calls.push(params);
      const file = store.path('characters', '.tmp', `${crypto.randomUUID()}.png`);
      await fsp.writeFile(file, PNG);
      return { file, bytes: PNG.length, params };
    })
  };
}

async function setup({ imagesPerCharacter = 6, llm = null, imageGenOptions = {} } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-look-'));
  const store = new Store(dir);
  await store.init();
  const library = new CharacterLibrary({ store, imagesPerCharacter });
  await library.init();
  const categories = new LookCategories({ store });
  await categories.init();
  const imageGen = fakeImageGen(store, imageGenOptions);
  const studio = new LookStudio({
    characters: library,
    imageGen,
    llm,
    categories,
    store,
    config: { imagesPerCharacter }
  });
  return {
    dir,
    store,
    library,
    categories,
    imageGen,
    studio,
    cleanup: () => fsp.rm(dir, { recursive: true, force: true })
  };
}

async function waitJob(studio, characterId, timeout = 5000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    const job = studio.list(characterId)[0];
    if (job && !['queued', 'running'].includes(job.status)) return job;
    await wait(5);
  }
  throw new Error('等待换装任务超时');
}

test('parseLookPrompt 解析代码块、默认标签和超长字段', () => {
  const parsed = parseLookPrompt(
    '```json\n{"variantLabel":"仙子","description":"白衣","prompt":"一套白纱裙"}\n```'
  );
  assert.deepEqual(parsed, {
    variantLabel: '仙子',
    description: '白衣',
    prompt: '一套白纱裙'
  });
  assert.equal(parseLookPrompt('{"variantLabel":"默认","prompt":"x"}', '古风').variantLabel, '古风');
  assert.equal(parseLookPrompt('{"prompt":"  一  套  "}').variantLabel, '换装造型');
  assert.equal(parseLookPrompt('{"prompt":"  一  套  "}').prompt, '一 套');

  assert.throws(() => parseLookPrompt('不是 JSON'), (err) => err.status === 502);
  assert.throws(() => parseLookPrompt('{"variantLabel":"仙子"}'), (err) => err.status === 502);

  const long = parseLookPrompt(JSON.stringify({
    variantLabel: '仙'.repeat(60),
    description: 'd'.repeat(900),
    prompt: 'p'.repeat(2000)
  }));
  assert.equal(long.variantLabel.length, 40);
  assert.equal(long.description.length, 600);
  assert.equal(long.prompt.length, 1000);
});

test('buildLookPromptMessages 带上角色、分类与随机编号', () => {
  const messages = buildLookPromptMessages({
    character: { name: '苏念薇', description: '将军之女', variants: [{ label: '常服' }] },
    category: { label: '仙子', hint: '纱衣/云纹' },
    extra: '更冷一些',
    nonce: 'nonce-1'
  });
  assert.equal(messages.length, 2);
  const text = messages.map((message) => message.content).join('\n');
  for (const token of ['苏念薇', '将军之女', '常服', '仙子', '纱衣/云纹', '更冷一些', 'nonce-1', 'JSON']) {
    assert.equal(text.includes(token), true, `缺少 ${token}`);
  }
  assert.equal(text.includes('不要改变五官'), true);
});

test('创建任务时校验资产、分类、参考图和编辑开关', async () => {
  const { library, store, studio, cleanup } = await setup();
  const scene = await library.create({ name: '街景', kind: 'scene' });
  await assert.rejects(
    async () => studio.start(scene.id, { categoryId: 'xianxia', prompt: 'x' }),
    (err) => err.status === 400
  );

  const character = await library.create({ name: '苏念薇' });
  await assert.rejects(
    async () => studio.start(character.id, { categoryId: 'nope', prompt: 'x' }),
    (err) => err.status === 400
  );
  await assert.rejects(
    async () => studio.start(character.id, { categoryId: 'xianxia', prompt: '  ' }),
    (err) => err.status === 400
  );
  await assert.rejects(
    async () => studio.start(character.id, { categoryId: 'xianxia', prompt: 'x' }),
    (err) => err.status === 400 && /还没有图片/.test(err.message)
  );

  const other = await library.create({ name: '顾北辰' });
  const foreign = await addImage(library, store, other.id);
  await assert.rejects(
    async () => studio.start(character.id, {
      categoryId: 'xianxia',
      prompt: 'x',
      referenceImageId: foreign.id
    }),
    (err) => err.status === 400 && /不属于该角色/.test(err.message)
  );

  const image = await addImage(library, store, character.id);
  assert.equal(
    studio.start(character.id, { categoryId: 'xianxia', prompt: 'x' }).referenceImageId,
    image.id
  );
  await waitJob(studio, character.id);

  const disabled = await setup({ imageGenOptions: { editEnabled: false } });
  const c2 = await disabled.library.create({ name: '沈知意' });
  await addImage(disabled.library, disabled.store, c2.id);
  await assert.rejects(
    async () => disabled.studio.start(c2.id, { categoryId: 'xianxia', prompt: 'x' }),
    (err) => err.status === 503
  );
  await disabled.cleanup();
  await cleanup();
});

test('默认参考图优先默认造型里的角色板', async () => {
  const { library, store, studio, cleanup } = await setup();
  const character = await library.create({ name: '苏念薇' });
  await addImage(library, store, character.id, 'front.png');
  const sheet = await addImage(library, store, character.id, 'sheet.png', { view: 'sheet' });
  assert.equal(studio.resolveReference(library.get(character.id)).id, sheet.id);
  await cleanup();
});

test('生成完成先预览，确认后保存为六视图造型', async () => {
  const { library, store, imageGen, studio, cleanup } = await setup();
  const character = await library.create({ name: '苏念薇', description: '将军之女' });
  const reference = await addImage(library, store, character.id, 'ref.png');

  const started = studio.start(character.id, {
    categoryId: 'xianxia',
    prompt: '月白纱裙，银发簪，冷冽仙气',
    variantLabel: '仙子',
    description: '月白纱裙'
  });
  assert.equal(started.status, 'queued');

  const job = await waitJob(studio, character.id);
  assert.equal(job.status, 'done');
  assert.match(job.previewUrl, /\/look-jobs\/.+\/preview$/);
  const preview = studio.previewPath(character.id, job.id);
  assert.ok(preview);
  assert.equal((await fsp.stat(preview)).size, PNG.length);
  assert.equal(studio.previewPath('someone-else', job.id), null);

  const call = imageGen.calls[0];
  assert.equal(call.width, 1056);
  assert.equal(call.height, 1584);
  assert.equal(call.references.length, 1);
  assert.equal(call.references[0].filePath, library.filePath(character.id, reference.storedName));
  assert.equal(call.prompt.includes('月白纱裙，银发簪，冷冽仙气'), true);
  // Library looks must send a negative prompt too (effective only when cfg > 1).
  assert.match(call.negative, /水印/);
  assert.match(call.negative, /畸形手指/);

  const saved = await studio.save(character.id, job.id);
  assert.equal(saved.status, 'saved');
  assert.equal(saved.savedVariantLabel, '仙子');

  const refreshed = library.get(character.id);
  const variant = refreshed.variants.find((item) => item.label === '仙子');
  assert.ok(variant);
  assert.equal(variant.sheetLayout, '2x3');
  assert.deepEqual(variant.sheetViews, SIX_VIEWS);
  assert.equal(variant.imagePrompt, '月白纱裙，银发簪，冷冽仙气');
  const image = refreshed.images.find((item) => item.id === saved.savedImageId);
  assert.equal(image.variantId, variant.id);
  assert.equal(image.view, 'sheet');
  assert.equal(
    (await fsp.stat(library.filePath(character.id, image.storedName))).size,
    PNG.length
  );
  await assert.rejects(fsp.stat(preview));
  await assert.rejects(
    () => studio.discard(character.id, job.id),
    (err) => err.status === 409
  );
  await assert.rejects(
    () => studio.save('someone-else', job.id),
    (err) => err.status === 404
  );
  await cleanup();
});

test('同名造型已达上限时在创建造型之前 409，保留预览', async () => {
  const { library, store, studio, cleanup } = await setup({ imagesPerCharacter: 2 });
  const character = await library.create({ name: '苏念薇' });
  await addImage(library, store, character.id, 'ref.png');
  const variant = await library.ensureVariant(character.id, { label: '仙子' });
  await addImage(library, store, character.id, 'a.png', { variantId: variant.id });
  await addImage(library, store, character.id, 'b.png', { variantId: variant.id });

  studio.start(character.id, {
    categoryId: 'xianxia',
    prompt: '新裙子',
    variantLabel: '仙子'
  });
  const job = await waitJob(studio, character.id);
  assert.equal(job.status, 'done');
  const count = library.get(character.id).variants.length;

  await assert.rejects(
    () => studio.save(character.id, job.id),
    (err) => err.status === 409
  );
  assert.equal(library.get(character.id).variants.length, count);
  assert.ok(studio.previewPath(character.id, job.id));
  await cleanup();
});

test('保存失败保留预览，并回滚刚创建的造型', async () => {
  const { library, store, studio, cleanup } = await setup();
  const character = await library.create({ name: '苏念薇' });
  await addImage(library, store, character.id, 'ref.png');
  studio.start(character.id, {
    categoryId: 'gufeng',
    prompt: '青衫',
    variantLabel: '青衫'
  });
  const job = await waitJob(studio, character.id);
  assert.equal(job.status, 'done');

  const original = library.addImageFromPath;
  library.addImageFromPath = async () => {
    throw Object.assign(new Error('磁盘错误'), { status: 500 });
  };
  await assert.rejects(
    () => studio.save(character.id, job.id),
    /磁盘错误/
  );
  library.addImageFromPath = original;

  const after = studio.list(character.id)[0];
  assert.equal(after.status, 'done');
  assert.ok(studio.previewPath(character.id, job.id));
  assert.equal(library.get(character.id).variants.some((item) => item.label === '青衫'), false);
  await cleanup();
});

test('丢弃删预览；排队和运行中的任务可以取消', async () => {
  const { library, store, studio, cleanup } = await setup();
  const character = await library.create({ name: '苏念薇' });
  await addImage(library, store, character.id, 'ref.png');

  studio.start(character.id, { categoryId: 'xianxia', prompt: 'a', variantLabel: '甲' });
  const finished = await waitJob(studio, character.id);
  const preview = studio.previewPath(character.id, finished.id);
  const discarded = await studio.discard(character.id, finished.id);
  assert.equal(discarded.status, 'cancelled');
  await assert.rejects(fsp.stat(preview));
  await cleanup();

  // A slow first job keeps the second one queued long enough to cancel it.
  const slow = await setup({
    imageGenOptions: {
      generate: async (params) => {
        slow.imageGen.calls.push(params);
        await wait(30);
        const file = slow.store.path('characters', '.tmp', `${crypto.randomUUID()}.png`);
        await fsp.writeFile(file, PNG);
        return { file, bytes: PNG.length, params };
      }
    }
  });
  const c = await slow.library.create({ name: '沈知意' });
  await addImage(slow.library, slow.store, c.id);
  const first = slow.studio.start(c.id, { categoryId: 'xianxia', prompt: 'a' });
  const second = slow.studio.start(c.id, { categoryId: 'gufeng', prompt: 'b' });
  assert.equal(second.status, 'queued');
  const cancelled = await slow.studio.cancel(c.id, second.id);
  assert.equal(cancelled.status, 'cancelled');
  let settled = null;
  for (let i = 0; i < 500; i++) {
    settled = slow.studio.list(c.id).find((job) => job.id === first.id);
    if (settled && !['queued', 'running'].includes(settled.status)) break;
    await wait(5);
  }
  assert.equal(settled.status, 'done');
  await wait(50);
  assert.equal(slow.imageGen.calls.length, 1);
  await slow.cleanup();

  // Cancelling mid-flight stops the generation and leaves no preview.
  const running = await setup({
    imageGenOptions: {
      generate: async (params) => {
        while (!params.shouldCancel()) await wait(5);
        throw Object.assign(new Error('已取消'), { canceled: true });
      }
    }
  });
  const r = await running.library.create({ name: '顾北辰' });
  await addImage(running.library, running.store, r.id);
  const job = running.studio.start(r.id, { categoryId: 'cyberpunk', prompt: 'neon' });
  let status = 'queued';
  for (let i = 0; i < 200 && status !== 'running'; i++) {
    status = running.studio.list(r.id)[0].status;
    await wait(5);
  }
  assert.equal(status, 'running');
  await running.studio.cancel(r.id, job.id);
  const finishedJob = await waitJob(running.studio, r.id);
  assert.equal(finishedJob.status, 'cancelled');
  assert.equal(finishedJob.previewUrl, '');
  await running.cleanup();
});

test('LLM 随机提示词：未配置 503，正常返回解析结果', async () => {
  const seen = [];
  const llm = {
    enabled: true,
    complete: async ({ messages }) => {
      seen.push(messages);
      return {
        content: '{"variantLabel":"仙子","description":"白衣仙气","prompt":"月白纱裙"}',
        usage: {}
      };
    }
  };
  const { library, studio, cleanup } = await setup({ llm });
  const character = await library.create({ name: '苏念薇' });
  const result = await studio.prompt(character.id, { categoryId: 'xianxia', extra: '清冷' });
  assert.deepEqual(result, {
    variantLabel: '仙子',
    description: '白衣仙气',
    prompt: '月白纱裙'
  });
  assert.equal(seen[0].some((message) => message.content.includes('苏念薇')), true);
  assert.equal(seen[0].some((message) => message.content.includes('清冷')), true);
  await cleanup();

  const off = await setup({ llm: { enabled: false } });
  const c2 = await off.library.create({ name: '沈知意' });
  await assert.rejects(
    () => off.studio.prompt(c2.id, { categoryId: 'xianxia' }),
    (err) => err.status === 503
  );
  await off.cleanup();
});

test('换装可以指定输出尺寸，非 16 倍数会归一化', async () => {
  const { library, store, imageGen, studio, cleanup } = await setup();
  const character = await library.create({ name: '苏念薇' });
  await addImage(library, store, character.id, 'ref.png');

  const wide = studio.start(character.id, {
    categoryId: 'xianxia',
    prompt: '月白纱裙',
    width: 1536,
    height: 864
  });
  assert.equal(wide.status, 'queued');
  assert.equal(wide.width, 1536);
  assert.equal(wide.height, 864);

  const waitFor = async (id) => {
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      const job = studio.list(character.id).find((item) => item.id === id);
      if (job && !['queued', 'running'].includes(job.status)) return job;
      await wait(5);
    }
    throw new Error('等待换装任务超时');
  };

  const done = await waitFor(wide.id);
  assert.equal(done.status, 'done');
  assert.equal(done.width, 1536);
  assert.equal(done.height, 864);
  assert.equal(imageGen.calls[0].width, 1536);
  assert.equal(imageGen.calls[0].height, 864);

  const rounded = studio.start(character.id, {
    categoryId: 'xianxia',
    prompt: '测试',
    width: 1000,
    height: 1000
  });
  assert.equal(rounded.width, 1008);
  assert.equal(rounded.height, 1008);
  await waitFor(rounded.id);
  assert.equal(imageGen.calls[1].width, 1008);
  assert.equal(imageGen.calls[1].height, 1008);

  assert.throws(
    () => studio.start(character.id, { categoryId: 'xianxia', prompt: '测试', width: 1536 }),
    (err) => err.status === 400
  );
  assert.throws(
    () => studio.start(character.id, { categoryId: 'xianxia', prompt: '测试', width: 'wide', height: 864 }),
    (err) => err.status === 400
  );
  await cleanup();
});
