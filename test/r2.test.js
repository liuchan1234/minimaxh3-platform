import assert from 'node:assert/strict';
import test from 'node:test';
import { R2 } from '../src/lib/r2.js';

// Signing is purely local: no network call happens until fetch/head/put.
const r2 = new R2({
  accountId: 'acct123',
  accessKeyId: 'AKIDEXAMPLE',
  secretAccessKey: 'secret',
  bucket: 'h3-assets'
});

test('object urls keep the key path and encode segments', () => {
  assert.equal(
    r2.objectUrl('results/abc.mp4').toString(),
    'https://acct123.r2.cloudflarestorage.com/h3-assets/results/abc.mp4'
  );
  assert.equal(
    r2.objectUrl('assets/image/a b.png').toString(),
    'https://acct123.r2.cloudflarestorage.com/h3-assets/assets/image/a%20b.png'
  );
  assert.equal(r2.objectUrl('a/b/c.png').pathname, '/h3-assets/a/b/c.png');
});

test('presigned PUT carries expiry and a signature', async () => {
  const url = new URL(await r2.presignPut('assets/image/x.png', 'image/png', 600));
  assert.equal(url.searchParams.get('X-Amz-Expires'), '600');
  // aws4fetch never signs content-type (S3 keeps it out of SignedHeaders).
  assert.equal(url.searchParams.get('X-Amz-SignedHeaders'), 'host');
  assert.ok(url.searchParams.get('X-Amz-Signature'));
  assert.ok(url.searchParams.get('X-Amz-Credential').includes('AKIDEXAMPLE'));
});

test('presigned GET can force a download filename', async () => {
  const url = new URL(await r2.presignGet('results/abc.mp4', { filename: 'h3-abcd1234.mp4', attachment: true }));
  assert.equal(url.searchParams.get('response-content-disposition'), 'attachment; filename="h3-abcd1234.mp4"');
  assert.equal(url.searchParams.get('X-Amz-Expires'), '900');
});

test('prefix isolates a shared bucket without touching logical keys', async () => {
  const shared = new R2({
    accountId: 'acct123',
    accessKeyId: 'a',
    secretAccessKey: 's',
    bucket: 'animebox-media-test',
    prefix: '/xh_test/'
  });
  assert.equal(shared.prefix, 'xh_test');
  assert.equal(
    shared.objectUrl('assets/image/x.png').toString(),
    'https://acct123.r2.cloudflarestorage.com/animebox-media-test/xh_test/assets/image/x.png'
  );
  const url = new URL(await shared.presignPut('results/abc.mp4', 'video/mp4'));
  assert.ok(url.pathname.endsWith('/animebox-media-test/xh_test/results/abc.mp4'));
});

test('empty R2_ENDPOINT falls back to the account url', () => {
  const envStyle = new R2({ accountId: 'acct123', endpoint: '', accessKeyId: 'a', secretAccessKey: 's', bucket: 'b' });
  assert.equal(envStyle.objectUrl('k').toString(), 'https://acct123.r2.cloudflarestorage.com/b/k');
});

test('custom endpoint replaces the account url', () => {
  const eu = new R2({ endpoint: 'https://acct123.eu.r2.cloudflarestorage.com/', bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' });
  assert.equal(eu.objectUrl('k').toString(), 'https://acct123.eu.r2.cloudflarestorage.com/b/k');
});

test('quotes are stripped from the download filename', async () => {
  const url = new URL(await r2.presignGet('results/abc.mp4', { filename: 'a"b.mp4' }));
  assert.equal(url.searchParams.get('response-content-disposition'), 'inline; filename="ab.mp4"');
});
