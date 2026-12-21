import { Router } from 'express';
import { limits } from '../../middleware/rate-limit.js';
import { requirePermission } from '../../middleware/roles.js';
import * as controller from './settings.controller.js';

/** GET /api/v1/public/site */
export function publicSiteRoutes(): Router {
  const router = Router();
  router.get('/', controller.publicSite);
  return router;
}

/** /api/v1/admin/settings: Owner + Admin (`settings:write`). */
export function adminSettingsRoutes(): Router {
  const router = Router();
  router.get('/brand', requirePermission('settings:write'), controller.getBrand);
  router.patch('/brand', limits.sensitive(), requirePermission('settings:write'), controller.updateBrand);
  // Referral reward rule + share card headline (Phase 5).
  router.get('/growth', requirePermission('settings:write'), controller.getGrowth);
  router.put('/growth', limits.sensitive(), requirePermission('settings:write'), controller.updateGrowth);
  // Look: colours, headline font, logo; and sponsor logos for the home page (Phase 8).
  router.get('/look', requirePermission('settings:write'), controller.getLook);
  router.put('/look', limits.sensitive(), requirePermission('settings:write'), controller.updateLook);
  router.get('/sponsors', requirePermission('settings:write'), controller.getSponsors);
  router.put('/sponsors', limits.sensitive(), requirePermission('settings:write'), controller.updateSponsors);
  // Who pays the card fee: a billing setting, so changing it is Owner only.
  router.get('/fees', requirePermission('settings:write'), controller.getFees);
  router.put('/fees', limits.sensitive(), requirePermission('settings:billing'), controller.updateFees);
  // Connected services (on/off and test/live only, never a key).
  router.get('/integrations', requirePermission('settings:write'), controller.integrations);
  return router;
}
