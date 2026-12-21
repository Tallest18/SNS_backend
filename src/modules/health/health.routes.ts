import { Router } from 'express';
import * as controller from './health.controller.js';

export function healthRoutes(): Router {
  const router = Router();
  router.get('/health', controller.health);
  return router;
}
