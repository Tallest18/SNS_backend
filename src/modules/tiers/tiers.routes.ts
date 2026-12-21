import { Router } from 'express';
import { limits } from '../../middleware/rate-limit.js';
import { requirePermission } from '../../middleware/roles.js';
import * as controller from './tiers.controller.js';

/** Mounted at /api/v1/admin. Owner + Admin (`events:write`). */
export function adminTierRoutes(): Router {
  const router = Router();
  router.post(
    '/events/:eventId/tiers',
    limits.sensitive(),
    requirePermission('events:write'),
    controller.create,
  );
  router.patch('/tiers/:id', limits.sensitive(), requirePermission('events:write'), controller.update);
  router.delete('/tiers/:id', limits.sensitive(), requirePermission('events:write'), controller.remove);
  return router;
}
