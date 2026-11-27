/**
 * Background sync. Off unless SYNC_INTERVAL_SECONDS > 0.
 *
 * - Every interval: fullSync for each CONNECTED integration, using a ctx
 *   built from that integration's own organization (system job).
 * - Optional (BOOKINGCOM_ENABLE_MESSAGE_QUEUE=true): drain the machine-account
 *   message queue once per interval and route messages to their tenants.
 * Booking.com recommends polling reservations about every 20 seconds.
 */
import { silentLogger } from '../../src/ota/logger.js';

export function createScheduler({ store, manager, adapterFactory, env = process.env, logger = silentLogger }) {
  const log = logger.child({ component: 'scheduler' });
  const seconds = Number(env.SYNC_INTERVAL_SECONDS ?? 0);
  let timer = null; let running = false;

  async function tick() {
    if (running) return; // never overlap runs
    running = true;
    try {
      for (const integ of await store.systemListConnectedIntegrations()) {
        const ctx = { organizationId: integ.organizationId, userId: null, system: true };
        const r = await manager.fullSync(ctx, integ.id).catch((e) => ({ ok: false, error: e.category }));
        if (!r.ok) log.warn('scheduled sync incomplete', { integrationId: integ.id, result: r });
      }
      if (env.BOOKINGCOM_ENABLE_MESSAGE_QUEUE === 'true') {
        const env_ = env.BOOKINGCOM_ENV === 'production' ? 'PRODUCTION' : 'TEST';
        const adapter = adapterFactory({ provider: 'BOOKING_COM', environment: env_ });
        const q = await manager.processMessageQueue(adapter).catch((e) => ({ error: e.category }));
        log.info('message queue processed', { result: q });
      }
    } finally { running = false; }
  }

  return {
    tick,
    start() { if (seconds > 0 && !timer) { timer = setInterval(tick, seconds * 1000); timer.unref?.(); log.info('scheduler started', { seconds }); } },
    stop() { clearInterval(timer); timer = null; },
  };
}
