/**
 * Authenticated HTTP client for Booking.com Connectivity APIs.
 *
 * - Adds `Authorization: Bearer <JWT>` from BookingComAuthService (never logged).
 * - On 401 invalidates the token and retries exactly once.
 * - Enforces a hard timeout via AbortController.
 * - Converts every failure into a categorised OtaError; never returns a fake success.
 */
import { OtaError, ErrorCategory, categoryForHttpStatus } from '../../errors.js';
import { silentLogger } from '../../logger.js';
import { parseXml, children, text } from './xml.js';

const PERMISSION_HINT = /(permission|not allowed|endpoint access|connection type|not enabled|forbidden for this machine account)/i;

function extractRuid(bodyText, json) {
  if (json?.meta?.ruid) return String(json.meta.ruid);
  const m = /RUID:\s*\[([^\]]+)\]/.exec(bodyText || '');
  return m ? m[1] : undefined;
}

export function createBookingComHttp({ auth, fetch: fetchImpl = globalThis.fetch, timeoutMs = 15000, logger = silentLogger }) {
  const log = logger.child({ component: 'BookingComHttp' });

  async function once({ method, url, headers, body }) {
    const token = await auth.getAccessToken();
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      return await fetchImpl(url, { method, headers: { ...headers, Authorization: `Bearer ${token}` }, body, signal: ac.signal });
    } catch (err) {
      const timedOut = ac.signal.aborted || err?.name === 'AbortError';
      throw new OtaError(timedOut ? ErrorCategory.TIMEOUT : ErrorCategory.NETWORK, { detail: `${method} ${new URL(url).pathname} ${timedOut ? 'timed out' : 'network error'}` });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * @param {object} req
   * @param {'GET'|'POST'|'PUT'|'DELETE'} req.method
   * @param {string} req.url
   * @param {Record<string,string|number|undefined>} [req.query]
   * @param {object} [req.json]   JSON body
   * @param {string} [req.xml]    XML body
   * @param {'json'|'xml'} req.expect
   * @param {Record<string,string>} [req.headers]
   */
  async function request({ method, url, query, json, xml, expect, headers = {} }) {
    const u = new URL(url);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null && v !== '') u.searchParams.set(k, String(v));
    const h = { Accept: expect === 'xml' ? 'application/xml' : 'application/json', ...headers };
    let body;
    if (json !== undefined) { h['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
    if (xml !== undefined) { h['Content-Type'] = 'application/xml'; body = xml; }

    let res = await once({ method, url: u.toString(), headers: h, body });
    if (res.status === 401) {
      auth.invalidate();
      res = await once({ method, url: u.toString(), headers: h, body });
    }
    const bodyText = await res.text().catch(() => '');
    let parsed = null;
    if (expect === 'json' && bodyText) { try { parsed = JSON.parse(bodyText); } catch { parsed = null; } }
    const ruid = extractRuid(bodyText, parsed);
    const where = `${method} ${u.pathname}`;

    if (!res.ok) {
      let category = categoryForHttpStatus(res.status) ?? ErrorCategory.PROVIDER_CLIENT_ERROR;
      if (res.status === 403 && PERMISSION_HINT.test(bodyText)) category = ErrorCategory.MISSING_PERMISSION;
      const retryAfter = Number(res.headers?.get?.('retry-after'));
      log.warn('booking.com request failed', { where, httpStatus: res.status, category, ruid });
      throw new OtaError(category, { httpStatus: res.status, ruid, retryAfterMs: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : undefined, detail: `${where} -> HTTP ${res.status}` });
    }

    if (expect === 'json') {
      if (!parsed || typeof parsed !== 'object') throw new OtaError(ErrorCategory.MALFORMED_RESPONSE, { httpStatus: res.status, ruid, detail: `${where} returned non-JSON body` });
      if (Array.isArray(parsed.errors) && parsed.errors.length) {
        const msg = parsed.errors.map((e) => e?.message || e?.code || '').join('; ');
        const category = PERMISSION_HINT.test(msg) ? ErrorCategory.MISSING_PERMISSION : ErrorCategory.PROVIDER_CLIENT_ERROR;
        throw new OtaError(category, { httpStatus: res.status, ruid, detail: `${where} returned errors: ${msg.slice(0, 300)}` });
      }
      return { status: res.status, json: parsed, ruid };
    }

    // XML
    const doc = parseXml(bodyText);
    const errs = children(doc, 'Errors').flatMap((e) => children(e, 'Error'));
    if (errs.length) {
      const msg = errs.map((e) => `${e.attrs.Code ?? ''} ${e.attrs.ShortText ?? text(e) ?? ''}`.trim()).join('; ');
      const category = PERMISSION_HINT.test(msg) ? ErrorCategory.MISSING_PERMISSION : ErrorCategory.PROVIDER_CLIENT_ERROR;
      throw new OtaError(category, { httpStatus: res.status, ruid, detail: `${where} returned OTA Errors: ${msg.slice(0, 300)}` });
    }
    const warnings = children(doc, 'Warnings').flatMap((w) => children(w, 'Warning')).map((w) => w.attrs.ShortText ?? text(w));
    return { status: res.status, doc, ruid, warnings };
  }

  return { request };
}
