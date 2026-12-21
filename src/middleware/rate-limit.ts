/**
 * Rate limiting (express-rate-limit). Counters live in Redis when available so limits hold across
 * every API instance; otherwise in memory (local dev and tests).
 *
 * Each call creates an independent limiter, so every app instance (and every test) starts clean.
 */
import type { Request, RequestHandler } from 'express';
import { ipKeyGenerator, rateLimit } from 'express-rate-limit';
import { RedisStore, type RedisReply } from 'rate-limit-redis';
import { Errors } from '../lib/errors.js';
import { clientIp } from '../lib/request.js';
import { getRateLimitRedis } from '../lib/redis.js';
import { recordSecurityEvent } from '../lib/security-events.js';

export interface LimiterOptions {
  /** Unique name, used as the Redis key prefix. */
  name: string;
  windowMs: number;
  limit: number;
  /** Custom key (e.g. per phone number). Defaults to the client IP (IPv6 /56 subnet). */
  key?: (req: Request) => string | undefined;
  /** Record a security event the first time a client goes over the limit in a window. */
  securityEvent?: boolean;
  /** Let requests through if the store (Redis) is down. Only for the broad global limiter. */
  failOpen?: boolean;
}

export function createRateLimiter(options: LimiterOptions): RequestHandler {
  const redis = getRateLimitRedis();
  const store = redis
    ? new RedisStore({
        prefix: `rl:${options.name}:`,
        sendCommand: (command: string, ...args: string[]) =>
          redis.call(command, ...args) as Promise<RedisReply>,
      })
    : undefined;

  return rateLimit({
    windowMs: options.windowMs,
    limit: options.limit,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    passOnStoreError: options.failOpen ?? false,
    ...(store ? { store } : {}),
    keyGenerator: (req) => {
      const custom = options.key?.(req);
      return custom ? `k:${custom}` : `ip:${ipKeyGenerator(clientIp(req))}`;
    },
    handler: (req, _res, next, limiterOptions) => {
      const info = (req as Request & { rateLimit?: { used: number; limit: number; resetTime?: Date } })
        .rateLimit;
      if (options.securityEvent && info && info.used === info.limit + 1) {
        void recordSecurityEvent('RATE_LIMITED', 'WARN', {
          ip: clientIp(req),
          details: { limiter: options.name, path: req.baseUrl + req.path },
        });
      }
      const retryAfter = info?.resetTime
        ? Math.max(1, Math.ceil((info.resetTime.getTime() - Date.now()) / 1000))
        : Math.ceil(limiterOptions.windowMs / 1000);
      next(Errors.rateLimited(retryAfter));
    },
  });
}

const MINUTE = 60_000;

/** The limits used across the API, in one place. */
export const limits = {
  /** Broad per-IP ceiling for the whole API. */
  global: () => createRateLimiter({ name: 'global', windowMs: MINUTE, limit: 300, failOpen: true }),
  /** Staff login + 2FA attempts per IP. */
  login: () => createRateLimiter({ name: 'login', windowMs: 15 * MINUTE, limit: 20, securityEvent: true }),
  mfa: () => createRateLimiter({ name: 'mfa', windowMs: 15 * MINUTE, limit: 20, securityEvent: true }),
  refresh: () => createRateLimiter({ name: 'refresh', windowMs: 5 * MINUTE, limit: 60 }),
  /** Attendee OTP sends per IP (per-destination limits are enforced in the OTP service). */
  otpRequest: () =>
    createRateLimiter({ name: 'otp-req', windowMs: 60 * MINUTE, limit: 10, securityEvent: true }),
  otpVerify: () =>
    createRateLimiter({ name: 'otp-verify', windowMs: 15 * MINUTE, limit: 30, securityEvent: true }),
  invite: () => createRateLimiter({ name: 'invite', windowMs: 15 * MINUTE, limit: 10, securityEvent: true }),
  /** Sensitive staff mutations. */
  sensitive: () => createRateLimiter({ name: 'sensitive', windowMs: 15 * MINUTE, limit: 60 }),
};
