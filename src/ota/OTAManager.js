/**
 * OTAManager – the single entry point the rest of GrowthOps uses for OTA work.
 *
 * Responsibilities:
 *   - resolve every resource through the authenticated tenant context (ctx)
 *   - pick the right adapter and enforce TEST / PRODUCTION / MOCK separation
 *   - persist normalized data idempotently
 *   - track integration health
 *
 * `ctx` is built server-side from the authenticated session:
 *   { organizationId: string, userId?: string }
 * It must NEVER be built from request body / query values.
 */
import { createHash } from 'node:crypto';
import { OtaError, ErrorCategory, isOtaError } from './errors.js';
import {
  Provider, Environment, IntegrationStatus, Capability, ReservationStatus, ReservationEventKind,
  MessageDirection, SenderType, DeliveryStatus,
  validateReservation, validateMessage, validateOutboundContent, guestKeyFor,
} from './domain.js';
import { silentLogger } from './logger.js';

const EXTERNAL_PROPERTY_ID_RULES = {
  [Provider.BOOKING_COM]: /^\d{1,12}$/, // Booking.com property (hotel) ids are integers
  [Provider.CHANNEX]: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, // Channex property UUID
};

/** Providers whose TEST environment is a shared production system, so TEST properties must be allowlisted. */
const TEST_ALLOWLIST_REQUIRED = new Set([Provider.BOOKING_COM]);

/** Errors that mean the integration itself is broken (vs. a transient provider issue). */
const INTEGRATION_BREAKING = new Set([
  ErrorCategory.AUTHENTICATION, ErrorCategory.AUTHORIZATION, ErrorCategory.MISSING_PERMISSION,
  ErrorCategory.INVALID_PROPERTY, ErrorCategory.CONFIGURATION,
]);

function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
}

export function reservationFingerprint(r) {
  const { providerUpdatedAt: _ignored, ...rest } = r;
  return createHash('sha256').update(stableStringify(rest)).digest('hex');
}

export class OTAManager {
  /**
   * @param {object} deps
   * @param {import('./repository/InMemoryOtaRepository.js').InMemoryOtaRepository} deps.repo
   * @param {(integration:object)=>import('./OTAAdapter.js').OTAAdapter} deps.adapterFactory
   * @param {{allowedEnvironments:string[], testPropertyAllowlist:Record<string,string[]>}} deps.environmentPolicy
   */
  constructor({ repo, adapterFactory, environmentPolicy, logger = silentLogger, now = () => new Date() }) {
    if (!repo || !adapterFactory || !environmentPolicy) throw new TypeError('repo, adapterFactory and environmentPolicy are required');
    this.repo = repo;
    this.adapterFactory = adapterFactory;
    this.policy = environmentPolicy;
    this.log = logger.child({ component: 'OTAManager' });
    this.now = now;
  }

  // ------------------------------------------------------------------ helpers

  _adapterFor(integration) {
    const adapter = this.adapterFactory(integration);
    if (!adapter) throw new OtaError(ErrorCategory.CONFIGURATION, { detail: `no adapter for ${integration.provider}/${integration.environment}` });
    // Hard guard: an adapter configured for one environment can never serve another.
    if (adapter.provider !== integration.provider || adapter.environment !== integration.environment) {
      throw new OtaError(ErrorCategory.CONFIGURATION, {
        detail: `adapter ${adapter.provider}/${adapter.environment} does not match integration ${integration.provider}/${integration.environment}`,
      });
    }
    return adapter;
  }

  async _loadIntegration(ctx, integrationId) {
    const integ = await this.repo.getIntegration(ctx, integrationId);
    if (!integ) throw new OtaError(ErrorCategory.NOT_FOUND, { detail: 'integration not found in tenant' });
    return integ;
  }

  _requireConnected(integ) {
    if (integ.status === IntegrationStatus.DISCONNECTED) throw new OtaError(ErrorCategory.DISCONNECTED, { detail: `integration ${integ.id} is disconnected` });
    if (integ.status === IntegrationStatus.PENDING) throw new OtaError(ErrorCategory.DISCONNECTED, { detail: `integration ${integ.id} was never connected` });
  }

