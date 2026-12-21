import { Router } from 'express';
import { createRateLimiter, limits } from '../../middleware/rate-limit.js';
import { requirePermission } from '../../middleware/roles.js';
import * as controller from './feedback.controller.js';

const MINUTE = 60_000;

/** /api/v1/public/feedback: the personal link from the thank-you message is the proof. */
export function publicFeedbackRoutes(): Router {
  const router = Router();
  router.use(createRateLimiter({ name: 'feedback', windowMs: 15 * MINUTE, limit: 60, securityEvent: true }));
  router.get('/:token', controller.getForm);
  router.post('/:token', controller.save);
  return router;
}

/** /api/v1/public/testimonials: approved comments, with the guest's permission. */
export function publicTestimonialRoutes(): Router {
  const router = Router();
  router.get('/', controller.publicList);
  return router;
}

/** /api/v1/admin/testimonials: Owner + Admin (`gallery:manage`, the same team as the photos). */
export function adminTestimonialRoutes(): Router {
  const router = Router();
  router.use(requirePermission('gallery:manage'));
  router.get('/', controller.list);
  router.post('/:id', limits.sensitive(), controller.decide);
  return router;
}
