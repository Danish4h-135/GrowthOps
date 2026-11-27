/**
 * Minimal .env loader (no dependency). Real environment variables win over
 * the file. Values are never logged.
 */
import { readFileSync, existsSync } from 'node:fs';

export function loadDotEnv(file, target = process.env) {
  if (!existsSync(file)) return false;
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i <= 0) continue;
    const key = line.slice(0, i).trim();
    let val = line.slice(i + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    if (!(key in target)) target[key] = val;
  }
  return true;
}
