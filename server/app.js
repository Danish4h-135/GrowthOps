/**
 * GrowthOps HTTP application (node:http, no framework).
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, normalize, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OTAManager } from '../src/ota/OTAManager.js';
import { buildEnvironmentPolicy, createAdapterFactory } from '../src/ota/factory.js';
import { MockBookingComAdapter } from '../src/ota/providers/mock/MockBookingComAdapter.js';
import { createIntegrationHandlers } from '../src/http/integrationHandlers.js';
import { createLogger } from '../src/ota/logger.js';
import { createAppHandlers } from './http/appHandlers.js';
import {
  createSessionCodec, parseCookies, sessionCookie, SESSION_COOKIE, verifyPassword, verifyAgainstDummy, createLoginLimiter,
} from './auth/session.js';
import { createScheduler } from './jobs/scheduler.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WEB = join(ROOT, 'web');
const STATIC = {
  '/': join(WEB, 'index.html'),
  '/app.js': join(WEB, 'app.js'),
  '/styles.css': join(WEB, 'styles.css'),
  '/shared/integrationCardViewModel.js': join(ROOT, 'src', 'ui', 'integrationCardViewModel.js'),
};
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const MAX_BODY = 64 * 1024;

const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
};

export function createApp({ env = process.env, store, fetch: fetchImpl = globalThis.fetch, logger = createLogger(), now = () => new Date() }) {
  const production = env.NODE_ENV === 'production';
  const policy = buildEnvironmentPolicy(env);
  const mockEnabled = policy.allowedEnvironments.includes('MOCK');
  const mockAdapter = mockEnabled ? new MockBookingComAdapter({ now }) : null;
  const adapterFactory = createAdapterFactory({ env, fetch: fetchImpl, logger, mockAdapter });
  const manager = new OTAManager({ repo: store, adapterFactory, environmentPolicy: policy, logger, now });
  const sessions = createSessionCodec(env.SESSION_SECRET);
  const limiter = createLoginLimiter();
  const integrationApi = createIntegrationHandlers({ manager, logger });
  const app = createAppHandlers({ store, manager, policy, adapterFactory, mockAdapter, mockEnabled, logger });
  const log = logger.child({ component: 'http' });

  function resolveAuth(req) {
    const s = sessions.verify(parseCookies(req.headers.cookie)[SESSION_COOKIE]);
    if (!s) return null;
    const m = store.getMembership(s.userId, s.organizationId); // role re-checked every request
    return m ? { userId: s.userId, organizationId: s.organizationId, role: m.role } : null;
  }

  // ---------------------------------------------------------------- routes
  const routes = [];
  const add = (method, pattern, handler) => {
    const keys = [];
    const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; })}$`);
    routes.push({ method, re, keys, handler });
  };

  add('GET', '/healthz', async () => ({ status: 200, body: { ok: true } }));
  add('POST', '/api/auth/login', async ({ body, ip }) => {
    const email = String(body.email ?? '').trim().toLowerCase();
    if (!limiter.check(`${ip}|${email}`)) return { status: 429, body: { category: 'RATE_LIMITED', message: 'Too many attempts. Try again later.' } };
    const user = store.findUserByEmail(email);
    const ok = user ? verifyPassword(String(body.password ?? ''), user.passwordHash) : verifyAgainstDummy(String(body.password ?? ''));
    if (!ok || !user.memberships.length) return { status: 401, body: { category: 'UNAUTHENTICATED', message: 'Email or password is incorrect.' } };
    limiter.reset(`${ip}|${email}`);
    const token = sessions.issue({ userId: user.id, organizationId: user.memberships[0].organizationId });
    return { status: 200, body: { ok: true }, cookie: sessionCookie(token, { secure: production, maxAge: sessions.ttlSeconds }) };
  });
  add('POST', '/api/auth/logout', async () => ({ status: 200, body: { ok: true }, cookie: sessionCookie('', { secure: production, maxAge: 0 }) }));
  add('POST', '/api/auth/switch-organization', async ({ auth, body }) => {
    if (!auth) return { status: 401, body: { category: 'UNAUTHENTICATED' } };
    const m = store.getMembership(auth.userId, String(body.organizationId ?? ''));
    if (!m) return { status: 404, body: { category: 'NOT_FOUND', message: 'Resource not found.' } };
    return { status: 200, body: { ok: true }, cookie: sessionCookie(sessions.issue({ userId: auth.userId, organizationId: m.organizationId }), { secure: production, maxAge: sessions.ttlSeconds }) };
  });

  add('GET', '/api/me', app.me);
  add('GET', '/api/properties', app.properties);
  add('GET', '/api/integrations', app.integrations);
  add('POST', '/api/integrations', integrationApi.createIntegration);
  add('POST', '/api/integrations/test-connection', integrationApi.testConnection);
  add('GET', '/api/integrations/:id/health', integrationApi.health);
  add('POST', '/api/integrations/:id/connect', integrationApi.connect);
  add('POST', '/api/integrations/:id/disconnect', integrationApi.disconnect);
  add('POST', '/api/integrations/:id/sync', integrationApi.sync);
  add('GET', '/api/conversations', app.conversations);
  add('GET', '/api/conversations/:id/messages', app.messages);
  add('POST', '/api/conversations/:id/reply', integrationApi.reply);
  add('GET', '/api/reservations', app.reservations);
  add('GET', '/api/providers/channex/properties', app.channexProperties);
  if (mockEnabled) add('POST', '/api/dev/mock/:id/simulate', app.simulate);

  // --------------------------------------------------------------- server
  async function readBody(req) {
    let size = 0; const chunks = [];
    for await (const c of req) { size += c.length; if (size > MAX_BODY) throw Object.assign(new Error('too large'), { status: 413 }); chunks.push(c); }
    if (!chunks.length) return {};
    if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) throw Object.assign(new Error('json only'), { status: 415 });
    try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8')); return v && typeof v === 'object' && !Array.isArray(v) ? v : {}; } catch { throw Object.assign(new Error('bad json'), { status: 400 }); }
  }

  function send(res, status, body, extra = {}) {
    res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra });
    res.end(JSON.stringify(body));
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = normalize(url.pathname).replace(/\\/g, '/');
    try {
      if (req.method === 'GET' && STATIC[path]) {
        const file = STATIC[path];
        res.writeHead(200, { ...SECURITY_HEADERS, 'Content-Type': MIME[extname(file)], 'Cache-Control': 'no-cache' });
        return res.end(await readFile(file));
      }
      const route = routes.find((r) => r.method === req.method && r.re.test(path));
      if (!route) return send(res, path.startsWith('/api/') ? 404 : 404, { category: 'NOT_FOUND', message: 'Not found.' });
      if (req.method !== 'GET') {
        // CSRF defence: custom header + same-origin check.
        if (req.headers['x-growthops-request'] !== '1') return send(res, 403, { category: 'FORBIDDEN', message: 'Missing request header.' });
        const origin = req.headers.origin;
        if (origin && new URL(origin).host !== req.headers.host) return send(res, 403, { category: 'FORBIDDEN', message: 'Cross-origin request refused.' });
      }
      const m = route.re.exec(path);
      const params = Object.fromEntries(route.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      const body = req.method === 'GET' ? {} : await readBody(req);
      const out = await route.handler({ auth: resolveAuth(req), params, body, ip: req.socket.remoteAddress });
      send(res, out.status, out.body, out.cookie ? { 'Set-Cookie': out.cookie } : {});
    } catch (err) {
      if (err.status) return send(res, err.status, { category: 'INVALID_PAYLOAD', message: 'Invalid request.' });
      log.error('request crashed', { path, error: err });
      send(res, 500, { category: 'INTERNAL', message: 'Something went wrong.' });
    }
  });

  const scheduler = createScheduler({ store, manager, adapterFactory, env, logger });
  return {
    server, manager, store, mockAdapter, policy, scheduler,
    async close() { scheduler.stop(); await new Promise((r) => server.close(r)); store.flush?.(); },
  };
}
