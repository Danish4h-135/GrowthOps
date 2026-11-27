/**
 * REAL Booking.com Connectivity API tests – TEST property only.
 *
 * Never runs during a normal `node --test`: every test is skipped unless
 *   RUN_BOOKING_COM_REAL_TESTS=true
 * Run explicitly:
 *   RUN_BOOKING_COM_REAL_TESTS=true node --test tests/bookingcom-real.integration.test.js
 *
 * Optional side-effect switches (default off):
 *   BOOKINGCOM_REAL_TESTS_ACK=true    acknowledge retrieved reservations (removes them from Booking.com's queue)
 *   BOOKINGCOM_REAL_TESTS_SEND=true   post a reply into BOOKINGCOM_REAL_TEST_CONVERSATION_ID
 *
 * Results here are reported separately from the deterministic suite and are
 * never substituted by mock data. Unsupported operations are reported as
 * NOT AVAILABLE IN CURRENT TEST ENVIRONMENT and skipped, not faked.
 */
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { loadBookingComConfig } from '../src/ota/providers/bookingcom/config.js';
import { BookingComAdapter } from '../src/ota/providers/bookingcom/BookingComAdapter.js';
import { OTAManager } from '../src/ota/OTAManager.js';
import { InMemoryOtaRepository } from '../src/ota/repository/InMemoryOtaRepository.js';
import { validateReservation, validateMessage, Environment, Provider, Capability } from '../src/ota/domain.js';
import { createLogger } from '../src/ota/logger.js';

const RUN = process.env.RUN_BOOKING_COM_REAL_TESTS === 'true';
const SKIP_REASON = 'real Booking.com tests disabled (set RUN_BOOKING_COM_REAL_TESTS=true to run)';

