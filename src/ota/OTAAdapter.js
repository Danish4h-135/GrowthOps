/**
 * OTAAdapter – the contract every provider implements.
 *
 * Adapters are the ONLY place provider payloads exist. Every method returns
 * normalized domain objects (see domain.js) or throws OtaError.
 *
 * Adapters are stateless with respect to tenants: the OTAManager passes the
 * already tenant-resolved `integration` record in. Adapters never look up
 * organizations or trust caller-provided organization ids.
 */
import { OtaError, ErrorCategory } from './errors.js';

const notImplemented = (name) => {
  throw new OtaError(ErrorCategory.NOT_AVAILABLE, { detail: `${name} not implemented by adapter` });
};

export class OTAAdapter {
  /** @returns {string} Provider constant, e.g. 'BOOKING_COM' */
  get provider() { return notImplemented('provider'); }

  /** @returns {'TEST'|'PRODUCTION'|'MOCK'} */
  get environment() { return notImplemented('environment'); }

  /** @returns {boolean} true for simulated adapters – shown in UI, never mistaken for real. */
  get isMock() { return false; }

  /**
   * Authenticate and verify access to the integration's external property.
   * @returns {Promise<{authentication:'SUCCESS', property:{externalPropertyId:string,name:string|null,connectionStatus:string|null}, connectionTypes:string[], capabilities:string[]}>}
   */
  async testConnection(_integration) { return notImplemented('testConnection'); }

  /** @returns {{state:'NONE'|'VALID'|'EXPIRING'|'EXPIRED'|'ERROR', expiresAt:string|null}} – never the token. */
  getTokenStatus() { return { state: 'NONE', expiresAt: null }; }

  /**
   * Fetch reservation events for the integration's property.
   * @returns {Promise<{events:{kind:'NEW'|'MODIFIED'|'CANCELLED', reservation:import('./domain.js').NormalizedReservation, ackHandle:any}[], rejected:{reason:string, ackHandle:any}[]}>}
   */
  async fetchReservationEvents(_integration) { return notImplemented('fetchReservationEvents'); }

  /**
   * Tell the provider which events were processed.
   * @param {{ackHandle:any, ok:boolean}[]} results
   */
  async acknowledgeReservationEvents(_integration, _results) { return notImplemented('acknowledgeReservationEvents'); }

  /**
   * Fetch conversations + messages for the integration's property.
   * @returns {Promise<{messages:import('./domain.js').NormalizedMessage[]}>}
   */
  async fetchMessages(_integration) { return notImplemented('fetchMessages'); }

  /**
   * Send an outbound reply into an existing provider conversation.
   * @returns {Promise<{externalMessageId:string}>}
   */
  async sendMessage(_integration, _args) { return notImplemented('sendMessage'); }

  /** Create a test reservation, where the provider's test environment supports it via API. */
  async createTestReservation(_integration, _args) { return notImplemented('createTestReservation'); }

  /** Local cleanup on disconnect (e.g. drop cached tokens). Must not mutate provider-side state. */
  async disconnect(_integration) {}
}