  _requireCapability(integ, cap) {
    if (!integ.capabilities?.includes(cap)) {
      throw new OtaError(ErrorCategory.MISSING_PERMISSION, { detail: `integration lacks capability ${cap}` });
    }
  }

  async _recordFailure(ctx, integ, err) {
    const e = isOtaError(err) ? err : new OtaError(ErrorCategory.MALFORMED_RESPONSE, { detail: 'unexpected error', cause: err });
    const patch = { lastError: { category: e.category, message: e.message, at: this.now().toISOString(), providerRequestId: e.ruid ?? null } };
    if (INTEGRATION_BREAKING.has(e.category) && integ.status !== IntegrationStatus.DISCONNECTED) patch.status = IntegrationStatus.ERROR;
    try { await this.repo.updateIntegration(ctx, integ.id, patch); } catch (_) { /* never mask the original error */ }
    this.log.warn('ota operation failed', { integrationId: integ.id, provider: integ.provider, environment: integ.environment, error: e });
    return e;
  }

  // ------------------------------------------------------------ integrations

  async createIntegration(ctx, { propertyId, provider, environment, externalPropertyId, credentialRef = null }) {
    if (!Object.values(Provider).includes(provider)) throw new OtaError(ErrorCategory.INVALID_PAYLOAD, { detail: 'unknown provider' });
    if (!Object.values(Environment).includes(environment)) throw new OtaError(ErrorCategory.INVALID_PAYLOAD, { detail: 'unknown environment' });
    const allowedForProvider = this.policy.providerEnvironments?.[provider] ?? this.policy.allowedEnvironments;
    if (!allowedForProvider.includes(environment)) {
      throw new OtaError(ErrorCategory.CONFIGURATION, { detail: `environment ${environment} not enabled on this deployment` });
    }
    const ext = String(externalPropertyId ?? '').trim().toLowerCase();
    const rule = EXTERNAL_PROPERTY_ID_RULES[provider];
    if (!rule.test(ext)) throw new OtaError(ErrorCategory.INVALID_PAYLOAD, { detail: 'externalPropertyId has invalid format' });
    if (environment === Environment.TEST && TEST_ALLOWLIST_REQUIRED.has(provider)) {
      const allow = this.policy.testPropertyAllowlist?.[provider] ?? [];
      if (allow.length === 0) {
        throw new OtaError(ErrorCategory.CONFIGURATION, { detail: 'MANUAL ACTION REQUIRED: no TEST property configured (BOOKINGCOM_TEST_PROPERTY_ID)' });
      }
      if (!allow.includes(ext)) {
        throw new OtaError(ErrorCategory.INVALID_PROPERTY, { detail: 'externalPropertyId is not a configured TEST property' });
      }
    }
    const property = await this.repo.getProperty(ctx, propertyId);
    if (!property) throw new OtaError(ErrorCategory.NOT_FOUND, { detail: 'property not found in tenant' });
    const integ = await this.repo.createIntegration(ctx, { propertyId, provider, environment, externalPropertyId: ext, credentialRef });
    this.log.info('integration created', { integrationId: integ.id, provider, environment });
    return integ;
  }

  /** Authenticate, verify the external property, record real capabilities, mark CONNECTED. */
  async connect(ctx, integrationId) {
    const integ = await this._loadIntegration(ctx, integrationId);
    let result;
    try {
      const adapter = this._adapterFor(integ);
      result = await adapter.testConnection(integ);
    } catch (err) {
      throw await this._recordFailure(ctx, integ, err);
    }
    return this.repo.updateIntegration(ctx, integ.id, {
      status: IntegrationStatus.CONNECTED,
      capabilities: result.capabilities,
      connectionTypes: result.connectionTypes,
      externalPropertyName: result.property?.name ?? null,
      lastHealthCheckAt: this.now().toISOString(),
      lastError: null,
    });
  }

  async reconnect(ctx, integrationId) {
    return this.connect(ctx, integrationId);
  }

