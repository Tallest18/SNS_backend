/**
 * Small, audited crypto helpers. Everything security-sensitive goes through here so the
 * primitives are chosen once: SHA-256 for high-entropy tokens, HMAC-SHA256 (with a server-side
 * pepper) for low-entropy values like 6-digit codes and phone numbers, AES-256-GCM for secrets
 * at rest, and constant-time comparison everywhere.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';
import { env } from '../config/env.js';

const encryptionKey = Buffer.from(env.DATA_ENCRYPTION_KEY, 'base64');

/** URL-safe random token, e.g. refresh tokens and invite tokens (256 bits by default). */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString('base64url');
}

/** Uniformly random numeric code, e.g. "048213". */
export function randomDigits(length: number): string {
  let out = '';
  for (let i = 0; i < length; i += 1) out += randomInt(0, 10).toString();
  return out;
}

/** Uniformly random code from an alphabet (no modulo bias: crypto.randomInt is unbiased). */
export function randomFromAlphabet(length: number, alphabet: string): string {
  let out = '';
  for (let i = 0; i < length; i += 1) out += alphabet[randomInt(0, alphabet.length)];
  return out;
}

/** Unambiguous alphabet for human-typed codes (no 0/O, 1/I/L). */
export const HUMAN_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** SHA-256 hex. Only for HIGH-entropy inputs (random tokens). */
export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** HMAC-SHA256 hex with the server pepper. Use for low-entropy values (OTP codes, phone numbers). */
export function pepperedHash(value: string): string {
  return createHmac('sha256', env.HASH_PEPPER).update(value).digest('hex');
}

/** Constant-time string comparison. */
export function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    // Compare against itself so the call still takes comparable time.
    timingSafeEqual(bufA, bufA);
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

/** AES-256-GCM encrypt → "v1.<iv>.<tag>.<ciphertext>" (base64url parts). */
export function encryptSecret(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', iv.toString('base64url'), tag.toString('base64url'), ciphertext.toString('base64url')].join(
    '.',
  );
}

/** Decrypts `encryptSecret` output. Throws if the payload was tampered with. */
export function decryptSecret(payload: string): string {
  const [version, ivPart, tagPart, dataPart] = payload.split('.');
  if (version !== 'v1' || !ivPart || !tagPart || dataPart === undefined) {
    throw new Error('Unsupported encrypted payload');
  }
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey, Buffer.from(ivPart, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(dataPart, 'base64url')), decipher.final()]).toString(
    'utf8',
  );
}

/** Encrypts a JSON value (used for job payloads that contain secrets, e.g. OTP codes). */
export function sealJson(value: unknown): string {
  return encryptSecret(JSON.stringify(value));
}

export function unsealJson<T>(sealed: string): T {
  return JSON.parse(decryptSecret(sealed)) as T;
}
