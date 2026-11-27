import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { setupMockWorld, connectedIntegration } from '../helpers.js';
import { mockReservation, mockMessage } from '../../src/ota/providers/mock/MockBookingComAdapter.js';
import { Provider, Environment, IntegrationStatus, Capability, ReservationStatus, ReservationEventKind, DeliveryStatus } from '../../src/ota/domain.js';
import { ErrorCategory } from '../../src/ota/errors.js';

const isCat = (cat) => (err) => { assert.equal(err.category, cat); return true; };

describe('OTA manager (mock provider)', () => {
  test('[01] create integration: PENDING, internal and external ids kept separate', async () => {
    const w = setupMockWorld();
    const integ = await w.manager.createIntegration(w.ctxA, { propertyId: w.propA.id, provider: Provider.BOOKING_COM, environment: Environment.MOCK, externalPropertyId: '1000001' });
    assert.equal(integ.status, IntegrationStatus.PENDING);
    assert.equal(integ.organizationId, w.orgA.id);
    assert.equal(integ.propertyId, w.propA.id);
    assert.equal(integ.externalPropertyId, '1000001');
    assert.notEqual(integ.id, integ.externalPropertyId);
    assert.notEqual(integ.propertyId, integ.externalPropertyId);
    // validation
    await assert.rejects(w.manager.createIntegration(w.ctxA, { propertyId: w.propA.id, provider: 'EXPEDIA', environment: Environment.MOCK, externalPropertyId: '1' }), isCat(ErrorCategory.INVALID_PAYLOAD));
    await assert.rejects(w.manager.createIntegration(w.ctxA, { propertyId: w.propA.id, provider: Provider.BOOKING_COM, environment: Environment.MOCK, externalPropertyId: 'abc' }), isCat(ErrorCategory.INVALID_PAYLOAD));
    await assert.rejects(w.manager.createIntegration(w.ctxA, { propertyId: w.propA.id, provider: Provider.BOOKING_COM, environment: Environment.PRODUCTION, externalPropertyId: '1000001' }), isCat(ErrorCategory.CONFIGURATION));
    await assert.rejects(w.manager.createIntegration(w.ctxA, { propertyId: w.propA.id, provider: Provider.BOOKING_COM, environment: Environment.MOCK, externalPropertyId: '1000001' }), isCat(ErrorCategory.INVALID_PAYLOAD), 'duplicate per property/provider/env');
  });

  test('[02] tenant isolation: org B cannot read, mutate, sync or reply into org A resources', async () => {
    const w = setupMockWorld();
    const a = await connectedIntegration(w);
    w.mock.addConversationMessage(mockMessage({ id: 'm1', conversationId: 'c1', propertyId: '1000001' }));
    w.mock.addReservationEvent(ReservationEventKind.NEW, mockReservation({ id: '900', propertyId: '1000001' }));
    await w.manager.fullSync(w.ctxA, a.id);
    const [convA] = await w.repo.listConversations(w.ctxA);

    // B cannot use A's property or integration
    await assert.rejects(w.manager.createIntegration(w.ctxB, { propertyId: w.propA.id, provider: Provider.BOOKING_COM, environment: Environment.MOCK, externalPropertyId: '1000002' }), isCat(ErrorCategory.NOT_FOUND));
    for (const op of ['connect', 'disconnect', 'testConnection', 'getHealth', 'syncReservations', 'syncMessages', 'fullSync']) {
      await assert.rejects(w.manager[op](w.ctxB, a.id), isCat(ErrorCategory.NOT_FOUND), op);
    }
    await assert.rejects(w.manager.sendReply(w.ctxB, { conversationId: convA.id, content: 'hi' }), isCat(ErrorCategory.NOT_FOUND));
    // B cannot claim A's external property id while A is active
    await assert.rejects(w.manager.createIntegration(w.ctxB, { propertyId: w.propB.id, provider: Provider.BOOKING_COM, environment: Environment.MOCK, externalPropertyId: '1000001' }), isCat(ErrorCategory.INVALID_PROPERTY));
    // B sees nothing
    assert.deepEqual(await w.repo.listIntegrations(w.ctxB), []);
    assert.deepEqual(await w.repo.listConversations(w.ctxB), []);
    assert.deepEqual(await w.repo.listMessages(w.ctxB), []);
    assert.deepEqual(await w.repo.listReservations(w.ctxB), []);
    assert.equal(await w.repo.getConversation(w.ctxB, convA.id), null);
    // A's data untouched and present
    assert.equal((await w.repo.listReservations(w.ctxA)).length, 1);
    assert.equal(w.mock.sent.length, 0);
    // missing ctx is refused outright
    await assert.rejects(w.repo.listIntegrations({}), isCat(ErrorCategory.CONFIGURATION));
  });

  test('[06] message ingestion: guest, conversation, message normalized and linked to reservation', async () => {
    const w = setupMockWorld();
    const integ = await connectedIntegration(w);
    w.mock.addReservationEvent(ReservationEventKind.NEW, mockReservation({ id: '555', propertyId: '1000001' }));
    await w.manager.syncReservations(w.ctxA, integ.id);
    w.mock.addConversationMessage(mockMessage({ id: 'm1', conversationId: 'c1', propertyId: '1000001', reservationId: '555' }));
    const counts = await w.manager.syncMessages(w.ctxA, integ.id);
    assert.equal(counts.inserted, 1);
    const [conv] = await w.repo.listConversations(w.ctxA);
    const [res] = await w.repo.listReservations(w.ctxA);
    const [msg] = await w.repo.listMessages(w.ctxA);
    assert.equal(conv.externalConversationId, 'c1');
    assert.equal(conv.reservationId, res.id);
    assert.equal(conv.guestId, res.guestId, 'message guest == reservation guest');
    assert.equal(msg.conversationId, conv.id);
    assert.equal(msg.direction, 'INBOUND');
    assert.equal(msg.deliveryStatus, DeliveryStatus.RECEIVED);
    assert.equal(msg.externalMessageId, 'm1');
    assert.equal(conv.lastMessageAt, msg.sentAt);
  });

  test('[07] duplicate message idempotency: same external message twice -> one record', async () => {
    const w = setupMockWorld();
    const integ = await connectedIntegration(w);
    w.mock.addConversationMessage(mockMessage({ id: 'm1', conversationId: 'c1', propertyId: '1000001', reservationId: '777' }));
    const first = await w.manager.syncMessages(w.ctxA, integ.id);
    const second = await w.manager.syncMessages(w.ctxA, integ.id);
    assert.deepEqual([first.inserted, first.duplicates], [1, 0]);
    assert.deepEqual([second.inserted, second.duplicates], [0, 1]);
    assert.equal((await w.repo.listMessages(w.ctxA)).length, 1);
    assert.equal((await w.repo.listConversations(w.ctxA)).length, 1);
    assert.equal(w.repo.guests.size, 1);
    // a later redaction of the same message updates content instead of duplicating
    w.mock._conversations.get('c1')[0] = { ...w.mock._conversations.get('c1')[0], isRedacted: true, content: 'This message was deleted' };
    const third = await w.manager.syncMessages(w.ctxA, integ.id);
    assert.equal(third.redactedUpdates, 1);
    const [msg] = await w.repo.listMessages(w.ctxA);
    assert.equal(msg.isRedacted, true);
    assert.equal(msg.content, 'This message was deleted');
  });

  test('[08] outbound message: stored, sent, provider id recorded, no duplicate on echo', async () => {
    const w = setupMockWorld();
    const integ = await connectedIntegration(w);
    w.mock.addConversationMessage(mockMessage({ id: 'm1', conversationId: 'c1', propertyId: '1000001' }));
    await w.manager.syncMessages(w.ctxA, integ.id);
    const [conv] = await w.repo.listConversations(w.ctxA);
    const sent = await w.manager.sendReply(w.ctxA, { conversationId: conv.id, content: 'Check-in is from 15:00.', idempotencyKey: 'k1' });
    assert.equal(sent.deliveryStatus, DeliveryStatus.SENT);
    assert.equal(sent.externalMessageId, 'mock-msg-1');
    assert.equal(sent.direction, 'OUTBOUND');
    assert.equal(w.mock.sent.length, 1);
    // retry with same idempotency key does not send twice
    const again = await w.manager.sendReply(w.ctxA, { conversationId: conv.id, content: 'Check-in is from 15:00.', idempotencyKey: 'k1' });
    assert.equal(again.id, sent.id);
    assert.equal(w.mock.sent.length, 1);
    // provider echoes our message back on next poll -> still one outbound record
    await w.manager.syncMessages(w.ctxA, integ.id);
    const outbound = (await w.repo.listMessages(w.ctxA)).filter((m) => m.direction === 'OUTBOUND');
    assert.equal(outbound.length, 1);
    await assert.rejects(w.manager.sendReply(w.ctxA, { conversationId: conv.id, content: '   ' }), isCat(ErrorCategory.INVALID_PAYLOAD));
  });

  test('[09] failed outbound message: FAILED on 500, UNKNOWN on timeout, error surfaced, never faked', async () => {
    const w = setupMockWorld();
    const integ = await connectedIntegration(w);
    w.mock.addConversationMessage(mockMessage({ id: 'm1', conversationId: 'c1', propertyId: '1000001' }));
    await w.manager.syncMessages(w.ctxA, integ.id);
    const [conv] = await w.repo.listConversations(w.ctxA);

    w.mock.failNext('sendMessage', 'HTTP_500');
    let err;
    await assert.rejects(w.manager.sendReply(w.ctxA, { conversationId: conv.id, content: 'hello' }), (e) => { err = e; return e.category === ErrorCategory.PROVIDER_SERVER_ERROR; });
    const failed = (await w.repo.listMessages(w.ctxA)).find((m) => m.id === err.outboundMessageId);
    assert.equal(failed.deliveryStatus, DeliveryStatus.FAILED);
    assert.equal(failed.externalMessageId, null);
    assert.equal(failed.failure.category, ErrorCategory.PROVIDER_SERVER_ERROR);

    w.mock.failNext('sendMessage', 'TIMEOUT');
    await assert.rejects(w.manager.sendReply(w.ctxA, { conversationId: conv.id, content: 'hello 2' }), (e) => { err = e; return e.category === ErrorCategory.TIMEOUT; });
    const unknown = (await w.repo.listMessages(w.ctxA)).find((m) => m.id === err.outboundMessageId);
    assert.equal(unknown.deliveryStatus, DeliveryStatus.UNKNOWN);
    assert.equal(w.mock.sent.length, 0);
    assert.equal((await w.manager.getHealth(w.ctxA, integ.id)).lastError.category, ErrorCategory.TIMEOUT);
  });

  test('[10] new reservation: normalized row + guest, acknowledged', async () => {
    const w = setupMockWorld();
    const integ = await connectedIntegration(w);
    w.mock.addReservationEvent(ReservationEventKind.NEW, mockReservation({ id: '1001', propertyId: '1000001' }));
    const counts = await w.manager.syncReservations(w.ctxA, integ.id);
    assert.equal(counts.created, 1);
    const [r] = await w.repo.listReservations(w.ctxA);
    assert.equal(r.externalBookingId, '1001');
    assert.equal(r.status, ReservationStatus.CONFIRMED);
    assert.equal(r.checkIn, '2027-01-10');
    assert.equal(r.checkOut, '2027-01-12');
    assert.deepEqual(r.total, { amount: '240.00', currency: 'EUR' });
    assert.equal(r.revision, 1);
    assert.ok(r.guestId);
    assert.deepEqual(w.mock.acked, [{ id: '1001', ok: true }]);
    assert.equal(w.mock._reservationQueue.length, 0);
  });

  test('[11] modified reservation: same record updated, revision bumped, stale events ignored', async () => {
    const w = setupMockWorld();
    const integ = await connectedIntegration(w);
    w.mock.addReservationEvent(ReservationEventKind.NEW, mockReservation({ id: '1002', propertyId: '1000001' }));
    await w.manager.syncReservations(w.ctxA, integ.id);
    w.mock.addReservationEvent(ReservationEventKind.MODIFIED, mockReservation({ id: '1002', propertyId: '1000001', status: ReservationStatus.MODIFIED, checkOut: '2027-01-14', amount: '480.00', updatedAt: '2026-11-27T11:00:00' }));
    const c = await w.manager.syncReservations(w.ctxA, integ.id);
    assert.equal(c.updated, 1);
    const rows = await w.repo.listReservations(w.ctxA);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, ReservationStatus.MODIFIED);
    assert.equal(rows[0].checkOut, '2027-01-14');
    assert.equal(rows[0].total.amount, '480.00');
    assert.equal(rows[0].revision, 2);
    // an older modification arriving late must not overwrite newer data
    w.mock.addReservationEvent(ReservationEventKind.MODIFIED, mockReservation({ id: '1002', propertyId: '1000001', status: ReservationStatus.MODIFIED, checkOut: '2027-01-13', updatedAt: '2026-11-27T10:30:00' }));
    const s = await w.manager.syncReservations(w.ctxA, integ.id);
    assert.equal(s.stale, 1);
    assert.equal((await w.repo.listReservations(w.ctxA))[0].checkOut, '2027-01-14');
  });

  test('[12] cancelled reservation: status CANCELLED, data preserved, terminal', async () => {
    const w = setupMockWorld();
    const integ = await connectedIntegration(w);
    w.mock.addReservationEvent(ReservationEventKind.NEW, mockReservation({ id: '1003', propertyId: '1000001' }));
    await w.manager.syncReservations(w.ctxA, integ.id);
    w.mock.addReservationEvent(ReservationEventKind.CANCELLED, { ...mockReservation({ id: '1003', propertyId: '1000001', status: ReservationStatus.CANCELLED, updatedAt: '2026-11-27T12:00:00' }), checkIn: null, checkOut: null, total: null, rooms: [] });
    const c = await w.manager.syncReservations(w.ctxA, integ.id);
    assert.equal(c.cancelled, 1);
    const [r] = await w.repo.listReservations(w.ctxA);
    assert.equal(r.status, ReservationStatus.CANCELLED);
    assert.equal(r.checkIn, '2027-01-10', 'stay dates kept from original');
    assert.ok(r.cancelledAt);
    // a later "modify" cannot resurrect a cancelled booking
    w.mock.addReservationEvent(ReservationEventKind.MODIFIED, mockReservation({ id: '1003', propertyId: '1000001', status: ReservationStatus.MODIFIED, updatedAt: '2026-11-27T13:00:00' }));
    assert.equal((await w.manager.syncReservations(w.ctxA, integ.id)).stale, 1);
    assert.equal((await w.repo.listReservations(w.ctxA))[0].status, ReservationStatus.CANCELLED);
    // cancellation seen before the original booking still creates a (cancelled) row
    w.mock.addReservationEvent(ReservationEventKind.CANCELLED, mockReservation({ id: '1004', propertyId: '1000001', status: ReservationStatus.CANCELLED }));
    assert.equal((await w.manager.syncReservations(w.ctxA, integ.id)).cancelled, 1);
  });

  test('[13] duplicate reservation idempotency: redelivered event -> one row, one guest', async () => {
    const w = setupMockWorld();
    const integ = await connectedIntegration(w);
    const r = mockReservation({ id: '1005', propertyId: '1000001' });
    w.mock.addReservationEvent(ReservationEventKind.NEW, r);
    w.mock.addReservationEvent(ReservationEventKind.NEW, r); // same event twice in one batch
    const c1 = await w.manager.syncReservations(w.ctxA, integ.id);
    w.mock.addReservationEvent(ReservationEventKind.NEW, r); // and again later
    const c2 = await w.manager.syncReservations(w.ctxA, integ.id);
    assert.deepEqual([c1.created, c1.unchanged, c2.unchanged], [1, 1, 1]);
    assert.equal((await w.repo.listReservations(w.ctxA)).length, 1);
    assert.equal(w.repo.guests.size, 1);
    assert.equal((await w.repo.listReservations(w.ctxA))[0].revision, 1);
  });

  test('[14] invalid payload: malformed reservation is rejected (not acked as ok), others proceed', async () => {
    const w = setupMockWorld();
    const integ = await connectedIntegration(w);
    w.mock.addReservationEvent(ReservationEventKind.NEW, { ...mockReservation({ id: '1006', propertyId: '1000001' }), checkIn: '2027-01-12', checkOut: '2027-01-10' });
    w.mock.addReservationEvent(ReservationEventKind.NEW, { ...mockReservation({ id: '1007', propertyId: '1000001' }), externalBookingId: '' });
    w.mock.addReservationEvent(ReservationEventKind.NEW, mockReservation({ id: '1008', propertyId: '1000001' }));
    const c = await w.manager.syncReservations(w.ctxA, integ.id);
    assert.equal(c.failed, 2);
    assert.equal(c.created, 1);
    assert.deepEqual(w.mock.acked.map((a) => a.ok), [false, false, true]);
    assert.equal(w.mock._reservationQueue.length, 2, 'failed events stay queued at provider');
    // invalid message payload
    w.mock.addConversationMessage({ ...mockMessage({ id: 'm1', conversationId: 'c1', propertyId: '1000001' }), sentAt: 'not-a-date' });
    assert.equal((await w.manager.syncMessages(w.ctxA, integ.id)).failed, 1);
    assert.equal((await w.repo.listMessages(w.ctxA)).length, 0);
  });

  test('[15] API timeout: categorized TIMEOUT, retryable, integration stays CONNECTED with lastError', async () => {
    const w = setupMockWorld();
    const integ = await connectedIntegration(w);
    w.mock.failNext('fetchReservationEvents', 'TIMEOUT');
    await assert.rejects(w.manager.syncReservations(w.ctxA, integ.id), (e) => e.category === ErrorCategory.TIMEOUT && e.retryable === true);
    const h = await w.manager.getHealth(w.ctxA, integ.id);
    assert.equal(h.status, IntegrationStatus.CONNECTED);
    assert.equal(h.lastError.category, ErrorCategory.TIMEOUT);
    assert.equal(h.lastSuccessfulSyncAt, null);
    assert.equal((await w.repo.listReservations(w.ctxA)).length, 0, 'no fake data on failure');
  });

  test('[16] API 500: PROVIDER_SERVER_ERROR, no data written, recovers on next sync', async () => {
    const w = setupMockWorld();
    const integ = await connectedIntegration(w);
    w.mock.addReservationEvent(ReservationEventKind.NEW, mockReservation({ id: '1009', propertyId: '1000001' }));
    w.mock.failNext('fetchReservationEvents', 'HTTP_500');
    await assert.rejects(w.manager.syncReservations(w.ctxA, integ.id), isCat(ErrorCategory.PROVIDER_SERVER_ERROR));
    assert.equal((await w.repo.listReservations(w.ctxA)).length, 0);
    assert.equal((await w.manager.syncReservations(w.ctxA, integ.id)).created, 1);
    assert.equal((await w.manager.getHealth(w.ctxA, integ.id)).lastError, null);
  });

  test('[17] disconnect: operations refused, token dropped, external property released', async () => {
    const w = setupMockWorld();
    const integ = await connectedIntegration(w);
    const d = await w.manager.disconnect(w.ctxA, integ.id);
    assert.equal(d.status, IntegrationStatus.DISCONNECTED);
    assert.equal(w.mock.getTokenStatus().state, 'NONE');
    await assert.rejects(w.manager.syncReservations(w.ctxA, integ.id), isCat(ErrorCategory.DISCONNECTED));
    await assert.rejects(w.manager.syncMessages(w.ctxA, integ.id), isCat(ErrorCategory.DISCONNECTED));
    await assert.rejects(w.manager.fullSync(w.ctxA, integ.id), isCat(ErrorCategory.DISCONNECTED));
  });

  test('[18] reconnect: back to CONNECTED with fresh capabilities; blocked if property re-claimed', async () => {
    const w = setupMockWorld();
    const integ = await connectedIntegration(w);
    await w.manager.disconnect(w.ctxA, integ.id);
    const r = await w.manager.reconnect(w.ctxA, integ.id);
    assert.equal(r.status, IntegrationStatus.CONNECTED);
    assert.deepEqual(r.capabilities, [Capability.MESSAGING_READ, Capability.MESSAGING_SEND, Capability.RESERVATIONS_READ]);
    w.mock.addReservationEvent(ReservationEventKind.NEW, mockReservation({ id: '1010', propertyId: '1000001' }));
    assert.equal((await w.manager.syncReservations(w.ctxA, integ.id)).created, 1);
    // A disconnects, B legitimately claims the property; A can no longer reconnect to it
    await w.manager.disconnect(w.ctxA, integ.id);
    const b = await connectedIntegration(w, { ctx: w.ctxB, property: w.propB, externalPropertyId: '1000001' });
    assert.equal(b.status, IntegrationStatus.CONNECTED);
    await assert.rejects(w.manager.reconnect(w.ctxA, integ.id), isCat(ErrorCategory.INVALID_PROPERTY));
    assert.equal((await w.repo.listReservations(w.ctxB)).length, 0, 'B does not inherit A data');
  });

  test('[19] health reporting: status, capabilities, sync time, error, token state; capabilities reflect real connection types', async () => {
    const w = setupMockWorld({ connectionTypes: ['RESERVATIONS'] });
    const integ = await connectedIntegration(w);
    let h = await w.manager.getHealth(w.ctxA, integ.id);
    assert.equal(h.environment, 'MOCK');
    assert.equal(h.simulated, true);
    assert.equal(h.status, 'CONNECTED');
    assert.deepEqual(h.capabilities, ['RESERVATIONS_READ']);
    assert.equal(h.tokenStatus.state, 'VALID');
    assert.equal(h.lastSuccessfulSyncAt, null);
    await assert.rejects(w.manager.syncMessages(w.ctxA, integ.id), isCat(ErrorCategory.MISSING_PERMISSION));
    await w.manager.syncReservations(w.ctxA, integ.id);
    h = await w.manager.getHealth(w.ctxA, integ.id);
    assert.equal(h.lastSuccessfulSyncAt, w.clock.now().toISOString());
    // auth failure during diagnostic -> ERROR status, sanitized error
    w.mock.failNext('testConnection', 'AUTH');
    const t = await w.manager.testConnection(w.ctxA, integ.id);
    assert.equal(t.status, 'ERROR');
    assert.equal(t.authentication, 'FAILED');
    assert.equal(t.error.category, ErrorCategory.AUTHENTICATION);
    assert.equal('detail' in t.error, false);
    assert.equal((await w.manager.getHealth(w.ctxA, integ.id)).status, IntegrationStatus.ERROR);
    // successful diagnostic heals ERROR
    const ok = await w.manager.testConnection(w.ctxA, integ.id);
    assert.equal(ok.status, 'CONNECTED');
    assert.equal(ok.authentication, 'SUCCESS');
    assert.equal(ok.simulated, true);
    assert.equal((await w.manager.getHealth(w.ctxA, integ.id)).status, IntegrationStatus.CONNECTED);
  });

  test('[20] full synchronization: reservations + messages, linked; partial failure reported per part', async () => {
    const w = setupMockWorld();
    const integ = await connectedIntegration(w);
    w.mock.addReservationEvent(ReservationEventKind.NEW, mockReservation({ id: '2001', propertyId: '1000001' }));
    w.mock.addReservationEvent(ReservationEventKind.NEW, mockReservation({ id: '2002', propertyId: '1000001', firstName: 'Grace', lastName: 'Hopper' }));
    w.mock.addConversationMessage(mockMessage({ id: 'm1', conversationId: 'c1', propertyId: '1000001', reservationId: '2001' }));
    w.mock.addConversationMessage(mockMessage({ id: 'm2', conversationId: 'c2', propertyId: '1000001', reservationId: '2002', sentAt: '2026-11-27T10:01:00.000Z' }));
    w.mock.addConversationMessage(mockMessage({ id: 'm3', conversationId: 'c2', propertyId: '1000001', reservationId: '2002', sender: 'PROPERTY', content: 'Welcome!', sentAt: '2026-11-27T10:02:00.000Z' }));
    // a message for some other property on the same provider account must be quarantined
    w.mock.addConversationMessage(mockMessage({ id: 'mx', conversationId: 'cx', propertyId: '9999999' }));
    const out = await w.manager.fullSync(w.ctxA, integ.id);
    assert.equal(out.ok, true);
    assert.equal(out.reservations.counts.created, 2);
    assert.equal(out.messages.counts.inserted, 3);
    const convs = await w.repo.listConversations(w.ctxA);
    assert.equal(convs.length, 2);
    assert.ok(convs.every((c) => c.reservationId));
    assert.equal(convs.find((c) => c.externalConversationId === 'c2').lastMessageAt, '2026-11-27T10:02:00.000Z');
    // re-running full sync is a no-op
    const again = await w.manager.fullSync(w.ctxA, integ.id);
    assert.equal(again.messages.counts.inserted, 0);
    assert.equal((await w.repo.listReservations(w.ctxA)).length, 2);
    // partial failure
    w.mock.failNext('fetchMessages', 'HTTP_500');
    const partial = await w.manager.fullSync(w.ctxA, integ.id);
    assert.equal(partial.ok, false);
    assert.equal(partial.reservations.ok, true);
    assert.equal(partial.messages.error.category, ErrorCategory.PROVIDER_SERVER_ERROR);
  });

  test('machine-account message queue routes to owning tenant only; confirms only after storage', async () => {
    const w = setupMockWorld();
    const a = await connectedIntegration(w, { externalPropertyId: '1000001' });
    const b = await connectedIntegration(w, { ctx: w.ctxB, property: w.propB, externalPropertyId: '1000002' });
    w.mock.addQueueMessage(mockMessage({ id: 'q1', conversationId: 'ca', propertyId: '1000001' }));
    w.mock.addQueueMessage(mockMessage({ id: 'q2', conversationId: 'cb', propertyId: '1000002' }));
    w.mock.addQueueMessage(mockMessage({ id: 'q3', conversationId: 'cz', propertyId: '5555555' }));
    const r = await w.manager.processMessageQueue(w.mock);
    assert.deepEqual([r.routed, r.unrouted, r.inserted, r.confirmed], [2, 1, 2, true]);
    assert.deepEqual((await w.repo.listMessages(w.ctxA)).map((m) => m.externalMessageId), ['q1']);
    assert.deepEqual((await w.repo.listMessages(w.ctxB)).map((m) => m.externalMessageId), ['q2']);
    assert.equal(w.mock._messageQueue.length, 0);
    assert.ok(a.id && b.id);
  });

  test('test reservations via the mock are flagged simulated; never in PRODUCTION', async () => {
    const w = setupMockWorld();
    const integ = await connectedIntegration(w);
    const r = await w.manager.createTestReservation(w.ctxA, integ.id, { checkIn: '2027-02-01', checkOut: '2027-02-03' });
    assert.equal(r.simulated, true);
    assert.match(r.externalBookingId, /^mock-/);
    assert.equal((await w.manager.syncReservations(w.ctxA, integ.id)).created, 1);
  });
});
