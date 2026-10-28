import crypto from 'node:crypto';

export const COOKIE_NAME = 'h3_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest();

function mac(secret, data) {
  return b64u(crypto.createHmac('sha256', secret).update(data).digest());
}

export function signSession(secret, ttlMs = SESSION_TTL_MS) {
  const payload = b64u(JSON.stringify({ iat: Date.now(), exp: Date.now() + ttlMs }));
  return `v1.${payload}.${mac(secret, `v1.${payload}`)}`;
}

export function verifySession(secret, token) {
  if (typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return false;
  const expected = mac(secret, `v1.${parts[1]}`);
  const a = Buffer.from(parts[2]);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return Number(payload.exp) > Date.now();
  } catch {
    return false;
  }
}

export function passwordMatches(input, expected) {
  if (!expected) return false;
  return crypto.timingSafeEqual(sha256(input ?? ''), sha256(expected));
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (!key) continue;
    out[key] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

export function sessionCookie(token, { secure = true } = {}) {
  const flags = [`${COOKIE_NAME}=${encodeURIComponent(token)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${SESSION_TTL_MS / 1000}`];
  if (secure) flags.push('Secure');
  return flags.join('; ');
}

export function clearCookie() {
  return `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

/** Simple fixed-window limiter keyed by IP. */
export function createLimiter({ limit, windowMs }) {
  const hits = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [key, value] of hits) if (now - value.start > windowMs) hits.delete(key);
  }, Math.min(windowMs, 60_000)).unref?.();

  return function take(key) {
    const now = Date.now();
    const entry = hits.get(key);
    if (!entry || now - entry.start > windowMs) {
      hits.set(key, { start: now, count: 1 });
      return { ok: true, retryAfter: 0 };
    }
    entry.count += 1;
    if (entry.count > limit) {
      return { ok: false, retryAfter: Math.ceil((entry.start + windowMs - now) / 1000) };
    }
    return { ok: true, retryAfter: 0 };
  };
}

export function safeEqualHost(origin, allowedOrigin, requestHost) {
  if (!origin) return true; // same-origin fetch from older browsers may omit it
  try {
    const from = new URL(origin).host;
    if (allowedOrigin && new URL(allowedOrigin).host === from) return true;
    return from === requestHost;
  } catch {
    return false;
  }
}
