/**
 * GrowthOps app endpoints (read models for the dashboard + dev simulator).
 * Same contract as src/http/integrationHandlers.js: ({auth, params, body}) -> {status, body}.
 * Every read goes through the tenant-scoped store with ctx built from `auth`.
 */
import { OtaError, ErrorCategory, isOtaError } from '../../src/ota/errors.js';
import { Environment, Provider, ReservationEventKind, ReservationStatus, otaLabel } from '../../src/ota/domain.js';
import { mockReservation, mockMessage } from '../../src/ota/providers/mock/MockBookingComAdapter.js';
import { silentLogger } from '../../src/ota/logger.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (v, n) => { if (typeof v !== 'string' || !UUID.test(v)) throw new OtaError(ErrorCategory.INVALID_PAYLOAD, { detail: `${n} must be a uuid` }); return v; };

export function createAppHandlers({ store, manager, policy, adapterFactory, mockAdapter, mockEnabled, logger = silentLogger }) {
  const ctxOf = (a) => ({ organizationId: a.organizationId, userId: a.userId });
  const wrap = (fn, { admin = false } = {}) => async (req) => {
    if (!req.auth) return { status: 401, body: { category: 'UNAUTHENTICATED', message: 'Sign in required.' } };
    if (admin && !['owner', 'admin'].includes(req.auth.role)) return { status: 403, body: { category: 'FORBIDDEN', message: 'Admins only.' } };
    try {
      return { status: 200, body: await fn(ctxOf(req.auth), req.params ?? {}, req.body ?? {}, req.auth) };
    } catch (err) {
      if (isOtaError(err)) {
        const status = { NOT_FOUND: 404, INVALID_PAYLOAD: 400, CONFIGURATION: 503, AUTHENTICATION: 502, MISSING_PERMISSION: 502, TIMEOUT: 504, NETWORK: 502, PROVIDER_SERVER_ERROR: 502, RATE_LIMITED: 429 }[err.category] ?? 409;
        return { status, body: err.toPublic() };
      }
      logger.error('app handler crashed', { error: err });
      return { status: 500, body: { category: 'INTERNAL', message: 'Something went wrong.' } };
    }
  };

  return {
    me: wrap(async (ctx, _p, _b, auth) => {
      const user = store.getUser(auth.userId);
      return {
        user: { id: user.id, email: user.email },
        organization: { id: ctx.organizationId, name: store.organizations.get(ctx.organizationId)?.name ?? null },
        role: auth.role,
        organizations: user.memberships.map((m) => ({ id: m.organizationId, name: store.organizations.get(m.organizationId)?.name ?? null, role: m.role })),
        environments: policy.allowedEnvironments,
        providers: policy.providerEnvironments ?? { BOOKING_COM: policy.allowedEnvironments },
        manualActions: policy.manualActions ?? [],
        mockEnabled,
      };
    }),

    properties: wrap((ctx) => store.listProperties(ctx)),

    integrations: wrap(async (ctx) => {
      const list = await store.listIntegrations(ctx);
      return Promise.all(list.map(async (i) => ({ ...(await manager.getHealth(ctx, i.id)), propertyIdInternal: i.propertyId })));
    }),

    conversations: wrap(async (ctx) => {
      const convs = await store.listConversations(ctx);
      const out = [];
      for (const c of convs) {
        const msgs = await store.listMessages(ctx, { conversationId: c.id });
        const last = msgs[msgs.length - 1];
        const guest = c.guestId ? store.guests.get(c.guestId) : null;
        const res = c.reservationId ? store.reservations.get(c.reservationId) : null;
        out.push({
          id: c.id, channel: otaLabel(c.channel) ?? c.channel, conversationType: c.conversationType, lastMessageAt: c.lastMessageAt,
          guestName: guest?.organizationId === ctx.organizationId ? (guest.displayName || fullName(guest.firstName, guest.lastName)) : null,
          reservation: res?.organizationId === ctx.organizationId ? { id: res.id, externalBookingId: res.externalBookingId, checkIn: res.checkIn, checkOut: res.checkOut, status: res.status } : null,
          lastMessage: last ? { content: last.content.slice(0, 140), direction: last.direction, sentAt: last.sentAt } : null,
          messageCount: msgs.length,
        });
      }
      return out.sort((a, b) => String(b.lastMessageAt).localeCompare(String(a.lastMessageAt)));
    }),

    messages: wrap(async (ctx, p) => {
      const conv = await store.getConversation(ctx, uuid(p.id, 'id'));
      if (!conv) throw new OtaError(ErrorCategory.NOT_FOUND);
      return (await store.listMessages(ctx, { conversationId: conv.id })).map((m) => ({
        id: m.id, direction: m.direction, senderType: m.senderType, senderName: m.senderName, content: m.content,
        sentAt: m.sentAt, deliveryStatus: m.deliveryStatus, isRedacted: m.isRedacted, failure: m.failure ?? null,
      }));
    }),

    reservations: wrap(async (ctx) => {
      const rows = await store.listReservations(ctx);
      return rows.map((r) => {
        const g = r.guestId ? store.guests.get(r.guestId) : null;
        return {
          id: r.id, integrationId: r.integrationId, externalBookingId: r.externalBookingId, status: r.status, checkIn: r.checkIn, checkOut: r.checkOut,
          guestName: g?.organizationId === ctx.organizationId ? fullName(g.firstName, g.lastName) : null,
          rooms: r.rooms, total: r.total, revision: r.revision, updatedAt: r.updatedAt,
          channel: r.otaName ?? (store.integrations.get(r.integrationId)?.provider === Provider.BOOKING_COM ? 'Booking.com' : null),
          otaReservationCode: r.otaReservationCode ?? r.externalBookingId,
        };
      }).sort((a, b) => String(a.checkIn).localeCompare(String(b.checkIn)));
    }),

    /** Channex properties visible to the server's Channex API key (admin picker). Read-only. */
    channexProperties: wrap(async () => {
      const envs = policy.providerEnvironments?.[Provider.CHANNEX] ?? [];
      if (!envs.length) throw new OtaError(ErrorCategory.CONFIGURATION, { detail: 'MANUAL ACTION REQUIRED: set CHANNEX_API_KEY' });
      const adapter = adapterFactory({ provider: Provider.CHANNEX, environment: envs[0] });
      return adapter.listProperties();
    }, { admin: true }),

    /**
     * DEV ONLY – push simulated events into the MOCK provider for one of the
     * caller's own MOCK integrations. Disabled unless OTA_ENABLE_MOCK=true and
     * NODE_ENV != production. Never touches TEST/PRODUCTION integrations.
     */
    simulate: wrap(async (ctx, p, b) => {
      if (!mockEnabled) throw new OtaError(ErrorCategory.NOT_AVAILABLE, { detail: 'mock disabled' });
      const integ = await store.getIntegration(ctx, uuid(p.id, 'id'));
      if (!integ) throw new OtaError(ErrorCategory.NOT_FOUND);
      if (integ.environment !== Environment.MOCK) throw new OtaError(ErrorCategory.INVALID_PAYLOAD, { detail: 'simulator only works on MOCK integrations' });
      const ext = integ.externalPropertyId;
      const seq = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4)}`;
      const existing = await store.listReservations(ctx, { integrationId: integ.id });
      const pick = () => {
        const r = existing.find((x) => x.status !== ReservationStatus.CANCELLED);
        if (!r) throw new OtaError(ErrorCategory.INVALID_PAYLOAD, { detail: 'no active reservation to change – simulate a reservation first' });
        return r;
      };
      switch (b.type) {
        case 'reservation': {
          const id = `mock-res-${seq}`;
          mockAdapter.addReservationEvent(ReservationEventKind.NEW, mockReservation({ id, propertyId: ext, updatedAt: new Date().toISOString() }));
          mockAdapter.addConversationMessage(mockMessage({ id: `mock-msg-${seq}`, conversationId: `mock-conv-${seq}`, propertyId: ext, reservationId: id, sentAt: new Date().toISOString() }));
          return { simulated: 'reservation + guest message', externalBookingId: id };
        }
        case 'modification': {
          const r = pick();
          mockAdapter.addReservationEvent(ReservationEventKind.MODIFIED, mockReservation({ id: r.externalBookingId, propertyId: ext, status: ReservationStatus.MODIFIED, checkIn: r.checkIn, checkOut: addDay(r.checkOut), amount: '360.00', updatedAt: new Date().toISOString() }));
          return { simulated: 'modification', externalBookingId: r.externalBookingId };
        }
        case 'cancellation': {
          const r = pick();
          mockAdapter.addReservationEvent(ReservationEventKind.CANCELLED, mockReservation({ id: r.externalBookingId, propertyId: ext, status: ReservationStatus.CANCELLED, updatedAt: new Date().toISOString() }));
          return { simulated: 'cancellation', externalBookingId: r.externalBookingId };
        }
        case 'failure': {
          const kind = ['TIMEOUT', 'HTTP_500', 'AUTH'].includes(b.kind) ? b.kind : 'HTTP_500';
          mockAdapter.failNext('fetchReservationEvents', kind);
          return { simulated: `next reservation sync fails with ${kind}` };
        }
        default: throw new OtaError(ErrorCategory.INVALID_PAYLOAD, { detail: 'type must be reservation|modification|cancellation|failure' });
      }
    }, { admin: true }),
  };
}

/** "Ada" + "Lovelace" -> "Ada Lovelace"; avoids "Ada Lovelace Ada Lovelace" when an OTA repeats the full name in both fields. */
function fullName(first, last) {
  const f = (first ?? '').trim(); const l = (last ?? '').trim();
  if (!f || !l) return f || l || null;
  if (f.toLowerCase() === l.toLowerCase() || f.toLowerCase().endsWith(` ${l.toLowerCase()}`)) return f;
  return `${f} ${l}`;
}

function addDay(d) {
  const x = new Date(`${d}T00:00:00Z`); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10);
}
