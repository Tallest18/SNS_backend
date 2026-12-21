import { Router } from 'express';
import { requireContact } from '../../middleware/auth.js';
import { limits } from '../../middleware/rate-limit.js';
import { requirePermission } from '../../middleware/roles.js';
import * as controller from './loyalty.controller.js';

/** /api/v1/admin/loyalty: Owner + Admin (`loyalty:manage`). */
export function adminLoyaltyRoutes(): Router {
  const router = Router();
  router.use(requirePermission('loyalty:manage'));
  router.get('/', controller.getProgramme);
  router.put('/rules', limits.sensitive(), controller.updateRules);
  router.post('/tiers', limits.sensitive(), controller.createTier);
  router.patch('/tiers/:id', limits.sensitive(), controller.updateTier);
  router.delete('/tiers/:id', limits.sensitive(), controller.deleteTier);
  router.get('/members/:contactId', controller.getMember);
  router.post('/members/:contactId/points', limits.sensitive(), controller.adjustPoints);
  return router;
}

/** /api/v1/me/loyalty: the signed-in guest's points, tier and perks. */
export function myLoyaltyRoutes(): Router {
  const router = Router();
  router.use(requireContact);
  router.get('/', controller.mine);
  router.get('/events/:slug', controller.myEventPerks);
  return router;
}