  async disconnect(ctx, integrationId) {
    const integ = await this._loadIntegration(ctx, integrationId);
    try { await this._adapterFor(integ).disconnect(integ); } catch (err) { this.log.warn('adapter disconnect cleanup failed', { integrationId, error: err }); }
    return this.repo.updateIntegration(ctx, integ.id, { status: IntegrationStatus.DISCONNECTED });
  }

  /** Diagnostic. Does not change CONNECTED/DISCONNECTED, only health fields. Returns a sanitized object. */
  async testConnection(ctx, integrationId) {
    const integ = await this._loadIntegration(ctx, integrationId);
    const base = { provider: integ.provider, environment: integ.environment, integrationId: integ.id, propertyId: integ.externalPropertyId, checkedAt: this.now().toISOString() };
    let adapter;
    try {
      adapter = this._adapterFor(integ);
      const r = await adapter.testConnection(integ);
      const patch = { lastHealthCheckAt: base.checkedAt, lastError: null, capabilities: r.capabilities, connectionTypes: r.connectionTypes, externalPropertyName: r.property?.name ?? null };
      if (integ.status === IntegrationStatus.ERROR) patch.status = IntegrationStatus.CONNECTED;
      const updated = await this.repo.updateIntegration(ctx, integ.id, patch);
      return {
        ...base,
        status: updated.status === IntegrationStatus.DISCONNECTED ? 'DISCONNECTED' : 'CONNECTED',
        authentication: 'SUCCESS',
        propertyName: r.property?.name ?? null,
        providerConnectionStatus: r.property?.connectionStatus ?? null,
        capabilities: r.capabilities,
        tokenStatus: adapter.getTokenStatus(),
        simulated: adapter.isMock,
      };
    } catch (err) {
      const e = await this._recordFailure(ctx, integ, err);
      return {
        ...base,
        status: 'ERROR',
        authentication: e.category === ErrorCategory.AUTHENTICATION ? 'FAILED' : 'UNKNOWN',
        error: e.toPublic(),
        tokenStatus: adapter ? adapter.getTokenStatus() : { state: 'NONE', expiresAt: null },
        simulated: adapter ? adapter.isMock : false,
      };
    }
  }

  async getHealth(ctx, integrationId) {
    const integ = await this._loadIntegration(ctx, integrationId);
    let tokenStatus = { state: 'NONE', expiresAt: null };
    let simulated = integ.environment === Environment.MOCK;
    try { const a = this._adapterFor(integ); tokenStatus = a.getTokenStatus(); simulated = a.isMock; } catch (_) { tokenStatus = { state: 'ERROR', expiresAt: null }; }
    return {
      integrationId: integ.id,
      provider: integ.provider,
      environment: integ.environment,
      simulated,
      status: integ.status,
      propertyId: integ.externalPropertyId,
      propertyName: integ.externalPropertyName,
      capabilities: integ.capabilities,
      connectionTypes: integ.connectionTypes ?? [],
      lastSuccessfulSyncAt: integ.lastSuccessfulSyncAt,
      lastHealthCheckAt: integ.lastHealthCheckAt,
      lastError: integ.lastError,
      tokenStatus,
    };
  }

  // ------------------------------------------------------------ reservations

