import { Router } from 'express';
import { requireContact } from '../../middleware/auth.js';
import { createRateLimiter, limits } from '../../middleware/rate-limit.js';
import { requirePermission } from '../../middleware/roles.js';
import * as controller from './referrals.controller.js';

const MINUTE = 60_000;

/** /api/v1/public/referrals: link clicks and the opt-in leaderboard (no login). */
export function publicReferralRoutes(): Router {
  const router = Router();
  router.post(
    '/click',
    createRateLimiter({ name: 'referral-click', windowMs: 15 * MINUTE, limit: 30 }),
    controller.click,
  );
  router.get('/leaderboard/:slug', controller.leaderboard);
  return router;
}

/**
 * /api/v1/public/share-cards/:id?k=: the data behind a guest's share card (the share key is the credential).
 * The website draws the card image on its own server, so most of these calls come from ONE address
 * (the web server's). The limit is generous for that reason; the 24-character key (an HMAC, ~144 bits)
 * is what stops guessing.
 */
export function shareCardRoutes(): Router {
  const router = Router();
  router.get(
    '/:id',
    createRateLimiter({ name: 'share-card', windowMs: 15 * MINUTE, limit: 600, securityEvent: true }),
    controller.shareCard,
  );
  return router;
}

/** /api/v1/me/referral: the signed-in guest's link, progress and leaderboard choice. */
export function myReferralRoutes(): Router {
  const router = Router();
  router.use(requireContact);
  router.get('/', controller.mine);
  router.put(
    '/',
    createRateLimiter({ name: 'my-referral', windowMs: 15 * MINUTE, limit: 20 }),
    controller.updateMine,
  );
  return router;
}

/** /api/v1/promoter: a promoter's own dashboard (never anyone else's). */
export function promoterRoutes(): Router {
  const router = Router();
  router.get('/me', requirePermission('promoter:self'), controller.promoterMe);
  return router;
}

/** /api/v1/admin/referrals: rewards and flagged referrals for review, promoters, per-party rules. */
export function adminReferralRoutes(): Router {
  const router = Router();
  const manage = requirePermission('referrals:manage');
  router.get('/rewards', manage, controller.listRewards);
  router.post('/rewards/:id/decision', limits.sensitive(), manage, controller.decideReward);
  router.get('/flagged', manage, controller.listFlagged);
  router.post('/flagged/:id/decision', limits.sensitive(), manage, controller.decideFlagged);
  router.get('/promoters', manage, controller.listPromoters);
  router.patch('/promoters/:id', limits.sensitive(), manage, controller.updatePromoter);
  router.get('/events/:id', manage, controller.eventSummary);
  router.put('/events/:id/rule', limits.sensitive(), manage, controller.setEventRule);
  return router;
}
