import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { BookingComAdapter } from '../../src/ota/providers/bookingcom/BookingComAdapter.js';
import { loadBookingComConfig } from '../../src/ota/providers/bookingcom/config.js';
import { parseXml } from '../../src/ota/providers/bookingcom/xml.js';
import { otaAmount } from '../../src/ota/providers/bookingcom/normalize.js';
import { OTAManager } from '../../src/ota/OTAManager.js';
import { InMemoryOtaRepository } from '../../src/ota/repository/InMemoryOtaRepository.js';
import { ErrorCategory } from '../../src/ota/errors.js';
import { Provider, Environment, ReservationStatus, ReservationEventKind } from '../../src/ota/domain.js';
import { createMemoryLogger } from '../../src/ota/logger.js';
import { fixedClock, fakeFetch, response, makeJwt, hang } from '../helpers.js';
import * as fx from '../fixtures/bookingcom.js';

const SECRET = 'synthetic-secret-zzz';
const ENV = { BOOKINGCOM_ENV: 'test', BOOKINGCOM_CLIENT_ID: 'synthetic-cid', BOOKINGCOM_CLIENT_SECRET: SECRET, BOOKINGCOM_TEST_PROPERTY_ID: `${fx.PROPERTY},1000002` };
const INTEG = { id: 'i1', provider: Provider.BOOKING_COM, environment: Environment.TEST, externalPropertyId: fx.PROPERTY };

function build(routes, { timeoutMs, logger } = {}) {
  const clock = fixedClock();
  const tokenRoute = { method: 'POST', match: /exchange$/, handler: () => response(200, { jwt: makeJwt({ expSec: Math.floor(clock.nowMs() / 1000) + 3600 }), ruid: 'r' }) };
  const f = fakeFetch([tokenRoute, ...routes]);
  const cfg = { ...loadBookingComConfig(ENV), ...(timeoutMs ? { requestTimeoutMs: timeoutMs } : {}) };
  const adapter = new BookingComAdapter({ config: cfg, fetch: f, now: clock.now, logger });
  adapter.auth.now = clock.nowMs;
  return { adapter, f, clock };
}

const emptyRes = [
  { method: 'GET', match: /OTA_HotelResNotif\?/, handler: () => response(200, fx.resNotif()) },
  { method: 'GET', match: /OTA_HotelResModifyNotif\?/, handler: () => response(200, fx.resModifyNotif()) },
];

