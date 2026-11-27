/**
 * In-memory OTA repository.
 *
 * Mirrors the constraints in db/migrations/*_ota_integrations.sql so that
 * tests exercise the same guarantees the database enforces:
 *   - every read/write is scoped by ctx.organizationId (tenant isolation)
 *   - UNIQUE (integration_id, external_*_id) for guests, conversations,
 *     messages, reservations (idempotency)
 *   - UNIQUE (provider, environment, external_property_id) among
 *     non-disconnected integrations (one tenant per provider property)
 *
 * A Supabase/Postgres implementation must expose the same methods. Methods
 * prefixed `system` bypass tenant scope and must only be called from
 * trusted server jobs (service role), never from a request handler with
 * user-supplied ids.
 */
import { randomUUID } from 'node:crypto';
import { OtaError, ErrorCategory } from '../errors.js';
import { IntegrationStatus } from '../domain.js';

const clone = (v) => (v == null ? v : structuredClone(v));

function requireCtx(ctx) {
  if (!ctx || typeof ctx.organizationId !== 'string' || !ctx.organizationId) {
    throw new OtaError(ErrorCategory.CONFIGURATION, { detail: 'missing tenant context' });
  }
}

export class InMemoryOtaRepository {
  constructor({ now = () => new Date() } = {}) {
    this.now = now;
    this.organizations = new Map();
    this.properties = new Map();
    this.integrations = new Map();
    this.guests = new Map();
    this.conversations = new Map();
    this.messages = new Map();
    this.reservations = new Map();
    this.syncRuns = [];
    // unique indexes
    this._uq = { guest: new Map(), conv: new Map(), msg: new Map(), res: new Map() };
  }

  _ts() { return this.now().toISOString(); }

  // ---------- seed helpers (tests / dev only) ----------
  seedOrganization({ id = randomUUID(), name }) {
    this.organizations.set(id, { id, name });
    return { id, name };
  }

  seedProperty({ id = randomUUID(), organizationId, name }) {
    if (!this.organizations.has(organizationId)) throw new Error('unknown organization');
    const p = { id, organizationId, name };
    this.properties.set(id, p);
    return clone(p);
  }

  // ---------- properties ----------
  async getProperty(ctx, propertyId) {
    requireCtx(ctx);
    const p = this.properties.get(propertyId);
    return p && p.organizationId === ctx.organizationId ? clone(p) : null;
  }

  // ---------- integrations ----------
  async createIntegration(ctx, data) {
    requireCtx(ctx);
    const prop = this.properties.get(data.propertyId);
    if (!prop || prop.organizationId !== ctx.organizationId) {
      throw new OtaError(ErrorCategory.NOT_FOUND, { detail: 'property not in tenant' });
    }
    for (const i of this.integrations.values()) {
      if (i.propertyId === data.propertyId && i.provider === data.provider && i.environment === data.environment) {
        throw new OtaError(ErrorCategory.INVALID_PAYLOAD, { detail: 'integration already exists for property/provider/environment' });
      }
    }
    this._assertExternalPropertyFree(data.provider, data.environment, data.externalPropertyId, null);
    const row = {
      id: randomUUID(),
      organizationId: ctx.organizationId,
      propertyId: data.propertyId,
      provider: data.provider,
      environment: data.environment,
      externalPropertyId: String(data.externalPropertyId),
      status: IntegrationStatus.PENDING,
      capabilities: [],
      connectionTypes: [],
      credentialRef: data.credentialRef ?? null,
      externalPropertyName: null,
      lastSuccessfulSyncAt: null,
      lastHealthCheckAt: null,
      lastError: null,
      createdAt: this._ts(),
      updatedAt: this._ts(),
    };
    this.integrations.set(row.id, row);
    return clone(row);
  }

  _assertExternalPropertyFree(provider, environment, externalPropertyId, exceptId) {
    for (const i of this.integrations.values()) {
      if (i.id === exceptId) continue;
      if (i.provider === provider && i.environment === environment && i.externalPropertyId === String(externalPropertyId) && i.status !== IntegrationStatus.DISCONNECTED) {
        // Deliberately does not reveal which tenant owns it.
        throw new OtaError(ErrorCategory.INVALID_PROPERTY, { detail: 'external property already linked to another active integration' });
      }
    }
  }

