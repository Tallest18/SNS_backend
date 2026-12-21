import { Router } from 'express';
import { createRateLimiter, limits } from '../../middleware/rate-limit.js';
import { requirePermission, requireStepUp } from '../../middleware/roles.js';
import * as controller from './broadcasts.controller.js';

const MINUTE = 60_000;

/** /api/v1/admin/message-templates: Owner + Admin. */
export function adminTemplateRoutes(): Router {
  const router = Router();
  router.use(requirePermission('broadcasts:send'));
  router.get('/', controller.listTemplates);
  router.post('/', limits.sensitive(), controller.createTemplate);
  router.put('/:id', limits.sensitive(), controller.updateTemplate);
  router.delete('/:id', limits.sensitive(), controller.deleteTemplate);
  return router;
}

/** /api/v1/admin/broadcasts: Owner + Admin. Sending needs a fresh 2FA check. */
export function adminBroadcastRoutes(): Router {
  const router = Router();
  router.use(requirePermission('broadcasts:send'));
  router.get('/', controller.list);
  router.post('/', limits.sensitive(), controller.create);
  router.get('/:id', controller.detail);
  router.patch('/:id', limits.sensitive(), controller.update);
  router.delete('/:id', limits.sensitive(), controller.remove);
  router.post(
    '/:id/test',
    createRateLimiter({ name: 'broadcast-test', windowMs: 60 * MINUTE, limit: 10 }),
    controller.test,
  );
  router.post('/:id/send', limits.sensitive(), requireStepUp, controller.send);
  router.post('/:id/cancel', limits.sensitive(), controller.cancel);
  return router;
}

/** /api/v1/public/clicks/:token: a page reports that it was opened from a broadcast. */
export function publicClickRoutes(): Router {
  const router = Router();
  router.post(
    '/:token',
    createRateLimiter({ name: 'clicks', windowMs: MINUTE, limit: 30 }),
    controller.click,
  );
  return router;
}
