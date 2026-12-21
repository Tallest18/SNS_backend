import { Router, type Request } from 'express';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import { requirePermission } from '../../middleware/roles.js';
import * as controller from './scan.controller.js';

const MINUTE = 60_000;

/** Per signed-in staff member, so a busy door behind one Wi-Fi IP isn't throttled as one person. */
const byUser = (req: Request) => (req.auth?.kind === 'user' ? `user:${req.auth.userId}` : undefined);

/** /api/v1/scan: the door scanner (door staff for their parties; Owner/Admin for any). */
export function scanRoutes(): Router {
  const router = Router();
  router.use(requirePermission('checkin:scan'));
  const scans = createRateLimiter({
    name: 'scan',
    windowMs: MINUTE,
    limit: 120,
    key: byUser,
    securityEvent: true,
  });
  const lookups = createRateLimiter({ name: 'scan-lookup', windowMs: MINUTE, limit: 60, key: byUser });

  router.get('/events', lookups, controller.events);
  router.get('/device', lookups, controller.device);
  router.post('/device', lookups, controller.registerDevice);
  router.post('/events/:eventId/check-in', scans, controller.checkIn);
  router.get('/events/:eventId/search', lookups, controller.search);
  router.get('/events/:eventId/stats', lookups, controller.stats);
  router.get('/events/:eventId/manifest', lookups, controller.manifest);
  router.post('/events/:eventId/sync', scans, controller.sync);
  return router;
}
