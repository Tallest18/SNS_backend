import express, { Router } from 'express';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import * as controller from './webhooks.controller.js';

/**
 * /api/v1/webhooks: mounted BEFORE express.json() in app.ts, because every signature (Paystack,
 * WhatsApp, Resend) is an HMAC over the raw request bytes. No login; the signature is the guard.
 */
export function webhookRoutes(): Router {
  const router = Router();
  router.post(
    '/paystack',
    createRateLimiter({ name: 'webhook', windowMs: 60_000, limit: 600, failOpen: true }),
    express.raw({ type: () => true, limit: '256kb' }),
    controller.paystack,
  );
  // Receipts come in bursts during a broadcast, so messaging webhooks have a higher limit.
  const messaging = () =>
    createRateLimiter({ name: 'webhook-messaging', windowMs: 60_000, limit: 3_000, failOpen: true });
  router.get('/whatsapp', messaging(), controller.whatsappVerify);
  router.post('/whatsapp', messaging(), express.raw({ type: () => true, limit: '1mb' }), controller.whatsapp);
  router.post('/resend', messaging(), express.raw({ type: () => true, limit: '256kb' }), controller.resend);
  return router;
}
