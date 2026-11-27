/**
 * SYNTHETIC Booking.com payloads for offline tests.
 *
 * Built from the element/field structure documented at developers.booking.com
 * (OTA_HotelResNotif, OTA_HotelResModifyNotif, Messaging API, Connections API).
 * They are NOT captured Booking.com responses and all ids/values are invented.
 * The real-API test suite (tests/bookingcom-real.integration.test.js) is the
 * only place real responses are exercised.
 */

export const PROPERTY = '1000001';

export function resNotif({ reservations = [], timestamp = '2026-11-27T11:00:00' } = {}) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<OTA_HotelResNotifRQ xmlns="http://www.opentravel.org/OTA/2003/05" TimeStamp="${timestamp}" Target="Production" Version="2.001">
  <HotelReservations>${reservations.map(reservationXml).join('')}</HotelReservations>
</OTA_HotelResNotifRQ>
<!-- RUID: [synthetic-ruid-new] -->`;
}

export function resModifyNotif({ reservations = [], timestamp = '2026-11-27T11:30:00' } = {}) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<OTA_HotelResModifyNotifRQ TimeStamp="${timestamp}" Target="Production" Version="2.001">
  <HotelResModifies>${reservations.map((r) => reservationXml({ ...r, tag: 'HotelResModify' })).join('')}</HotelResModifies>
</OTA_HotelResModifyNotifRQ>`;
}

export function reservationXml({ id, hotel = PROPERTY, nights = ['2027-01-10', '2027-01-11'], given = 'Ada', surname = 'Lovelace', email = 'alias-123@guest.booking.example', total = '24000', decimals = '2', currency = 'EUR', adults = 2, children = 0, resStatus = null, tag = 'HotelReservation', changeToken = null, omitRoomStays = false }) {
  const status = resStatus ? ` ResStatus="${resStatus}"` : '';
  const rates = nights.map((n) => `<RoomRate EffectiveDate="${n}" RatePlanCode="RP1"><Rates><Rate><Total AmountBeforeTax="12000" CurrencyCode="${currency}" DecimalPlaces="2"/></Rate></Rates></RoomRate>`).join('');
  const roomStays = omitRoomStays ? '' : `<RoomStays><RoomStay IndexNumber="1">
      <RoomTypes><RoomType RoomTypeCode="RT100"><RoomDescription Name="Deluxe Double Room"/></RoomType></RoomTypes>
      <RoomRates>${rates}</RoomRates>
      <GuestCounts><GuestCount Count="${adults}" AgeQualifyingCode="10"/>${children ? `<GuestCount Count="${children}" AgeQualifyingCode="8"/>` : ''}</GuestCounts>
      <Total AmountBeforeTax="${total}" CurrencyCode="${currency}" DecimalPlaces="${decimals}"/>
      <BasicPropertyInfo HotelCode="${hotel}"/>
    </RoomStay></RoomStays>`;
  return `<${tag}${status}>
    ${roomStays}
    <ResGuests><ResGuest ResGuestRPH="1"><Profiles><ProfileInfo><Profile><Customer><PersonName><Surname>${surname}</Surname></PersonName></Customer></Profile></ProfileInfo></Profiles></ResGuest></ResGuests>
    <ResGlobalInfo>
      <Comments><Comment><Text>Late arrival &amp; quiet room</Text></Comment></Comments>
      <Total AmountBeforeTax="${total}" CurrencyCode="${currency}" DecimalPlaces="${decimals}"/>
      <HotelReservationIDs><HotelReservationID ResID_Value="${id}" ResID_Date="2026-11-27T10:00:00"/>${changeToken ? `<HotelReservationID ResID_Value="${changeToken}" ResID_Type="18" ResID_Source="BOOKING.COM"/>` : ''}</HotelReservationIDs>
      <Profiles><ProfileInfo><Profile><Customer><PersonName><GivenName>${given}</GivenName><Surname>${surname}</Surname></PersonName><Email>${email}</Email></Customer></Profile></ProfileInfo></Profiles>
    </ResGlobalInfo>
  </${tag}>`;
}

export const ACK_OK = '<?xml version="1.0" encoding="UTF-8"?><OTA_HotelResNotifRS TimeStamp="2026-11-27T12:00:00" Target="Production" Version="2.001"><Success/></OTA_HotelResNotifRS>';
export const ACK_MOD_OK = '<?xml version="1.0" encoding="UTF-8"?><OTA_HotelResModifyNotifRS TimeStamp="2026-11-27T12:00:00" Target="Production" Version="2.001"><Success/></OTA_HotelResModifyNotifRS>';

export function connection({ property = PROPERTY, types = ['RESERVATIONS', 'MESSAGING', 'AVAILABILITY'] } = {}) {
  return {
    meta: { ruid: 'synthetic-ruid-conn' }, warnings: [], errors: [],
    data: {
      connected_at: '2026-11-01T10:00:00Z', last_connected_at: '2026-11-01T10:00:00Z',
      connection_types: Object.fromEntries(types.map((t) => [t, '2026-11-01T10:00:00Z'])),
      property: { id: Number(property), name: 'GrowthOps Test Property', country_code: 'nl', city: 'Amsterdam' },
    },
  };
}

export function conversations({ property = PROPERTY, convId = 'conv-abc', reservation = 4100000001, messages } = {}) {
  return {
    meta: { ruid: 'synthetic-ruid-convs' }, warnings: [], errors: [],
    data: {
      ok: 'true',
      next_page_id: null,
      conversations: [{
        access: 'read_write', conversation_id: convId, conversation_reference: reservation, conversation_type: 'reservation',
        participants: [
          { participant_id: 'p-guest-1', metadata: { type: 'guest', name: 'Ada L.' } },
          { participant_id: 'p-prop-1', metadata: { type: 'property', id: Number(property) } },
        ],
        messages: messages ?? [
          { message_id: 'msg-1', message_type: 'free_text', content: 'Hi! What time is check-in?', timestamp: '2026-11-27T09:00:00.000', sender_id: 'p-guest-1', attachment_ids: [], is_redacted: false },
          { message_id: 'msg-2', message_type: 'free_text', content: 'Check-in is from 15:00.', timestamp: '2026-11-27T09:05:00.000', sender_id: 'p-prop-1', attachment_ids: [], is_redacted: false },
        ],
        tags: { no_reply_needed: { set: false } },
      }],
    },
  };
}

export function messagesLatest(items) {
  return { meta: { ruid: 'synthetic-ruid-latest' }, warnings: [], errors: [], data: { messages: items, ok: true, number_of_messages: items.length, timestamp: '2026-11-27T12:00:00.00' } };
}

export function queueItem({ id, property = PROPERTY, convId = 'conv-abc', reservation = '4100000001', content = 'Is parking available?' }) {
  return {
    message_id: id, message_type: 'free_text', content, timestamp: '2026-11-27T10:00:00.000Z', attachment_ids: [], is_redacted: false,
    sender: { participant_id: 'p-guest-1', metadata: { participant_type: 'GUEST', name: 'Ada L.' } },
    conversation: { conversation_id: convId, conversation_type: 'reservation', conversation_reference: reservation, property_id: Number(property) },
  };
}
