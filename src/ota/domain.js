/**
 * Normalized GrowthOps OTA domain model.
 *
 * Nothing in this file knows about Booking.com. Provider adapters convert their
 * payloads into these shapes; the rest of GrowthOps only consumes these.
 *
 * ID discipline (never mix these up):
 *   organizationId   – GrowthOps tenant (uuid)            internal
 *   propertyId       – GrowthOps property (uuid)          internal
 *   integrationId    – GrowthOps OTA integration (uuid)   internal
 *   externalPropertyId / externalBookingId / externalMessageId /
 *   externalConversationId – provider IDs, always strings, always stored in
 *   dedicated `external_*` columns and only unique *within one integration*.
 */
import { OtaError, ErrorCategory } from './errors.js';

export const Provider = Object.freeze({
  BOOKING_COM: 'BOOKING_COM', // Booking.com Connectivity API (direct)
  CHANNEX: 'CHANNEX',         // Channex.io channel manager – Booking.com, Expedia, Airbnb, Agoda, … via one API
  // future: MAKEMYTRIP (MakeMyTrip + Goibibo), AGODA, EXPEDIA direct
});

/** Human label for the OTA a reservation/conversation came from. */
export const OTA_LABELS = Object.freeze({
  BookingCom: 'Booking.com', 'Booking.com': 'Booking.com', BOOKING_COM: 'Booking.com',
  Airbnb: 'Airbnb', AirBNB: 'Airbnb', Expedia: 'Expedia', Agoda: 'Agoda', MakeMyTrip: 'MakeMyTrip', Goibibo: 'Goibibo',
});
export const otaLabel = (code) => (code == null ? null : OTA_LABELS[code] ?? String(code));

export const Environment = Object.freeze({
  TEST: 'TEST',
  PRODUCTION: 'PRODUCTION',
  MOCK: 'MOCK', // simulated – never talks to a provider
});

export const IntegrationStatus = Object.freeze({
  PENDING: 'PENDING',
  CONNECTED: 'CONNECTED',
  DISCONNECTED: 'DISCONNECTED',
  ERROR: 'ERROR',
});

export const Capability = Object.freeze({
  RESERVATIONS_READ: 'RESERVATIONS_READ',
  MESSAGING_READ: 'MESSAGING_READ',
  MESSAGING_SEND: 'MESSAGING_SEND',
});

export const ReservationStatus = Object.freeze({
  CONFIRMED: 'CONFIRMED',
  MODIFIED: 'MODIFIED',
  CANCELLED: 'CANCELLED',
});

export const ReservationEventKind = Object.freeze({
  NEW: 'NEW',
  MODIFIED: 'MODIFIED',
  CANCELLED: 'CANCELLED',
});

export const MessageDirection = Object.freeze({ INBOUND: 'INBOUND', OUTBOUND: 'OUTBOUND' });
export const SenderType = Object.freeze({ GUEST: 'GUEST', PROPERTY: 'PROPERTY', SYSTEM: 'SYSTEM' });
export const DeliveryStatus = Object.freeze({
  RECEIVED: 'RECEIVED', // inbound, stored
  PENDING: 'PENDING',   // outbound, not yet accepted by provider
  SENT: 'SENT',         // outbound, provider returned a message id
  FAILED: 'FAILED',     // outbound, provider rejected / errored
  UNKNOWN: 'UNKNOWN',   // outbound, timed out – provider may or may not have delivered it; never auto-retried
});

const isNonEmptyString = (v) => typeof v === 'string' && v.trim().length > 0;
const isIsoDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));

function fail(detail) {
  throw new OtaError(ErrorCategory.MALFORMED_RESPONSE, { detail });
}

