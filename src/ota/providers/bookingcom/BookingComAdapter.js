/**
 * BookingComAdapter – Booking.com Connectivity API implementation of OTAAdapter.
 *
 * Scope (GrowthOps is a reservation mirror + communication layer):
 *   Reservations  – OTA_HotelResNotif / OTA_HotelResModifyNotif (retrieve + acknowledge)
 *   Messaging     – conversations per property, machine-account queue, post reply
 *   Connections   – verify the property is actively connected and read its connection types
 * Out of scope: inventory, availability, rates, content, promotions, Demand API / MCP.
 */
import { OTAAdapter } from '../../OTAAdapter.js';
import { OtaError, ErrorCategory } from '../../errors.js';
import { Provider, ReservationEventKind, ReservationStatus } from '../../domain.js';
import { silentLogger } from '../../logger.js';
import { BOOKINGCOM_ENDPOINTS, CONNECTION_TYPE_CAPABILITIES, REQUIRED_CONNECTION_TYPES, MESSAGING_ACCEPT_VERSION, assertConfigured } from './config.js';
import { BookingComAuthService } from './BookingComAuthService.js';
import { createBookingComHttp } from './httpClient.js';
import { pathAll, escapeXml } from './xml.js';
import { normalizeOtaReservation, normalizeQueueMessage, normalizeConversation } from './normalize.js';

const MAX_CONVERSATION_PAGES = 5;

export class BookingComAdapter extends OTAAdapter {
  #cfg;

  /**
   * @param {object} o
   * @param {ReturnType<import('./config.js').loadBookingComConfig>} o.config
   * @param {BookingComAuthService} [o.auth]
   * @param {typeof fetch} [o.fetch]
   */
  constructor({ config, auth, fetch: fetchImpl = globalThis.fetch, logger = silentLogger, now = () => new Date(), endpoints = BOOKINGCOM_ENDPOINTS }) {
    super();
    assertConfigured(config);
    this.#cfg = config;
    this.endpoints = endpoints;
    this.now = now;
    this.log = logger.child({ component: 'BookingComAdapter', environment: config.environment });
    this.auth = auth ?? new BookingComAuthService({
      clientId: config.clientId, clientSecret: config.clientSecret, fetch: fetchImpl,
      refreshBufferMs: config.tokenRefreshBufferMs, timeoutMs: config.requestTimeoutMs, logger, endpoint: endpoints.tokenExchange, jwksEndpoint: endpoints.jwks,
    });
    this.http = createBookingComHttp({ auth: this.auth, fetch: fetchImpl, timeoutMs: config.requestTimeoutMs, logger });
  }

  get provider() { return Provider.BOOKING_COM; }
  get environment() { return this.#cfg.environment; }
  toJSON() { return { provider: this.provider, environment: this.environment }; }

  getTokenStatus() { return this.auth.getStatus(); }

  #ext(integration) {
    const ext = String(integration.externalPropertyId);
    if (!/^\d{1,12}$/.test(ext)) throw new OtaError(ErrorCategory.INVALID_PROPERTY, { detail: 'invalid Booking.com property id' });
    if (this.environment === 'TEST' && !this.#cfg.testPropertyIds.includes(ext)) {
      // Last line of defence: a TEST adapter never touches a non-test property.
      throw new OtaError(ErrorCategory.INVALID_PROPERTY, { detail: 'property is not a configured Booking.com TEST property' });
    }
    return ext;
  }

  #msgHeaders() { return { 'Accept-Version': MESSAGING_ACCEPT_VERSION }; }

  // ------------------------------------------------------------- connection

  async testConnection(integration) {
    const ext = this.#ext(integration);
    await this.auth.getAccessToken(); // AUTHENTICATION errors surface here
    const { json, ruid } = await this.http.request({ method: 'GET', url: `${this.endpoints.connectionsBase}/properties/${encodeURIComponent(ext)}/connection`, expect: 'json' });
    const data = json.data;
    if (!data || typeof data !== 'object' || Object.keys(data).length === 0) {
      throw new OtaError(ErrorCategory.INVALID_PROPERTY, { ruid, detail: 'no active connection between this property and the provider account' });
    }
    const rawTypes = Array.isArray(data.connection_types) ? data.connection_types : Object.keys(data.connection_types ?? {});
    const connectionTypes = rawTypes.map((t) => String(t).toUpperCase()).sort();
    const capabilities = [...new Set(REQUIRED_CONNECTION_TYPES.filter((t) => connectionTypes.includes(t)).flatMap((t) => CONNECTION_TYPE_CAPABILITIES[t]))].sort();
    const returnedId = data.property?.id != null ? String(data.property.id) : ext;
    if (returnedId !== ext) throw new OtaError(ErrorCategory.MALFORMED_RESPONSE, { ruid, detail: 'connection response is for a different property' });
    return {
      authentication: 'SUCCESS',
      property: { externalPropertyId: ext, name: data.property?.name ?? null, connectionStatus: 'connected' },
      connectionTypes,
      capabilities,
      missingConnectionTypes: REQUIRED_CONNECTION_TYPES.filter((t) => !connectionTypes.includes(t)),
    };
  }

