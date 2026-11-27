/**
 * Framework-agnostic backend handlers for the Integrations UI.
 *
 * Each handler takes { auth, params, body } and returns { status, body }.
 * `auth` MUST come from server-side session verification (e.g. the Supabase
 * JWT validated with the project secret, then the user's membership row
 * looked up) – never from request input. Request bodies may only carry
 * GrowthOps resource ids, which are then resolved inside auth.organizationId.
 *
 * Routes (see mountExpress below):
 *   POST /api/integrations                        create (admin)
 *   POST /api/integrations/test-connection        diagnostic { integrationId }
 *   GET  /api/integrations/:id/health
 *   POST /api/integrations/:id/connect            (admin)
 *   POST /api/integrations/:id/disconnect         (admin)
 *   POST /api/integrations/:id/sync
 *   POST /api/conversations/:id/reply             { content, idempotencyKey? }
 */
import { OtaError, ErrorCategory, isOtaError } from '../ota/errors.js';
import { silentLogger } from '../ota/logger.js';

const STATUS_BY_CATEGORY = {
  [ErrorCategory.INVALID_PAYLOAD]: 400,
  [ErrorCategory.NOT_FOUND]: 404,
  [ErrorCategory.DISCONNECTED]: 409,
  [ErrorCategory.MISSING_PERMISSION]: 409,
  [ErrorCategory.INVALID_PROPERTY]: 422,
  [ErrorCategory.CONFIGURATION]: 503,
  [ErrorCategory.NOT_AVAILABLE]: 501,
  [ErrorCategory.RATE_LIMITED]: 429,
  [ErrorCategory.TIMEOUT]: 504,
  [ErrorCategory.AUTHENTICATION]: 502, // provider auth failed – not the GrowthOps user's auth
  [ErrorCategory.AUTHORIZATION]: 502,
  [ErrorCategory.PROVIDER_CLIENT_ERROR]: 502,
  [ErrorCategory.PROVIDER_SERVER_ERROR]: 502,
  [ErrorCategory.MALFORMED_RESPONSE]: 502,
  [ErrorCategory.NETWORK]: 502,
};

const ADMIN_ROLES = new Set(['owner', 'admin']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requireAuth(auth) {
  if (!auth || typeof auth.organizationId !== 'string' || typeof auth.userId !== 'string') {
    return { status: 401, body: { category: 'UNAUTHENTICATED', message: 'Sign in required.' } };
  }
  return null;
}
function requireAdmin(auth) {
  if (!ADMIN_ROLES.has(auth.role)) return { status: 403, body: { category: 'FORBIDDEN', message: 'Only organization admins can manage integrations.' } };
  return null;
}
function uuidOr400(v, name) {
  if (typeof v !== 'string' || !UUID.test(v)) throw new OtaError(ErrorCategory.INVALID_PAYLOAD, { detail: `${name} must be a uuid` });
  return v;
}

export function createIntegrationHandlers({ manager, logger = silentLogger }) {
  const log = logger.child({ component: 'integrationHandlers' });
  const ctxOf = (auth) => ({ organizationId: auth.organizationId, userId: auth.userId }); // the only way ctx is built

  const wrap = (fn, { admin = false } = {}) => async (req) => {
    const denied = requireAuth(req.auth) || (admin && requireAdmin(req.auth));
    if (denied) return denied;
    try {
      return { status: 200, body: await fn(ctxOf(req.auth), req.params ?? {}, req.body ?? {}) };
    } catch (err) {
      if (isOtaError(err)) {
        log.warn('integration request failed', { error: err, organizationId: req.auth.organizationId });
        return { status: STATUS_BY_CATEGORY[err.category] ?? 500, body: err.toPublic() };
      }
      log.error('integration request crashed', { error: err });
      return { status: 500, body: { category: 'INTERNAL', message: 'Something went wrong.' } };
    }
  };

  const publicIntegration = (i) => ({
    id: i.id, propertyId: i.propertyId, provider: i.provider, environment: i.environment,
    externalPropertyId: i.externalPropertyId, externalPropertyName: i.externalPropertyName, status: i.status,
    capabilities: i.capabilities, lastSuccessfulSyncAt: i.lastSuccessfulSyncAt, lastError: i.lastError,
  });

  return {
    createIntegration: wrap(async (ctx, _p, b) => publicIntegration(await manager.createIntegration(ctx, {
      propertyId: uuidOr400(b.propertyId, 'propertyId'), provider: b.provider, environment: b.environment, externalPropertyId: b.externalPropertyId,
    })), { admin: true }),
    testConnection: wrap((ctx, _p, b) => manager.testConnection(ctx, uuidOr400(b.integrationId, 'integrationId'))),
    health: wrap((ctx, p) => manager.getHealth(ctx, uuidOr400(p.id, 'id'))),
    connect: wrap(async (ctx, p) => publicIntegration(await manager.connect(ctx, uuidOr400(p.id, 'id'))), { admin: true }),
    disconnect: wrap(async (ctx, p) => publicIntegration(await manager.disconnect(ctx, uuidOr400(p.id, 'id'))), { admin: true }),
    sync: wrap((ctx, p) => manager.fullSync(ctx, uuidOr400(p.id, 'id'))),
    reply: wrap(async (ctx, p, b) => {
      const m = await manager.sendReply(ctx, { conversationId: uuidOr400(p.id, 'id'), content: b.content, idempotencyKey: typeof b.idempotencyKey === 'string' ? b.idempotencyKey.slice(0, 100) : null });
      return { id: m.id, deliveryStatus: m.deliveryStatus, externalMessageId: m.externalMessageId, sentAt: m.sentAt };
    }),
  };
}

/**
 * Optional Express/Connect mounting. `resolveAuth(req)` must verify the session
 * server-side and return { userId, organizationId, role } or null.
 */
export function mountExpress(router, handlers, resolveAuth) {
  const h = (fn) => async (req, res) => {
    const auth = await resolveAuth(req);
    const out = await fn({ auth, params: req.params, body: req.body });
    res.status(out.status).set('Cache-Control', 'no-store').json(out.body);
  };
  router.post('/api/integrations', h(handlers.createIntegration));
  router.post('/api/integrations/test-connection', h(handlers.testConnection));
  router.get('/api/integrations/:id/health', h(handlers.health));
  router.post('/api/integrations/:id/connect', h(handlers.connect));
  router.post('/api/integrations/:id/disconnect', h(handlers.disconnect));
  router.post('/api/integrations/:id/sync', h(handlers.sync));
  router.post('/api/conversations/:id/reply', h(handlers.reply));
  return router;
}
