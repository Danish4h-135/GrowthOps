/**
 * GrowthOps server entry point.
 *   npm start            (reads .env if present)
 */
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { loadDotEnv } from './env.js';
import { FileStore } from './store/FileStore.js';
import { createApp } from './app.js';
import { createLogger } from '../src/ota/logger.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
loadDotEnv(join(ROOT, '.env'));
const logger = createLogger();

if (!process.env.SESSION_SECRET) {
  if (process.env.NODE_ENV === 'production') { logger.error('SESSION_SECRET is required in production'); process.exit(1); }
  process.env.SESSION_SECRET = randomBytes(32).toString('base64url');
  logger.warn('SESSION_SECRET not set – using a random one; sessions reset on restart');
}

const store = new FileStore({ file: process.env.DATA_FILE || join(ROOT, 'data', 'growthops.json') });
const app = createApp({ store, logger });
const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';

app.server.listen(port, host, () => {
  logger.info('GrowthOps listening', { url: `http://${host}:${port}`, environments: app.policy.allowedEnvironments, users: store.users.size });
  if (!store.users.size) logger.warn('No users yet – run: npm run seed:demo  or  npm run user:create');
  if (!app.policy.allowedEnvironments.includes('TEST')) logger.warn('Booking.com TEST is not configured – MANUAL ACTION REQUIRED: set BOOKINGCOM_CLIENT_ID / BOOKINGCOM_CLIENT_SECRET / BOOKINGCOM_TEST_PROPERTY_ID');
  app.scheduler.start();
});

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { await app.close(); process.exit(0); });
