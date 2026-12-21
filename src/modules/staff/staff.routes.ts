import { Router } from 'express';
import { limits } from '../../middleware/rate-limit.js';
import { requirePermission, requireStepUp } from '../../middleware/roles.js';
import * as controller from './staff.controller.js';

/** Owner only (`staff:manage`). Mutations also need a 2FA step-up within the last 5 minutes. */
export function staffRoutes(): Router {
  const router = Router();
  router.use(requirePermission('staff:manage'));

  router.get('/', controller.list);
  router.post('/', limits.sensitive(), requireStepUp, controller.create);
  router.patch('/:id', limits.sensitive(), requireStepUp, controller.update);
  router.post('/:id/revoke-sessions', limits.sensitive(), requireStepUp, controller.revokeSessions);
  return router;
}
