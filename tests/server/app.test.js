/**
 * HTTP-level tests: real server on an ephemeral port, temp data file,
 * MOCK provider only (no Booking.com, no network beyond 127.0.0.1).
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FileStore } from '../../server/store/FileStore.js';
import { createApp } from '../../server/app.js';
import { hashPassword, createSessionCodec } from '../../server/auth/session.js';
import { silentLogger } from '../../src/ota/logger.js';

const PASSWORD = 'correct-horse-battery';
const ENV = { OTA_ENABLE_MOCK: 'true', SESSION_SECRET: 'x'.repeat(40), NODE_ENV: 'test' };

describe('GrowthOps HTTP app', () => {
  let dir; let file; let app; let base; let store; let orgA; let orgB; let propA; let propB;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'growthops-'));
    file = join(dir, 'db.json');
    store = new FileStore({ file, debounceMs: 1 });
    orgA = store.seedOrganization({ name: 'Org A' });
    orgB = store.seedOrganization({ name: 'Org B' });
    propA = store.seedProperty({ organizationId: orgA.id, name: 'Hotel A' });
    propB = store.seedProperty({ organizationId: orgB.id, name: 'Hotel B' });
    const hash = hashPassword(PASSWORD);
    store.addUser({ email: 'a@example.test', passwordHash: hash, memberships: [{ organizationId: orgA.id, role: 'owner' }] });
    store.addUser({ email: 'b@example.test', passwordHash: hash, memberships: [{ organizationId: orgB.id, role: 'owner' }] });
    store.addUser({ email: 'member@example.test', passwordHash: hash, memberships: [{ organizationId: orgA.id, role: 'member' }] });
    app = createApp({ env: ENV, store, logger: silentLogger });
    await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${app.server.address().port}`;
  });
  after(async () => { await app.close(); rmSync(dir, { recursive: true, force: true }); });

  async function login(email) {
    const r = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-GrowthOps-Request': '1' }, body: JSON.stringify({ email, password: PASSWORD }) });
    assert.equal(r.status, 200);
    const cookie = r.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    return cookie.split(';')[0];
  }
  const client = (cookie) => async (path, { method = 'GET', body, headers = {} } = {}) => {
    const r = await fetch(`${base}${path}`, {
      method, headers: { Cookie: cookie, ...(method === 'GET' ? {} : { 'Content-Type': 'application/json', 'X-GrowthOps-Request': '1' }), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json(), headers: r.headers };
  };

  test('login: wrong password and unknown user rejected identically; session required for API', async () => {
    const bad = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-GrowthOps-Request': '1' }, body: JSON.stringify({ email: 'a@example.test', password: 'wrong-password!!' }) });
    const unknown = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-GrowthOps-Request': '1' }, body: JSON.stringify({ email: 'nobody@example.test', password: 'wrong-password!!' }) });
    assert.equal(bad.status, 401);
    assert.equal(unknown.status, 401);
    assert.deepEqual(await bad.json(), await unknown.json());
    assert.equal((await fetch(`${base}/api/me`)).status, 401);
    // forged / tampered session
    const forged = createSessionCodec('y'.repeat(40)).issue({ userId: 'u', organizationId: orgA.id });
    assert.equal((await fetch(`${base}/api/me`, { headers: { Cookie: `go_session=${forged}` } })).status, 401);
  });

  test('CSRF: state-changing request without header or from another origin is refused', async () => {
    const cookie = await login('a@example.test');
    const noHeader = await fetch(`${base}/api/integrations`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(noHeader.status, 403);
    const cross = await fetch(`${base}/api/integrations`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json', 'X-GrowthOps-Request': '1', Origin: 'https://evil.example' }, body: '{}' });
    assert.equal(cross.status, 403);
  });

  test('security headers + static files; no path traversal', async () => {
    const r = await fetch(`${base}/`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
    assert.match(await r.text(), /GrowthOps/);
    assert.equal((await fetch(`${base}/shared/integrationCardViewModel.js`)).status, 200);
    for (const p of ['/../package.json', '/%2e%2e/.env', '/server/app.js', '/.env']) assert.equal((await fetch(`${base}${p}`)).status, 404, p);
  });

  test('end-to-end: connect MOCK, simulate, sync, inbox reply, reservations; tenant B sees nothing', async () => {
    const a = client(await login('a@example.test'));
    const b = client(await login('b@example.test'));
    const me = await a('/api/me');
    assert.equal(me.body.organization.id, orgA.id);
    assert.deepEqual(me.body.environments, ['MOCK'], 'TEST not offered without Booking.com credentials');
    assert.match(me.body.manualActions.join(' '), /MANUAL ACTION REQUIRED/);

    const created = await a('/api/integrations', { method: 'POST', body: { propertyId: propA.id, provider: 'BOOKING_COM', environment: 'MOCK', externalPropertyId: '1000001', organizationId: orgB.id } });
    assert.equal(created.status, 200);
    const id = created.body.id;
    assert.equal((await a(`/api/integrations/${id}/connect`, { method: 'POST' })).body.status, 'CONNECTED');
    assert.equal((await a(`/api/dev/mock/${id}/simulate`, { method: 'POST', body: { type: 'reservation' } })).status, 200);
    const sync = await a(`/api/integrations/${id}/sync`, { method: 'POST' });
    assert.equal(sync.body.ok, true);
    assert.equal(sync.body.reservations.counts.created, 1);
    assert.equal(sync.body.messages.counts.inserted, 1);

    const convs = await a('/api/conversations');
    assert.equal(convs.body.length, 1);
    assert.ok(convs.body[0].reservation, 'conversation linked to reservation');
    const reply = await a(`/api/conversations/${convs.body[0].id}/reply`, { method: 'POST', body: { content: 'Welcome! Check-in from 15:00.', idempotencyKey: 'k-1' } });
    assert.equal(reply.body.deliveryStatus, 'SENT');
    const msgs = await a(`/api/conversations/${convs.body[0].id}/messages`);
    assert.deepEqual(msgs.body.map((m) => m.direction), ['INBOUND', 'OUTBOUND']);

    await a(`/api/dev/mock/${id}/simulate`, { method: 'POST', body: { type: 'cancellation' } });
    await a(`/api/integrations/${id}/sync`, { method: 'POST' });
    const res = await a('/api/reservations');
    assert.equal(res.body.length, 1);
    assert.equal(res.body[0].status, 'CANCELLED');

    const t = await a('/api/integrations/test-connection', { method: 'POST', body: { integrationId: id } });
    assert.deepEqual([t.body.provider, t.body.environment, t.body.status, t.body.authentication, t.body.simulated], ['BOOKING_COM', 'MOCK', 'CONNECTED', 'SUCCESS', true]);

    // ---- tenant B: no visibility, no access by id, cannot switch into A
    for (const p of ['/api/integrations', '/api/conversations', '/api/reservations']) assert.deepEqual((await b(p)).body, [], p);
    assert.equal((await b(`/api/integrations/${id}/health`)).status, 404);
    assert.equal((await b(`/api/integrations/${id}/sync`, { method: 'POST' })).status, 404);
    assert.equal((await b(`/api/dev/mock/${id}/simulate`, { method: 'POST', body: { type: 'reservation' } })).status, 404);
    assert.equal((await b(`/api/conversations/${convs.body[0].id}/messages`)).status, 404);
    assert.equal((await b(`/api/conversations/${convs.body[0].id}/reply`, { method: 'POST', body: { content: 'hi' } })).status, 404);
    assert.equal((await b('/api/integrations/test-connection', { method: 'POST', body: { integrationId: id } })).status, 404);
    assert.equal((await b('/api/auth/switch-organization', { method: 'POST', body: { organizationId: orgA.id } })).status, 404);
    assert.equal((await b('/api/integrations', { method: 'POST', body: { propertyId: propB.id, provider: 'BOOKING_COM', environment: 'MOCK', externalPropertyId: '1000001' } })).status, 422, 'cannot claim an external property owned by another tenant');

    // ---- members cannot manage integrations
    const m = client(await login('member@example.test'));
    assert.equal((await m(`/api/integrations/${id}/disconnect`, { method: 'POST' })).status, 403);
    assert.equal((await m(`/api/integrations/${id}/health`)).status, 200);
  });

  test('persistence: state survives restart; data file contains no session secret or password', async () => {
    store.flush();
    const raw = readFileSync(file, 'utf8');
    assert.equal(raw.includes(PASSWORD), false);
    assert.equal(raw.includes(ENV.SESSION_SECRET), false);
    const reloaded = new FileStore({ file });
    const ctx = { organizationId: orgA.id };
    assert.equal((await reloaded.listReservations(ctx)).length, 1);
    assert.equal((await reloaded.listIntegrations(ctx)).length, 1);
    assert.equal((await reloaded.listReservations({ organizationId: orgB.id })).length, 0);
    assert.ok(reloaded.findUserByEmail('A@Example.test'));
    // idempotency indexes persisted too
    const integ = (await reloaded.listIntegrations(ctx))[0];
    const r = (await reloaded.listReservations(ctx))[0];
    assert.equal((await reloaded.getReservationByExternalId(ctx, integ.id, r.externalBookingId)).id, r.id);
  });
});