  async disconnect() { this.auth.clear(); }

  // ----------------------------------------------------------- reservations

  async fetchReservationEvents(integration) {
    const ext = this.#ext(integration);
    const events = []; const rejected = [];

    const collect = (doc, listPath, source) => {
      const root = doc.attrs;
      for (const el of pathAll(doc, ...listPath)) {
        try {
          const { reservation, ack } = normalizeOtaReservation(el, { source, rootTimestamp: root.TimeStamp ?? null, rootAttrs: root, requestedPropertyId: ext });
          const kind = reservation.status === ReservationStatus.CANCELLED ? ReservationEventKind.CANCELLED : source === 'NEW' ? ReservationEventKind.NEW : ReservationEventKind.MODIFIED;
          events.push({ kind, reservation, ackHandle: { source, ...ack } });
        } catch (err) {
          const id = pathAll(el, 'ResGlobalInfo', 'HotelReservationIDs', 'HotelReservationID')[0]?.attrs.ResID_Value;
          this.log.warn('unparseable reservation element', { source, error: err });
          if (id) rejected.push({ reason: err.category ?? 'MALFORMED_RESPONSE', ackHandle: { source, resIdValue: id, resIdDate: null, changeToken: null } });
        }
      }
    };

    const newRes = await this.http.request({ method: 'GET', url: this.endpoints.reservationsNew, query: { hotel_ids: ext }, expect: 'xml' });
    if (newRes.doc.name !== 'OTA_HotelResNotifRQ' && newRes.doc.name !== 'OTA_HotelResNotifRS') throw new OtaError(ErrorCategory.MALFORMED_RESPONSE, { ruid: newRes.ruid, detail: `unexpected root ${newRes.doc.name}` });
    collect(newRes.doc, ['HotelReservations', 'HotelReservation'], 'NEW');

    const modRes = await this.http.request({ method: 'GET', url: this.endpoints.reservationsModified, query: { hotel_ids: ext }, expect: 'xml' });
    if (modRes.doc.name !== 'OTA_HotelResModifyNotifRQ' && modRes.doc.name !== 'OTA_HotelResModifyNotifRS') throw new OtaError(ErrorCategory.MALFORMED_RESPONSE, { ruid: modRes.ruid, detail: `unexpected root ${modRes.doc.name}` });
    collect(modRes.doc, ['HotelResModifies', 'HotelResModify'], 'MODIFY');

    for (const w of [...newRes.warnings, ...modRes.warnings]) this.log.warn('booking.com reservations warning', { warning: w });
    return { events, rejected };
  }

  #ts() { return this.now().toISOString().slice(0, 19); }

