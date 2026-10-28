import assert from 'node:assert/strict';
import test from 'node:test';
import { EXTENSIONS, decodeUploadName, extensionOf, looksLike, normalizeFolder, safeName } from '../src/lib/media.js';

const head = (...bytes) => Buffer.concat([Buffer.from(bytes), Buffer.alloc(16)]).subarray(0, 16);

test('extension matching is case-insensitive', () => {
  assert.equal(extensionOf('Clip.MP4'), '.mp4');
  assert.equal(extensionOf(''), '');
  assert.ok(EXTENSIONS.video.has(extensionOf('a.MOV')));
  assert.ok(!EXTENSIONS.image.has('.mp4'));
});

test('latin1-mangled Chinese filenames are repaired', () => {
  const real = 'xh 测试.png';
  const mangled = Buffer.from(real, 'utf8').toString('latin1');
  assert.equal(decodeUploadName(mangled), real);
  assert.equal(decodeUploadName('plain-name.png'), 'plain-name.png');
  assert.equal(decodeUploadName('xh 测试.png'), 'xh 测试.png');
  assert.equal(decodeUploadName('café.png'), 'café.png');
});

test('safeName strips separators but keeps CJK', () => {
  assert.equal(safeName('../../etc/passwd'), '.._.._etc_passwd');
  assert.equal(safeName('参考图 1.png'), '参考图_1.png');
  assert.ok(safeName('a'.repeat(300)).length <= 120);
});

test('folder paths normalise to key prefixes', () => {
  assert.equal(normalizeFolder(' 人物 / 主角 '), '人物/主角');
  assert.equal(normalizeFolder('a//b'), 'a/b');
  assert.equal(normalizeFolder('a\\b'), 'a/b');
  assert.equal(normalizeFolder('///'), '');
  assert.equal(normalizeFolder(null), '');
  assert.throws(() => normalizeFolder('../etc'), /不合法/);
  assert.throws(() => normalizeFolder('a/b/c/d/e'), /4 级/);
  assert.throws(() => normalizeFolder('x'.repeat(61)), /太长/);
});

test('magic bytes: png / jpeg / gif / webp', () => {
  assert.ok(looksLike('image', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])));
  assert.ok(looksLike('image', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(16)])));
  assert.ok(looksLike('image', Buffer.from('GIF89a\x00\x00\x00\x00\x00\x00\x00\x00', 'latin1')));
  assert.ok(looksLike('image', Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'latin1')));
  assert.ok(!looksLike('image', Buffer.from('MZ\x90\x00\x03\x00\x00\x00\x04\x00\x00\x00', 'latin1')));
});

test('magic bytes: mp4 / matroska / audio', () => {
  assert.ok(looksLike('video', Buffer.from('\x00\x00\x00\x18ftypisom', 'latin1')));
  assert.ok(looksLike('video', Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4, 5, 6, 7, 8])));
  assert.ok(looksLike('video', Buffer.from('RIFF\x00\x00\x00\x00AVI ', 'latin1')));
  assert.ok(looksLike('audio', Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00\x00\x00', 'latin1')));
  assert.ok(looksLike('audio', Buffer.from('OggS\x00\x02\x00\x00\x00\x00\x00\x00', 'latin1')));
  assert.ok(looksLike('audio', Buffer.from('fLaC\x00\x00\x00\x22\x00\x00\x00\x00\x00\x00', 'latin1')));
  assert.ok(!looksLike('video', Buffer.from('GIF89a\x00\x00\x00\x00\x00\x00', 'latin1')));
  assert.ok(!looksLike('audio', Buffer.alloc(16)));
});

test('short or missing probes are rejected', () => {
  assert.ok(!looksLike('image', Buffer.from([0x89, 0x50])));
  assert.ok(!looksLike('image', null));
  assert.ok(!looksLike('nope', head(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)));
});