  async getIntegration(ctx, integrationId) {
    requireCtx(ctx);
    const i = this.integrations.get(integrationId);
    return i && i.organizationId === ctx.organizationId ? clone(i) : null;
  }

  async listIntegrations(ctx) {
    requireCtx(ctx);
    return [...this.integrations.values()].filter((i) => i.organizationId === ctx.organizationId).map(clone);
  }

  async updateIntegration(ctx, integrationId, patch) {
    requireCtx(ctx);
    const i = this.integrations.get(integrationId);
    if (!i || i.organizationId !== ctx.organizationId) throw new OtaError(ErrorCategory.NOT_FOUND, { detail: 'integration not in tenant' });
    const forbidden = ['id', 'organizationId', 'propertyId', 'provider', 'environment', 'externalPropertyId'];
    for (const k of forbidden) if (k in patch) throw new Error(`immutable field ${k}`);
    if (patch.status && patch.status !== IntegrationStatus.DISCONNECTED && i.status === IntegrationStatus.DISCONNECTED) {
      // re-activating: uniqueness must hold again
      this._assertExternalPropertyFree(i.provider, i.environment, i.externalPropertyId, i.id);
    }
    Object.assign(i, clone(patch), { updatedAt: this._ts() });
    return clone(i);
  }

  /** SYSTEM ONLY – used to route machine-account-level queues to the owning tenant. */
  async systemFindActiveIntegrationByExternalProperty(provider, environment, externalPropertyId) {
    for (const i of this.integrations.values()) {
      if (i.provider === provider && i.environment === environment && i.externalPropertyId === String(externalPropertyId) && i.status === IntegrationStatus.CONNECTED) {
        return clone(i);
      }
    }
    return null;
  }

  /** SYSTEM ONLY – scheduler use. */
  async systemListConnectedIntegrations() {
    return [...this.integrations.values()].filter((i) => i.status === IntegrationStatus.CONNECTED).map(clone);
  }

  // ---------- guests ----------
  async upsertGuest(ctx, integrationId, externalGuestKey, data) {
    const integ = await this._ownedIntegration(ctx, integrationId);
    const key = `${integ.id}|${externalGuestKey}`;
    const existingId = this._uq.guest.get(key);
    if (existingId) {
      const g = this.guests.get(existingId);
      for (const [k, v] of Object.entries(data)) if (v != null && v !== '') g[k] = v; // never blank-out known data
      g.updatedAt = this._ts();
      return { record: clone(g), created: false };
    }
    const g = { id: randomUUID(), organizationId: ctx.organizationId, propertyId: integ.propertyId, integrationId: integ.id, externalGuestKey, ...data, createdAt: this._ts(), updatedAt: this._ts() };
    this.guests.set(g.id, g);
    this._uq.guest.set(key, g.id);
    return { record: clone(g), created: true };
  }

  // ---------- conversations ----------
  async upsertConversation(ctx, integrationId, externalConversationId, data) {
    const integ = await this._ownedIntegration(ctx, integrationId);
    const key = `${integ.id}|${externalConversationId}`;
    const existingId = this._uq.conv.get(key);
    if (existingId) {
      const c = this.conversations.get(existingId);
      for (const [k, v] of Object.entries(data)) if (v != null) c[k] = v;
      c.updatedAt = this._ts();
      return { record: clone(c), created: false };
    }
    const c = { id: randomUUID(), organizationId: ctx.organizationId, propertyId: integ.propertyId, integrationId: integ.id, externalConversationId, ...data, createdAt: this._ts(), updatedAt: this._ts() };
    this.conversations.set(c.id, c);
    this._uq.conv.set(key, c.id);
    return { record: clone(c), created: true };
  }

  async getConversation(ctx, conversationId) {
    requireCtx(ctx);
    const c = this.conversations.get(conversationId);
    return c && c.organizationId === ctx.organizationId ? clone(c) : null;
  }

  async listConversations(ctx, { integrationId } = {}) {
    requireCtx(ctx);
    return [...this.conversations.values()].filter((c) => c.organizationId === ctx.organizationId && (!integrationId || c.integrationId === integrationId)).map(clone);
  }

