import { Router } from 'express';
import { limits } from '../../middleware/rate-limit.js';
import { requirePermission } from '../../middleware/roles.js';
import * as controller from './venues.controller.js';

/** /api/v1/admin/venues: Owner + Admin. */
export function adminVenueRoutes(): Router {
  const router = Router();
  router.get('/', requirePermission('events:read'), controller.list);
  router.post('/', limits.sensitive(), requirePermission('events:write'), controller.create);
  router.patch('/:id', limits.sensitive(), requirePermission('events:write'), controller.update);
  return router;
}
