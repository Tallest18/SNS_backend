import { Router } from 'express';
import { limits } from '../../middleware/rate-limit.js';
import { requirePermission } from '../../middleware/roles.js';
import * as controller from './media.controller.js';

/** /api/v1/admin/media: signed uploads for admins only (Section 3A.4). */
export function adminMediaRoutes(): Router {
  const router = Router();
  router.post(
    '/flyer-signature',
    limits.sensitive(),
    requirePermission('events:write'),
    controller.flyerSignature,
  );
  router.post(
    '/brand-signature',
    limits.sensitive(),
    requirePermission('settings:write'),
    controller.brandSignature,
  );
  return router;
}
