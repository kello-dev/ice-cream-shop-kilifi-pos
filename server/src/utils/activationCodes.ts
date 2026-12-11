import crypto from 'node:crypto';
import { env } from '../config/env.js';

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * Generates a 16-character Crockford Base32 activation code (80 bits of entropy),
 * formatted as XXXX-XXXX-XXXX-XXXX for readability.
 */
export function generateActivationCode(): { plaintext: string; normalized: string; hash: string } {
  const bytes = crypto.randomBytes(10); // 80 bits
  let value = BigInt(0);
  for (const b of bytes) {
    value = (value << BigInt(8)) | BigInt(b);
  }

  const chars: string[] = new Array(16);
  for (let i = 15; i >= 0; i--) {
    chars[i] = CROCKFORD_ALPHABET[Number(value & BigInt(31))];
    value >>= BigInt(5);
  }

  const normalized = chars.join('');
  const plaintext = `${normalized.slice(0, 4)}-${normalized.slice(4, 8)}-${normalized.slice(8, 12)}-${normalized.slice(12, 16)}`;
  return {
    plaintext,
    normalized,
    hash: hashActivationCode(normalized),
  };
}

/**
 * Normalizes a user-supplied Crockford Base32 activation code.
 * Strips hyphens/spaces, uppercases, maps O->0 and I/L->1, and validates 16 chars.
 */
export function normalizeActivationCode(input: string): string | null {
  const cleaned = String(input || '')
    .toUpperCase()
    .replace(/[\s-]+/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');

  if (cleaned.length !== 16) return null;
  for (const ch of cleaned) {
    if (!CROCKFORD_ALPHABET.includes(ch)) return null;
  }
  return cleaned;
}

export function hashActivationCode(normalizedCode: string): string {
  return crypto.createHash('sha256').update(normalizedCode, 'utf8').digest('hex');
}

function resolveRecoveryKey(): Buffer {
  const raw = (process.env.ACTIVATION_RECOVERY_KEY ?? env.activationRecoveryKey ?? '').trim();
  if (!raw) {
    throw new Error('ACTIVATION_RECOVERY_KEY is not configured on the central server.');
  }
  if (/^[0-9a-f]{64}$/i.test(raw)) {
    return Buffer.from(raw, 'hex');
  }
  const b64 = Buffer.from(raw, 'base64');
  if (b64.length === 32) {
    return b64;
  }
  throw new Error('ACTIVATION_RECOVERY_KEY must be a 32-byte hex (64 chars) or base64 key.');
}

export interface RecoveryAadContext {
  codeId: string;
  deviceId: string;
  requestId: string;
}

export function encryptRecoveryToken(deviceToken: string, ctx: RecoveryAadContext): string {
  const key = resolveRecoveryKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${ctx.codeId}:${ctx.deviceId}:${ctx.requestId}`, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(deviceToken, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptRecoveryToken(payload: string, ctx: RecoveryAadContext): string {
  const key = resolveRecoveryKey();
  const parts = String(payload || '').split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Invalid recovery token payload format.');
  }
  const [, ivHex, tagHex, dataHex] = parts;
  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  const data = Buffer.from(dataHex, 'hex');
  if (iv.length !== 12 || tag.length !== 16 || data.length === 0) {
    throw new Error('Invalid recovery token cryptographic parameters.');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(`${ctx.codeId}:${ctx.deviceId}:${ctx.requestId}`, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}
