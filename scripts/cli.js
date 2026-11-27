/**
 * GrowthOps admin CLI (writes directly to the data file; stop the server first).
 *
 *   node scripts/cli.js create-user --email you@hotel.com --password '...' --org "My Hotels" [--property "Hotel One"] [--role owner]
 *   node scripts/cli.js add-property --org-id <uuid> --name "Hotel Two"
 *   node scripts/cli.js seed-demo [--password '...']
 *
 * seed-demo creates two separate demo organizations (for trying tenant
 * isolation) with one property and one owner each. No Booking.com data is
 * created; connect a MOCK or TEST integration from the dashboard.
 */
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { loadDotEnv } from '../server/env.js';
import { FileStore } from '../server/store/FileStore.js';
import { hashPassword } from '../server/auth/session.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
loadDotEnv(join(ROOT, '.env'));

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) { out[argv[i].slice(2)] = argv[i + 1]; i++; } else out._.push(argv[i]);
  }
  return out;
}

const a = args(process.argv.slice(2));
const store = new FileStore({ file: process.env.DATA_FILE || join(ROOT, 'data', 'growthops.json') });
const fail = (m) => { console.error(m); process.exit(1); };

switch (a._[0]) {
  case 'create-user': {
    if (!a.email || !a.password || !(a.org || a['org-id'])) fail('usage: create-user --email E --password P (--org NAME | --org-id ID) [--property NAME] [--role owner|admin|member]');
    let orgId = a['org-id'];
    if (!orgId) {
      orgId = store.seedOrganization({ name: a.org }).id;
      if (a.property) store.seedProperty({ organizationId: orgId, name: a.property });
    } else if (!store.organizations.has(orgId)) fail('unknown --org-id');
    const role = a.role ?? 'owner';
    if (!['owner', 'admin', 'member'].includes(role)) fail('role must be owner|admin|member');
    const existing = store.findUserByEmail(a.email);
    if (existing) {
      existing.memberships.push({ organizationId: orgId, role });
      store.markDirty();
      console.log(`Added ${a.email} to organization ${orgId} as ${role}`);
    } else {
      store.addUser({ email: a.email, passwordHash: hashPassword(a.password), memberships: [{ organizationId: orgId, role }] });
      console.log(`Created ${a.email} (${role}) in organization ${orgId}`);
    }
    break;
  }
  case 'add-property': {
    if (!a['org-id'] || !a.name) fail('usage: add-property --org-id ID --name NAME');
    const p = store.seedProperty({ organizationId: a['org-id'], name: a.name });
    console.log(`Created property ${p.id}`);
    break;
  }
  case 'seed-demo': {
    if (store.findUserByEmail('owner-a@demo.growthops.local')) fail('demo data already present');
    const password = a.password ?? randomBytes(9).toString('base64url');
    for (const [suffix, hotel] of [['a', 'Seaside Demo Hotel'], ['b', 'Mountain Demo Lodge']]) {
      const org = store.seedOrganization({ name: `Demo Org ${suffix.toUpperCase()}` });
      store.seedProperty({ organizationId: org.id, name: hotel });
      store.addUser({ email: `owner-${suffix}@demo.growthops.local`, passwordHash: hashPassword(password.length >= 10 ? password : `${password}-demo-pw`), memberships: [{ organizationId: org.id, role: 'owner' }] });
    }
    console.log('Demo organizations created (DEMO DATA – not real hotels):');
    console.log('  owner-a@demo.growthops.local');
    console.log('  owner-b@demo.growthops.local');
    console.log(`  password: ${password.length >= 10 ? password : `${password}-demo-pw`}   (shown once; not stored in plain text)`);
    break;
  }
  default:
    fail('commands: create-user | add-property | seed-demo');
}
store.flush();
