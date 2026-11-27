import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadBookingComConfig } from '../../src/ota/providers/bookingcom/config.js';
import { buildEnvironmentPolicy, createAdapterFactory } from '../../src/ota/factory.js';
import { createIntegrationHandlers } from '../../src/http/integrationHandlers.js';
import { toIntegrationCardViewModel } from '../../src/ui/integrationCardViewModel.js';
import { redact, redactString, REDACTED } from '../../src/ota/logger.js';
import { encryptSecret, decryptSecret } from '../../src/ota/credentials.js';
import { ErrorCategory } from '../../src/ota/errors.js';
import { setupMockWorld, connectedIntegration } from '../helpers.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const walk = (d) => readdirSync(d).flatMap((f) => { const p = join(d, f); return statSync(p).isDirectory() ? walk(p) : [p]; });

describe('security', () => {
  test('environment config: TEST default, PRODUCTION refused without explicit opt-in, separate prod credential vars', () => {
    const t = loadBookingComConfig({ BOOKINGCOM_CLIENT_ID: 'a', BOOKINGCOM_CLIENT_SECRET: 'b', BOOKINGCOM_TEST_PROPERTY_ID: '1, 2 ,' });
    assert.equal(t.environment, 'TEST');
    assert.deepEqual(t.testPropertyIds, ['1', '2']);
    assert.throws(() => loadBookingComConfig({ BOOKINGCOM_ENV: 'production', BOOKINGCOM_CLIENT_ID: 'a', BOOKINGCOM_CLIENT_SECRET: 'b' }), (e) => e.category === ErrorCategory.CONFIGURATION);
    const p = loadBookingComConfig({ BOOKINGCOM_ENV: 'production', BOOKINGCOM_ALLOW_PRODUCTION: 'true', BOOKINGCOM_CLIENT_ID: 'test-id', BOOKINGCOM_CLIENT_SECRET: 'test-secret' });
    assert.equal(p.isConfigured, false, 'test credentials are not picked up by production');
    assert.deepEqual(p.missing, ['BOOKINGCOM_PROD_CLIENT_ID', 'BOOKINGCOM_PROD_CLIENT_SECRET']);
    assert.throws(() => loadBookingComConfig({ BOOKINGCOM_ENV: 'staging' }), (e) => e.category === ErrorCategory.CONFIGURATION);
    const missing = loadBookingComConfig({});
    assert.deepEqual(missing.missing, ['BOOKINGCOM_CLIENT_ID', 'BOOKINGCOM_CLIENT_SECRET']);
  });

  test('adapter factory: mock disabled in production, env mismatch refused, policy reflects env', () => {
    const creds = { BOOKINGCOM_CLIENT_ID: 'a', BOOKINGCOM_CLIENT_SECRET: 'b', BOOKINGCOM_TEST_PROPERTY_ID: '1' };
    assert.deepEqual(buildEnvironmentPolicy({ ...creds, OTA_ENABLE_MOCK: 'true', NODE_ENV: 'production' }).allowedEnvironments, ['TEST']);
    assert.deepEqual(buildEnvironmentPolicy({ ...creds, OTA_ENABLE_MOCK: 'true' }).allowedEnvironments, ['TEST', 'MOCK']);
    const unconfigured = buildEnvironmentPolicy({ OTA_ENABLE_MOCK: 'true' });
    assert.deepEqual(unconfigured.allowedEnvironments, ['MOCK'], 'TEST not offered without credentials');
    assert.match(unconfigured.manualActions.join(' '), /MANUAL ACTION REQUIRED: set BOOKINGCOM_CLIENT_ID, BOOKINGCOM_CLIENT_SECRET/);
    const prodFactory = createAdapterFactory({ env: { OTA_ENABLE_MOCK: 'true', NODE_ENV: 'production' } });
    assert.throws(() => prodFactory({ provider: 'BOOKING_COM', environment: 'MOCK' }), (e) => e.category === ErrorCategory.CONFIGURATION);
    const testFactory = createAdapterFactory({ env: { BOOKINGCOM_ENV: 'test', BOOKINGCOM_CLIENT_ID: 'a', BOOKINGCOM_CLIENT_SECRET: 'b' } });
    assert.throws(() => testFactory({ provider: 'BOOKING_COM', environment: 'PRODUCTION' }), (e) => e.category === ErrorCategory.CONFIGURATION);
    const a1 = testFactory({ provider: 'BOOKING_COM', environment: 'TEST' });
    assert.equal(a1, testFactory({ provider: 'BOOKING_COM', environment: 'TEST' }), 'one shared adapter/token cache per environment');
    assert.equal(JSON.stringify(a1).includes('"b"'), false);
    assert.throws(() => createAdapterFactory({ env: {} })({ provider: 'BOOKING_COM', environment: 'TEST' }), (e) => /MANUAL ACTION REQUIRED/.test(e.detail));
  });

  test('handlers: require session, ignore client-supplied organizationId, admin-only management, sanitized errors', async () => {
    const w = setupMockWorld();
    const integ = await connectedIntegration(w);
    const h = createIntegrationHandlers({ manager: w.manager });
    const authA = { userId: 'ua', organizationId: w.orgA.id, role: 'member' };
    const authB = { userId: 'ub', organizationId: w.orgB.id, role: 'owner' };

    assert.equal((await h.testConnection({ auth: null, body: { integrationId: integ.id } })).status, 401);
    // B tries to reach A's integration, even naming A's organization in the body
    const r = await h.testConnection({ auth: authB, body: { integrationId: integ.id, organizationId: w.orgA.id } });
    assert.equal(r.status, 404);
    assert.equal(r.body.category, ErrorCategory.NOT_FOUND);
    assert.equal('detail' in r.body, false);
    // A (member) may test but not disconnect
    const ok = await h.testConnection({ auth: authA, body: { integrationId: integ.id } });
    assert.equal(ok.status, 200);
    assert.deepEqual([ok.body.provider, ok.body.status, ok.body.authentication], ['BOOKING_COM', 'CONNECTED', 'SUCCESS']);
    assert.equal((await h.disconnect({ auth: authA, params: { id: integ.id } })).status, 403);
    assert.equal((await h.health({ auth: authA, params: { id: 'not-a-uuid' } })).status, 400);
    const created = await h.createIntegration({ auth: { ...authB, role: 'admin' }, body: { propertyId: w.propA.id, provider: 'BOOKING_COM', environment: 'MOCK', externalPropertyId: '1000005', organizationId: w.orgA.id } });
    assert.equal(created.status, 404, "B cannot attach an integration to A's property");
    w.mock.failNext('fetchReservationEvents', 'HTTP_500');
    const sync = await h.sync({ auth: authA, params: { id: integ.id } });
    assert.equal(sync.status, 200);
    assert.equal(sync.body.reservations.error.category, ErrorCategory.PROVIDER_SERVER_ERROR);
    assert.equal(JSON.stringify(sync.body).includes('mock: simulated'), false, 'internal detail not exposed');
  });

  test('dashboard view model: TEST/MOCK clearly labelled, only whitelisted fields, secrets dropped', () => {
    const vm = toIntegrationCardViewModel({
      provider: 'BOOKING_COM', environment: 'TEST', status: 'CONNECTED', propertyId: '1000001', propertyName: 'Test Hotel',
      capabilities: ['RESERVATIONS_READ', 'MESSAGING_SEND'], lastSuccessfulSyncAt: '2026-11-27T12:00:00.000Z', lastError: null,
      tokenStatus: { state: 'VALID', expiresAt: '2026-11-27T13:00:00.000Z' },
      accessToken: 'eyJhbGciOi.leak.leak', clientSecret: 'leak',
    });
    assert.equal(vm.environment, 'TEST');
    assert.equal(vm.connection, 'Connected');
    assert.equal(vm.property, 'Test Hotel (1000001)');
    assert.equal(vm.tokenStatus, 'Valid');
    assert.equal(JSON.stringify(vm).includes('leak'), false);
    assert.equal(toIntegrationCardViewModel({ environment: 'MOCK', status: 'DISCONNECTED' }).environment, 'MOCK (simulated)');
    assert.equal(toIntegrationCardViewModel({ environment: 'MOCK' }).simulated, true);
  });

  test('log redaction: keys, bearer headers, JWTs, JSON bodies', () => {
    const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJlLXNpZw';
    const out = redact({ client_secret: 's3cr3t', headers: { Authorization: `Bearer ${jwt}` }, note: `token ${jwt}`, body: `{"client_secret":"s3cr3t","client_id":"ok"}`, nested: { accessToken: 'x' } });
    const s = JSON.stringify(out);
    assert.equal(s.includes('s3cr3t'), false);
    assert.equal(s.includes(jwt), false);
    assert.equal(out.client_secret, REDACTED);
    assert.equal(out.nested.accessToken, REDACTED);
    assert.match(out.body, /"client_id":"ok"/);
    assert.equal(redactString('Basic dXNlcjpwYXNz'), `Basic ${REDACTED}`);
  });

  test('credential encryption: AES-256-GCM, bound to integration id, tamper-evident', () => {
    const key = Buffer.alloc(32, 7).toString('base64');
    const blob = encryptSecret('super-secret', key, 'integration-1');
    assert.equal(blob.includes('super-secret'), false);
    assert.equal(decryptSecret(blob, key, 'integration-1'), 'super-secret');
    assert.throws(() => decryptSecret(blob, key, 'integration-2'), (e) => e.category === ErrorCategory.CONFIGURATION);
    const tampered = blob.slice(0, -4) + (blob.endsWith('AAAA') ? 'BBBB' : 'AAAA');
    assert.throws(() => decryptSecret(tampered, key, 'integration-1'));
    assert.throws(() => encryptSecret('x', 'short'), (e) => e.category === ErrorCategory.CONFIGURATION);
  });

  test('source scan: no hardcoded secrets, no Basic auth, no MCP/Demand API, frontend never touches Booking.com', () => {
    const files = [...walk(join(ROOT, 'src')), ...walk(join(ROOT, 'server')), ...walk(join(ROOT, 'web'))].filter((f) => /\.(m?js|jsx)$/.test(f));
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      assert.equal(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./.test(src), false, `${f}: JWT literal`);
      assert.equal(/Authorization['"]?\s*[:=]\s*[`'"]Basic/.test(src), false, `${f}: Basic auth`);
      assert.equal(/demandapi|x-booking-authorization|tools\/call|tools\/list|modelcontextprotocol/i.test(src), false, `${f}: MCP / Demand API code`);
    }
    for (const f of [...walk(join(ROOT, 'src', 'ui')), ...walk(join(ROOT, 'web'))]) {
      const src = readFileSync(f, 'utf8');
      assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(src), false, `${f}: unsafe HTML sink`);
      assert.equal(/booking\.com\//i.test(src.replace(/\/\*[\s\S]*?\*\//g, '')), false, `${f}: UI calls Booking.com`);
      assert.equal(/process\.env|CLIENT_SECRET/.test(src), false, `${f}: UI reads secrets`);
    }
    const gi = readFileSync(join(ROOT, '.gitignore'), 'utf8');
    assert.match(gi, /^\.env$/m);
    const example = readFileSync(join(ROOT, '.env.example'), 'utf8');
    assert.match(example, /^BOOKINGCOM_CLIENT_SECRET=$/m, '.env.example carries no value');
    assert.match(example, /^RUN_BOOKING_COM_REAL_TESTS=false$/m);
  });
});
