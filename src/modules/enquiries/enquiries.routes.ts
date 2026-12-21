import { Router } from 'express';
import { createRateLimiter, limits } from '../../middleware/rate-limit.js';
import { requirePermission } from '../../middleware/roles.js';
import { requireTurnstile, type TurnstileVerifier } from '../../middleware/turnstile.js';
import * as controller from './enquiries.controller.js';

/** /api/v1/public/enquiries: the partner / booking form (Turnstile + per-IP limit). */
export function publicEnquiryRoutes(options: { turnstile: TurnstileVerifier }): Router {
  const router = Router();
  router.post(
    '/',
    createRateLimiter({ name: 'enquiry', windowMs: 60 * 60_000, limit: 5, securityEvent: true }),
    requireTurnstile(options.turnstile),
    controller.create,
  );
  return router;
}

/** /api/v1/admin/enquiries: Owner + Admin (`enquiries:manage`). */
export function adminEnquiryRoutes(): Router {
  const router = Router();
  router.use(requirePermission('enquiries:manage'));
  router.get('/', controller.list);
  router.patch('/:id', limits.sensitive(), controller.update);
  router.delete('/:id', limits.sensitive(), controller.remove);
  return router;
}