describe('REAL Booking.com Connectivity API (TEST environment)', { skip: RUN ? false : SKIP_REASON }, () => {
  let cfg; let adapter; let manager; let repo; let ctx; let integ; let manual = null;

  before(() => {
    try {
      cfg = loadBookingComConfig(process.env);
    } catch (e) {
      manual = `MANUAL ACTION REQUIRED: ${e.detail}`;
      return;
    }
    const missing = [...cfg.missing];
    if (cfg.environment !== Environment.TEST) missing.push('BOOKINGCOM_ENV=test (real tests never run against PRODUCTION)');
    if (cfg.testPropertyIds.length !== 1) missing.push('BOOKINGCOM_TEST_PROPERTY_ID (exactly one Booking.com test property id)');
    if (missing.length) { manual = `MANUAL ACTION REQUIRED: configure ${missing.join(', ')}`; return; }

    const logger = createLogger({ sink: { log() {}, debug() {}, info() {}, warn: (l) => console.error(l), error: (l) => console.error(l) } });
    adapter = new BookingComAdapter({ config: cfg, logger });
    repo = new InMemoryOtaRepository();
    const org = repo.seedOrganization({ name: 'Real-test org' });
    const prop = repo.seedProperty({ organizationId: org.id, name: 'Real-test property' });
    ctx = { organizationId: org.id, userId: 'real-test' };
    manager = new OTAManager({ repo, adapterFactory: () => adapter, environmentPolicy: { allowedEnvironments: [Environment.TEST], testPropertyAllowlist: { [Provider.BOOKING_COM]: cfg.testPropertyIds } }, logger });
    integ = { propertyId: prop.id, externalPropertyId: cfg.testPropertyIds[0] };
  });

  const needConfig = (t) => { if (manual) { t.diagnostic(manual); assert.fail(manual); } };

  test('preflight: credentials and test property configured', (t) => {
    needConfig(t);
    t.diagnostic(`environment=${cfg.environment} property=${cfg.testPropertyIds[0]} machineAccount=${cfg.machineAccount ?? '(label not set)'}`);
  });

  test('authentication: obtain machine-account JWT, verify signature and expiry', async (t) => {
    needConfig(t);
    await adapter.auth.getAccessToken();
    const st = adapter.auth.getStatus();
    assert.equal(st.state, 'VALID');
    const expiresInMin = (Date.parse(st.expiresAt) - Date.now()) / 60000;
    assert.ok(expiresInMin > 0 && expiresInMin <= 61, `token lifetime ~1h (got ${expiresInMin.toFixed(1)} min)`);
    const v = await adapter.auth.verifyCurrentToken();
    t.diagnostic(`jwt alg=${v.alg} signatureValid=${v.signatureValid} expiresAt=${st.expiresAt}`);
    assert.equal(v.signatureValid, true);
    assert.equal(v.notExpired, true);
  });

  test('property: test property is connected to this machine account; capabilities recorded', async (t) => {
    needConfig(t);
    const created = await manager.createIntegration(ctx, { propertyId: integ.propertyId, provider: Provider.BOOKING_COM, environment: Environment.TEST, externalPropertyId: integ.externalPropertyId });
    const connected = await manager.connect(ctx, created.id);
    integ = connected;
    t.diagnostic(`property name=${connected.externalPropertyName} connectionTypes=${connected.connectionTypes.join(',')} capabilities=${connected.capabilities.join(',')}`);
    t.diagnostic('NOTE: the Connections API does not expose a "test property" flag; TEST status is asserted by the configured allowlist + test machine account.');
    assert.equal(connected.status, 'CONNECTED');
    if (!connected.capabilities.includes(Capability.RESERVATIONS_READ)) t.diagnostic('MANUAL ACTION REQUIRED: enable the Reservations connection type for the test property');
    if (!connected.capabilities.includes(Capability.MESSAGING_READ)) t.diagnostic('MANUAL ACTION REQUIRED: enable the Messaging connection type and /messages/latest endpoint access');
  });

  test('reservations: retrieve, normalize, ingest, idempotency, modification/cancellation if present', async (t) => {
    needConfig(t);
    if (integ.status !== 'CONNECTED') return t.skip('property step did not connect');
    if (!integ.capabilities.includes(Capability.RESERVATIONS_READ)) return t.skip('MANUAL ACTION REQUIRED: Reservations connection type not enabled');
    const { events, rejected } = await adapter.fetchReservationEvents(integ);
    t.diagnostic(`retrieved events: NEW=${events.filter((e) => e.kind === 'NEW').length} MODIFIED=${events.filter((e) => e.kind === 'MODIFIED').length} CANCELLED=${events.filter((e) => e.kind === 'CANCELLED').length} rejected=${rejected.length}`);
    for (const r of rejected) t.diagnostic(`rejected reservation ${r.ackHandle.resIdValue}: ${r.reason}`);
    assert.equal(rejected.length, 0, 'every real reservation normalizes');
    for (const ev of events) {
      validateReservation(ev.reservation);
      assert.equal(ev.reservation.externalPropertyId, integ.externalPropertyId);
      const first = await manager.applyReservationEvent(ctx, integ, ev);
      const second = await manager.applyReservationEvent(ctx, integ, ev);
      assert.ok(['created', 'updated', 'cancelled', 'stale'].includes(first));
      assert.equal(second, 'unchanged', 'same event twice -> same record');
    }
    assert.equal((await repo.listReservations(ctx)).length, new Set(events.map((e) => e.reservation.externalBookingId)).size);
    if (!events.length) t.diagnostic('No pending reservations in the queue. MANUAL ACTION REQUIRED: create a test reservation (developers.booking.com/connectivity/docs/tut-create-test-reservation) and re-run.');
    if (!events.some((e) => e.kind === 'MODIFIED')) t.diagnostic('Modification handling not exercised: no modified reservation in queue (modify a test reservation and re-run).');
    if (!events.some((e) => e.kind === 'CANCELLED')) t.diagnostic('Cancellation handling not exercised: no cancelled reservation in queue (cancel a test reservation and re-run). Also confirms the OTA cancellation marker.');
    if (process.env.BOOKINGCOM_REAL_TESTS_ACK === 'true' && events.length) {
      await adapter.acknowledgeReservationEvents(integ, events.map((e) => ({ ackHandle: e.ackHandle, ok: true })));
      t.diagnostic(`acknowledged ${events.length} reservation(s)`);
    } else if (events.length) {
      t.diagnostic('Not acknowledged (set BOOKINGCOM_REAL_TESTS_ACK=true to acknowledge).');
    }
  });

  test('reservations: create test reservation via API', async (t) => {
    needConfig(t);
    try {
      await adapter.createTestReservation(integ, {});
      assert.fail('unexpected: adapter claims to create reservations');
    } catch (e) {
      assert.equal(e.category, 'NOT_AVAILABLE');
      t.skip('NOT AVAILABLE IN CURRENT TEST ENVIRONMENT: Connectivity API has no reservation-create endpoint');
    }
  });

  test('messaging: retrieve and normalize conversations for the test property', async (t) => {
    needConfig(t);
    if (integ.status !== 'CONNECTED') return t.skip('property step did not connect');
    if (!integ.capabilities.includes(Capability.MESSAGING_READ)) return t.skip('MANUAL ACTION REQUIRED: Messaging connection type not enabled');
    const counts = await manager.syncMessages(ctx, integ.id);
    t.diagnostic(`messages inserted=${counts.inserted} failed=${counts.failed} quarantined=${counts.quarantined}`);
    assert.equal(counts.failed, 0);
    for (const m of await repo.listMessages(ctx)) validateMessage({ ...m, externalConversationId: 'x' });
    const again = await manager.syncMessages(ctx, integ.id);
    assert.equal(again.inserted, 0, 'idempotent');
    if (counts.inserted === 0) t.diagnostic('No conversations on the test property. Messaging requires a reservation-linked conversation; create a test reservation and send a guest message.');
  });

  test('messaging: send outbound reply and store delivery status', async (t) => {
    needConfig(t);
    const convId = process.env.BOOKINGCOM_REAL_TEST_CONVERSATION_ID;
    if (process.env.BOOKINGCOM_REAL_TESTS_SEND !== 'true' || !convId) return t.skip('send disabled (set BOOKINGCOM_REAL_TESTS_SEND=true and BOOKINGCOM_REAL_TEST_CONVERSATION_ID)');
    if (!integ.capabilities?.includes(Capability.MESSAGING_SEND)) return t.skip('MANUAL ACTION REQUIRED: Messaging connection type not enabled');
    const conv = (await repo.listConversations(ctx)).find((c) => c.externalConversationId === convId);
    if (!conv) return t.skip(`conversation ${convId} not found on the test property`);
    const sent = await manager.sendReply(ctx, { conversationId: conv.id, content: `GrowthOps connectivity test ${new Date().toISOString()}` });
    t.diagnostic(`deliveryStatus=${sent.deliveryStatus} externalMessageId=${sent.externalMessageId}`);
    assert.equal(sent.deliveryStatus, 'SENT');
    assert.ok(sent.externalMessageId);
  });
});
