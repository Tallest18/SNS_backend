import { Router } from 'express';
import { limits } from '../../middleware/rate-limit.js';
import { requirePermission } from '../../middleware/roles.js';
import * as controller from './promo.controller.js';

/** /api/v1/admin/promo-codes: Owner + Admin (`promo:manage`). */
export function adminPromoRoutes(): Router {
  const router = Router();
  const manage = requirePermission('promo:manage');
  router.get('/', manage, controller.list);
  router.get('/:id', manage, controller.get);
  router.post('/', limits.sensitive(), manage, controller.create);
  router.patch('/:id', limits.sensitive(), manage, controller.update);
  router.delete('/:id', limits.sensitive(), manage, controller.remove);
  return router;
}
