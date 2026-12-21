import { Router } from 'express';
import { limits } from '../../middleware/rate-limit.js';
import { requirePermission } from '../../middleware/roles.js';
import * as controller from './series.controller.js';

/** /api/v1/admin/series: Owner + Admin. */
export function adminSeriesRoutes(): Router {
  const router = Router();
  router.get('/', requirePermission('events:read'), controller.list);
  router.post('/', limits.sensitive(), requirePermission('events:write'), controller.create);
  return router;
}
