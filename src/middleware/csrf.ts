/**
 * Cross-site request forgery (CSRF) protection.
 *
 * 1. `originGuard` (global): a state-changing request that carries an Origin header must come
 *    from an allowed web origin, and browsers' Sec-Fetch-Site must not say "cross-site".
 *    Server-to-server calls (webhooks) send no Origin and are unaffected.
 * 2. `requireCsrf` (on cookie-authenticated endpoints: refresh, logout): double-submit token.
 *    The value in the readable `sns_csrf` cookie must match the `X-CSRF-Token` header.
 *    Combined with SameSite=Strict cookies.
 *
 * Endpoints authenticated by the Bearer access token are not CSRF-able: browsers never attach
 * that header automatically.
 */
import type { RequestHandler } from 'express';
import { COOKIE_NAMES, CSRF_HEADER } from '../config/constants.js';
import { config } from '../config/env.js';
import { safeEqual } from '../lib/crypto.js';
import { Errors } from '../lib/errors.js';
import { clientIp } from '../lib/request.js';
import { recordSecurityEvent } from '../lib/security-events.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const originGuard: RequestHandler = async (req, _res, next) => {
  if (SAFE_METHODS.has(req.method)) return next();
  const origin = req.get('origin');
  const fetchSite = req.get('sec-fetch-site');
  const badOrigin = origin !== undefined && origin !== 'null' && !config.corsOrigins.includes(origin);
  const nullOrigin = origin === 'null';
  if (badOrigin || nullOrigin || fetchSite === 'cross-site') {
    await recordSecurityEvent('CSRF_FAILED', 'WARN', {
      ip: clientIp(req),
      details: { reason: 'origin', path: req.path, fetchSite: fetchSite ?? null },
    });
    throw Errors.csrf();
  }
  next();
};

export const requireCsrf: RequestHandler = async (req, _res, next) => {
  const cookieToken: unknown = (req.cookies as Record<string, unknown> | undefined)?.[COOKIE_NAMES.csrf];
  const headerToken = req.get(CSRF_HEADER);
  if (
    typeof cookieToken !== 'string' ||
    !headerToken ||
    cookieToken.length < 16 ||
    !safeEqual(cookieToken, headerToken)
  ) {
    // A signed-out visitor (no session cookies, no token) has nothing to forge: refuse quietly.
    // Anything carrying a session cookie or a token without a match is recorded as an attempt.
    const cookies = (req.cookies as Record<string, unknown> | undefined) ?? {};
    const looksLikeAttempt =
      cookieToken !== undefined || Boolean(headerToken) || cookies[COOKIE_NAMES.refreshToken] !== undefined;
    if (looksLikeAttempt) {
      await recordSecurityEvent('CSRF_FAILED', 'WARN', {
        ip: clientIp(req),
        details: { reason: 'token', path: req.path },
      });
    }
    throw Errors.csrf();
  }
  next();
};
