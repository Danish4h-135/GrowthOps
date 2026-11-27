/**
 * Credential handling.
 *
 * Booking.com machine accounts belong to the Connectivity Partner (GrowthOps),
 * not to each hotel, so the default is ONE platform credential set per
 * environment, read from server-side env vars. Tenants never see or supply it.
 *
 * If a future provider needs per-integration secrets, store them encrypted with
 * encryptSecret() in `ota_integration_credentials` (service-role only, no RLS
 * read policy for authenticated users) and decrypt only inside the adapter
 * factory on the server.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { OtaError, ErrorCategory } from './errors.js';

function keyFrom(b64) {
  const key = Buffer.from(String(b64 ?? ''), 'base64');
  if (key.length !== 32) throw new OtaError(ErrorCategory.CONFIGURATION, { detail: 'OTA_CREDENTIALS_ENCRYPTION_KEY must be 32 bytes base64' });
  return key;
}

/** AES-256-GCM. Returns "v1:<iv>:<tag>:<ciphertext>" (base64 parts). `aad` binds the blob to an integration id. */
export function encryptSecret(plaintext, keyB64, aad) {
  const key = keyFrom(keyB64);
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  if (aad) c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(String(plaintext), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), ct.toString('base64')].join(':');
}

export function decryptSecret(blob, keyB64, aad) {
  const [v, iv, tag, ct] = String(blob).split(':');
  if (v !== 'v1' || !iv || !tag || !ct) throw new OtaError(ErrorCategory.CONFIGURATION, { detail: 'unrecognised credential blob' });
  const d = createDecipheriv('aes-256-gcm', keyFrom(keyB64), Buffer.from(iv, 'base64'));
  if (aad) d.setAAD(Buffer.from(aad));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  try {
    return Buffer.concat([d.update(Buffer.from(ct, 'base64')), d.final()]).toString('utf8');
  } catch {
    throw new OtaError(ErrorCategory.CONFIGURATION, { detail: 'credential decryption failed' });
  }
}
