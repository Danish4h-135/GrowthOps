/**
 * Shared deterministic test setup. No network, no real credentials, fixed clock.
 */
import { generateKeyPairSync, createSign } from 'node:crypto';
import { InMemoryOtaRepository } from '../src/ota/repository/InMemoryOtaRepository.js';
import { OTAManager } from '../src/ota/OTAManager.js';
import { MockBookingComAdapter } from '../src/ota/providers/mock/MockBookingComAdapter.js';
import { Provider, Environment } from '../src/ota/domain.js';

export const T0 = Date.parse('2026-11-27T12:00:00Z');

export function fixedClock(start = T0) {
  let t = start;
  return { now: () => new Date(t), nowMs: () => t, advance: (ms) => { t += ms; }, set: (ms) => { t = ms; } };
}

/** Two tenants, one property each, a manager wired to a shared mock adapter. */
export function setupMockWorld({ connectionTypes } = {}) {
  const clock = fixedClock();
  const repo = new InMemoryOtaRepository({ now: clock.now });
  const orgA = repo.seedOrganization({ name: 'Org A' });
  const orgB = repo.seedOrganization({ name: 'Org B' });
  const propA = repo.seedProperty({ organizationId: orgA.id, name: 'Hotel A' });
  const propB = repo.seedProperty({ organizationId: orgB.id, name: 'Hotel B' });
  const mock = new MockBookingComAdapter({ now: clock.now, connectionTypes });
  const manager = new OTAManager({
    repo,
    adapterFactory: () => mock,
    environmentPolicy: { allowedEnvironments: [Environment.MOCK], testPropertyAllowlist: { [Provider.BOOKING_COM]: [] } },
    now: clock.now,
  });
  const ctxA = { organizationId: orgA.id, userId: 'user-a' };
  const ctxB = { organizationId: orgB.id, userId: 'user-b' };
  return { clock, repo, mock, manager, orgA, orgB, propA, propB, ctxA, ctxB };
}

export async function connectedIntegration(world, { ctx = world.ctxA, property = world.propA, externalPropertyId = '1000001' } = {}) {
  const integ = await world.manager.createIntegration(ctx, { propertyId: property.id, provider: Provider.BOOKING_COM, environment: Environment.MOCK, externalPropertyId });
  return world.manager.connect(ctx, integ.id);
}

// ---------------------------------------------------------------- JWT helpers

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const TEST_JWK = { ...publicKey.export({ format: 'jwk' }), kid: 'test-kid', alg: 'RS256', use: 'sig' };

/** Signed RS256 JWT for tests (synthetic – not a Booking.com token). */
export function makeJwt({ expSec, sub = 'synthetic-machine-account' }) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const input = `${enc({ alg: 'RS256', typ: 'JWT', kid: 'test-kid' })}.${enc({ sub, exp: expSec, iat: expSec - 3600 })}`;
  const sig = createSign('RSA-SHA256').update(input).sign(privateKey).toString('base64url');
  return `${input}.${sig}`;
}

/**
 * Tiny programmable fetch. routes: [{ method, match: RegExp, handler: (req)=>Response-like | Promise }]
 * Records every request (with Authorization redacted for assertions).
 */
export function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    calls.push({ method, url: String(url), headers: { ...(init.headers ?? {}) }, body: init.body });
    const route = routes.find((r) => r.method === method && r.match.test(String(url)));
    if (!route) return response(404, 'no fake route');
    return route.handler({ url: new URL(url), method, headers: init.headers ?? {}, body: init.body, signal: init.signal });
  };
  fn.calls = calls;
  return fn;
}

export function response(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status, ok: status >= 200 && status < 300,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    text: async () => text,
    json: async () => JSON.parse(text),
  };
}

/** A fetch handler that never resolves until aborted (simulates a hung provider). */
export function hang({ signal }) {
  return new Promise((_, reject) => {
    signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
}
