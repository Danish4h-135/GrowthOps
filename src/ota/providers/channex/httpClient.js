/**
 * Channex REST client. JSON:API-style responses: { data, meta } or { errors }.
 * The API key travels only in the `user-api-key` header and is never logged.
 */
import { OtaError, ErrorCategory, categoryForHttpStatus } from '../../errors.js';
import { silentLogger } from '../../logger.js';

export function createChannexHttp({ apiKey, baseUrl, fetch: fetchImpl = globalThis.fetch, timeoutMs = 20000, logger = silentLogger, onAuthResult = () => {} }) {
  const log = logger.child({ component: 'ChannexHttp' });

  async function request({ method = 'GET', path, query, json, notFound = ErrorCategory.NOT_FOUND }) {
    const u = new URL(`${baseUrl}${path}`);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
    const headers = { Accept: 'application/json', 'user-api-key': apiKey };
    let body;
    if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
    const where = `${method} ${u.pathname}`;

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(u.toString(), { method, headers, body, signal: ac.signal });
    } catch (err) {
      const timedOut = ac.signal.aborted || err?.name === 'AbortError';
      throw new OtaError(timedOut ? ErrorCategory.TIMEOUT : ErrorCategory.NETWORK, { detail: `${where} ${timedOut ? 'timed out' : 'network error'}` });
    } finally {
      clearTimeout(timer);
    }

    const text = await res.text().catch(() => '');
    let parsed = null;
    if (text) { try { parsed = JSON.parse(text); } catch { parsed = null; } }

    if (!res.ok) {
      let category = categoryForHttpStatus(res.status) ?? ErrorCategory.PROVIDER_CLIENT_ERROR;
      if (res.status === 404) category = notFound;
      if (res.status === 403) category = ErrorCategory.MISSING_PERMISSION; // "User does not have rights to call this action"
      if (res.status === 422) category = ErrorCategory.PROVIDER_CLIENT_ERROR;
      if (res.status === 401) onAuthResult(false);
      const e = parsed?.errors;
      const msg = e ? [e.code, e.title].filter(Boolean).join(': ') : '';
      log.warn('channex request failed', { where, httpStatus: res.status, category, error: msg.slice(0, 200) });
      const retryAfter = Number(res.headers?.get?.('retry-after'));
      throw new OtaError(category, { httpStatus: res.status, retryAfterMs: retryAfter > 0 ? retryAfter * 1000 : undefined, detail: `${where} -> HTTP ${res.status}${msg ? ` (${msg.slice(0, 200)})` : ''}` });
    }
    if (!parsed || typeof parsed !== 'object' || !('data' in parsed || 'meta' in parsed)) {
      throw new OtaError(ErrorCategory.MALFORMED_RESPONSE, { httpStatus: res.status, detail: `${where} returned an unexpected body` });
    }
    onAuthResult(true);
    return parsed;
  }

  return { request };
}
