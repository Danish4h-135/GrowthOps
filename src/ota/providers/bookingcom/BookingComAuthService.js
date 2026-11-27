/**
 * Booking.com machine-account token authentication.
 *
 *  POST https://connectivity-authentication.booking.com/token-based-authentication/exchange
 *  Content-Type: application/json
 *  {"client_id": "...", "client_secret": "..."}   ->   {"jwt": "<JWT>", "ruid": "..."}
 *
 * - JWT lifetime is 1 hour; the `exp` claim is authoritative.
 * - Tokens are cached in memory (per process, per machine account) and
 *   refreshed `refreshBufferMs` before expiry.
 * - Concurrent callers share one in-flight exchange (single-flight).
 * - Booking.com allows 30 token exchanges/hour/machine account; we stop at a
 *   lower local budget so a refresh loop can never lock the account out.
 * - The token and secret live in private fields and are never logged,
 *   serialized or returned by status methods.
 */
import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { OtaError, ErrorCategory, categoryForHttpStatus } from '../../errors.js';
import { silentLogger } from '../../logger.js';
import { BOOKINGCOM_ENDPOINTS } from './config.js';

const HOUR_MS = 60 * 60 * 1000;

function b64urlJson(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

export function decodeJwt(jwt) {
  const parts = typeof jwt === 'string' ? jwt.split('.') : [];
  if (parts.length !== 3) throw new OtaError(ErrorCategory.MALFORMED_RESPONSE, { detail: 'token is not a JWT' });
  try {
    return { header: b64urlJson(parts[0]), payload: b64urlJson(parts[1]), signingInput: `${parts[0]}.${parts[1]}`, signature: Buffer.from(parts[2], 'base64url') };
  } catch {
    throw new OtaError(ErrorCategory.MALFORMED_RESPONSE, { detail: 'token JWT segments not decodable' });
  }
}

export class BookingComAuthService {
  #clientId;
  #clientSecret;
  #token = null;          // string | null
  #expiresAtMs = 0;
  #inflight = null;
  #exchangeLog = [];      // timestamps of exchanges in the last hour
  #lastError = null;
  #jwksCache = null;

  /**
   * @param {object} o
   * @param {string} o.clientId
   * @param {string} o.clientSecret
   * @param {typeof fetch} [o.fetch]
   * @param {() => number} [o.now] epoch ms
   * @param {number} [o.refreshBufferMs]
   * @param {number} [o.timeoutMs]
   * @param {number} [o.maxExchangesPerHour] local budget (< Booking.com's 30)
   */
  constructor({ clientId, clientSecret, fetch: fetchImpl = globalThis.fetch, now = () => Date.now(), refreshBufferMs = 5 * 60 * 1000, timeoutMs = 15000, maxExchangesPerHour = 25, endpoint = BOOKINGCOM_ENDPOINTS.tokenExchange, jwksEndpoint = BOOKINGCOM_ENDPOINTS.jwks, logger = silentLogger }) {
    if (!clientId || !clientSecret) throw new OtaError(ErrorCategory.CONFIGURATION, { detail: 'MANUAL ACTION REQUIRED: Booking.com client_id/client_secret not configured' });
    this.#clientId = clientId;
    this.#clientSecret = clientSecret;
    this.fetch = fetchImpl;
    this.now = now;
    this.refreshBufferMs = refreshBufferMs;
    this.timeoutMs = timeoutMs;
    this.maxExchangesPerHour = maxExchangesPerHour;
    this.endpoint = endpoint;
    this.jwksEndpoint = jwksEndpoint;
    this.log = logger.child({ component: 'BookingComAuthService' });
  }

  /** Never expose secrets through util.inspect / JSON.stringify. */
  toJSON() { return { type: 'BookingComAuthService', status: this.getStatus() }; }
  [Symbol.for('nodejs.util.inspect.custom')]() { return `BookingComAuthService ${JSON.stringify(this.getStatus())}`; }

  /** Safe status for dashboards. */
  getStatus() {
    if (this.#lastError && !this.#token) return { state: 'ERROR', expiresAt: null, lastErrorCategory: this.#lastError };
    if (!this.#token) return { state: 'NONE', expiresAt: null };
    const now = this.now();
    const expiresAt = new Date(this.#expiresAtMs).toISOString();
    if (now >= this.#expiresAtMs) return { state: 'EXPIRED', expiresAt };
    if (now >= this.#expiresAtMs - this.refreshBufferMs) return { state: 'EXPIRING', expiresAt };
    return { state: 'VALID', expiresAt };
  }

  /** Returns a valid access token, refreshing if within the safety buffer. */
  async getAccessToken() {
    if (this.#token && this.now() < this.#expiresAtMs - this.refreshBufferMs) return this.#token;
    if (!this.#inflight) {
      this.#inflight = this.#exchange().finally(() => { this.#inflight = null; });
    }
    return this.#inflight;
  }

  /** Call after the API answers 401 "JWT is wrong or expired" to force a fresh token. */
  invalidate() {
    this.#token = null;
    this.#expiresAtMs = 0;
  }

  /** Drop everything cached (used on disconnect). */
  clear() {
    this.invalidate();
    this.#lastError = null;
  }

  async #exchange() {
    const now = this.now();
    this.#exchangeLog = this.#exchangeLog.filter((t) => now - t < HOUR_MS);
    if (this.#exchangeLog.length >= this.maxExchangesPerHour) {
      this.#lastError = ErrorCategory.RATE_LIMITED;
      throw new OtaError(ErrorCategory.RATE_LIMITED, { detail: 'local token-exchange budget exhausted (Booking.com allows 30/hour)', retryAfterMs: HOUR_MS - (now - this.#exchangeLog[0]) });
    }
    this.#exchangeLog.push(now);

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), this.timeoutMs);
    let res;
    try {
      res = await this.fetch(this.endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ client_id: this.#clientId, client_secret: this.#clientSecret }),
        signal: ac.signal,
      });
    } catch (err) {
      const timedOut = ac.signal.aborted || err?.name === 'AbortError';
      this.#lastError = timedOut ? ErrorCategory.TIMEOUT : ErrorCategory.NETWORK;
      throw new OtaError(this.#lastError, { detail: timedOut ? 'token exchange timed out' : 'token exchange network failure' });
    } finally {
      clearTimeout(timer);
    }

    let body = null;
    try { body = await res.json(); } catch { body = null; }
    const ruid = body?.ruid ?? body?.meta?.ruid;

    if (!res.ok) {
      let category = categoryForHttpStatus(res.status) ?? ErrorCategory.PROVIDER_CLIENT_ERROR;
      // 400 / 405 / 415 from the exchange endpoint mean OUR request is wrong.
      if ([400, 405, 415].includes(res.status)) category = ErrorCategory.CONFIGURATION;
      this.#lastError = category;
      this.invalidate();
      throw new OtaError(category, { httpStatus: res.status, ruid, detail: `token exchange failed with HTTP ${res.status}` });
    }

    const jwt = body?.jwt;
    const { payload } = decodeJwt(jwt);
    const expMs = typeof payload.exp === 'number' ? payload.exp * 1000 : now + HOUR_MS; // docs: 1 hour
    if (expMs <= now) {
      this.#lastError = ErrorCategory.MALFORMED_RESPONSE;
      throw new OtaError(ErrorCategory.MALFORMED_RESPONSE, { ruid, detail: 'received already-expired token' });
    }
    this.#token = jwt;
    this.#expiresAtMs = expMs;
    this.#lastError = null;
    this.log.info('booking.com access token acquired', { expiresAt: new Date(expMs).toISOString(), ruid });
    return jwt;
  }

  /**
   * Verify the current token's signature against Booking.com's JWKS and its
   * expiry. Used by diagnostics / real tests. JWKS is limited to 300 req/h, so
   * the key set is cached for the process lifetime.
   */
  async verifyCurrentToken() {
    const token = await this.getAccessToken();
    const { header, payload, signingInput, signature } = decodeJwt(token);
    if (!this.#jwksCache) {
      const res = await this.fetch(this.jwksEndpoint, { method: 'GET', headers: { Accept: 'application/json' } });
      if (!res.ok) throw new OtaError(categoryForHttpStatus(res.status) ?? ErrorCategory.PROVIDER_CLIENT_ERROR, { httpStatus: res.status, detail: 'JWKS fetch failed' });
      const body = await res.json().catch(() => null);
      if (!Array.isArray(body?.keys)) throw new OtaError(ErrorCategory.MALFORMED_RESPONSE, { detail: 'JWKS has no keys' });
      this.#jwksCache = body.keys;
    }
    const jwk = this.#jwksCache.find((k) => !header.kid || k.kid === header.kid);
    if (!jwk) return { signatureValid: false, reason: 'no matching key id', alg: header.alg, exp: payload.exp ?? null };
    const key = createPublicKey({ key: jwk, format: 'jwk' });
    let ok = false;
    const data = Buffer.from(signingInput);
    if (/^RS(256|384|512)$/.test(header.alg)) ok = cryptoVerify(`sha${header.alg.slice(2)}`, data, key, signature);
    else if (/^PS(256|384|512)$/.test(header.alg)) ok = cryptoVerify(`sha${header.alg.slice(2)}`, data, { key, padding: 6 }, signature);
    else if (/^ES(256|384|512)$/.test(header.alg)) ok = cryptoVerify(`sha${header.alg.slice(2)}`, data, { key, dsaEncoding: 'ieee-p1363' }, signature);
    else return { signatureValid: false, reason: `unsupported alg ${header.alg}`, alg: header.alg, exp: payload.exp ?? null };
    return { signatureValid: ok, alg: header.alg, exp: payload.exp ?? null, notExpired: (payload.exp ?? 0) * 1000 > this.now() };
  }
}
