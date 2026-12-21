import { Router } from 'express';
import { createRateLimiter, limits } from '../../middleware/rate-limit.js';
import { requirePermission } from '../../middleware/roles.js';
import { requireTurnstile, type TurnstileVerifier } from '../../middleware/turnstile.js';
import * as controller from './waitlist.controller.js';

const MINUTE = 60_000;

/** /api/v1/public/waitlist/:slug: "Notify me" (Turnstile + per-IP limit). */
export function publicWaitlistRoutes(options: { turnstile: TurnstileVerifier }): Router {
  const router = Router();
  router.post(
    '/:slug',
    createRateLimiter({ name: 'waitlist', windowMs: 60 * MINUTE, limit: 10, securityEvent: true }),
    requireTurnstile(options.turnstile),
    controller.join,
  );
  return router;
}

/** /api/v1/admin/waitlist/:eventId: Owner + Admin. */
export function adminWaitlistRoutes(): Router {
  const router = Router();
  router.get('/:eventId', requirePermission('audience:read'), controller.list);
  router.post(
    '/:eventId/notify',
    limits.sensitive(),
    requirePermission('broadcasts:send'),
    controller.notify,
  );
  router.delete(
    '/:eventId/entries/:entryId',
    limits.sensitive(),
    requirePermission('audience:write'),
    controller.remove,
  );
  return router;
}
