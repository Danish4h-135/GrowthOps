/**
 * MockBookingComAdapter – deterministic, offline stand-in for BookingComAdapter.
 *
 * - environment is always 'MOCK' and isMock is true, so the OTAManager guard
 *   refuses to use it for TEST or PRODUCTION integrations and the UI labels it
 *   "Simulated".
 * - Generated ids are prefixed `mock-` so they can never be confused with
 *   Booking.com ids.
 * - Failures are injected per operation with failNext().
 */
import { OTAAdapter } from '../../OTAAdapter.js';
import { OtaError, ErrorCategory } from '../../errors.js';
import { Provider, Environment, ReservationStatus, ReservationEventKind, MessageDirection, SenderType } from '../../domain.js';
import { CONNECTION_TYPE_CAPABILITIES, REQUIRED_CONNECTION_TYPES } from '../bookingcom/config.js';

const FAILURES = {
  TIMEOUT: () => new OtaError(ErrorCategory.TIMEOUT, { detail: 'mock: simulated timeout' }),
  HTTP_500: () => new OtaError(ErrorCategory.PROVIDER_SERVER_ERROR, { httpStatus: 500, detail: 'mock: simulated HTTP 500' }),
  AUTH: () => new OtaError(ErrorCategory.AUTHENTICATION, { httpStatus: 401, detail: 'mock: simulated authentication failure' }),
  RATE_LIMIT: () => new OtaError(ErrorCategory.RATE_LIMITED, { httpStatus: 429, detail: 'mock: simulated rate limit' }),
  FORBIDDEN: () => new OtaError(ErrorCategory.MISSING_PERMISSION, { httpStatus: 403, detail: 'mock: simulated missing permission' }),
  MALFORMED: () => new OtaError(ErrorCategory.MALFORMED_RESPONSE, { detail: 'mock: simulated malformed response' }),
};

export class MockBookingComAdapter extends OTAAdapter {
  constructor({ connectedPropertyIds = null, connectionTypes = ['MESSAGING', 'RESERVATIONS'], now = () => new Date() } = {}) {
    super();
    this.connectedPropertyIds = connectedPropertyIds; // null = any property id is "connected"
    this.connectionTypes = connectionTypes;
    this.now = now;
    this._failures = new Map();
    this._reservationQueue = [];       // { kind, reservation }
    this._conversations = new Map();   // externalConversationId -> NormalizedMessage[]
    this._messageQueue = [];
    this._seq = 0;
    this._token = null;                // { expiresAt }
    this.acked = [];
    this.sent = [];
    this.calls = [];
  }

  get provider() { return Provider.BOOKING_COM; }
  get environment() { return Environment.MOCK; }
  get isMock() { return true; }

  // ------------------------------------------------------ scenario helpers
  failNext(operation, kind, times = 1) {
    if (!FAILURES[kind]) throw new Error(`unknown failure kind ${kind}`);
    this._failures.set(operation, { kind, times });
    return this;
  }

  addReservationEvent(kind, reservation) { this._reservationQueue.push({ kind, reservation: structuredClone(reservation) }); return this; }

  addConversationMessage(message) {
    const list = this._conversations.get(message.externalConversationId) ?? [];
    list.push(structuredClone(message));
    this._conversations.set(message.externalConversationId, list);
    return this;
  }

  addQueueMessage(message) { this._messageQueue.push(structuredClone(message)); return this; }

  _maybeFail(op) {
    this.calls.push(op);
    const f = this._failures.get(op);
    if (f && f.times > 0) {
      f.times -= 1;
      if (f.kind === 'AUTH') this._token = null;
      throw FAILURES[f.kind]();
    }
  }

  _authenticate() {
    if (!this._token || this.now() >= this._token.expiresAt) {
      this._token = { expiresAt: new Date(this.now().getTime() + 60 * 60 * 1000) };
    }
  }

  getTokenStatus() {
    if (!this._token) return { state: 'NONE', expiresAt: null, simulated: true };
    const exp = this._token.expiresAt;
    return { state: this.now() >= exp ? 'EXPIRED' : 'VALID', expiresAt: exp.toISOString(), simulated: true };
  }

  // ------------------------------------------------------------ adapter API
  async testConnection(integration) {
    this._maybeFail('testConnection');
    this._authenticate();
    const ext = String(integration.externalPropertyId);
    if (this.connectedPropertyIds && !this.connectedPropertyIds.includes(ext)) {
      throw new OtaError(ErrorCategory.INVALID_PROPERTY, { detail: 'mock: property not connected' });
    }
    const connectionTypes = [...this.connectionTypes].sort();
    const capabilities = [...new Set(REQUIRED_CONNECTION_TYPES.filter((t) => connectionTypes.includes(t)).flatMap((t) => CONNECTION_TYPE_CAPABILITIES[t]))].sort();
    return { authentication: 'SUCCESS', property: { externalPropertyId: ext, name: `Mock property ${ext}`, connectionStatus: 'connected' }, connectionTypes, capabilities, missingConnectionTypes: REQUIRED_CONNECTION_TYPES.filter((t) => !connectionTypes.includes(t)) };
  }

