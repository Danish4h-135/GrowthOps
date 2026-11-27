/**
 * ChannexAdapter – OTAAdapter implementation on top of Channex.io.
 *
 * One Channex property can be connected to many OTAs (Booking.com, Expedia,
 * Airbnb, Agoda, …). GrowthOps maps one GrowthOps property to one Channex
 * property; every reservation / message carries the originating OTA label.
 *
 *   testConnection   GET  /properties/:id  +  GET /channels?filter[property_id]=:id
 *   reservations     GET  /booking_revisions/feed?filter[property_id]=:id   (unacknowledged)
 *                    POST /booking_revisions/:id/ack                         (after storing)
 *   messages         GET  /message_threads  (filtered to the property client-side)
 *                    GET  /message_threads/:id/messages
 *                    POST /message_threads/:id/messages  {message:{message}}
 *
 * Channex removes guest contact data from a revision once it is acknowledged,
 * so the OTAManager stores reservations BEFORE acknowledging (it already does).
 */
import { OTAAdapter } from '../../OTAAdapter.js';
import { OtaError, ErrorCategory } from '../../errors.js';
import { Provider, Capability, ReservationEventKind, otaLabel } from '../../domain.js';
import { silentLogger } from '../../logger.js';
import { createChannexHttp } from './httpClient.js';
import { loadChannexConfig, MESSAGING_CHANNELS } from './config.js';
import { normalizeBookingRevision, normalizeThreadMessages } from './normalize.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE = 100;
const MAX_FEED_PAGES = 10;
const MAX_THREAD_PAGES = 3;

export class ChannexAdapter extends OTAAdapter {
  #cfg;
  #auth = { state: 'NONE', checkedAt: null };

