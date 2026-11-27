/**
 * Booking.com payload -> GrowthOps normalized objects.
 * Booking.com-specific structures must not escape this file / the adapter.
 */
import { OtaError, ErrorCategory } from '../../errors.js';
import { ReservationStatus, MessageDirection, SenderType } from '../../domain.js';
import { child, path, pathAll, text } from './xml.js';

const malformed = (detail) => new OtaError(ErrorCategory.MALFORMED_RESPONSE, { detail });

/** OTA amounts may be integers with implied decimals (DecimalPlaces). Returns a decimal string. */
export function otaAmount(amountAttr, decimalPlacesAttr) {
  if (amountAttr == null || amountAttr === '') return null;
  const a = String(amountAttr).trim();
  if (!/^-?\d+(\.\d+)?$/.test(a)) throw malformed('non-numeric amount');
  if (a.includes('.')) return a;
  const dp = Number(decimalPlacesAttr ?? 0);
  if (!Number.isInteger(dp) || dp <= 0) return a;
  const neg = a.startsWith('-');
  const digits = (neg ? a.slice(1) : a).padStart(dp + 1, '0');
  return `${neg ? '-' : ''}${digits.slice(0, -dp)}.${digits.slice(-dp)}`;
}

function addDays(isoDate, n) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

const dateOnly = (v) => (v && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);

/** Cancellation marker. Booking.com's public pages do not show it for OTA_HotelResModifyNotif;
 *  we accept the OTA-standard ResStatus values on the item or the root. Verified only by the
 *  real test suite – see LIMITATIONS in the README. */
export function isCancelledMarker(el, rootAttrs = {}) {
  const v = el.attrs.ResStatus ?? el.attrs.Status ?? rootAttrs.ResStatus ?? '';
  return /^cancel(led)?$/i.test(String(v).trim());
}

/**
 * @param {object} el            HotelReservation (new) or HotelResModify (modified/cancelled)
 * @param {object} o
 * @param {'NEW'|'MODIFY'} o.source
 * @param {string|null} o.rootTimestamp  TimeStamp of the RQ element
 * @param {object} o.rootAttrs
 * @param {string} o.requestedPropertyId  hotel_ids filter used for the request
 */
export function normalizeOtaReservation(el, { source, rootTimestamp = null, rootAttrs = {}, requestedPropertyId }) {
  const ids = pathAll(el, 'ResGlobalInfo', 'HotelReservationIDs', 'HotelReservationID');
  const primary = ids.find((i) => (i.attrs.ResID_Type ?? '14') !== '18');
  const changeToken = ids.find((i) => i.attrs.ResID_Type === '18') ?? null;
  const externalBookingId = primary?.attrs.ResID_Value?.trim();
  if (!externalBookingId) throw malformed('reservation without ResID_Value');

  const roomStays = pathAll(el, 'RoomStays', 'RoomStay');
  const hotelCodes = new Set(roomStays.map((rs) => path(rs, 'BasicPropertyInfo')?.attrs.HotelCode).filter(Boolean));
  if (el.attrs.HotelCode) hotelCodes.add(el.attrs.HotelCode);
  if (hotelCodes.size > 1) throw malformed('reservation spans multiple HotelCodes');
  const externalPropertyId = hotelCodes.size === 1 ? [...hotelCodes][0] : requestedPropertyId;

  const cancelled = isCancelledMarker(el, rootAttrs);
  const status = cancelled ? ReservationStatus.CANCELLED : source === 'NEW' ? ReservationStatus.CONFIRMED : ReservationStatus.MODIFIED;

  let checkIn = null; let checkOut = null;
  const rooms = roomStays.map((rs) => {
    const span = child(rs, 'TimeSpan');
    let start = dateOnly(span?.attrs.Start);
    let end = dateOnly(span?.attrs.End);
    if (!start || !end) {
      const nights = pathAll(rs, 'RoomRates', 'RoomRate').map((r) => dateOnly(r.attrs.EffectiveDate)).filter(Boolean).sort();
      if (nights.length) { start = nights[0]; end = addDays(nights[nights.length - 1], 1); }
    }
    if (start && (!checkIn || start < checkIn)) checkIn = start;
    if (end && (!checkOut || end > checkOut)) checkOut = end;
    let adults = 0; let kids = 0;
    for (const gc of pathAll(rs, 'GuestCounts', 'GuestCount')) {
      const n = Number(gc.attrs.Count ?? 0) || 0;
      if (gc.attrs.AgeQualifyingCode === '8') kids += n; else adults += n; // OTA AQC: 10 adult, 8 child
    }
    const rt = path(rs, 'RoomTypes', 'RoomType');
    return {
      roomTypeCode: rt?.attrs.RoomTypeCode ?? null,
      roomName: path(rt, 'RoomDescription')?.attrs.Name ?? null,
      ratePlanCode: path(rs, 'RoomRates', 'RoomRate')?.attrs.RatePlanCode ?? null,
      adults, children: kids,
    };
  });

  const customer = path(el, 'ResGlobalInfo', 'Profiles', 'ProfileInfo', 'Profile', 'Customer')
    ?? path(el, 'ResGuests', 'ResGuest', 'Profiles', 'ProfileInfo', 'Profile', 'Customer');
  const guest = {
    firstName: text(path(customer, 'PersonName', 'GivenName')),
    lastName: text(path(customer, 'PersonName', 'Surname')),
    email: text(child(customer, 'Email')),
    phone: child(customer, 'Telephone')?.attrs.PhoneNumber ?? null,
  };

  const totalEl = path(el, 'ResGlobalInfo', 'Total');
  let total = null;
  if (totalEl) {
    const amt = otaAmount(totalEl.attrs.AmountAfterTax ?? totalEl.attrs.AmountBeforeTax, totalEl.attrs.DecimalPlaces);
    if (amt != null) total = { amount: amt, currency: (totalEl.attrs.CurrencyCode ?? '').toUpperCase() };
  }
  const comments = pathAll(el, 'ResGlobalInfo', 'Comments', 'Comment').map((c) => text(child(c, 'Text')) ?? text(c)).filter(Boolean).join('\n') || null;

  return {
    reservation: {
      externalBookingId,
      externalPropertyId: String(externalPropertyId ?? ''),
      status,
      checkIn: status === ReservationStatus.CANCELLED && !checkIn ? null : checkIn,
      checkOut: status === ReservationStatus.CANCELLED && !checkOut ? null : checkOut,
      guest, rooms, total, comments,
      providerCreatedAt: primary.attrs.ResID_Date ?? el.attrs.CreateDateTime ?? null,
      providerUpdatedAt: el.attrs.LastModifyDateTime ?? rootTimestamp ?? null,
    },
    ack: {
      resIdValue: externalBookingId,
      resIdDate: primary.attrs.ResID_Date ?? null,
      changeToken: changeToken?.attrs.ResID_Value ?? null,
    },
  };
}

