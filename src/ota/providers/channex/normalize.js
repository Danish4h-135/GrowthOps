/**
 * Channex payloads -> GrowthOps normalized objects.
 */
import { OtaError, ErrorCategory } from '../../errors.js';
import { ReservationStatus, MessageDirection, SenderType, otaLabel } from '../../domain.js';

const malformed = (detail) => new OtaError(ErrorCategory.MALFORMED_RESPONSE, { detail });
const STATUS = { new: ReservationStatus.CONFIRMED, modified: ReservationStatus.MODIFIED, cancelled: ReservationStatus.CANCELLED };
const KIND = { new: 'NEW', modified: 'MODIFIED', cancelled: 'CANCELLED' };

function decimal(v) {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) throw malformed('non-numeric amount');
  return s;
}

/** booking_revision (feed item) -> { kind, reservation, revisionId } */
export function normalizeBookingRevision(item) {
  const a = item?.attributes ?? item;
  if (!a || typeof a !== 'object') throw malformed('revision without attributes');
  const revisionId = a.id ?? item?.id;
  if (!revisionId) throw malformed('revision without id');
  const status = String(a.status ?? '').toLowerCase();
  if (!STATUS[status]) throw malformed(`unknown booking status ${a.status}`);
  const bookingId = a.booking_id ?? a.id;
  if (!a.property_id) throw malformed('revision without property_id');
  const c = a.customer ?? {};
  const rooms = (a.rooms ?? []).map((r) => ({
    roomTypeCode: r.room_type_id ?? null,
    roomName: r.meta?.room_type_title ?? r.title ?? null,
    ratePlanCode: r.rate_plan_id ?? null,
    adults: Number(r.occupancy?.adults ?? 0) || 0,
    children: (Number(r.occupancy?.children ?? 0) || 0) + (Number(r.occupancy?.infants ?? 0) || 0),
  }));
  const amount = decimal(a.amount);
  return {
    kind: KIND[status],
    revisionId: String(revisionId),
    reservation: {
      externalBookingId: String(bookingId),
      externalPropertyId: String(a.property_id).toLowerCase(),
      status: STATUS[status],
      checkIn: a.arrival_date ?? null,
      checkOut: a.departure_date ?? null,
      guest: { firstName: c.name ?? null, lastName: c.surname ?? null, email: c.mail ?? null, phone: c.phone ?? null },
      rooms,
      total: amount != null && a.currency ? { amount, currency: String(a.currency).toUpperCase() } : null,
      comments: a.notes ?? null,
      providerCreatedAt: null,
      providerUpdatedAt: a.inserted_at ?? null,
      otaName: otaLabel(a.ota_name) ?? null,
      otaReservationCode: a.ota_reservation_code ?? a.unique_id ?? null,
    },
  };
}

/** Channex timestamps are UTC without a zone suffix. */
const utc = (t) => (typeof t === 'string' && t && !/(Z|[+-]\d\d:?\d\d)$/i.test(t) ? `${t}Z` : t);

const SENDER = { guest: SenderType.GUEST, property: SenderType.PROPERTY, system: SenderType.SYSTEM };

/** message_thread + its messages -> NormalizedMessage[] */
export function normalizeThreadMessages(thread, messages, externalPropertyId) {
  const tid = thread?.id;
  if (!tid) throw malformed('thread without id');
  const bookingId = thread.relationships?.booking?.data?.id ?? null;
  const channel = otaLabel(thread.attributes?.provider) ?? null;
  const guestName = thread.attributes?.title ?? null;
  return messages.map((m) => {
    const a = m?.attributes ?? {};
    if (!m?.id) throw malformed('message without id');
    const senderType = SENDER[String(a.sender ?? '').toLowerCase()] ?? SenderType.SYSTEM;
    return {
      externalMessageId: String(m.id),
      externalConversationId: String(tid),
      externalPropertyId,
      externalReservationId: bookingId ? String(bookingId) : null,
      conversationType: bookingId ? 'RESERVATION' : 'PRE_RESERVATION',
      direction: senderType === SenderType.PROPERTY ? MessageDirection.OUTBOUND : MessageDirection.INBOUND,
      senderType,
      senderExternalId: senderType === SenderType.GUEST ? `channex-thread-guest:${tid}` : null,
      senderName: senderType === SenderType.GUEST ? guestName : null,
      content: typeof a.message === 'string' ? a.message : (a.attachments?.length ? '[attachment]' : ''),
      messageType: a.attachments?.length ? 'attachment' : 'free_text',
      sentAt: utc(a.inserted_at),
      attachmentIds: [],
      isRedacted: false,
      channel,
    };
  });
}