/**
 * @typedef {object} NormalizedReservation
 * @property {string} externalBookingId
 * @property {string} externalPropertyId
 * @property {'CONFIRMED'|'MODIFIED'|'CANCELLED'} status
 * @property {string|null} checkIn   YYYY-MM-DD
 * @property {string|null} checkOut  YYYY-MM-DD
 * @property {{firstName:string|null,lastName:string|null,email:string|null,phone:string|null}} guest
 * @property {{roomTypeCode:string|null,roomName:string|null,ratePlanCode:string|null,adults:number,children:number}[]} rooms
 * @property {{amount:string,currency:string}|null} total   decimal string, never float
 * @property {string|null} providerCreatedAt
 * @property {string|null} providerUpdatedAt
 * @property {string|null} comments
 */
export function validateReservation(r) {
  if (!r || typeof r !== 'object') fail('reservation is not an object');
  if (!isNonEmptyString(r.externalBookingId)) fail('reservation.externalBookingId missing');
  if (!isNonEmptyString(r.externalPropertyId)) fail('reservation.externalPropertyId missing');
  if (!Object.values(ReservationStatus).includes(r.status)) fail('reservation.status invalid');
  if (r.status !== ReservationStatus.CANCELLED) {
    if (!isIsoDate(r.checkIn) || !isIsoDate(r.checkOut)) fail('reservation dates invalid');
    if (r.checkOut <= r.checkIn) fail('reservation checkOut must be after checkIn');
  }
  if (r.total != null) {
    if (!/^-?\d+(\.\d+)?$/.test(String(r.total.amount))) fail('reservation.total.amount invalid');
    if (!/^[A-Z]{3}$/.test(String(r.total.currency))) fail('reservation.total.currency invalid');
  }
  if (!Array.isArray(r.rooms)) fail('reservation.rooms missing');
  return r;
}

/**
 * @typedef {object} NormalizedMessage
 * @property {string} externalMessageId
 * @property {string} externalConversationId
 * @property {string|null} externalPropertyId
 * @property {string|null} externalReservationId   (Booking.com conversation_reference)
 * @property {'RESERVATION'|'PRE_RESERVATION'} conversationType
 * @property {'INBOUND'|'OUTBOUND'} direction
 * @property {'GUEST'|'PROPERTY'|'SYSTEM'} senderType
 * @property {string|null} senderExternalId
 * @property {string|null} senderName
 * @property {string} content
 * @property {string|null} messageType
 * @property {string} sentAt ISO timestamp
 * @property {string[]} attachmentIds
 * @property {boolean} isRedacted
 */
export function validateMessage(m) {
  if (!m || typeof m !== 'object') fail('message is not an object');
  if (!isNonEmptyString(m.externalMessageId)) fail('message.externalMessageId missing');
  if (!isNonEmptyString(m.externalConversationId)) fail('message.externalConversationId missing');
  if (!Object.values(MessageDirection).includes(m.direction)) fail('message.direction invalid');
  if (!Object.values(SenderType).includes(m.senderType)) fail('message.senderType invalid');
  if (typeof m.content !== 'string') fail('message.content missing');
  if (!isNonEmptyString(m.sentAt) || Number.isNaN(Date.parse(m.sentAt))) fail('message.sentAt invalid');
  return m;
}

/** Validates user-supplied outbound message content (our input, so INVALID_PAYLOAD). */
export function validateOutboundContent(content) {
  if (typeof content !== 'string' || content.trim().length === 0) {
    throw new OtaError(ErrorCategory.INVALID_PAYLOAD, { detail: 'content must be a non-empty string' });
  }
  if (content.length > 10000) {
    throw new OtaError(ErrorCategory.INVALID_PAYLOAD, { detail: 'content too long' });
  }
  return content;
}

/**
 * Guest identity key. Booking.com has no stable cross-reservation guest id
 * (emails are aliases), so one guest record is kept per external reservation;
 * pre-reservation conversations fall back to the participant id.
 */
export function guestKeyFor({ externalReservationId, senderExternalId }) {
  if (isNonEmptyString(externalReservationId)) return `reservation:${externalReservationId}`;
  if (isNonEmptyString(senderExternalId)) return `participant:${senderExternalId}`;
  return null;
}
