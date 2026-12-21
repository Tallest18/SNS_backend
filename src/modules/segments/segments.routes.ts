import { Router } from 'express';
import { limits } from '../../middleware/rate-limit.js';
import { requirePermission } from '../../middleware/roles.js';
import * as controller from './segments.controller.js';

/** /api/v1/admin/segments: Owner + Admin. */
export function adminSegmentRoutes(): Router {
  const router = Router();
  router.get('/', requirePermission('audience:read'), controller.list);
  router.post('/preview', requirePermission('audience:read'), controller.preview);
  router.post('/', limits.sensitive(), requirePermission('audience:write'), controller.create);
  router.patch('/:id', limits.sensitive(), requirePermission('audience:write'), controller.update);
  router.delete('/:id', limits.sensitive(), requirePermission('audience:write'), controller.remove);
  return router;
}