  async syncReservations(ctx, integrationId) {
    const integ = await this._loadIntegration(ctx, integrationId);
    this._requireConnected(integ);
    this._requireCapability(integ, Capability.RESERVATIONS_READ);
    const adapter = this._adapterFor(integ);
    const counts = { created: 0, updated: 0, cancelled: 0, unchanged: 0, stale: 0, failed: 0, rejected: 0 };
    let fetched;
    try {
      fetched = await adapter.fetchReservationEvents(integ);
    } catch (err) {
      throw await this._recordFailure(ctx, integ, err);
    }
    const acks = [];
    for (const ev of fetched.events) {
      try {
        if (ev.reservation?.externalPropertyId !== integ.externalPropertyId) {
          // Never ingest data for a property this tenant does not own; leave it un-acked.
          counts.rejected++;
          this.log.warn('reservation for foreign property ignored', { integrationId: integ.id });
          continue;
        }
        const outcome = await this.applyReservationEvent(ctx, integ, ev);
        counts[outcome]++;
        acks.push({ ackHandle: ev.ackHandle, ok: true });
      } catch (err) {
        counts.failed++;
        acks.push({ ackHandle: ev.ackHandle, ok: false });
        this.log.warn('reservation event failed', { integrationId: integ.id, error: err });
      }
    }
    for (const rj of fetched.rejected ?? []) {
      counts.rejected++;
      acks.push({ ackHandle: rj.ackHandle, ok: false });
    }
    if (acks.length) {
      try {
        await adapter.acknowledgeReservationEvents(integ, acks);
      } catch (err) {
        // Data is stored; provider will re-deliver and idempotency absorbs it.
        throw await this._recordFailure(ctx, integ, err);
      }
    }
    await this.repo.updateIntegration(ctx, integ.id, { lastSuccessfulSyncAt: this.now().toISOString(), lastError: null });
    await this.repo.recordSyncRun(ctx, { integrationId: integ.id, kind: 'RESERVATIONS', counts });
    return counts;
  }

  /** @returns {Promise<'created'|'updated'|'cancelled'|'unchanged'|'stale'>} */
  async applyReservationEvent(ctx, integ, event) {
    const r = validateReservation(event.reservation);
    if (event.kind === ReservationEventKind.CANCELLED && r.status !== ReservationStatus.CANCELLED) {
      throw new OtaError(ErrorCategory.MALFORMED_RESPONSE, { detail: 'CANCELLED event without CANCELLED status' });
    }
    const guestKey = guestKeyFor({ externalReservationId: r.externalBookingId });
    const { record: guest } = await this.repo.upsertGuest(ctx, integ.id, guestKey, {
      firstName: r.guest?.firstName ?? null, lastName: r.guest?.lastName ?? null, email: r.guest?.email ?? null, phone: r.guest?.phone ?? null,
    });
    const fingerprint = reservationFingerprint(r);
    const row = {
      externalBookingId: r.externalBookingId,
      externalPropertyId: r.externalPropertyId,
      guestId: guest.id,
      status: r.status,
      checkIn: r.checkIn, checkOut: r.checkOut,
      rooms: r.rooms, total: r.total, comments: r.comments ?? null,
      otaName: r.otaName ?? null, otaReservationCode: r.otaReservationCode ?? null,
      providerCreatedAt: r.providerCreatedAt ?? null,
      providerUpdatedAt: r.providerUpdatedAt ?? null,
      fingerprint,
    };

    let existing = await this.repo.getReservationByExternalId(ctx, integ.id, r.externalBookingId);
    if (!existing) {
      try {
        await this.repo.insertReservation(ctx, integ.id, { ...row, revision: 1, cancelledAt: r.status === ReservationStatus.CANCELLED ? this.now().toISOString() : null });
        return r.status === ReservationStatus.CANCELLED ? 'cancelled' : 'created';
      } catch (err) {
        if (err.code !== 'UNIQUE_VIOLATION') throw err;
        existing = await this.repo.getReservationByExternalId(ctx, integ.id, r.externalBookingId); // lost a race – treat as update
      }
    }
    if (existing.fingerprint === fingerprint) return 'unchanged';
    if (existing.status === ReservationStatus.CANCELLED) return 'stale'; // cancellation is terminal
    if (r.providerUpdatedAt && existing.providerUpdatedAt && r.providerUpdatedAt < existing.providerUpdatedAt) return 'stale';

    const patch = { ...row, revision: (existing.revision ?? 1) + 1 };
    if (r.status === ReservationStatus.CANCELLED) {
      // Cancellation payloads may omit stay details; keep what we know.
      for (const k of ['checkIn', 'checkOut', 'total']) if (patch[k] == null) patch[k] = existing[k];
      if (!patch.rooms?.length) patch.rooms = existing.rooms;
      patch.cancelledAt = this.now().toISOString();
      await this.repo.updateReservation(ctx, existing.id, patch);
      return 'cancelled';
    }
    await this.repo.updateReservation(ctx, existing.id, patch);
    return 'updated';
  }

