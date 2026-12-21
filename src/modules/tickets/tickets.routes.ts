import { Router } from 'express';
import { requireContact } from '../../middleware/auth.js';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import * as controller from './tickets.controller.js';

const MINUTE = 60_000;

/** /api/v1/tickets: ticket links from WhatsApp/email (the `k` key is the credential). */
export function ticketLinkRoutes(): Router {
  const router = Router();
  const limit = createRateLimiter({
    name: 'ticket-link',
    windowMs: 15 * MINUTE,
    limit: 120,
    securityEvent: true,
  });
  router.get('/:id', limit, controller.byLink);
  router.get('/:id/qr.png', limit, controller.qrPng);
  return router;
}

/** /api/v1/public/verify: anyone can check a ticket code before buying a resold ticket. */
export function verifyRoutes(): Router {
  const router = Router();
  router.get(
    '/',
    createRateLimiter({ name: 'verify', windowMs: 15 * MINUTE, limit: 20, securityEvent: true }),
    controller.verify,
  );
  return router;
}

/** /api/v1/me/tickets: the signed-in attendee's own tickets. */
export function myTicketRoutes(): Router {
  const router = Router();
  router.use(requireContact);
  router.get('/', controller.listMine);
  router.get(
    '/:id/qr',
    createRateLimiter({ name: 'my-qr', windowMs: 5 * MINUTE, limit: 120 }),
    controller.myQr,
  );
  router.post(
    '/:id/transfer',
    createRateLimiter({ name: 'transfer', windowMs: 60 * MINUTE, limit: 10, securityEvent: true }),
    controller.transfer,
  );
  router.post(
    '/:id/resend',
    createRateLimiter({ name: 'resend', windowMs: 60 * MINUTE, limit: 5 }),
    controller.resend,
  );
  return router;
}
