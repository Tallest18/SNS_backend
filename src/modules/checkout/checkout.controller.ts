import type { Request, RequestHandler, Response } from 'express';
import { Errors } from '../../lib/errors.js';
import { clientIp, parseInput, requestMeta } from '../../lib/request.js';
import type { TurnstileVerifier } from '../../middleware/turnstile.js';
import {
  checkoutSchema,
  idempotencyKeySchema,
  orderReferenceParamsSchema,
  orderStatusQuerySchema,
  quoteSchema,
  unlockSchema,
} from './checkout.schema.js';
import * as checkout from './checkout.service.js';

/** The signed-in guest, if any. Buying never needs an account; it only unlocks loyalty perks. */
const guestId = (req: Request) => (req.auth?.kind === 'contact' ? req.auth.contactId : null);

function noStore(res: Response) {
  res.set('Cache-Control', 'no-store');
}

/** POST /api/v1/checkout/quote: price breakdown, nothing reserved. */
export function quote(turnstile: TurnstileVerifier): RequestHandler {
  return async (req, res) => {
    const input = parseInput(quoteSchema, req.body);
    noStore(res);
    const guard = {
      ip: clientIp(req),
      turnstile,
      ...(input.turnstileToken ? { turnstileToken: input.turnstileToken } : {}),
    };
    res.json({ quote: await checkout.getQuote(input, new Date(), guard, guestId(req)) });
  };
}

/** POST /api/v1/checkout/unlock: which hidden tiers an access code opens. */
export function unlock(turnstile: TurnstileVerifier): RequestHandler {
  return async (req, res) => {
    const input = parseInput(unlockSchema, req.body);
    noStore(res);
    const guard = {
      ip: clientIp(req),
      turnstile,
      ...(input.turnstileToken ? { turnstileToken: input.turnstileToken } : {}),
    };
    res.json(await checkout.unlockTiers(input.eventSlug, input.code, guard));
  };
}

/** POST /api/v1/checkout: hold tickets for 15 minutes and start a Paystack payment. */
export function create(turnstile: TurnstileVerifier): RequestHandler {
  return async (req, res) => {
    const parsedKey = idempotencyKeySchema.safeParse(req.get('idempotency-key'));
    if (!parsedKey.success) throw Errors.badRequest('Missing or invalid Idempotency-Key header');
    const input = parseInput(checkoutSchema, req.body);
    noStore(res);
    // requireTurnstile already checked this request's token when Turnstile is on.
    const guard = {
      ip: clientIp(req),
      phone: input.buyer.phone,
      turnstile,
      turnstileVerified: turnstile.enabled,
    };
    const result = await checkout.createCheckout(
      input,
      parsedKey.data,
      requestMeta(req),
      new Date(),
      guard,
      guestId(req),
    );
    res.status(201).json({ checkout: result });
  };
}

/** GET /api/v1/checkout/orders/:reference: status for the "confirming…" page. Never changes anything. */
export async function status(req: Request, res: Response) {
  const { reference } = parseInput(orderReferenceParamsSchema, req.params);
  const { key } = parseInput(orderStatusQuerySchema, req.query);
  noStore(res);
  res.json({ order: await checkout.getOrderStatus(reference, key) });
}
