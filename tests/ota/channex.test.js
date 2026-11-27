/**
 * ChannexAdapter – offline tests against SYNTHETIC payloads shaped like the
 * examples in docs.channex.io (bookings, message threads, channels). No network.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ChannexAdapter } from '../../src/ota/providers/channex/ChannexAdapter.js';
import { loadChannexConfig } from '../../src/ota/providers/channex/config.js';
import { OTAManager } from '../../src/ota/OTAManager.js';
import { InMemoryOtaRepository } from '../../src/ota/repository/InMemoryOtaRepository.js';
import { buildEnvironmentPolicy } from '../../src/ota/factory.js';
import { ErrorCategory } from '../../src/ota/errors.js';
import { createMemoryLogger } from '../../src/ota/logger.js';
import { fixedClock, fakeFetch, response, hang } from '../helpers.js';

const KEY = 'synthetic-channex-key-0123456789abcdef0123456789abcdef0123456789abcd';
const PROP = '716305c4-561a-4561-a187-7f5b8aeb5920';
const OTHER = '11111111-2222-4333-8444-555555555555';
const BOOKING = 'cfa33f3b-bd32-4b90-8ef9-bde2bfe986cd';
const THREAD = '20d1b08c-190e-4068-a77d-4a909a21835d';
const INTEG = { id: 'i', provider: 'CHANNEX', environment: 'TEST', externalPropertyId: PROP };

const revision = ({ id, status = 'new', booking = BOOKING, departure = '2027-04-27', amount = '220.00', inserted = '2026-11-27T10:03:29.335485', property = PROP, mail = 'guest@example.test' }) => ({
  type: 'booking_revision', id,
  attributes: {
    id, property_id: property, booking_id: booking, unique_id: 'BDC-9996013801', ota_reservation_code: '9996013801', ota_name: 'Booking.com', status,
    rooms: [{ amount, checkin_date: '2027-04-26', checkout_date: departure, rate_plan_id: 'rp-1', room_type_id: 'rt-1', occupancy: { adults: 2, children: 1, infants: 0 } }],
    customer: { name: 'Ada', surname: 'Lovelace', mail, phone: '1234567890' },
    arrival_date: '2027-04-26', departure_date: departure, amount, currency: 'GBP', notes: 'late arrival', inserted_at: inserted,
  },
});
const channel = (active = true) => ({ type: 'channel', id: 'ch-1', attributes: { channel: 'BookingCom', title: 'Booking.com test', is_active: active, settings: { hotel_id: '6519420' } } });
const thread = (property = PROP) => ({
  id: THREAD, type: 'message_thread',
  attributes: { title: 'Ada Lovelace', provider: 'BookingCom', is_closed: false },
  relationships: { booking: { data: { id: BOOKING, type: 'booking' } }, property: { data: { id: property, type: 'property' } } },
});
const msg = (id, sender, text, at) => ({ id, type: 'message', attributes: { message: text, attachments: [], sender, inserted_at: at } });

function build(routes, { timeoutMs } = {}) {
  const f = fakeFetch(routes);
  const clock = fixedClock();
  const config = { ...loadChannexConfig({ CHANNEX_API_KEY: KEY }), ...(timeoutMs ? { requestTimeoutMs: timeoutMs } : {}) };
  const log = createMemoryLogger();
  return { adapter: new ChannexAdapter({ config, fetch: f, now: clock.now, logger: log }), f, log, clock };
}

const propertyRoute = { method: 'GET', match: new RegExp(`/properties/${PROP}$`), handler: () => response(200, { data: { id: PROP, type: 'property', attributes: { id: PROP, title: 'Staging Hotel', currency: 'GBP' } } }) };
const threadsProbe = (status = 200) => ({ method: 'GET', match: /\/message_threads\?/, handler: () => (status === 200 ? response(200, { data: [], meta: {} }) : response(status, { errors: { code: 'forbidden', title: 'Messages app not installed' } })) });
const roomTypesRoute = { method: 'GET', match: /\/room_types\?/, handler: () => response(200, { data: [{ id: 'rt-1', type: 'room_type', attributes: { title: 'Deluxe Double' } }], meta: {} }) };
const channelsRoute = (active = true) => ({ method: 'GET', match: /\/channels\?/, handler: () => response(200, { data: [channel(active)], meta: { page: 1, total: 1, limit: 100 } }) });

describe('ChannexAdapter (offline, synthetic payloads)', () => {
  test('config: staging by default, production needs opt-in + separate key, missing key -> MANUAL ACTION REQUIRED', () => {
    const s = loadChannexConfig({ CHANNEX_API_KEY: KEY });
    assert.deepEqual([s.environment, s.baseUrl, s.isConfigured], ['TEST', 'https://staging.channex.io/api/v1', true]);
    assert.throws(() => loadChannexConfig({ CHANNEX_ENV: 'production', CHANNEX_API_KEY: KEY }), (e) => e.category === ErrorCategory.CONFIGURATION);
    const p = loadChannexConfig({ CHANNEX_ENV: 'production', CHANNEX_ALLOW_PRODUCTION: 'true', CHANNEX_API_KEY: KEY });
    assert.equal(p.isConfigured, false, 'staging key never used for production');
    assert.throws(() => new ChannexAdapter({ config: loadChannexConfig({}) }), (e) => /MANUAL ACTION REQUIRED: set CHANNEX_API_KEY/.test(e.detail));
    const policy = buildEnvironmentPolicy({ CHANNEX_API_KEY: KEY });
    assert.deepEqual(policy.providerEnvironments.CHANNEX, ['TEST']);
    assert.deepEqual(policy.providerEnvironments.BOOKING_COM, []);
  });

  test('testConnection: property + active OTA channels -> capabilities; key only in user-api-key header', async () => {
    const { adapter, f, log } = build([propertyRoute, channelsRoute(true), threadsProbe(200)]);
    const r = await adapter.testConnection(INTEG);
    assert.equal(r.property.name, 'Staging Hotel');
    assert.deepEqual(r.connectionTypes, ['Booking.com (6519420)']);
    assert.deepEqual(r.capabilities, ['MESSAGING_READ', 'MESSAGING_SEND', 'RESERVATIONS_READ']);
    assert.equal(adapter.getTokenStatus().state, 'API_KEY_VALID');
    for (const c of f.calls) {
      assert.ok(c.url.startsWith('https://staging.channex.io/api/v1/'));
      assert.equal(c.headers['user-api-key'], KEY);
      assert.equal(c.url.includes(KEY), false, 'key never in URL');
    }
    assert.equal(log.lines.join('').includes(KEY), false);
    const none = build([propertyRoute, channelsRoute(false)]);
    const r2 = await none.adapter.testConnection(INTEG);
    assert.deepEqual(r2.capabilities, ['RESERVATIONS_READ']);
    assert.deepEqual(r2.connectionTypes, []);
    // Booking.com active but the Channex Messages app is not installed (403): reservations only, with a clear hint
    const noApp = build([propertyRoute, channelsRoute(true), threadsProbe(403)]);
    const r3 = await noApp.adapter.testConnection(INTEG);
    assert.deepEqual(r3.capabilities, ['RESERVATIONS_READ']);
    assert.match(r3.missingConnectionTypes.join(), /Messages app/);
  });

  test('errors: 401 -> AUTHENTICATION, 403 -> MISSING_PERMISSION, 404 property -> INVALID_PROPERTY, 500, 422, timeout, non-JSON', async () => {
    const cases = [[401, ErrorCategory.AUTHENTICATION], [403, ErrorCategory.MISSING_PERMISSION], [404, ErrorCategory.INVALID_PROPERTY], [422, ErrorCategory.PROVIDER_CLIENT_ERROR], [500, ErrorCategory.PROVIDER_SERVER_ERROR], [429, ErrorCategory.RATE_LIMITED]];
    for (const [status, cat] of cases) {
      const { adapter } = build([{ method: 'GET', match: /\/properties\//, handler: () => response(status, { errors: { code: 'x', title: 'nope' } }) }]);
      await assert.rejects(adapter.testConnection(INTEG), (e) => e.category === cat && e.httpStatus === status, String(status));
    }
    const t = build([{ method: 'GET', match: /\/properties\//, handler: hang }], { timeoutMs: 20 });
    await assert.rejects(t.adapter.testConnection(INTEG), (e) => e.category === ErrorCategory.TIMEOUT);
    const m = build([{ method: 'GET', match: /\/properties\//, handler: () => response(200, '<html>oops</html>') }]);
    await assert.rejects(m.adapter.testConnection(INTEG), (e) => e.category === ErrorCategory.MALFORMED_RESPONSE);
    const bad = build([]);
    await assert.rejects(bad.adapter.testConnection({ ...INTEG, externalPropertyId: '12345' }), (e) => e.category === ErrorCategory.INVALID_PROPERTY);
    assert.equal(bad.f.calls.length, 0);
  });

  test('booking revisions: new/modified/cancelled normalized with OTA label; failures not acknowledged', async () => {
    const acks = [];
    const { adapter, f } = build([
      { method: 'GET', match: /\/booking_revisions\/feed\?/, handler: () => response(200, { data: [
        revision({ id: 'rev-1' }), revision({ id: 'rev-2', status: 'modified', departure: '2027-04-28', amount: '440.00', inserted: '2026-11-27T11:00:00' }),
        revision({ id: 'rev-3', status: 'cancelled', inserted: '2026-11-27T12:00:00' }), revision({ id: 'rev-4', status: 'weird' }),
      ], meta: { page: 1, total: 4, limit: 100 } }) },
      roomTypesRoute,
      { method: 'POST', match: /\/booking_revisions\/[^/]+\/ack$/, handler: ({ url }) => { acks.push(url.pathname.split('/')[4]); return response(200, { meta: { message: 'Success' } }); } },
    ]);
    const { events, rejected } = await adapter.fetchReservationEvents(INTEG);
    assert.deepEqual(events.map((e) => e.kind), ['NEW', 'MODIFIED', 'CANCELLED']);
    assert.deepEqual(rejected.map((r) => r.ackHandle.revisionId), ['rev-4']);
    assert.deepEqual(events[0].reservation, {
      externalBookingId: BOOKING, externalPropertyId: PROP, status: 'CONFIRMED', checkIn: '2027-04-26', checkOut: '2027-04-27',
      guest: { firstName: 'Ada', lastName: 'Lovelace', email: 'guest@example.test', phone: '1234567890' },
      rooms: [{ roomTypeCode: 'rt-1', roomName: 'Deluxe Double', ratePlanCode: 'rp-1', adults: 2, children: 1 }],
      total: { amount: '220.00', currency: 'GBP' }, comments: 'late arrival', providerCreatedAt: null, providerUpdatedAt: '2026-11-27T10:03:29.335485',
      otaName: 'Booking.com', otaReservationCode: '9996013801',
    });
    const feedCall = f.calls.find((c) => c.url.includes('/feed'));
    assert.equal(new URL(feedCall.url).searchParams.get('filter[property_id]'), PROP);
    await adapter.acknowledgeReservationEvents(INTEG, [{ ok: true, ackHandle: { revisionId: 'rev-1' } }, { ok: false, ackHandle: { revisionId: 'rev-4' } }]);
    assert.deepEqual(acks, ['rev-1']);
  });

  test('messages: threads of other properties ignored; guest/property messages normalized; reply posts documented body', async () => {
    let posted;
    const { adapter } = build([
      { method: 'GET', match: /\/message_threads\?/, handler: () => response(200, { data: [thread(PROP), { ...thread(OTHER), id: 'other-thread' }], meta: { page: 1, total: 2, limit: 100 } }) },
      { method: 'GET', match: new RegExp(`/message_threads/${THREAD}/messages`), handler: () => response(200, { data: [msg('m1', 'guest', 'Is parking available?', '2026-11-27T09:00:00.000000'), msg('m2', 'property', 'Yes, free.', '2026-11-27T09:05:00.000000')], meta: {} }) },
      { method: 'GET', match: /\/message_threads\/other-thread\/messages/, handler: () => { throw new Error('must not fetch other property thread'); } },
      { method: 'POST', match: new RegExp(`/message_threads/${THREAD}/messages$`), handler: ({ body }) => { posted = JSON.parse(body); return response(200, { data: { id: 'm3', type: 'message', attributes: { message: 'ok', sender: 'property' } } }); } },
    ]);
    const { messages } = await adapter.fetchMessages(INTEG);
    assert.equal(messages.length, 2);
    assert.deepEqual(messages[0], {
      externalMessageId: 'm1', externalConversationId: THREAD, externalPropertyId: PROP, externalReservationId: BOOKING, conversationType: 'RESERVATION',
      direction: 'INBOUND', senderType: 'GUEST', senderExternalId: `channex-thread-guest:${THREAD}`, senderName: 'Ada Lovelace',
      content: 'Is parking available?', messageType: 'free_text', sentAt: '2026-11-27T09:00:00.000000Z', attachmentIds: [], isRedacted: false, channel: 'Booking.com',
    });
    assert.equal(messages[1].direction, 'OUTBOUND');
    assert.deepEqual(await adapter.sendMessage(INTEG, { externalConversationId: THREAD, content: 'See you!' }), { externalMessageId: 'm3' });
    assert.deepEqual(posted, { message: { message: 'See you!' } });
  });

  test('end-to-end via OTAManager: connect, sync, store-before-ack, idempotent redelivery, linked conversation, reply', async () => {
    const clock = fixedClock();
    let feedAcked = new Set();
    const revs = [revision({ id: 'rev-1' })];
    const f = fakeFetch([
      propertyRoute, channelsRoute(true),
      { method: 'GET', match: /\/booking_revisions\/feed\?/, handler: () => response(200, { data: revs.filter((r) => !feedAcked.has(r.id)), meta: {} }) },
      { method: 'POST', match: /\/ack$/, handler: ({ url }) => { feedAcked.add(url.pathname.split('/')[4]); return response(200, { meta: { message: 'Success' } }); } },
      { method: 'GET', match: /\/message_threads\?/, handler: () => response(200, { data: [thread()], meta: {} }) },
      { method: 'GET', match: /\/messages\?/, handler: () => response(200, { data: [msg('m1', 'guest', 'Hi!', '2026-11-27T09:00:00')], meta: {} }) },
      { method: 'POST', match: /\/message_threads\/[^/]+\/messages$/, handler: () => response(200, { data: { id: 'm9', type: 'message', attributes: {} } }) },
    ]);
    const adapter = new ChannexAdapter({ config: loadChannexConfig({ CHANNEX_API_KEY: KEY }), fetch: f, now: clock.now });
    const repo = new InMemoryOtaRepository({ now: clock.now });
    const org = repo.seedOrganization({ name: 'Org' });
    const prop = repo.seedProperty({ organizationId: org.id, name: 'Hotel' });
    const policy = buildEnvironmentPolicy({ CHANNEX_API_KEY: KEY });
    const manager = new OTAManager({ repo, adapterFactory: () => adapter, environmentPolicy: policy, now: clock.now });
    const ctx = { organizationId: org.id };

    await assert.rejects(manager.createIntegration(ctx, { propertyId: prop.id, provider: 'CHANNEX', environment: 'TEST', externalPropertyId: '6519420' }), (e) => e.category === ErrorCategory.INVALID_PAYLOAD);
    await assert.rejects(manager.createIntegration(ctx, { propertyId: prop.id, provider: 'CHANNEX', environment: 'PRODUCTION', externalPropertyId: PROP }), (e) => e.category === ErrorCategory.CONFIGURATION);
    const integ = await manager.createIntegration(ctx, { propertyId: prop.id, provider: 'CHANNEX', environment: 'TEST', externalPropertyId: PROP.toUpperCase() });
    assert.equal(integ.externalPropertyId, PROP, 'uuid normalized to lowercase');
    const connected = await manager.connect(ctx, integ.id);
    assert.deepEqual(connected.connectionTypes, ['Booking.com (6519420)']);

    const s1 = await manager.fullSync(ctx, integ.id);
    assert.equal(s1.ok, true);
    assert.equal(s1.reservations.counts.created, 1);
    assert.ok(feedAcked.has('rev-1'), 'acknowledged after storing');
    const [res] = await repo.listReservations(ctx);
    assert.deepEqual([res.otaName, res.otaReservationCode, res.status], ['Booking.com', '9996013801', 'CONFIRMED']);
    assert.equal(repo.guests.get(res.guestId).email, 'guest@example.test', 'contact stored before Channex strips it on ack');

    // modification arrives with contact data stripped (as Channex does after ack): stored guest data kept
    revs.push(revision({ id: 'rev-2', status: 'modified', departure: '2027-04-29', inserted: '2026-11-27T11:00:00', mail: null }));
    const s2 = await manager.fullSync(ctx, integ.id);
    assert.equal(s2.reservations.counts.updated, 1);
    assert.equal((await repo.listReservations(ctx))[0].checkOut, '2027-04-29');
    assert.equal(repo.guests.get(res.guestId).email, 'guest@example.test');
    assert.equal(s2.messages.counts.duplicates, 1, 'message redelivery is idempotent');

    const [conv] = await repo.listConversations(ctx);
    assert.equal(conv.reservationId, res.id, 'thread linked to booking');
    assert.equal(conv.channel, 'Booking.com');
    const sent = await manager.sendReply(ctx, { conversationId: conv.id, content: 'Welcome!' });
    assert.deepEqual([sent.deliveryStatus, sent.externalMessageId], ['SENT', 'm9']);

    const h = await manager.getHealth(ctx, integ.id);
    assert.deepEqual([h.provider, h.environment, h.status, h.tokenStatus.state], ['CHANNEX', 'TEST', 'CONNECTED', 'API_KEY_VALID']);
    assert.equal(JSON.stringify(h).includes(KEY), false);
  });
});
