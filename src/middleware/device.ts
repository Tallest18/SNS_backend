/**
 * Device identification for staff security: a random, httpOnly, long-lived cookie.
 * Used to alert the host about logins from new devices, to bind 2FA challenges to the device that
 * entered the password, and (Phase 4) to register door-scanner devices.
 */
import type { RequestHandler } from 'express';
import { COOKIE_NAMES } from '../config/constants.js';
import { config, env } from '../config/env.js';
import { randomToken, sha256 } from '../lib/crypto.js';

const DEVICE_COOKIE_MAX_AGE_MS = 2 * 365 * 24 * 60 * 60 * 1000;
const DEVICE_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export const ensureDevice: RequestHandler = (req, res, next) => {
  const existing: unknown = (req.cookies as Record<string, unknown> | undefined)?.[COOKIE_NAMES.device];
  let key = typeof existing === 'string' && DEVICE_KEY_PATTERN.test(existing) ? existing : undefined;
  if (!key) {
    key = randomToken(32);
    res.cookie(COOKIE_NAMES.device, key, {
      httpOnly: true,
      secure: config.cookieSecure,
      sameSite: 'lax',
      path: '/',
      maxAge: DEVICE_COOKIE_MAX_AGE_MS,
      ...(env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {}),
    });
  }
  req.deviceKey = key;
  req.deviceHash = sha256(key);
  next();
};