describe('BookingComAdapter (offline, synthetic fixtures)', () => {
  test('XML parser: entities, namespaces, comments; rejects DOCTYPE (XXE) and broken XML', () => {
    const d = parseXml('<?xml version="1.0"?><a:Root xmlns:a="x" k="v&amp;w"><B>1 &lt; 2</B><C/><!-- RUID: [x] --></a:Root>');
    assert.equal(d.name, 'Root');
    assert.equal(d.attrs.k, 'v&w');
    assert.equal(d.children[0].text, '1 < 2');
    assert.throws(() => parseXml('<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><x>&e;</x>'), (e) => e.category === ErrorCategory.MALFORMED_RESPONSE);
    assert.throws(() => parseXml('<a><b></a>'), (e) => e.category === ErrorCategory.MALFORMED_RESPONSE);
    assert.throws(() => parseXml('{"json":true}'), (e) => e.category === ErrorCategory.MALFORMED_RESPONSE);
  });

  test('OTA amounts honour DecimalPlaces and never use floats', () => {
    assert.equal(otaAmount('24000', '2'), '240.00');
    assert.equal(otaAmount('5', '2'), '0.05');
    assert.equal(otaAmount('199.99', '2'), '199.99');
    assert.equal(otaAmount('300', undefined), '300');
  });

  test('connect: verifies property via Connections API and maps connection types to capabilities', async () => {
    const { adapter, f } = build([{ method: 'GET', match: /connections-api\/properties\/1000001\/connection$/, handler: () => response(200, fx.connection()) }]);
    const r = await adapter.testConnection(INTEG);
    assert.equal(r.authentication, 'SUCCESS');
    assert.equal(r.property.name, 'GrowthOps Test Property');
    assert.deepEqual(r.connectionTypes, ['AVAILABILITY', 'MESSAGING', 'RESERVATIONS']);
    assert.deepEqual(r.capabilities, ['MESSAGING_READ', 'MESSAGING_SEND', 'RESERVATIONS_READ'], 'AVAILABILITY not mapped – GrowthOps does not manage inventory');
    const apiCall = f.calls.find((c) => c.url.includes('connections-api'));
    assert.match(apiCall.headers.Authorization, /^Bearer eyJ/);
  });

  test('connect: property without active connection -> INVALID_PROPERTY; missing MESSAGING reported', async () => {
    const a = build([{ method: 'GET', match: /connection$/, handler: () => response(200, { meta: {}, errors: [], warnings: [], data: {} }) }]);
    await assert.rejects(a.adapter.testConnection(INTEG), (e) => e.category === ErrorCategory.INVALID_PROPERTY);
    const b = build([{ method: 'GET', match: /connection$/, handler: () => response(200, fx.connection({ types: ['RESERVATIONS'] })) }]);
    const r = await b.adapter.testConnection(INTEG);
    assert.deepEqual(r.capabilities, ['RESERVATIONS_READ']);
    assert.deepEqual(r.missingConnectionTypes, ['MESSAGING']);
  });

  test('TEST guard: adapter refuses any property not on the TEST allowlist, before any HTTP call', async () => {
    const { adapter, f } = build([]);
    await assert.rejects(adapter.testConnection({ ...INTEG, externalPropertyId: '7777777' }), (e) => e.category === ErrorCategory.INVALID_PROPERTY);
    await assert.rejects(adapter.fetchReservationEvents({ ...INTEG, externalPropertyId: '7777777' }), (e) => e.category === ErrorCategory.INVALID_PROPERTY);
    assert.equal(f.calls.length, 0);
  });

  test('reservations: new + modified + cancelled normalized from OTA XML; hotel_ids filter sent', async () => {
    const { adapter, f } = build([
      { method: 'GET', match: /OTA_HotelResNotif\?/, handler: () => response(200, fx.resNotif({ reservations: [{ id: '4100000001', children: 1 }] })) },
      { method: 'GET', match: /OTA_HotelResModifyNotif\?/, handler: () => response(200, fx.resModifyNotif({ reservations: [
        { id: '4100000002', nights: ['2027-03-01', '2027-03-02', '2027-03-03'], total: '36000', changeToken: 'tok-18' },
        { id: '4100000003', resStatus: 'Cancelled', omitRoomStays: true },
      ] })) },
    ]);
    const { events, rejected } = await adapter.fetchReservationEvents(INTEG);
    assert.equal(rejected.length, 0);
    assert.deepEqual(events.map((e) => e.kind), [ReservationEventKind.NEW, ReservationEventKind.MODIFIED, ReservationEventKind.CANCELLED]);
    const [n, m, c] = events.map((e) => e.reservation);
    assert.deepEqual(n, {
      externalBookingId: '4100000001', externalPropertyId: fx.PROPERTY, status: ReservationStatus.CONFIRMED,
      checkIn: '2027-01-10', checkOut: '2027-01-12',
      guest: { firstName: 'Ada', lastName: 'Lovelace', email: 'alias-123@guest.booking.example', phone: null },
      rooms: [{ roomTypeCode: 'RT100', roomName: 'Deluxe Double Room', ratePlanCode: 'RP1', adults: 2, children: 1 }],
      total: { amount: '240.00', currency: 'EUR' }, comments: 'Late arrival & quiet room',
      providerCreatedAt: '2026-11-27T10:00:00', providerUpdatedAt: '2026-11-27T11:00:00',
    });
    assert.equal(m.status, ReservationStatus.MODIFIED);
    assert.equal(m.checkOut, '2027-03-04');
    assert.equal(m.total.amount, '360.00');
    assert.equal(events[1].ackHandle.changeToken, 'tok-18');
    assert.equal(c.status, ReservationStatus.CANCELLED);
    assert.equal(c.checkIn, null);
    for (const call of f.calls.filter((x) => x.url.includes('/hotels/ota/'))) {
      assert.equal(new URL(call.url).searchParams.get('hotel_ids'), fx.PROPERTY);
      assert.ok(call.url.startsWith('https://secure-supply-xml.booking.com/'), 'reservations use PCI host');
    }
  });

  test('acknowledgement XML: success (+ResID_Type 18 token) and Errors for failures, to the right endpoints', async () => {
    const posts = [];
    const { adapter } = build([
      { method: 'POST', match: /OTA_HotelResNotif$/, handler: ({ body }) => { posts.push(['NEW', body]); return response(200, fx.ACK_OK); } },
      { method: 'POST', match: /OTA_HotelResModifyNotif$/, handler: ({ body }) => { posts.push(['MOD', body]); return response(200, fx.ACK_MOD_OK); } },
    ]);
    await adapter.acknowledgeReservationEvents(INTEG, [
      { ok: true, ackHandle: { source: 'NEW', resIdValue: '4100000001', resIdDate: '2026-11-27T10:00:00', changeToken: null } },
      { ok: true, ackHandle: { source: 'MODIFY', resIdValue: '4100000002', resIdDate: null, changeToken: 'tok-18' } },
      { ok: false, ackHandle: { source: 'NEW', resIdValue: '4100000009', resIdDate: null, changeToken: null } },
    ]);
    const okNew = posts.find(([k, b]) => k === 'NEW' && b.includes('<Success/>'))[1];
    assert.match(okNew, /<OTA_HotelResNotifRS [^>]*><Success\/><HotelReservations><HotelReservation><ResGlobalInfo><HotelReservationIDs><HotelReservationID ResID_Value="4100000001" ResID_Source="BOOKING.COM" ResID_Type="14" ResID_Date="2026-11-27T10:00:00"\/>/);
    const okMod = posts.find(([k]) => k === 'MOD')[1];
    assert.match(okMod, /<HotelResModifies><HotelResModify>.*ResID_Value="4100000002".*ResID_Value="tok-18" ResID_Source="BOOKING.COM" ResID_Type="18"/);
    const fail = posts.find(([k, b]) => k === 'NEW' && b.includes('<Errors>'))[1];
    assert.match(fail, /<Error Code="193" RecordID="4100000009"/);
    assert.equal(fail.includes('<Success'), false);
    for (const [, b] of posts) assert.doesNotThrow(() => parseXml(b));
  });

  test('[14b] invalid provider payload: unparseable reservation rejected, malformed body -> MALFORMED_RESPONSE', async () => {
    const a = build([
      { method: 'GET', match: /OTA_HotelResNotif\?/, handler: () => response(200, fx.resNotif({ reservations: [{ id: '4100000001', hotel: '1000001' }, { id: '4100000004', total: 'abc' }] })) },
      { method: 'GET', match: /OTA_HotelResModifyNotif\?/, handler: () => response(200, fx.resModifyNotif()) },
    ]);
    const { events, rejected } = await a.adapter.fetchReservationEvents(INTEG);
    assert.equal(events.length, 1);
    assert.deepEqual(rejected.map((r) => r.ackHandle.resIdValue), ['4100000004']);
    const b = build([{ method: 'GET', match: /OTA_HotelResNotif\?/, handler: () => response(200, '<html>maintenance</h1>') }]);
    await assert.rejects(b.adapter.fetchReservationEvents(INTEG), (e) => e.category === ErrorCategory.MALFORMED_RESPONSE);
    const c = build([{ method: 'GET', match: /conversations/, handler: () => response(200, '{"data":') }]);
    await assert.rejects(c.adapter.fetchMessages(INTEG), (e) => e.category === ErrorCategory.MALFORMED_RESPONSE);
  });

  test('[15b] HTTP timeout -> TIMEOUT', async () => {
    const { adapter } = build([{ method: 'GET', match: /OTA_HotelResNotif\?/, handler: hang }], { timeoutMs: 25 });
    await assert.rejects(adapter.fetchReservationEvents(INTEG), (e) => e.category === ErrorCategory.TIMEOUT && e.retryable);
  });

  test('[16b] HTTP 500 / 429 / 403 / OTA <Errors> are categorized; ruid kept for support', async () => {
    const cases = [
      [() => response(500, '<?xml version="1.0"?><x/><!-- RUID: [abc123] -->'), ErrorCategory.PROVIDER_SERVER_ERROR, 'abc123'],
      [() => response(429, 'slow down', { 'retry-after': '20' }), ErrorCategory.RATE_LIMITED],
      [() => response(403, 'Machine account has no permission for this endpoint'), ErrorCategory.MISSING_PERMISSION],
      [() => response(403, 'Forbidden'), ErrorCategory.AUTHORIZATION],
      [() => response(400, 'bad'), ErrorCategory.PROVIDER_CLIENT_ERROR],
      [() => response(200, '<OTA_HotelResNotifRQ><Errors><Error Code="367" ShortText="Hotel not found"/></Errors></OTA_HotelResNotifRQ>'), ErrorCategory.PROVIDER_CLIENT_ERROR],
    ];
    for (const [h, cat, ruid] of cases) {
      const { adapter } = build([{ method: 'GET', match: /OTA_HotelResNotif\?/, handler: h }]);
      await assert.rejects(adapter.fetchReservationEvents(INTEG), (e) => {
        assert.equal(e.category, cat);
        if (ruid) assert.equal(e.ruid, ruid);
        if (cat === ErrorCategory.RATE_LIMITED) assert.equal(e.retryAfterMs, 20000);
        return true;
      });
    }
  });

  test('401 "JWT is wrong or expired" triggers exactly one token refresh + retry', async () => {
    let n = 0;
    const { adapter, f } = build([{ method: 'GET', match: /connection$/, handler: () => (++n === 1 ? response(401, 'JWT is wrong or expired, please refresh your JWT.') : response(200, fx.connection())) }]);
    await adapter.testConnection(INTEG);
    assert.equal(f.calls.filter((c) => c.url.endsWith('exchange')).length, 2);
    let m = 0;
    const b = build([{ method: 'GET', match: /connection$/, handler: () => { m++; return response(401, 'JWT is wrong or expired'); } }]);
    await assert.rejects(b.adapter.testConnection(INTEG), (e) => e.category === ErrorCategory.AUTHENTICATION);
    assert.equal(m, 2, 'no infinite retry');
  });

  test('messaging: conversations normalized with participants; Accept-Version sent; reply posts documented body', async () => {
    let posted;
    const { adapter, f } = build([
      { method: 'GET', match: /messaging\/properties\/1000001\/conversations(\?|$)/, handler: () => response(200, fx.conversations()) },
      { method: 'POST', match: /messaging\/properties\/1000001\/conversations\/conv-abc$/, handler: ({ body }) => { posted = JSON.parse(body); return response(200, { meta: { ruid: 'r-send' }, errors: [], warnings: [], data: { ok: 'true', message_id: 'msg-out-1', guest_has_account: true } }); } },
    ]);
    const { messages } = await adapter.fetchMessages(INTEG);
    assert.equal(messages.length, 2);
    assert.deepEqual(messages[0], {
      externalMessageId: 'msg-1', externalConversationId: 'conv-abc', externalPropertyId: fx.PROPERTY, externalReservationId: '4100000001',
      conversationType: 'RESERVATION', direction: 'INBOUND', senderType: 'GUEST', senderExternalId: 'p-guest-1', senderName: 'Ada L.',
      content: 'Hi! What time is check-in?', messageType: 'free_text', sentAt: '2026-11-27T09:00:00.000', attachmentIds: [], isRedacted: false,
    });
    assert.equal(messages[1].direction, 'OUTBOUND');
    assert.equal(messages[1].senderType, 'PROPERTY');
    assert.equal(f.calls.find((c) => c.url.includes('/messaging/')).headers['Accept-Version'], '1.3');
    const r = await adapter.sendMessage(INTEG, { externalConversationId: 'conv-abc', content: 'See you soon' });
    assert.deepEqual(posted, { message: { content: 'See you soon' } });
    assert.equal(r.externalMessageId, 'msg-out-1');
    const bad = build([{ method: 'POST', match: /conversations\/conv-abc$/, handler: () => response(200, { meta: {}, errors: [], data: { ok: 'true' } }) }]);
    await assert.rejects(bad.adapter.sendMessage(INTEG, { externalConversationId: 'conv-abc', content: 'x' }), (e) => e.category === ErrorCategory.MALFORMED_RESPONSE);
  });

  test('message queue: normalizes /messages/latest and confirms with number_of_messages', async () => {
    let confirmUrl;
    const { adapter } = build([
      { method: 'GET', match: /messaging\/messages\/latest$/, handler: () => response(200, fx.messagesLatest([fx.queueItem({ id: 'q1' }), fx.queueItem({ id: 'q2', property: '1000002' })])) },
      { method: 'PUT', match: /messaging\/messages\?/, handler: ({ url }) => { confirmUrl = url; return response(200, { meta: {}, errors: [], data: { ok: true } }); } },
    ]);
    const batch = await adapter.pollMessageQueue();
    assert.deepEqual(batch.messages.map((m) => [m.externalMessageId, m.externalPropertyId, m.senderType]), [['q1', '1000001', 'GUEST'], ['q2', '1000002', 'GUEST']]);
    assert.deepEqual(await batch.confirm(), { ok: true });
    assert.equal(confirmUrl.searchParams.get('number_of_messages'), '2');
  });

  test('createTestReservation reports NOT AVAILABLE (no Connectivity API endpoint) instead of faking', async () => {
    const { adapter, f } = build([]);
    await assert.rejects(adapter.createTestReservation(INTEG, {}), (e) => e.category === ErrorCategory.NOT_AVAILABLE && /NOT AVAILABLE IN CURRENT TEST ENVIRONMENT/.test(e.detail));
    assert.equal(f.calls.length, 0);
  });

  test('end-to-end through OTAManager with the real adapter: connect, full sync, idempotent re-sync, ack, reply', async () => {
    const clock = fixedClock();
    const log = createMemoryLogger();
    let resCalls = 0; const acks = [];
    const tokenRoute = { method: 'POST', match: /exchange$/, handler: () => response(200, { jwt: makeJwt({ expSec: Math.floor(clock.nowMs() / 1000) + 3600 }), ruid: 'r' }) };
    const f = fakeFetch([
      tokenRoute,
      { method: 'GET', match: /connection$/, handler: () => response(200, fx.connection()) },
      { method: 'GET', match: /OTA_HotelResNotif\?/, handler: () => response(200, fx.resNotif({ reservations: ++resCalls <= 2 ? [{ id: '4100000001' }] : [] })) },
      { method: 'GET', match: /OTA_HotelResModifyNotif\?/, handler: () => response(200, fx.resModifyNotif()) },
      { method: 'POST', match: /OTA_HotelResNotif$/, handler: ({ body }) => { acks.push(body); return response(200, fx.ACK_OK); } },
      { method: 'GET', match: /conversations(\?|$)/, handler: () => response(200, fx.conversations()) },
      { method: 'POST', match: /conversations\/conv-abc$/, handler: () => response(200, { meta: {}, errors: [], data: { ok: 'true', message_id: 'msg-out-9' } }) },
    ]);
    const cfg = loadBookingComConfig(ENV);
    const adapter = new BookingComAdapter({ config: cfg, fetch: f, now: clock.now, logger: log });
    adapter.auth.now = clock.nowMs;
    const repo = new InMemoryOtaRepository({ now: clock.now });
    const org = repo.seedOrganization({ name: 'Org' });
    const prop = repo.seedProperty({ organizationId: org.id, name: 'P' });
    const manager = new OTAManager({ repo, adapterFactory: () => adapter, environmentPolicy: { allowedEnvironments: ['TEST'], testPropertyAllowlist: { BOOKING_COM: cfg.testPropertyIds } }, now: clock.now, logger: log });
    const ctx = { organizationId: org.id, userId: 'u' };

    await assert.rejects(manager.createIntegration(ctx, { propertyId: prop.id, provider: 'BOOKING_COM', environment: 'TEST', externalPropertyId: '8888888' }), (e) => e.category === ErrorCategory.INVALID_PROPERTY);
    const integ = await manager.createIntegration(ctx, { propertyId: prop.id, provider: 'BOOKING_COM', environment: 'TEST', externalPropertyId: fx.PROPERTY });
    const connected = await manager.connect(ctx, integ.id);
    assert.equal(connected.status, 'CONNECTED');
    assert.equal(connected.externalPropertyName, 'GrowthOps Test Property');

    const s1 = await manager.fullSync(ctx, integ.id);
    assert.equal(s1.reservations.counts.created, 1);
    assert.equal(s1.messages.counts.inserted, 2);
    const s2 = await manager.fullSync(ctx, integ.id); // provider re-delivers the same reservation once more
    assert.equal(s2.reservations.counts.unchanged, 1);
    assert.equal(s2.messages.counts.duplicates, 2);
    assert.equal(acks.length, 2);
    assert.equal((await repo.listReservations(ctx)).length, 1);
    const [conv] = await repo.listConversations(ctx);
    const [res] = await repo.listReservations(ctx);
    assert.equal(conv.reservationId, res.id, 'conversation_reference linked to reservation');

    const sent = await manager.sendReply(ctx, { conversationId: conv.id, content: 'Parking is free.' });
    assert.equal(sent.deliveryStatus, 'SENT');
    assert.equal(sent.externalMessageId, 'msg-out-9');

    const t = await manager.testConnection(ctx, integ.id);
    assert.deepEqual([t.provider, t.environment, t.status, t.authentication, t.propertyId], ['BOOKING_COM', 'TEST', 'CONNECTED', 'SUCCESS', fx.PROPERTY]);
    assert.equal(t.simulated, false);
    assert.equal(JSON.stringify(t).includes(SECRET), false);
    assert.equal(/eyJ[\w-]+\.[\w-]+\.[\w-]+/.test(JSON.stringify(t)), false, 'no JWT in diagnostic');
    for (const l of log.lines) { assert.equal(l.includes(SECRET), false); assert.equal(/eyJ[\w-]+\.[\w-]+\.[\w-]+/.test(l), false); }

    // environment mismatch guard: TEST adapter can never serve a PRODUCTION integration
    const prodMgr = new OTAManager({ repo, adapterFactory: () => adapter, environmentPolicy: { allowedEnvironments: ['PRODUCTION'], testPropertyAllowlist: {} }, now: clock.now });
    const prop2 = repo.seedProperty({ organizationId: org.id, name: 'P2' });
    const prodInteg = await prodMgr.createIntegration(ctx, { propertyId: prop2.id, provider: 'BOOKING_COM', environment: 'PRODUCTION', externalPropertyId: '1000002' });
    await assert.rejects(prodMgr.connect(ctx, prodInteg.id), (e) => e.category === ErrorCategory.CONFIGURATION);
  });
});
