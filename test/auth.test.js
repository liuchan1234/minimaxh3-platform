import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearCookie,
  createLimiter,
  parseCookies,
  passwordMatches,
  safeEqualHost,
  sessionCookie,
  signSession,
  verifySession
} from '../src/auth.js';

const SECRET = 'test-secret';

test('签名 cookie 可以验证', () => {
  const token = signSession(SECRET);
  assert.equal(verifySession(SECRET, token), true);
});

test('改过的 token 验证失败', () => {
  const token = signSession(SECRET);
  assert.equal(verifySession(SECRET, `${token}x`), false);
  const [v, payload, mac] = token.split('.');
  const forged = `${v}.${Buffer.from(JSON.stringify({ iat: 1, exp: Date.now() + 9e9 })).toString('base64url')}.${mac}`;
  assert.equal(verifySession(SECRET, forged), false);
  assert.equal(verifySession('other-secret', token), false);
  assert.equal(verifySession(SECRET, 'v1.abc'), false);
  assert.equal(verifySession(SECRET, undefined), false);
});

test('过期 token 验证失败', () => {
  assert.equal(verifySession(SECRET, signSession(SECRET, -1000)), false);
});

test('密码比较正确且不接受空密码', () => {
  assert.equal(passwordMatches('hunter2', 'hunter2'), true);
  assert.equal(passwordMatches('hunter2', 'hunter3'), false);
  assert.equal(passwordMatches('', ''), false);
  assert.equal(passwordMatches(undefined, 'x'), false);
});

test('parseCookies 处理多值与编码', () => {
  assert.deepEqual(parseCookies('a=1; h3_session=v1.x.y; b=%E4%B8%AD'), {
    a: '1',
    h3_session: 'v1.x.y',
    b: '中'
  });
  assert.deepEqual(parseCookies(''), {});
});

test('cookie 带安全属性', () => {
  assert.match(sessionCookie('tok'), /HttpOnly/);
  assert.match(sessionCookie('tok'), /SameSite=Lax/);
  assert.match(sessionCookie('tok'), /Secure/);
  assert.doesNotMatch(sessionCookie('tok', { secure: false }), /Secure/);
  assert.match(clearCookie(), /Max-Age=0/);
});

test('Origin 校验', () => {
  assert.equal(safeEqualHost('https://app.example.com', '', 'app.example.com'), true);
  assert.equal(safeEqualHost('https://evil.example.com', '', 'app.example.com'), false);
  assert.equal(safeEqualHost('https://evil.example.com', 'https://app.example.com', 'app.example.com'), false);
  assert.equal(safeEqualHost('https://app.example.com', 'https://app.example.com', 'internal:3000'), true);
  assert.equal(safeEqualHost('', '', 'app.example.com'), true);
  assert.equal(safeEqualHost('not a url', '', 'app.example.com'), false);
});

test('限流窗口', () => {
  const take = createLimiter({ limit: 2, windowMs: 60_000 });
  assert.equal(take('ip').ok, true);
  assert.equal(take('ip').ok, true);
  const blocked = take('ip');
  assert.equal(blocked.ok, false);
  assert.ok(blocked.retryAfter > 0);
  assert.equal(take('other').ok, true);
});
