import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { BookingComAuthService } from '../../src/ota/providers/bookingcom/BookingComAuthService.js';
import { ErrorCategory } from '../../src/ota/errors.js';
import { createMemoryLogger } from '../../src/ota/logger.js';
import { fixedClock, fakeFetch, response, makeJwt, hang, TEST_JWK } from '../helpers.js';

const SECRET = 'synthetic-client-secret-DO-NOT-LEAK';
const EXCHANGE = /token-based-authentication\/exchange$/;

function tokenRoute(clock, { status = 200, body } = {}) {
  let n = 0;
  return {
    method: 'POST', match: EXCHANGE,
    handler: ({ body: reqBody, headers }) => {
      n++;
      assert.equal(headers['Content-Type'], 'application/json');
      const parsed = JSON.parse(reqBody);
      assert.deepEqual(Object.keys(parsed).sort(), ['client_id', 'client_secret']);
      if (status !== 200) return response(status, { errors: [{ message: 'nope' }] });
      return response(200, body ?? { jwt: makeJwt({ expSec: Math.floor(clock.nowMs() / 1000) + 3600, sub: `tok-${n}` }), ruid: `ruid-${n}` });
    },
  };
}

describe('Booking.com machine-account authentication', () => {
  test('[03] authentication: exchanges client_id/secret for a JWT via the documented endpoint', async () => {
    const clock = fixedClock();
    const f = fakeFetch([tokenRoute(clock)]);
    const auth = new BookingComAuthService({ clientId: 'cid', clientSecret: SECRET, fetch: f, now: clock.nowMs });
    const jwt = await auth.getAccessToken();
    assert.equal(jwt.split('.').length, 3);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].url, 'https://connectivity-authentication.booking.com/token-based-authentication/exchange');
    assert.equal(f.calls[0].method, 'POST');
    const st = auth.getStatus();
    assert.equal(st.state, 'VALID');
    assert.equal(st.expiresAt, new Date(clock.nowMs() + 3600_000).toISOString());
    assert.equal(JSON.stringify(st).includes(jwt), false, 'status never contains token');
    // cached: no second exchange
    assert.equal(await auth.getAccessToken(), jwt);
    assert.equal(f.calls.length, 1);
  });

  test('[03b] authentication failure: 401 -> AUTHENTICATION, bad request -> CONFIGURATION, no token cached', async () => {
    const clock = fixedClock();
    for (const [status, cat] of [[401, ErrorCategory.AUTHENTICATION], [400, ErrorCategory.CONFIGURATION], [415, ErrorCategory.CONFIGURATION], [429, ErrorCategory.RATE_LIMITED], [503, ErrorCategory.PROVIDER_SERVER_ERROR]]) {
      const auth = new BookingComAuthService({ clientId: 'cid', clientSecret: SECRET, fetch: fakeFetch([tokenRoute(clock, { status })]), now: clock.nowMs });
      await assert.rejects(auth.getAccessToken(), (e) => e.category === cat && e.httpStatus === status && !String(e.message + e.detail).includes(SECRET));
      assert.equal(auth.getStatus().state, 'ERROR');
    }
    // malformed: 200 without a JWT
    const bad = new BookingComAuthService({ clientId: 'cid', clientSecret: SECRET, fetch: fakeFetch([tokenRoute(clock, { body: { jwt: 'not-a-jwt' } })]), now: clock.nowMs });
    await assert.rejects(bad.getAccessToken(), (e) => e.category === ErrorCategory.MALFORMED_RESPONSE);
    // missing credentials -> MANUAL ACTION REQUIRED
    assert.throws(() => new BookingComAuthService({ clientId: '', clientSecret: '' }), (e) => e.category === ErrorCategory.CONFIGURATION && /MANUAL ACTION REQUIRED/.test(e.detail));
  });

  test('[03c] authentication timeout -> TIMEOUT', async () => {
    const clock = fixedClock();
    const auth = new BookingComAuthService({ clientId: 'cid', clientSecret: SECRET, fetch: fakeFetch([{ method: 'POST', match: EXCHANGE, handler: hang }]), now: clock.nowMs, timeoutMs: 20 });
    await assert.rejects(auth.getAccessToken(), (e) => e.category === ErrorCategory.TIMEOUT);
  });

  test('[04] token expiry: status moves VALID -> EXPIRING -> EXPIRED with the clock', async () => {
    const clock = fixedClock();
    const auth = new BookingComAuthService({ clientId: 'cid', clientSecret: SECRET, fetch: fakeFetch([tokenRoute(clock)]), now: clock.nowMs, refreshBufferMs: 5 * 60_000 });
    await auth.getAccessToken();
    assert.equal(auth.getStatus().state, 'VALID');
    clock.advance(56 * 60_000);
    assert.equal(auth.getStatus().state, 'EXPIRING');
    clock.advance(5 * 60_000);
    assert.equal(auth.getStatus().state, 'EXPIRED');
  });

  test('[05] token refresh: refreshed inside safety buffer, single-flight, invalidate forces refresh, budget guard', async () => {
    const clock = fixedClock();
    const f = fakeFetch([tokenRoute(clock)]);
    const auth = new BookingComAuthService({ clientId: 'cid', clientSecret: SECRET, fetch: f, now: clock.nowMs, refreshBufferMs: 5 * 60_000, maxExchangesPerHour: 3 });
    const t1 = await auth.getAccessToken();
    clock.advance(54 * 60_000);
    assert.equal(await auth.getAccessToken(), t1, 'still outside buffer');
    clock.advance(2 * 60_000); // 56 min: inside 5-min buffer
    const [a, b, c] = await Promise.all([auth.getAccessToken(), auth.getAccessToken(), auth.getAccessToken()]);
    assert.notEqual(a, t1);
    assert.ok(a === b && b === c, 'concurrent callers share one exchange');
    assert.equal(f.calls.length, 2);
    auth.invalidate();
    const t3 = await auth.getAccessToken();
    assert.notEqual(t3, a);
    assert.equal(f.calls.length, 3);
    auth.invalidate();
    await assert.rejects(auth.getAccessToken(), (e) => e.category === ErrorCategory.RATE_LIMITED && e.retryAfterMs > 0);
    assert.equal(f.calls.length, 3, 'budget guard did not call Booking.com');
    clock.advance(61 * 60_000);
    await auth.getAccessToken();
    assert.equal(f.calls.length, 4, 'budget recovers after an hour');
  });

  test('verifies token signature against JWKS', async () => {
    const clock = fixedClock();
    const f = fakeFetch([tokenRoute(clock), { method: 'GET', match: /jwks\.json$/, handler: () => response(200, { keys: [TEST_JWK] }) }]);
    const auth = new BookingComAuthService({ clientId: 'cid', clientSecret: SECRET, fetch: f, now: clock.nowMs });
    const v = await auth.verifyCurrentToken();
    assert.equal(v.signatureValid, true);
    assert.equal(v.alg, 'RS256');
    assert.equal(v.notExpired, true);
  });

  test('secrets and tokens never leak through logs, JSON or inspect', async () => {
    const clock = fixedClock();
    const log = createMemoryLogger();
    const auth = new BookingComAuthService({ clientId: 'cid', clientSecret: SECRET, fetch: fakeFetch([tokenRoute(clock)]), now: clock.nowMs, logger: log });
    const jwt = await auth.getAccessToken();
    const surfaces = [JSON.stringify(auth), inspect(auth, { depth: 10, showHidden: true }), ...log.lines];
    for (const s of surfaces) {
      assert.equal(s.includes(SECRET), false);
      assert.equal(s.includes(jwt), false);
    }
    assert.ok(log.lines.length >= 1);
  });
});
