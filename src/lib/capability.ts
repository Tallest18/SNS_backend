/**
 * Capability keys: short HMACs put in links we send out (ticket link, share card, unsubscribe,
 * feedback). A key only works for one purpose and one record, can't be guessed (144 bits) and needs
 * no database column. The purpose is part of the hash, so a key for one kind of link never opens
 * another.
 */
import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { env } from '../config/env.js';
import { safeEqual } from './crypto.js';

export function capability(purpose: string, ...parts: (string | number)[]): string {
  return createHmac('sha256', env.HASH_PEPPER)
    .update(`sns:${purpose}:${parts.join(':')}`)
    .digest()
    .subarray(0, 18)
    .toString('base64url');
}

/** Constant-time check of a key someone sent against the one we expect. */
export function isCapability(key: unknown, expected: string): boolean {
  return typeof key === 'string' && key.length === 24 && safeEqual(key, expected);
}

/** The shape of a key in a URL or body. */
export const capabilityKeySchema = z.string().regex(/^[A-Za-z0-9_-]{24}$/);