// ------------------------------------------------------------------ messaging

const CONVERSATION_TYPES = { reservation: 'RESERVATION', request_to_book: 'PRE_RESERVATION' };

function senderTypeOf(raw) {
  const t = String(raw ?? '').toLowerCase();
  if (t === 'guest') return SenderType.GUEST;
  if (t === 'property') return SenderType.PROPERTY;
  return SenderType.SYSTEM;
}

function baseMessage(m, conv, sender, externalPropertyId) {
  if (!m || typeof m !== 'object') throw malformed('message is not an object');
  if (!m.message_id) throw malformed('message without message_id');
  if (!conv?.conversation_id) throw malformed('message without conversation_id');
  const senderType = senderTypeOf(sender?.type);
  return {
    externalMessageId: String(m.message_id),
    externalConversationId: String(conv.conversation_id),
    externalPropertyId: externalPropertyId != null && externalPropertyId !== '' ? String(externalPropertyId) : null,
    externalReservationId: conv.conversation_reference != null ? String(conv.conversation_reference) : null,
    conversationType: CONVERSATION_TYPES[conv.conversation_type] ?? 'RESERVATION',
    // Only messages authored by the property side are OUTBOUND; guest + system events land in the inbox.
    direction: senderType === SenderType.PROPERTY ? MessageDirection.OUTBOUND : MessageDirection.INBOUND,
    senderType,
    senderExternalId: sender?.id != null ? String(sender.id) : null,
    senderName: sender?.name ?? null,
    content: typeof m.content === 'string' ? m.content : '',
    messageType: m.message_type ?? null,
    sentAt: m.timestamp,
    attachmentIds: m.attachment_ids ?? m.attachment_files_uuid ?? [],
    isRedacted: m.is_redacted === true || m.attributes?.is_redacted === true,
  };
}

/** Item from GET /messaging/messages/latest (machine-account queue). */
export function normalizeQueueMessage(m) {
  const conv = m?.conversation;
  const sender = { id: m?.sender?.participant_id, type: m?.sender?.metadata?.participant_type, name: m?.sender?.metadata?.name ?? null };
  return baseMessage(m, conv, sender, conv?.property_id);
}

/** Conversation from GET /messaging/properties/{id}/conversations[/...]. */
export function normalizeConversation(conv, externalPropertyId) {
  if (!conv?.conversation_id) throw malformed('conversation without conversation_id');
  const participants = new Map((conv.participants ?? []).map((p) => [String(p.participant_id), { id: p.participant_id, type: p.metadata?.type, name: p.metadata?.name ?? null }]));
  return (conv.messages ?? []).map((m) => baseMessage(m, conv, participants.get(String(m.sender_id)) ?? { id: m.sender_id, type: null }, externalPropertyId));
}
