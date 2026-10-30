import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DramaArchive,
  archiveFolderFor,
  assetAudioKey,
  assetImageKey,
  finalKey,
  safeSegment,
  shotClipKey
} from '../src/lib/drama-archive.js';

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(24)
]);

class FakeAssets {
  constructor({ fail = false } = {}) {
    this.enabled = true;
    this.fail = fail;
    this.calls = [];
  }

  async archive({ key, kind, name, buffer, folder }) {
    if (this.fail) throw new Error('R2 down');
    this.calls.push({ key, kind, name, size: buffer.length, folder });
    return { id: 'x', key };
  }
}

async function setup({ fail = false } = {}) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'h3-archive-'));
  const assets = new FakeAssets({ fail });
  const characters = {
    dirFor: (id) => path.join(dir, 'characters', id),
    persisted: 0,
    async persist() { this.persisted += 1; }
  };
  const drama = { touches: 0, async touch() { this.touches += 1; } };
  const archive = new DramaArchive({ assets, characters, drama });
  const project = { id: 'abcdef12-3456-7890-abcd-ef1234567890', title: '雨夜/医院:*?' };
  return { dir, assets, characters, drama, archive, project, cleanup: () => fsp.rm(dir, { recursive: true, force: true }) };
}

test('目录名去掉非法字符并截断', () => {
  assert.equal(safeSegment('雨夜/医院:*?', '短剧'), '雨夜 医院');
  assert.equal(safeSegment('   ', '短剧'), '短剧');
  assert.equal(safeSegment('长'.repeat(50), '短剧', 10).length, 10);
});

test('项目归档目录只计算一次，改名不会分叉', () => {
  const project = { id: 'abcdef12-3456', title: '雨夜' };
  const first = archiveFolderFor(project);
  assert.match(first, /^雨夜-[0-9a-f]{8}$/);
  project.title = '改名了';
  assert.equal(archiveFolderFor(project), first);
});

test('资产图、逐镜、成片的 key 都是确定性路径', () => {
  assert.equal(
    assetImageKey({ kind: 'scene' }, { id: 'img1', ext: '.png' }),
    'assets/image/角色库/scenes/img1.png'
  );
  const shot = { id: 'shot1234-5678', index: 3 };
  assert.equal(shotClipKey('剧-abc', shot), 'assets/video/剧-abc/镜头/03-shot1234.mp4');
  assert.equal(finalKey('剧-abc'), 'results/剧-abc/final.mp4');
});

test('资产图写入角色库分类目录，并记下 r2Key', async () => {
  const { dir, assets, characters, archive, cleanup } = await setup();
  const assetDir = characters.dirFor('asset-1');
  await fsp.mkdir(assetDir, { recursive: true });
  await fsp.writeFile(path.join(assetDir, 'u1.png'), PNG);

  const image = { id: 'img-1', storedName: 'u1.png', ext: '.png' };
  const result = await archive.assetImage({
    subject: { kind: 'character', name: '苏晚' },
    asset: { id: 'asset-1', kind: 'character', name: '苏晚' },
    image
  });

  assert.equal(result.key, 'assets/image/角色库/characters/img-1.png');
  assert.equal(assets.calls[0].folder, '角色库/characters');
  assert.equal(assets.calls[0].kind, 'image');
  assert.equal(assets.calls[0].name, '苏晚.png');
  assert.equal(image.r2Key, result.key);
  assert.equal(characters.persisted, 1);
  await cleanup();
});

test('上传的图没有 subject，用资产本体的 kind 和名字', async () => {
  const { characters, assets, archive, cleanup } = await setup();
  const assetDir = characters.dirFor('asset-2');
  await fsp.mkdir(assetDir, { recursive: true });
  await fsp.writeFile(path.join(assetDir, 'u2.png'), PNG);

  await archive.assetImage({
    asset: { id: 'asset-2', kind: 'prop', name: '玉佩' },
    image: { id: 'img-2', storedName: 'u2.png', ext: '.png' }
  });
  assert.equal(assets.calls[0].folder, '角色库/props');
  assert.equal(assets.calls[0].name, '玉佩.png');
  await cleanup();
});

test('参考音频归档到角色库音频目录，并记下 r2Key', async () => {
  const { characters, assets, archive, cleanup } = await setup();
  const assetDir = characters.dirFor('asset-voice');
  await fsp.mkdir(assetDir, { recursive: true });
  await fsp.writeFile(path.join(assetDir, 'v1.mp3'), Buffer.from('ID3voice'));

  assert.equal(
    assetAudioKey({ kind: 'character' }, { id: 'a1', ext: '.mp3' }),
    'assets/audio/角色库/characters/a1.mp3'
  );

  const audio = { id: 'a1', storedName: 'v1.mp3', ext: '.mp3' };
  const result = await archive.assetAudio({
    asset: { id: 'asset-voice', kind: 'character', name: '苏晚' },
    audio
  });
  assert.equal(result.key, 'assets/audio/角色库/characters/a1.mp3');
  assert.equal(assets.calls[0].folder, '角色库/characters');
  assert.equal(assets.calls[0].kind, 'audio');
  assert.equal(assets.calls[0].name, '苏晚.mp3');
  assert.equal(audio.r2Key, result.key);
  await cleanup();
});

test('归档失败只记日志，不抛给生成流程', async () => {
  const { characters, archive, cleanup } = await setup({ fail: true });
  const assetDir = characters.dirFor('asset-3');
  await fsp.mkdir(assetDir, { recursive: true });
  await fsp.writeFile(path.join(assetDir, 'u3.png'), PNG);

  const result = await archive.assetImage({
    asset: { id: 'asset-3', kind: 'character', name: '苏晚' },
    image: { id: 'img-3', storedName: 'u3.png', ext: '.png' }
  });
  assert.equal(result, null);
  await cleanup();
});

test('逐镜和成片归档到项目目录，并持久化项目目录', async () => {
  const { dir, assets, drama, archive, project, cleanup } = await setup();
  const clip = path.join(dir, 'shot.mp4');
  await fsp.writeFile(clip, Buffer.concat([Buffer.from('\x00\x00\x00\x18ftypisom', 'latin1'), Buffer.alloc(24)]));

  const shot = { id: 'shot1234-5678', index: 2 };
  const result = await archive.shotClip(project, shot, clip);
  assert.match(result.key, /^assets\/video\/雨夜 医院-abcdef12\/镜头\/02-shot1234\.mp4$/);
  assert.equal(drama.touches, 1);

  const final = await archive.final(project, clip);
  assert.equal(final.key, `results/${archiveFolderFor(project)}/final.mp4`);
  assert.equal(assets.calls.length, 2);
  await cleanup();
});

test('没配 R2 时全部直接跳过', async () => {
  const archive = new DramaArchive({ assets: null, characters: {}, drama: {} });
  assert.equal(archive.enabled, false);
  assert.equal(await archive.final({ id: 'a', title: 'b' }, 'nope.mp4'), null);
});
