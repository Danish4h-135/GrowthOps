/**
 * Categorised OTA errors.
 *
 * Every provider failure is converted into an OtaError with a stable `category`.
 * `message` is safe to show to an end user; `detail` is for sanitized server logs
 * only and must never be returned to the browser.
 */

export const ErrorCategory = Object.freeze({
  AUTHENTICATION: 'AUTHENTICATION',       // bad/revoked machine-account credentials, expired JWT
  AUTHORIZATION: 'AUTHORIZATION',         // 403 – machine account lacks access to resource
  MISSING_PERMISSION: 'MISSING_PERMISSION', // connection type / endpoint access not enabled
  INVALID_PROPERTY: 'INVALID_PROPERTY',   // property unknown / not connected / not mapped
  INVALID_PAYLOAD: 'INVALID_PAYLOAD',     // our input failed validation
  MALFORMED_RESPONSE: 'MALFORMED_RESPONSE', // provider returned something we cannot parse
  TIMEOUT: 'TIMEOUT',
  RATE_LIMITED: 'RATE_LIMITED',
  PROVIDER_CLIENT_ERROR: 'PROVIDER_CLIENT_ERROR', // other 4xx
  PROVIDER_SERVER_ERROR: 'PROVIDER_SERVER_ERROR', // 5xx
  NETWORK: 'NETWORK',
  DISCONNECTED: 'DISCONNECTED',           // integration is disconnected in GrowthOps
  NOT_FOUND: 'NOT_FOUND',                 // GrowthOps resource not found *within tenant scope*
  CONFIGURATION: 'CONFIGURATION',         // missing env / environment guard violation
  NOT_AVAILABLE: 'NOT_AVAILABLE',         // operation not offered by provider / environment
});

const USER_MESSAGES = {
  AUTHENTICATION: 'Authentication with the provider failed. Check the integration credentials.',
  AUTHORIZATION: 'The provider denied access to this resource.',
  MISSING_PERMISSION: 'The provider account is missing a required permission or connection type.',
  INVALID_PROPERTY: 'The provider property is invalid or not connected.',
  INVALID_PAYLOAD: 'The request payload is invalid.',
  MALFORMED_RESPONSE: 'The provider returned an unexpected response.',
  TIMEOUT: 'The provider did not respond in time.',
  RATE_LIMITED: 'The provider rate limit was reached. Try again later.',
  PROVIDER_CLIENT_ERROR: 'The provider rejected the request.',
  PROVIDER_SERVER_ERROR: 'The provider is temporarily unavailable.',
  NETWORK: 'Could not reach the provider.',
  DISCONNECTED: 'This integration is disconnected.',
  NOT_FOUND: 'Resource not found.',
  CONFIGURATION: 'The integration is not configured correctly.',
  NOT_AVAILABLE: 'This operation is not available for this provider or environment.',
};

const RETRYABLE = new Set([
  ErrorCategory.TIMEOUT,
  ErrorCategory.RATE_LIMITED,
  ErrorCategory.PROVIDER_SERVER_ERROR,
  ErrorCategory.NETWORK,
]);

export class OtaError extends Error {
  /**
   * @param {string} category one of ErrorCategory
   * @param {object} [opts]
   * @param {string} [opts.detail] internal, sanitized detail for logs
   * @param {number} [opts.httpStatus] provider HTTP status, if any
   * @param {string} [opts.ruid] Booking.com request id (safe to share with support)
   * @param {number} [opts.retryAfterMs]
   * @param {Error} [opts.cause]
   */
  constructor(category, opts = {}) {
    if (!USER_MESSAGES[category]) throw new TypeError(`Unknown OTA error category: ${category}`);
    super(USER_MESSAGES[category], opts.cause ? { cause: opts.cause } : undefined);
    this.name = 'OtaError';
    this.category = category;
    this.detail = opts.detail;
    this.httpStatus = opts.httpStatus;
    this.ruid = opts.ruid;
    this.retryAfterMs = opts.retryAfterMs;
    this.retryable = RETRYABLE.has(category);
  }

  /** Shape that is safe to return to the browser. */
  toPublic() {
    const out = { category: this.category, message: this.message, retryable: this.retryable };
    if (this.ruid) out.providerRequestId = this.ruid;
    return out;
  }
}

/** Map an HTTP status from the provider to an error category. */
export function categoryForHttpStatus(status) {
  if (status === 401) return ErrorCategory.AUTHENTICATION;
  if (status === 403) return ErrorCategory.AUTHORIZATION;
  if (status === 404) return ErrorCategory.INVALID_PROPERTY;
  if (status === 408) return ErrorCategory.TIMEOUT;
  if (status === 429) return ErrorCategory.RATE_LIMITED;
  if (status >= 500) return ErrorCategory.PROVIDER_SERVER_ERROR;
  if (status >= 400) return ErrorCategory.PROVIDER_CLIENT_ERROR;
  return null;
}

export function isOtaError(e) {
  return e instanceof OtaError;
}
