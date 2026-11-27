/**
 * Sanitizing logger. All OTA code logs through this.
 *
 * Redacts: client secrets, access tokens / JWTs, Authorization headers,
 * passwords and anything under a key that looks secret.
 */

const SECRET_KEY = /(secret|token|password|passwd|authorization|jwt|api[-_]?key|credential|cookie|encryption[-_]?key)/i;
const JWT_LIKE = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g;
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi;
const JSON_SECRET = /("(?:client_secret|clientSecret|jwt|access_token|accessToken|password|authorization)"\s*:\s*")[^"]*(")/gi;

export const REDACTED = '[REDACTED]';

export function redactString(s) {
  if (typeof s !== 'string') return s;
  return s.replace(JSON_SECRET, `$1${REDACTED}$2`).replace(BEARER, `$1 ${REDACTED}`).replace(JWT_LIKE, REDACTED);
}

export function redact(value, depth = 0, seen = new WeakSet()) {
  if (depth > 8) return '[…]';
  if (value == null) return value;
  if (typeof value === 'string') return redactString(value);
  if (typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
      category: value.category,
      detail: redactString(value.detail),
      httpStatus: value.httpStatus,
      ruid: value.ruid,
    };
  }
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1, seen));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SECRET_KEY.test(k) && v != null && v !== '' ? REDACTED : redact(v, depth + 1, seen);
  }
  return out;
}

export function createLogger({ sink = console, base = {} } = {}) {
  const emit = (level, msg, meta) => {
    const line = { level, msg: redactString(String(msg)), ...redact({ ...base, ...(meta || {}) }) };
    const fn = sink[level] || sink.log;
    fn.call(sink, JSON.stringify(line));
  };
  return {
    debug: (m, meta) => emit('debug', m, meta),
    info: (m, meta) => emit('info', m, meta),
    warn: (m, meta) => emit('warn', m, meta),
    error: (m, meta) => emit('error', m, meta),
    child: (extra) => createLogger({ sink, base: { ...base, ...extra } }),
  };
}

/** Logger that records lines in memory – used by tests to assert nothing secret leaks. */
export function createMemoryLogger() {
  const lines = [];
  const sink = { log: (l) => lines.push(l), debug: (l) => lines.push(l), info: (l) => lines.push(l), warn: (l) => lines.push(l), error: (l) => lines.push(l) };
  const logger = createLogger({ sink });
  logger.lines = lines;
  return logger;
}

export const silentLogger = createLogger({ sink: { log() {}, debug() {}, info() {}, warn() {}, error() {} } });
