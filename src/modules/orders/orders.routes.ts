import { Router } from 'express';
import { limits } from '../../middleware/rate-limit.js';
import { requirePermission, requireStepUp } from '../../middleware/roles.js';
import * as controller from './orders.controller.js';

/** /api/v1/admin/orders: Owner + Admin (manual override: Owner only). */
export function adminOrderRoutes(): Router {
  const router = Router();
  router.get('/', requirePermission('orders:read'), controller.list);
  router.post('/comps', limits.sensitive(), requirePermission('orders:comp'), controller.comp);
  router.get('/:id', requirePermission('orders:read'), controller.get);
  router.post('/:id/resend', limits.sensitive(), requirePermission('orders:resend'), controller.resend);
  // Money leaves the account: a fresh 2FA confirmation is required.
  router.post(
    '/:id/refund',
    limits.sensitive(),
    requirePermission('orders:refund'),
    requireStepUp,
    controller.refund,
  );
  router.post(
    '/:id/override',
    limits.sensitive(),
    requirePermission('payments:override'),
    requireStepUp,
    controller.override,
  );
  return router;
}