  async createTestReservation(ctx, integrationId, args) {
    const integ = await this._loadIntegration(ctx, integrationId);
    if (integ.environment === Environment.PRODUCTION) throw new OtaError(ErrorCategory.CONFIGURATION, { detail: 'test reservations are never created in PRODUCTION' });
    this._requireConnected(integ);
    return this._adapterFor(integ).createTestReservation(integ, args);
  }

  // ---------------------------------------------------------------- messaging

  async syncMessages(ctx, integrationId) {
    const integ = await this._loadIntegration(ctx, integrationId);
    this._requireConnected(integ);
    this._requireCapability(integ, Capability.MESSAGING_READ);
    const adapter = this._adapterFor(integ);
    let fetched;
    try {
      fetched = await adapter.fetchMessages(integ);
    } catch (err) {
      throw await this._recordFailure(ctx, integ, err);
    }
    const counts = await this.ingestMessages(ctx, integ, fetched.messages);
    await this.repo.updateIntegration(ctx, integ.id, { lastSuccessfulSyncAt: this.now().toISOString(), lastError: null });
    await this.repo.recordSyncRun(ctx, { integrationId: integ.id, kind: 'MESSAGES', counts });
    return counts;
  }

  /** Persist normalized messages idempotently. `integ` must already be tenant-resolved. */
  async ingestMessages(ctx, integ, messages) {
    const counts = { inserted: 0, duplicates: 0, redactedUpdates: 0, quarantined: 0, failed: 0 };
    for (const raw of messages) {
      try {
        const m = validateMessage(raw);
        if (m.externalPropertyId && m.externalPropertyId !== integ.externalPropertyId) { counts.quarantined++; continue; }

        const guestKey = guestKeyFor({ externalReservationId: m.externalReservationId, senderExternalId: m.senderType === SenderType.GUEST ? m.senderExternalId : null });
        let guestId = null;
        if (guestKey) {
          const guestData = m.senderType === SenderType.GUEST ? { displayName: m.senderName, externalParticipantId: m.senderExternalId } : {};
          guestId = (await this.repo.upsertGuest(ctx, integ.id, guestKey, guestData)).record.id;
        }
        const reservation = m.externalReservationId ? await this.repo.getReservationByExternalId(ctx, integ.id, m.externalReservationId) : null;
        const { record: conv } = await this.repo.upsertConversation(ctx, integ.id, m.externalConversationId, {
          conversationType: m.conversationType,
          externalReservationId: m.externalReservationId,
          reservationId: reservation?.id ?? null,
          guestId,
          channel: m.channel ?? integ.provider,
        });
        if (!conv.lastMessageAt || conv.lastMessageAt < m.sentAt) {
          await this.repo.upsertConversation(ctx, integ.id, m.externalConversationId, { lastMessageAt: m.sentAt });
        }
        const { record, created } = await this.repo.insertMessageIfAbsent(ctx, integ.id, m.externalMessageId, {
          conversationId: conv.id,
          direction: m.direction,
          senderType: m.senderType,
          senderExternalId: m.senderExternalId,
          senderName: m.senderName,
          content: m.content,
          messageType: m.messageType,
          sentAt: m.sentAt,
          attachmentIds: m.attachmentIds ?? [],
          isRedacted: !!m.isRedacted,
          deliveryStatus: m.direction === MessageDirection.INBOUND ? DeliveryStatus.RECEIVED : DeliveryStatus.SENT,
        });
        if (created) counts.inserted++;
        else {
          counts.duplicates++;
          if (m.isRedacted && !record.isRedacted) {
            await this.repo.updateMessage(ctx, record.id, { isRedacted: true, content: m.content, attachmentIds: [] });
            counts.redactedUpdates++;
          }
        }
      } catch (err) {
        counts.failed++;
        this.log.warn('message ingest failed', { integrationId: integ.id, error: err });
      }
    }
    return counts;
  }

