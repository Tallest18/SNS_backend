import { Router } from 'express';
import { ensureDevice } from '../../middleware/device.js';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import { requireTurnstile, type TurnstileVerifier } from '../../middleware/turnstile.js';
import * as controller from './checkout.controller.js';

const MINUTE = 60_000;

/** /api/v1/checkout: public (guest checkout), rate-limited, Turnstile on the step that holds tickets. */
export function checkoutRoutes(options: { turnstile: TurnstileVerifier }): Router {
  const router = Router();
  router.post(
    '/quote',
    createRateLimiter({ name: 'checkout-quote', windowMs: 15 * MINUTE, limit: 120 }),
    controller.quote(options.turnstile),
  );
  router.post(
    '/unlock',
    createRateLimiter({ name: 'checkout-unlock', windowMs: 15 * MINUTE, limit: 30, securityEvent: true }),
    controller.unlock(options.turnstile),
  );
  router.post(
    '/',
    createRateLimiter({ name: 'checkout', windowMs: 15 * MINUTE, limit: 20, securityEvent: true }),
    requireTurnstile(options.turnstile),
    // Referral-fraud signal: which phone/browser bought (a random cookie, hashed).
    ensureDevice,
    controller.create(options.turnstile),
  );
  // The success page polls every few seconds for up to a few minutes.
  router.get(
    '/orders/:reference',
    createRateLimiter({ name: 'order-status', windowMs: 5 * MINUTE, limit: 200 }),
    controller.status,
  );
  return router;
}
