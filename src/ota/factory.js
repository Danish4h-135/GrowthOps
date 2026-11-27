/**
 * Server-side wiring: env -> environment policy + adapter factory.
 *
 * One adapter instance per (provider, environment) so all tenants that use the
 * same Booking.com machine account share one token cache (the 30 tokens/hour
 * limit is per machine account).
 */
import { Provider, Environment } from './domain.js';
import { OtaError, ErrorCategory } from './errors.js';
import { silentLogger } from './logger.js';
import { loadBookingComConfig } from './providers/bookingcom/config.js';
import { BookingComAdapter } from './providers/bookingcom/BookingComAdapter.js';
import { MockBookingComAdapter } from './providers/mock/MockBookingComAdapter.js';
import { loadChannexConfig } from './providers/channex/config.js';
import { ChannexAdapter } from './providers/channex/ChannexAdapter.js';

export function buildEnvironmentPolicy(env = process.env) {
  const allowed = [];
  let testPropertyIds = [];
  const manualActions = [];
  try {
    const cfg = loadBookingComConfig(env);
    testPropertyIds = cfg.testPropertyIds;
    if (cfg.isConfigured) allowed.push(cfg.environment);
    else manualActions.push(`Booking.com direct API not configured (Booking.com is not accepting new connectivity partners; use Channex) – MANUAL ACTION REQUIRED: set ${cfg.missing.join(', ')}`);
    if (cfg.isConfigured && cfg.environment === Environment.TEST && !testPropertyIds.length) manualActions.push('MANUAL ACTION REQUIRED: set BOOKINGCOM_TEST_PROPERTY_ID');
  } catch (e) {
    manualActions.push(`MANUAL ACTION REQUIRED: ${e.detail ?? 'Booking.com configuration invalid'}`);
  }
  const mock = env.OTA_ENABLE_MOCK === 'true' && env.NODE_ENV !== 'production';
  if (mock) allowed.push(Environment.MOCK);
  const providerEnvironments = { [Provider.BOOKING_COM]: [...allowed], [Provider.CHANNEX]: [] };
  try {
    const cx = loadChannexConfig(env);
    if (cx.isConfigured) providerEnvironments[Provider.CHANNEX].push(cx.environment);
    else manualActions.push('Channex not configured – MANUAL ACTION REQUIRED: set CHANNEX_API_KEY (free key from staging.channex.io)');
  } catch (e) {
    manualActions.push(`Channex: ${e.detail ?? 'configuration invalid'}`);
  }
  const union = [...new Set([...allowed, ...providerEnvironments[Provider.CHANNEX]])];
  return { allowedEnvironments: union, providerEnvironments, testPropertyAllowlist: { [Provider.BOOKING_COM]: testPropertyIds }, manualActions };
}

export function createAdapterFactory({ env = process.env, fetch: fetchImpl = globalThis.fetch, logger = silentLogger, mockAdapter = null } = {}) {
  const cache = new Map();
  return function adapterFor(integration) {
    const key = `${integration.provider}|${integration.environment}`;
    if (cache.has(key)) return cache.get(key);
    let adapter;
    if (integration.provider === Provider.CHANNEX) {
      const cfg = loadChannexConfig(env);
      if (cfg.environment !== integration.environment) {
        throw new OtaError(ErrorCategory.CONFIGURATION, { detail: `Channex is configured for ${cfg.environment}, integration is ${integration.environment}` });
      }
      adapter = new ChannexAdapter({ config: cfg, fetch: fetchImpl, logger });
      cache.set(key, adapter);
      return adapter;
    }
    if (integration.provider !== Provider.BOOKING_COM) throw new OtaError(ErrorCategory.CONFIGURATION, { detail: `unsupported provider ${integration.provider}` });
    if (integration.environment === Environment.MOCK) {
      if (env.OTA_ENABLE_MOCK !== 'true' || env.NODE_ENV === 'production') throw new OtaError(ErrorCategory.CONFIGURATION, { detail: 'mock adapter disabled' });
      adapter = mockAdapter ?? new MockBookingComAdapter();
    } else {
      const cfg = loadBookingComConfig(env);
      if (cfg.environment !== integration.environment) {
        throw new OtaError(ErrorCategory.CONFIGURATION, { detail: `deployment is configured for ${cfg.environment}, integration is ${integration.environment}` });
      }
      adapter = new BookingComAdapter({ config: cfg, fetch: fetchImpl, logger });
    }
    cache.set(key, adapter);
    return adapter;
  };
}