  constructor({ config = loadChannexConfig(), fetch: fetchImpl = globalThis.fetch, logger = silentLogger, now = () => new Date() } = {}) {
    super();
    if (!config.isConfigured) throw new OtaError(ErrorCategory.CONFIGURATION, { detail: `MANUAL ACTION REQUIRED: set ${config.missing.join(', ')}` });
    this.#cfg = config;
    this.now = now;
    this.log = logger.child({ component: 'ChannexAdapter', environment: config.environment });
    this.http = createChannexHttp({
      apiKey: config.apiKey, baseUrl: config.baseUrl, fetch: fetchImpl, timeoutMs: config.requestTimeoutMs, logger,
      onAuthResult: (ok) => { this.#auth = { state: ok ? 'VALID' : 'ERROR', checkedAt: this.now().toISOString() }; },
    });
  }

  get provider() { return Provider.CHANNEX; }
  get environment() { return this.#cfg.environment; }
  toJSON() { return { provider: this.provider, environment: this.environment }; }

  /** Channex uses a long-lived API key, not an expiring token. */
  getTokenStatus() { return { state: this.#auth.state === 'NONE' ? 'NONE' : this.#auth.state === 'VALID' ? 'API_KEY_VALID' : 'ERROR', expiresAt: null }; }

  #ext(integration) {
    const ext = String(integration.externalPropertyId ?? '');
    if (!UUID.test(ext)) throw new OtaError(ErrorCategory.INVALID_PROPERTY, { detail: 'invalid Channex property id' });
    return ext.toLowerCase();
  }

  /** Properties visible to this API key (for the connect picker). */
  async listProperties() {
    const out = [];
    for (let page = 1; page <= 5; page++) {
      const r = await this.http.request({ path: '/properties', query: { 'pagination[page]': page, 'pagination[limit]': PAGE } });
      const rows = Array.isArray(r.data) ? r.data : [];
      out.push(...rows.map((p) => ({ id: String(p.id).toLowerCase(), title: p.attributes?.title ?? null, currency: p.attributes?.currency ?? null })));
      if (rows.length < PAGE) break;
    }
    return out;
  }

  async listChannels(ext) {
    const r = await this.http.request({ path: '/channels', query: { 'filter[property_id]': ext, 'pagination[limit]': PAGE } });
    return (Array.isArray(r.data) ? r.data : []).map((c) => ({
      id: c.id, code: c.attributes?.channel ?? null, label: otaLabel(c.attributes?.channel), title: c.attributes?.title ?? null,
      isActive: c.attributes?.is_active === true,
      otaPropertyId: c.attributes?.settings?.hotel_id != null ? String(c.attributes.settings.hotel_id) : null,
    }));
  }

  async testConnection(integration) {
    const ext = this.#ext(integration);
    const p = await this.http.request({ path: `/properties/${ext}`, notFound: ErrorCategory.INVALID_PROPERTY });
    const attrs = p.data?.attributes ?? {};
    if (String(p.data?.id ?? attrs.id ?? '').toLowerCase() !== ext) throw new OtaError(ErrorCategory.MALFORMED_RESPONSE, { detail: 'property response id mismatch' });
    const channels = await this.listChannels(ext);
    const active = channels.filter((c) => c.isActive);
    const capabilities = [Capability.RESERVATIONS_READ];
    const missing = [];
    if (active.some((c) => MESSAGING_CHANNELS.has(c.code))) {
      // Channex answers 403 on message endpoints when the property has no Messages app installed.
      const messagesApp = await this.#probeMessagesApp(ext);
      if (messagesApp) capabilities.push(Capability.MESSAGING_READ, Capability.MESSAGING_SEND);
      else missing.push('Channex Messages app (install it on the property in Channex → Applications)');
    }
    return {
      authentication: 'SUCCESS',
      property: { externalPropertyId: ext, name: attrs.title ?? null, connectionStatus: active.length ? 'connected' : 'no active OTA channels' },
      // e.g. ["Booking.com (6519420)"] – the OTAs this property is live on through Channex
      connectionTypes: active.map((c) => `${c.label ?? c.code}${c.otaPropertyId ? ` (${c.otaPropertyId})` : ''}`).sort(),
      capabilities: capabilities.sort(),
      channels,
      missingConnectionTypes: active.length ? missing : ['an active OTA channel in Channex'],
    };
  }

  async #probeMessagesApp(ext) {
    try {
      await this.http.request({ path: '/message_threads', query: { 'filter[property_id]': ext, 'pagination[limit]': 1 } });
      return true;
    } catch (err) {
      if (err.category === ErrorCategory.MISSING_PERMISSION || err.httpStatus === 422) return false;
      throw err;
    }
  }

  /** room_type_id -> title, best effort (names are cosmetic; failures never block a sync). */
  async #roomTypeNames(ext) {
    try {
      const r = await this.http.request({ path: '/room_types', query: { 'filter[property_id]': ext, 'pagination[limit]': PAGE } });
      return new Map((Array.isArray(r.data) ? r.data : []).map((t) => [String(t.id), t.attributes?.title ?? null]));
    } catch (err) {
      this.log.warn('room type names unavailable', { error: err });
      return new Map();
    }
  }

  async disconnect() { this.#auth = { state: 'NONE', checkedAt: null }; }

  // ----------------------------------------------------------- reservations

  async fetchReservationEvents(integration) {
    const ext = this.#ext(integration);
    const events = []; const rejected = []; const seen = new Set();
    for (let page = 1; page <= MAX_FEED_PAGES; page++) {
      const r = await this.http.request({ path: '/booking_revisions/feed', query: { 'filter[property_id]': ext, 'order[inserted_at]': 'asc', 'pagination[page]': page, 'pagination[limit]': PAGE } });
      const rows = Array.isArray(r.data) ? r.data : null;
      if (!rows) throw new OtaError(ErrorCategory.MALFORMED_RESPONSE, { detail: 'feed without data array' });
      for (const item of rows) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        try {
          const n = normalizeBookingRevision(item);
          events.push({ kind: ReservationEventKind[n.kind], reservation: n.reservation, ackHandle: { revisionId: n.revisionId } });
        } catch (err) {
          this.log.warn('unparseable booking revision', { error: err });
          if (item?.id) rejected.push({ reason: err.category ?? 'MALFORMED_RESPONSE', ackHandle: { revisionId: String(item.id) } });
        }
      }
      if (rows.length < PAGE) break;
    }
    if (events.length) {
      const names = await this.#roomTypeNames(ext);
      for (const e of events) for (const room of e.reservation.rooms) room.roomName = room.roomName ?? names.get(String(room.roomTypeCode)) ?? null;
    }
    return { events, rejected };
  }

  async acknowledgeReservationEvents(integration, results) {
    this.#ext(integration);
    let acked = 0;
    for (const r of results) {
      // Failed revisions are deliberately NOT acknowledged: Channex redelivers them.
      if (!r.ok) continue;
      await this.http.request({ method: 'POST', path: `/booking_revisions/${encodeURIComponent(r.ackHandle.revisionId)}/ack` });
      acked++;
    }
    return [{ acked }];
  }

  async createTestReservation() {
    throw new OtaError(ErrorCategory.NOT_AVAILABLE, {
      detail: 'NOT AVAILABLE VIA API: create a Booking.com test booking at https://secure.booking.com/book.html?hotel_id=<test hotel id>&test=1 (card 4111 1111 1111 1111) after mapping the Booking.com test property in Channex staging',
    });
  }

  // -------------------------------------------------------------- messaging

  async #threadsForProperty(ext) {
    const threads = [];
    for (let page = 1; page <= MAX_THREAD_PAGES; page++) {
      const r = await this.http.request({ path: '/message_threads', query: { 'filter[property_id]': ext, 'pagination[page]': page, 'pagination[limit]': PAGE } });
      const rows = Array.isArray(r.data) ? r.data : [];
      // The docs don't document a property filter, so always filter client-side as well.
      threads.push(...rows.filter((t) => String(t.relationships?.property?.data?.id ?? '').toLowerCase() === ext));
      if (rows.length < PAGE) break;
    }
    return threads;
  }

  async fetchMessages(integration) {
    const ext = this.#ext(integration);
    const messages = [];
    for (const t of await this.#threadsForProperty(ext)) {
      const r = await this.http.request({ path: `/message_threads/${encodeURIComponent(t.id)}/messages`, query: { 'pagination[limit]': PAGE } });
      messages.push(...normalizeThreadMessages(t, Array.isArray(r.data) ? r.data : [], ext));
    }
    return { messages };
  }

  async sendMessage(integration, { externalConversationId, content }) {
    this.#ext(integration);
    if (!externalConversationId) throw new OtaError(ErrorCategory.INVALID_PAYLOAD, { detail: 'externalConversationId required' });
    const r = await this.http.request({ method: 'POST', path: `/message_threads/${encodeURIComponent(externalConversationId)}/messages`, json: { message: { message: content } } });
    const id = r.data?.id;
    if (!id) throw new OtaError(ErrorCategory.MALFORMED_RESPONSE, { detail: 'send response without message id' });
    return { externalMessageId: String(id) };
  }
}
