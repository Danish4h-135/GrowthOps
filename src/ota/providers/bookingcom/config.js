/**
 * Booking.com Connectivity API configuration.
 *
 * Source of truth (checked 2026-11-27):
 *   - Token exchange: POST https://connectivity-authentication.booking.com/token-based-authentication/exchange
 *     body {client_id, client_secret} -> {jwt, ruid}; JWT valid 1h; max 30 tokens/hour/machine account.
 *   - Reservations (OTA, PCI host): https://secure-supply-xml.booking.com/hotels/ota/OTA_HotelResNotif
 *                                   https://secure-supply-xml.booking.com/hotels/ota/OTA_HotelResModifyNotif
 *   - Messaging: https://supply-xml.booking.com/messaging/...
 *   - Connections API: https://supply-xml.booking.com/connections-api/properties/{id}/connection
 *
 * IMPORTANT: Booking.com does NOT publish a separate TEST host for the
 * Connectivity API. TEST vs PRODUCTION is determined by the machine account and
 * the property (a test property is permanently a test property). GrowthOps
 * therefore enforces the separation itself:
 *   - separate credential sets per environment (BOOKINGCOM_* vs BOOKINGCOM_PROD_*)
 *   - TEST integrations may only point at properties listed in BOOKINGCOM_TEST_PROPERTY_ID
 *   - PRODUCTION is refused unless BOOKINGCOM_ALLOW_PRODUCTION=true
 *   - adapter environment must equal integration environment (OTAManager guard)
 *
 * Credential-based (Basic username/password) auth was sunset by Booking.com on
 * 31 Dec 2025 and is intentionally not implemented.
 */
import { OtaError, ErrorCategory } from '../../errors.js';
import { Environment } from '../../domain.js';

export const BOOKINGCOM_ENDPOINTS = Object.freeze({
  tokenExchange: 'https://connectivity-authentication.booking.com/token-based-authentication/exchange',
  jwks: 'https://connectivity-authentication.booking.com/token-based-authentication/.well-known/jwks.json',
  reservationsNew: 'https://secure-supply-xml.booking.com/hotels/ota/OTA_HotelResNotif',
  reservationsModified: 'https://secure-supply-xml.booking.com/hotels/ota/OTA_HotelResModifyNotif',
  messagingBase: 'https://supply-xml.booking.com/messaging',
  connectionsBase: 'https://supply-xml.booking.com/connections-api',
});

/** Booking.com connection type -> GrowthOps capabilities. Only what GrowthOps needs. */
export const CONNECTION_TYPE_CAPABILITIES = Object.freeze({
  RESERVATIONS: ['RESERVATIONS_READ'],
  MESSAGING: ['MESSAGING_READ', 'MESSAGING_SEND'],
});

/** The only Booking.com connection types GrowthOps requests. */
export const REQUIRED_CONNECTION_TYPES = Object.freeze(['RESERVATIONS', 'MESSAGING']);

export const MESSAGING_ACCEPT_VERSION = '1.3';

const list = (v) => String(v ?? '').split(',').map((s) => s.trim()).filter(Boolean);

/**
 * Read Booking.com config from env. Never logs or returns the secret in errors.
 * @param {NodeJS.ProcessEnv} env
 */
export function loadBookingComConfig(env = process.env) {
  const rawEnv = String(env.BOOKINGCOM_ENV ?? 'test').trim().toLowerCase();
  if (!['test', 'production'].includes(rawEnv)) {
    throw new OtaError(ErrorCategory.CONFIGURATION, { detail: 'BOOKINGCOM_ENV must be "test" or "production"' });
  }
  const environment = rawEnv === 'production' ? Environment.PRODUCTION : Environment.TEST;
  if (environment === Environment.PRODUCTION && env.BOOKINGCOM_ALLOW_PRODUCTION !== 'true') {
    throw new OtaError(ErrorCategory.CONFIGURATION, { detail: 'PRODUCTION Booking.com is disabled (set BOOKINGCOM_ALLOW_PRODUCTION=true only after certification)' });
  }
  // Separate variable names per environment so test credentials can never be
  // picked up by a production deployment by accident (and vice versa).
  const prefix = environment === Environment.PRODUCTION ? 'BOOKINGCOM_PROD_' : 'BOOKINGCOM_';
  const clientId = env[`${prefix}CLIENT_ID`]?.trim() || '';
  const clientSecret = env[`${prefix}CLIENT_SECRET`]?.trim() || '';
  const missing = [];
  if (!clientId) missing.push(`${prefix}CLIENT_ID`);
  if (!clientSecret) missing.push(`${prefix}CLIENT_SECRET`);
  return {
    environment,
    clientId,
    clientSecret,
    machineAccount: env[`${prefix}MACHINE_ACCOUNT`]?.trim() || null, // display/diagnostic label only
    legalEntityId: env.BOOKINGCOM_LEGAL_ENTITY_ID?.trim() || null,
    testPropertyIds: environment === Environment.TEST ? list(env.BOOKINGCOM_TEST_PROPERTY_ID) : [],
    requestTimeoutMs: Number(env.BOOKINGCOM_REQUEST_TIMEOUT_MS) > 0 ? Number(env.BOOKINGCOM_REQUEST_TIMEOUT_MS) : 15000,
    tokenRefreshBufferMs: Number(env.BOOKINGCOM_TOKEN_REFRESH_BUFFER_MS) > 0 ? Number(env.BOOKINGCOM_TOKEN_REFRESH_BUFFER_MS) : 5 * 60 * 1000,
    missing,
    isConfigured: missing.length === 0,
  };
}

/** Throws a CONFIGURATION error with a MANUAL ACTION REQUIRED hint if credentials are absent. */
export function assertConfigured(cfg) {
  if (!cfg.isConfigured) {
    throw new OtaError(ErrorCategory.CONFIGURATION, { detail: `MANUAL ACTION REQUIRED: missing ${cfg.missing.join(', ')}` });
  }
}
