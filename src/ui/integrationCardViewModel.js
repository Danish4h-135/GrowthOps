/**
 * Pure function: backend health/test-connection response -> what the
 * Integrations card shows. Kept framework-free so it is unit-tested and the
 * React (or other) component stays dumb. Only whitelisted fields pass through,
 * so a secret can never reach the UI even if a backend bug added one.
 */
const ENV_LABEL = { TEST: 'TEST', PRODUCTION: 'PRODUCTION', MOCK: 'MOCK (simulated)' };
const CONN_LABEL = { CONNECTED: 'Connected', DISCONNECTED: 'Disconnected', ERROR: 'Error', PENDING: 'Not connected' };
const CAP_LABEL = { RESERVATIONS_READ: 'Reservations', MESSAGING_READ: 'Guest messages (read)', MESSAGING_SEND: 'Guest messages (reply)' };
const TOKEN_LABEL = { NONE: 'No token yet', VALID: 'Valid', EXPIRING: 'Refreshing soon', EXPIRED: 'Expired (will refresh)', ERROR: 'Error', API_KEY_VALID: 'API key accepted' };
const PROVIDER_TITLE = { BOOKING_COM: 'Booking.com', CHANNEX: 'Channex (Booking.com, Expedia, Airbnb, …)' };
const ENV_LABEL_BY_PROVIDER = { CHANNEX: { TEST: 'TEST (Channex staging)', PRODUCTION: 'PRODUCTION' } };

export function toIntegrationCardViewModel(h) {
  const environment = h?.environment ?? 'TEST';
  return {
    title: PROVIDER_TITLE[h?.provider] ?? 'Booking.com',
    environment: ENV_LABEL_BY_PROVIDER[h?.provider]?.[environment] ?? ENV_LABEL[environment] ?? environment,
    connectedOtas: h?.provider === 'CHANNEX' ? (h?.connectionTypes ?? []) : null,
    environmentTone: environment === 'PRODUCTION' ? 'danger' : 'warning', // TEST/MOCK always visibly flagged
    simulated: environment === 'MOCK' || h?.simulated === true,
    connection: CONN_LABEL[h?.status] ?? 'Error',
    property: h?.propertyName ? `${h.propertyName} (${h.propertyId})` : (h?.propertyId ?? '—'),
    capabilities: (h?.capabilities ?? []).map((c) => CAP_LABEL[c] ?? c),
    health: h?.status === 'CONNECTED' && !h?.lastError ? 'Healthy' : h?.lastError ? 'Degraded' : '—',
    lastSuccessfulSync: h?.lastSuccessfulSyncAt ?? 'Never',
    lastError: h?.lastError ? `${h.lastError.category}: ${h.lastError.message}` : null,
    tokenStatus: TOKEN_LABEL[h?.tokenStatus?.state] ?? 'Unknown',
    tokenExpiresAt: h?.tokenStatus?.expiresAt ?? null,
  };
}
