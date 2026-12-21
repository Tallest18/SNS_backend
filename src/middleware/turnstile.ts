/**
 * Cloudflare Turnstile bot protection (OTP, checkout, waitlist and public forms).
 * Enabled whenever TURNSTILE_SECRET_KEY is set (required in production).
 */
import type { RequestHandler } from 'express';
import { config, env } from '../config/env.js';
import { Errors } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { clientIp } from '../lib/request.js';
import { recordSecurityEvent } from '../lib/security-events.js';

const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export interface TurnstileVerifier {
  enabled: boolean;
  verify(token: string, ip: string): Promise<boolean>;
}

/** The real verifier: server-side call to Cloudflare's siteverify endpoint. */
export const cloudflareTurnstile: TurnstileVerifier = {
  enabled: config.turnstileEnabled,
  async verify(token, ip) {
    if (!env.TURNSTILE_SECRET_KEY) return false;
    try {
      const body = new URLSearchParams({ secret: env.TURNSTILE_SECRET_KEY, response: token, remoteip: ip });
      const response = await fetch(VERIFY_URL, { method: 'POST', body, signal: AbortSignal.timeout(5000) });
      const result = (await response.json()) as { success?: boolean };
      return result.success === true;
    } catch (error) {
      // Fail closed: if Cloudflare can't be reached we don't let unverified requests through.
      logger.error({ err: error }, 'turnstile verification request failed');
      return false;
    }
  },
};

/** Middleware: requires a valid `turnstileToken` in the JSON body when Turnstile is enabled. */
export function requireTurnstile(verifier: TurnstileVerifier): RequestHandler {
  return async (req, _res, next) => {
    if (!verifier.enabled) return next();
    const token: unknown = (req.body as Record<string, unknown> | undefined)?.turnstileToken;
    const ip = clientIp(req);
    if (
      typeof token !== 'string' ||
      token.length === 0 ||
      token.length > 4096 ||
      !(await verifier.verify(token, ip))
    ) {
      await recordSecurityEvent('TURNSTILE_FAILED', 'INFO', { ip, details: { path: req.path } });
      throw Errors.turnstile();
    }
    next();
  };
}
