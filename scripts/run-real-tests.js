// Cross-platform runner (works in Windows cmd/PowerShell): enables the real Booking.com suite.
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDotEnv } from '../server/env.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
loadDotEnv(join(ROOT, '.env'));
const r = spawnSync(process.execPath, ['--test', join(ROOT, 'tests', 'bookingcom-real.integration.test.js')], {
  stdio: 'inherit', env: { ...process.env, RUN_BOOKING_COM_REAL_TESTS: 'true' },
});
process.exit(r.status ?? 1);