  #idXml(h) {
    const date = h.resIdDate ? ` ResID_Date="${escapeXml(h.resIdDate)}"` : '';
    let x = `<HotelReservationID ResID_Value="${escapeXml(h.resIdValue)}" ResID_Source="BOOKING.COM" ResID_Type="14"${date}/>`;
    if (h.changeToken) x += `<HotelReservationID ResID_Value="${escapeXml(h.changeToken)}" ResID_Source="BOOKING.COM" ResID_Type="18"/>`;
    return x;
  }

  async acknowledgeReservationEvents(integration, results) {
    this.#ext(integration);
    // Booking.com's examples always use Target="Production": test properties live in the
    // same Booking.com system. TEST/PRODUCTION separation is by machine account + property.
    const groups = { NEW: { ok: [], fail: [] }, MODIFY: { ok: [], fail: [] } };
    for (const r of results) groups[r.ackHandle.source][r.ok ? 'ok' : 'fail'].push(r.ackHandle);
    const spec = {
      NEW: { url: this.endpoints.reservationsNew, root: 'OTA_HotelResNotifRS', list: 'HotelReservations', item: 'HotelReservation' },
      MODIFY: { url: this.endpoints.reservationsModified, root: 'OTA_HotelResModifyNotifRS', list: 'HotelResModifies', item: 'HotelResModify' },
    };
    const sent = [];
    for (const src of ['NEW', 'MODIFY']) {
      const s = spec[src]; const g = groups[src];
      if (g.ok.length) {
        const items = g.ok.map((h) => `<${s.item}><ResGlobalInfo><HotelReservationIDs>${this.#idXml(h)}</HotelReservationIDs></ResGlobalInfo></${s.item}>`).join('');
        const xml = `<?xml version="1.0" encoding="UTF-8"?><${s.root} TimeStamp="${this.#ts()}" Target="Production"><Success/><${s.list}>${items}</${s.list}></${s.root}>`;
        await this.http.request({ method: 'POST', url: s.url, xml, expect: 'xml' });
        sent.push({ source: src, ok: g.ok.length });
      }
      for (const h of g.fail) {
        const xml = `<?xml version="1.0" encoding="UTF-8"?><${s.root} TimeStamp="${this.#ts()}" Target="Production"><Errors><Error Code="193" RecordID="${escapeXml(h.resIdValue)}" ShortText="Reservation not processed"/></Errors></${s.root}>`;
        await this.http.request({ method: 'POST', url: s.url, xml, expect: 'xml' });
        sent.push({ source: src, failed: h.resIdValue });
      }
    }
    return sent;
  }

  async createTestReservation() {
    throw new OtaError(ErrorCategory.NOT_AVAILABLE, {
      detail: 'NOT AVAILABLE IN CURRENT TEST ENVIRONMENT: the Connectivity Reservations API has no create endpoint; test reservations are made via Booking.com\'s test-reservation flow for the test property (developers.booking.com/connectivity/docs/tut-create-test-reservation)',
    });
  }

  // -------------------------------------------------------------- messaging

  async fetchMessages(integration) {
    const ext = this.#ext(integration);
    const messages = [];
    let pageId;
    for (let page = 0; page < MAX_CONVERSATION_PAGES; page++) {
      const { json, ruid } = await this.http.request({
        method: 'GET', url: `${this.endpoints.messagingBase}/properties/${encodeURIComponent(ext)}/conversations`,
        query: { page_id: pageId }, expect: 'json', headers: this.#msgHeaders(),
      });
      const convs = json?.data?.conversations;
      if (!Array.isArray(convs)) throw new OtaError(ErrorCategory.MALFORMED_RESPONSE, { ruid, detail: 'conversations list missing' });
      for (const c of convs) messages.push(...normalizeConversation(c, ext));
      pageId = json.data.next_page_id;
      if (!pageId) break;
    }
    return { messages };
  }

  /**
   * Machine-account-level queue (all properties). System job only; the
   * OTAManager routes each message to its owning tenant.
   * NOTE: Booking.com sunsets GET /messages/latest + PUT /messages on 31 Mar 2027
   * in favour of the Connectivity Notification Service.
   */
  async pollMessageQueue() {
    const { json, ruid } = await this.http.request({ method: 'GET', url: `${this.endpoints.messagingBase}/messages/latest`, expect: 'json', headers: this.#msgHeaders() });
    const list = json?.data?.messages;
    if (!Array.isArray(list)) throw new OtaError(ErrorCategory.MALFORMED_RESPONSE, { ruid, detail: 'messages/latest without data.messages' });
    const count = Number(json.data.number_of_messages ?? list.length);
    const messages = [];
    for (const m of list) {
      try { messages.push(normalizeQueueMessage(m)); } catch (err) { this.log.warn('unparseable queue message', { error: err }); }
    }
    return {
      messages,
      confirm: async () => {
        if (!count) return { ok: true };
        const r = await this.http.request({ method: 'PUT', url: `${this.endpoints.messagingBase}/messages`, query: { number_of_messages: count }, expect: 'json', headers: this.#msgHeaders() });
        return { ok: r.json?.data?.ok === true || r.json?.data?.ok === 'true' };
      },
    };
  }

  async sendMessage(integration, { externalConversationId, content }) {
    const ext = this.#ext(integration);
    if (!externalConversationId) throw new OtaError(ErrorCategory.INVALID_PAYLOAD, { detail: 'externalConversationId required' });
    const { json, ruid } = await this.http.request({
      method: 'POST',
      url: `${this.endpoints.messagingBase}/properties/${encodeURIComponent(ext)}/conversations/${encodeURIComponent(externalConversationId)}`,
      json: { message: { content } }, expect: 'json', headers: this.#msgHeaders(),
    });
    const id = json?.data?.message_id;
    if (!id) throw new OtaError(ErrorCategory.MALFORMED_RESPONSE, { ruid, detail: 'send response without message_id' });
    return { externalMessageId: String(id), providerRequestId: ruid ?? null };
  }
}
