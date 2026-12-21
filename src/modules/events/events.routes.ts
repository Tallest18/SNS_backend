import { Router } from 'express';
import { createRateLimiter, limits } from '../../middleware/rate-limit.js';
import { requirePermission } from '../../middleware/roles.js';
import * as controller from './events.controller.js';

/** /api/v1/public/events: no login; only published data, see events-public.service.ts. */
export function publicEventRoutes(): Router {
  const router = Router();
  router.get('/', controller.listPublic);
  router.get('/:slug', controller.getPublic);
  router.get('/:slug/availability', controller.availability);
  return router;
}

/** /api/v1/admin/events: Owner + Admin. */
export function adminEventRoutes(): Router {
  const router = Router();
  router.get('/', requirePermission('events:read'), controller.listAdmin);
  router.get('/:id', requirePermission('events:read'), controller.getAdmin);
  router.post('/', limits.sensitive(), requirePermission('events:write'), controller.create);
  router.patch('/:id', limits.sensitive(), requirePermission('events:write'), controller.update);
  router.post('/:id/status', limits.sensitive(), requirePermission('events:write'), controller.setStatus);
  router.delete('/:id', limits.sensitive(), requirePermission('events:write'), controller.remove);
  // Kill switch: no step-up on purpose, pausing must be instant.
  router.post('/:id/pause-sales', requirePermission('sales:pause'), controller.pause);
  router.post('/:id/resume-sales', limits.sensitive(), requirePermission('sales:pause'), controller.resume);
  // Door team: who may scan tickets for this party.
  router.get('/:id/staff', requirePermission('events:write'), controller.listStaff);
  router.post('/:id/staff', limits.sensitive(), requirePermission('events:write'), controller.assignStaff);
  router.delete(
    '/:id/staff/:userId',
    limits.sensitive(),
    requirePermission('events:write'),
    controller.unassignStaff,
  );
  // Guest list for the door or the venue (CSV, or JSON for the printable PDF view). Audited.
  router.get(
    '/:id/guest-list',
    createRateLimiter({ name: 'guest-list', windowMs: 60 * 60_000, limit: 30, securityEvent: true }),
    requirePermission('orders:read'),
    controller.guestList,
  );
  return router;
}
