/**
 * Authentication + sessions.
 *
 * - Passwords: scrypt (N=2^15) with per-user salt, constant-time compare.
 * - Sessions: stateless HMAC-SHA256 signed cookie `go_session`
 *   (HttpOnly, SameSite=Strict, Secure in production), 12h lifetime.
 * - The session holds userId + organizationId; role is re-read from the
 *   membership on every request, so revoking membership takes effect at once.
 * - CSRF: state-changing requests must carry `X-GrowthOps-Request: 1`
 *   (cannot be set cross-site without CORS, which the server never grants).
 */
import { scryptSync, randomBytes, timingSafeEqual, createHmac } from 'node:crypto';

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
export const SESSION_COOKIE = 'go_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 10) throw new Error('password must be at least 10 characters');
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32, SCRYPT);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export function verifyPassword(password, stored) {
  const [alg, saltB64, hashB64] = String(stored ?? '').split('$');
  if (alg !== 'scrypt' || !saltB64 || !hashB64 || typeof password !== 'string') return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = scryptSync(password, Buffer.from(saltB64, 'base64'), expected.length, SCRYPT);
  return timingSafeEqual(actual, expected);
}

// A fixed hash so unknown-email logins cost the same as wrong-password logins.
const DUMMY_HASH = hashPassword('dummy-password-for-timing');
export const verifyAgainstDummy = (password) => { verifyPassword(password, DUMMY_HASH); return false; };

export function createSessionCodec(secret, { now = () => Date.now() } = {}) {
  if (typeof secret !== 'string' || secret.length < 32) throw new Error('SESSION_SECRET must be at least 32 characters');
  const sign = (data) => createHmac('sha256', secret).update(data).digest('base64url');
  return {
    issue({ userId, organizationId }) {
      const payload = Buffer.from(JSON.stringify({ uid: userId, org: organizationId, exp: now() + SESSION_TTL_MS })).toString('base64url');
      return `${payload}.${sign(payload)}`;
    },
    verify(token) {
      const [payload, sig] = String(token ?? '').split('.');
      if (!payload || !sig) return null;
      const good = Buffer.from(sign(payload));
      const given = Buffer.from(sig);
      if (good.length !== given.length || !timingSafeEqual(good, given)) return null;
      try {
        const p = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (typeof p.exp !== 'number' || p.exp < now()) return null;
        return { userId: p.uid, organizationId: p.org };
      } catch { return null; }
    },
    ttlSeconds: SESSION_TTL_MS / 1000,
  };
}

export function parseCookies(header) {
  const out = {};
  for (const part of String(header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function sessionCookie(value, { secure, maxAge }) {
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

/** Simple fixed-window login limiter (per key, e.g. IP+email). */
export function createLoginLimiter({ max = 10, windowMs = 15 * 60 * 1000, now = () => Date.now() } = {}) {
  const hits = new Map();
  return {
    check(key) {
      const t = now();
      const h = hits.get(key);
      if (!h || t - h.start > windowMs) { hits.set(key, { start: t, n: 1 }); return true; }
      h.n += 1;
      return h.n <= max;
    },
    reset(key) { hits.delete(key); },
  };
}