  /**
   * SYSTEM JOB – drains a machine-account-level message queue (Booking.com
   * GET /messages/latest) and routes each message to the tenant that owns the
   * external property. Never call from a user request.
   */
  async processMessageQueue(adapter) {
    const batch = await adapter.pollMessageQueue();
    const totals = { routed: 0, unrouted: 0, inserted: 0, duplicates: 0, failed: 0 };
    const byProperty = new Map();
    for (const m of batch.messages) {
      const k = m.externalPropertyId ?? '';
      if (!byProperty.has(k)) byProperty.set(k, []);
      byProperty.get(k).push(m);
    }
    for (const [ext, msgs] of byProperty) {
      const integ = ext ? await this.repo.systemFindActiveIntegrationByExternalProperty(adapter.provider, adapter.environment, ext) : null;
      if (!integ) { totals.unrouted += msgs.length; this.log.warn('unrouted provider messages', { count: msgs.length }); continue; }
      const c = await this.ingestMessages({ organizationId: integ.organizationId, system: true }, integ, msgs);
      totals.routed += msgs.length; totals.inserted += c.inserted; totals.duplicates += c.duplicates; totals.failed += c.failed;
    }
    if (totals.failed === 0) await batch.confirm(); // only confirm when everything was stored
    return { ...totals, confirmed: totals.failed === 0 };
  }

  async sendReply(ctx, { conversationId, content, idempotencyKey = null }) {
    validateOutboundContent(content);
    const conv = await this.repo.getConversation(ctx, conversationId);
    if (!conv) throw new OtaError(ErrorCategory.NOT_FOUND, { detail: 'conversation not found in tenant' });
    const integ = await this._loadIntegration(ctx, conv.integrationId);
    this._requireConnected(integ);
    this._requireCapability(integ, Capability.MESSAGING_SEND);

    if (idempotencyKey) {
      const prior = (await this.repo.listMessages(ctx, { conversationId })).find((m) => m.direction === MessageDirection.OUTBOUND && m.idempotencyKey === idempotencyKey);
      if (prior) return prior;
    }
    const adapter = this._adapterFor(integ);
    const outbound = await this.repo.createOutboundMessage(ctx, integ.id, {
      conversationId: conv.id, direction: MessageDirection.OUTBOUND, senderType: SenderType.PROPERTY,
      senderExternalId: null, senderName: null, content, messageType: 'free_text',
      sentAt: this.now().toISOString(), attachmentIds: [], isRedacted: false,
      deliveryStatus: DeliveryStatus.PENDING, idempotencyKey, createdByUserId: ctx.userId ?? null,
    });
    try {
      const res = await adapter.sendMessage(integ, { externalConversationId: conv.externalConversationId, content });
      return await this.repo.updateMessage(ctx, outbound.id, { deliveryStatus: DeliveryStatus.SENT, externalMessageId: res.externalMessageId, providerAcceptedAt: this.now().toISOString() });
    } catch (err) {
      const e = await this._recordFailure(ctx, integ, err);
      const ambiguous = e.category === ErrorCategory.TIMEOUT || e.category === ErrorCategory.NETWORK;
      await this.repo.updateMessage(ctx, outbound.id, {
        deliveryStatus: ambiguous ? DeliveryStatus.UNKNOWN : DeliveryStatus.FAILED,
        failure: e.toPublic(),
      });
      e.outboundMessageId = outbound.id;
      throw e;
    }
  }

  // ------------------------------------------------------------- full sync

  async fullSync(ctx, integrationId) {
    const integ = await this._loadIntegration(ctx, integrationId);
    this._requireConnected(integ);
    const out = { integrationId, reservations: null, messages: null };
    const run = async (cap, fn) => {
      if (!integ.capabilities.includes(cap)) return { skipped: true, reason: `capability ${cap} not enabled` };
      try { return { ok: true, counts: await fn() }; } catch (err) { return { ok: false, error: (isOtaError(err) ? err : new OtaError(ErrorCategory.MALFORMED_RESPONSE)).toPublic() }; }
    };
    out.reservations = await run(Capability.RESERVATIONS_READ, () => this.syncReservations(ctx, integrationId));
    out.messages = await run(Capability.MESSAGING_READ, () => this.syncMessages(ctx, integrationId));
    out.ok = [out.reservations, out.messages].every((p) => p.ok || p.skipped);
    return out;
  }
}
