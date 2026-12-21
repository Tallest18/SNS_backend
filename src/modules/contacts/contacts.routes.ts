import express, { Router } from 'express';
import { requireContact } from '../../middleware/auth.js';
import { createRateLimiter, limits } from '../../middleware/rate-limit.js';
import { requirePermission, requireStepUp } from '../../middleware/roles.js';
import { requireTurnstile, type TurnstileVerifier } from '../../middleware/turnstile.js';
import * as controller from './contacts.controller.js';

const MINUTE = 60_000;

/** /api/v1/admin/contacts: Owner + Admin. */
export function adminContactRoutes(): Router {
  const router = Router();
  router.get('/', requirePermission('audience:read'), controller.list);
  // Bigger than the normal 100 kB JSON limit, so it is only parsed here, after the permission check.
  router.post(
    '/import',
    createRateLimiter({ name: 'audience-import', windowMs: 60 * MINUTE, limit: 20 }),
    requirePermission('audience:write'),
    express.text({ type: 'text/csv', limit: '2mb' }),
    controller.importCsv,
  );
  router.post(
    '/export',
    createRateLimiter({ name: 'audience-export', windowMs: 60 * MINUTE, limit: 5, securityEvent: true }),
    requirePermission('audience:export'),
    requireStepUp,
    controller.exportCsv,
  );
  router.get('/:id', requirePermission('audience:read'), controller.detail);
  router.patch('/:id', limits.sensitive(), requirePermission('audience:write'), controller.update);
  router.post('/:id/opt-out', limits.sensitive(), requirePermission('audience:write'), controller.optOut);
  router.post(
    '/:id/reveal',
    createRateLimiter({ name: 'contact-reveal', windowMs: 60 * MINUTE, limit: 30, securityEvent: true }),
    requirePermission('audience:export'),
    controller.reveal,
  );
  router.post(
    '/:id/deletion-request',
    limits.sensitive(),
    requirePermission('audience:write'),
    controller.requestDeletionForContact,
  );
  return router;
}

/** /api/v1/admin/deletion-requests: answering them wipes data for good, so it needs a fresh 2FA check. */
export function adminDeletionRoutes(): Router {
  const router = Router();
  router.get('/', requirePermission('audience:read'), controller.listDeletions);
  router.post(
    '/:id',
    limits.sensitive(),
    requirePermission('audience:write'),
    requireStepUp,
    controller.decideDeletion,
  );
  return router;
}

/** /api/v1/public/subscribe: "Get first access on WhatsApp" (Turnstile + per-IP limit). */
export function publicSubscribeRoutes(options: { turnstile: TurnstileVerifier }): Router {
  const router = Router();
  router.post(
    '/',
    createRateLimiter({ name: 'subscribe', windowMs: 60 * MINUTE, limit: 10, securityEvent: true }),
    requireTurnstile(options.turnstile),
    controller.subscribe,
  );
  return router;
}

/** /api/v1/public/unsubscribe: the signed link is the proof; no login needed to say no. */
export function publicUnsubscribeRoutes(): Router {
  const router = Router();
  const limiter = createRateLimiter({ name: 'unsubscribe', windowMs: 15 * MINUTE, limit: 60 });
  router.post('/', limiter, controller.unsubscribe);
  // Mail providers send these from shared addresses, so this has its own, higher limit.
  router.post(
    '/one-click',
    createRateLimiter({ name: 'unsubscribe-one-click', windowMs: MINUTE, limit: 300, failOpen: true }),
    controller.oneClickUnsubscribe,
  );
  return router;
}

/** /api/v1/me/privacy: marketing choices and data deletion for the signed-in attendee. */
export function myPrivacyRoutes(): Router {
  const router = Router();
  router.use(requireContact);
  router.get('/', controller.myPrivacy);
  router.put('/consents', limits.sensitive(), controller.updateMyConsents);
  router.post('/deletion-request', limits.sensitive(), controller.requestMyDeletion);
  router.delete('/deletion-request', limits.sensitive(), controller.cancelMyDeletion);
  return router;
}
