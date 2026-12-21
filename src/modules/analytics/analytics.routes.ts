import { Router } from 'express';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import { requirePermission } from '../../middleware/roles.js';
import * as controller from './analytics.controller.js';

const MINUTE = 60_000;

/**
 * /api/v1/public/analytics: page views and share taps from the website (no login).
 * Generous because many guests share one mobile network address; a visit is a few calls.
 */
export function publicAnalyticsRoutes(): Router {
  const router = Router();
  router.post(
    '/',
    createRateLimiter({ name: 'analytics', windowMs: 5 * MINUTE, limit: 600 }),
    controller.track,
  );
  return router;
}

/** /api/v1/admin/analytics: Owner + Admin (`analytics:read`). */
export function adminAnalyticsRoutes(): Router {
  const router = Router();
  router.use(requirePermission('analytics:read'));
  router.get('/overview', controller.overview);
  router.get('/events/:id', controller.eventReport);
  router.get('/editions', controller.editions);
  return router;
}
