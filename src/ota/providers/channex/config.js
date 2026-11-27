/**
 * Channex.io configuration.
 *
 * Channex is a white-label channel manager that is already a certified
 * Booking.com (and Expedia, Airbnb, Agoda, …) connectivity partner. GrowthOps
 * talks to Channex; Channex talks to the OTAs.
 *
 *   Staging (free sandbox):   https://staging.channex.io/api/v1
 *   Production:               https://app.channex.io/api/v1
 *   Auth header:              user-api-key: <API key>
 *
 * Staging maps to GrowthOps environment TEST, production to PRODUCTION.
 * Separate env var names per environment so a staging key can never be used
 * against production and vice versa. Production is refused unless
 * CHANNEX_ALLOW_PRODUCTION=true.
 */
import { OtaError, ErrorCategory } from '../../errors.js';
import { Environment } from '../../domain.js';

export const CHANNEX_BASE_URLS = Object.freeze({
  [Environment.TEST]: 'https://staging.channex.io/api/v1',
  [Environment.PRODUCTION]: 'https://app.channex.io/api/v1',
});

/** Channex channel codes whose message threads Channex exposes (per docs: BookingCom, Airbnb, Expedia). */
export const MESSAGING_CHANNELS = new Set(['BookingCom', 'Airbnb', 'AirBNB', 'Expedia']);

export function loadChannexConfig(env = process.env) {
  const raw = String(env.CHANNEX_ENV ?? 'staging').trim().toLowerCase();
  if (!['staging', 'production'].includes(raw)) {
    throw new OtaError(ErrorCategory.CONFIGURATION, { detail: 'CHANNEX_ENV must be "staging" or "production"' });
  }
  const environment = raw === 'production' ? Environment.PRODUCTION : Environment.TEST;
  if (environment === Environment.PRODUCTION && env.CHANNEX_ALLOW_PRODUCTION !== 'true') {
    throw new OtaError(ErrorCategory.CONFIGURATION, { detail: 'Channex production is disabled (set CHANNEX_ALLOW_PRODUCTION=true after certification)' });
  }
  const keyVar = environment === Environment.PRODUCTION ? 'CHANNEX_PROD_API_KEY' : 'CHANNEX_API_KEY';
  const apiKey = String(env[keyVar] ?? '').trim().replace(/^["']|["']$/g, '');
  return {
    environment,
    apiKey,
    baseUrl: CHANNEX_BASE_URLS[environment],
    requestTimeoutMs: Number(env.CHANNEX_REQUEST_TIMEOUT_MS) > 0 ? Number(env.CHANNEX_REQUEST_TIMEOUT_MS) : 20000,
    missing: apiKey ? [] : [keyVar],
    isConfigured: Boolean(apiKey),
  };
}