  // ---------- messages ----------
  /** Insert if (integration, external_message_id) is new; otherwise return existing. */
  async insertMessageIfAbsent(ctx, integrationId, externalMessageId, data) {
    const integ = await this._ownedIntegration(ctx, integrationId);
    const key = `${integ.id}|${externalMessageId}`;
    const existingId = this._uq.msg.get(key);
    if (existingId) return { record: clone(this.messages.get(existingId)), created: false };
    const m = { id: randomUUID(), organizationId: ctx.organizationId, integrationId: integ.id, externalMessageId, ...data, createdAt: this._ts(), updatedAt: this._ts() };
    this.messages.set(m.id, m);
    this._uq.msg.set(key, m.id);
    return { record: clone(m), created: true };
  }

  /** Outbound messages exist before the provider assigns an id. */
  async createOutboundMessage(ctx, integrationId, data) {
    const integ = await this._ownedIntegration(ctx, integrationId);
    const m = { id: randomUUID(), organizationId: ctx.organizationId, integrationId: integ.id, externalMessageId: null, ...data, createdAt: this._ts(), updatedAt: this._ts() };
    this.messages.set(m.id, m);
    return clone(m);
  }

  async updateMessage(ctx, messageId, patch) {
    requireCtx(ctx);
    const m = this.messages.get(messageId);
    if (!m || m.organizationId !== ctx.organizationId) throw new OtaError(ErrorCategory.NOT_FOUND, { detail: 'message not in tenant' });
    if (patch.externalMessageId) {
      const key = `${m.integrationId}|${patch.externalMessageId}`;
      const other = this._uq.msg.get(key);
      if (other && other !== m.id) {
        // The provider echoed our outbound message back via a poll before we stored its id.
        // Keep our row (it carries delivery status) and drop the duplicate inbound copy.
        this.messages.delete(other);
      }
      this._uq.msg.set(key, m.id);
    }
    Object.assign(m, clone(patch), { updatedAt: this._ts() });
    return clone(m);
  }

  async listMessages(ctx, { conversationId } = {}) {
    requireCtx(ctx);
    return [...this.messages.values()]
      .filter((m) => m.organizationId === ctx.organizationId && (!conversationId || m.conversationId === conversationId))
      .sort((a, b) => String(a.sentAt).localeCompare(String(b.sentAt)))
      .map(clone);
  }

  // ---------- reservations ----------
  async getReservationByExternalId(ctx, integrationId, externalBookingId) {
    const integ = await this._ownedIntegration(ctx, integrationId);
    const id = this._uq.res.get(`${integ.id}|${externalBookingId}`);
    return id ? clone(this.reservations.get(id)) : null;
  }

  async insertReservation(ctx, integrationId, data) {
    const integ = await this._ownedIntegration(ctx, integrationId);
    const key = `${integ.id}|${data.externalBookingId}`;
    if (this._uq.res.has(key)) throw Object.assign(new Error('unique violation reservations(integration_id, external_booking_id)'), { code: 'UNIQUE_VIOLATION' });
    const r = { id: randomUUID(), organizationId: ctx.organizationId, propertyId: integ.propertyId, integrationId: integ.id, ...clone(data), createdAt: this._ts(), updatedAt: this._ts() };
    this.reservations.set(r.id, r);
    this._uq.res.set(key, r.id);
    return clone(r);
  }

  async updateReservation(ctx, reservationId, patch) {
    requireCtx(ctx);
    const r = this.reservations.get(reservationId);
    if (!r || r.organizationId !== ctx.organizationId) throw new OtaError(ErrorCategory.NOT_FOUND, { detail: 'reservation not in tenant' });
    Object.assign(r, clone(patch), { updatedAt: this._ts() });
    return clone(r);
  }

  async listReservations(ctx, { integrationId } = {}) {
    requireCtx(ctx);
    return [...this.reservations.values()].filter((r) => r.organizationId === ctx.organizationId && (!integrationId || r.integrationId === integrationId)).map(clone);
  }

  // ---------- sync runs ----------
  async recordSyncRun(ctx, run) {
    requireCtx(ctx);
    const row = { id: randomUUID(), organizationId: ctx.organizationId, ...clone(run), createdAt: this._ts() };
    this.syncRuns.push(row);
    return clone(row);
  }

  async _ownedIntegration(ctx, integrationId) {
    requireCtx(ctx);
    const i = this.integrations.get(integrationId);
    if (!i || i.organizationId !== ctx.organizationId) throw new OtaError(ErrorCategory.NOT_FOUND, { detail: 'integration not in tenant' });
    return i;
  }
}