  async fetchReservationEvents(integration) {
    this._maybeFail('fetchReservationEvents');
    this._authenticate();
    const ext = String(integration.externalPropertyId);
    const events = this._reservationQueue
      .map((e, idx) => ({ ...e, idx }))
      .filter((e) => e.reservation.externalPropertyId === ext)
      .map((e) => ({ kind: e.kind, reservation: structuredClone(e.reservation), ackHandle: { idx: e.idx, id: e.reservation.externalBookingId } }));
    return { events, rejected: [] };
  }

  async acknowledgeReservationEvents(_integration, results) {
    this._maybeFail('acknowledgeReservationEvents');
    const okIdx = new Set(results.filter((r) => r.ok).map((r) => r.ackHandle.idx));
    this.acked.push(...results.map((r) => ({ id: r.ackHandle.id, ok: r.ok })));
    this._reservationQueue = this._reservationQueue.filter((_, i) => !okIdx.has(i));
    return [{ ok: okIdx.size }];
  }

  async fetchMessages(integration) {
    this._maybeFail('fetchMessages');
    this._authenticate();
    const ext = String(integration.externalPropertyId);
    const messages = [...this._conversations.values()].flat().filter((m) => !m.externalPropertyId || m.externalPropertyId === ext);
    return { messages: structuredClone(messages) };
  }

  async pollMessageQueue() {
    this._maybeFail('pollMessageQueue');
    const messages = structuredClone(this._messageQueue);
    return { messages, confirm: async () => { this._messageQueue = this._messageQueue.slice(messages.length); return { ok: true }; } };
  }

  async sendMessage(integration, { externalConversationId, content }) {
    this._maybeFail('sendMessage');
    this._authenticate();
    if (!this._conversations.has(externalConversationId)) throw new OtaError(ErrorCategory.PROVIDER_CLIENT_ERROR, { httpStatus: 404, detail: 'mock: unknown conversation' });
    const id = `mock-msg-${++this._seq}`;
    this.sent.push({ externalConversationId, content, externalMessageId: id });
    const first = this._conversations.get(externalConversationId)[0];
    this.addConversationMessage({
      ...first, externalMessageId: id, direction: MessageDirection.OUTBOUND, senderType: SenderType.PROPERTY,
      senderExternalId: `mock-property-${integration.externalPropertyId}`, senderName: null, content,
      messageType: 'free_text', sentAt: this.now().toISOString(), attachmentIds: [], isRedacted: false,
    });
    return { externalMessageId: id };
  }

  async createTestReservation(integration, { checkIn, checkOut, firstName = 'Test', lastName = 'Guest' } = {}) {
    this._maybeFail('createTestReservation');
    const r = mockReservation({ id: `mock-res-${++this._seq}`, propertyId: integration.externalPropertyId, checkIn, checkOut, firstName, lastName });
    this.addReservationEvent(ReservationEventKind.NEW, r);
    return { externalBookingId: r.externalBookingId, simulated: true };
  }

  async disconnect() { this._token = null; }
}

// ---------------------------------------------------------------- builders

export function mockReservation({ id, propertyId, status = ReservationStatus.CONFIRMED, checkIn = '2027-01-10', checkOut = '2027-01-12', firstName = 'Ada', lastName = 'Lovelace', email = 'guest-alias@example.invalid', amount = '240.00', currency = 'EUR', adults = 2, updatedAt = '2026-11-27T10:00:00' }) {
  return {
    externalBookingId: String(id), externalPropertyId: String(propertyId), status, checkIn, checkOut,
    guest: { firstName, lastName, email, phone: null },
    rooms: [{ roomTypeCode: 'MOCK-DBL', roomName: 'Mock Double Room', ratePlanCode: 'MOCK-STD', adults, children: 0 }],
    total: { amount, currency }, comments: null, providerCreatedAt: '2026-11-27T09:00:00', providerUpdatedAt: updatedAt,
  };
}

export function mockMessage({ id, conversationId, propertyId, reservationId = null, content = 'Hello, what time is check-in?', sender = 'GUEST', sentAt = '2026-11-27T10:00:00.000Z', isRedacted = false }) {
  return {
    externalMessageId: String(id), externalConversationId: String(conversationId), externalPropertyId: propertyId != null ? String(propertyId) : null,
    externalReservationId: reservationId != null ? String(reservationId) : null, conversationType: 'RESERVATION',
    direction: sender === 'PROPERTY' ? MessageDirection.OUTBOUND : MessageDirection.INBOUND,
    senderType: sender === 'PROPERTY' ? SenderType.PROPERTY : SenderType.GUEST,
    senderExternalId: sender === 'PROPERTY' ? 'mock-property' : `mock-guest-${conversationId}`, senderName: sender === 'GUEST' ? 'Ada L.' : null,
    content, messageType: 'free_text', sentAt, attachmentIds: [], isRedacted,
  };
}
