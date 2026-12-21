import { Router } from 'express';
import { requirePermission } from '../../middleware/roles.js';
import * as controller from './audit.controller.js';

/** Owner + Admin (`audit:read`). */
export function auditRoutes(): Router {
  const router = Router();
  router.use(requirePermission('audit:read'));
  router.get('/', controller.listAudit);
  router.get('/security-events', controller.listSecurityEvents);
  return router;
}
