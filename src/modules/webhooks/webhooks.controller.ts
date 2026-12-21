import type { Request, Response } from 'express';
import { config, env } from '../../config/env.js';
import { safeEqual } from '../../lib/crypto.js';
import { Errors } from '../../lib/errors.js';
import { isValidWebhookSignature } from '../../lib/paystack.js';
import { clientIp } from '../../lib/request.js';
import { recordSecurityEvent } from '../../lib/security-events.js';
import {
  handleResendWebhook,
  handleWhatsappWebhook,
  isValidMetaSignature,
  isValidSvixSignature,
} from './messaging-webhooks.service.js';
import { handlePaystackEvent } from './webhooks.service.js';

/**
 * POST /api/v1/webhooks/paystack. The body arrives RAW (a Buffer) so the HMAC is computed over the
 * exact bytes Paystack signed. Anything without a valid signature is rejected and logged.
 */
export async function paystack(req: Request, res: Response) {
  const ip = clientIp(req);
  if (config.paystackWebhookIps.length > 0 && !config.paystackWebhookIps.includes(ip)) {
    await recordSecurityEvent('WEBHOOK_IP_BLOCKED', 'WARN', { ip, details: { provider: 'paystack' } });
    throw Errors.forbidden('Webhook source not allowed');
  }
  const raw = req.body as unknown;
  if (!Buffer.isBuffer(raw) || raw.length === 0) throw Errors.badRequest('Expected a JSON body');
  if (!isValidWebhookSignature(raw, req.get('x-paystack-signature'))) {
    await recordSecurityEvent('WEBHOOK_SIGNATURE_INVALID', 'WARN', {
      ip,
      details: { provider: 'paystack', bytes: raw.length },
    });
    throw Errors.unauthenticated('Invalid webhook signature');
  }
  let body: unknown;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    throw Errors.badRequest('Malformed JSON');
  }
  const result = await handlePaystackEvent(body, ip);
  res.json({ received: true, result });
}

function rawBody(req: Request): Buffer {
  const raw = req.body as unknown;
  if (!Buffer.isBuffer(raw) || raw.length === 0) throw Errors.badRequest('Expected a JSON body');
  return raw;
}

async function refuse(req: Request, provider: string): Promise<never> {
  await recordSecurityEvent('WEBHOOK_SIGNATURE_INVALID', 'WARN', {
    ip: clientIp(req),
    details: { provider },
  });
  throw Errors.unauthenticated('Invalid webhook signature');
}

function parseJson(raw: Buffer): unknown {
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw Errors.badRequest('Malformed JSON');
  }
}

/** GET /webhooks/whatsapp: Meta checks that this URL is ours when the host connects it. */
export async function whatsappVerify(req: Request, res: Response) {
  const query = req.query as Record<string, unknown>;
  const token = query['hub.verify_token'];
  const challenge = query['hub.challenge'];
  if (
    !env.WHATSAPP_VERIFY_TOKEN ||
    query['hub.mode'] !== 'subscribe' ||
    typeof token !== 'string' ||
    !safeEqual(token, env.WHATSAPP_VERIFY_TOKEN)
  ) {
    await recordSecurityEvent('WEBHOOK_SIGNATURE_INVALID', 'WARN', {
      ip: clientIp(req),
      details: { provider: 'whatsapp', step: 'verify' },
    });
    throw Errors.forbidden('Wrong verify token');
  }
  // Echoed back as plain text, digits only, so it can never be used to show someone else's content.
  if (typeof challenge !== 'string' || !/^\d{1,32}$/.test(challenge)) throw Errors.badRequest();
  res.type('text/plain').send(challenge);
}

/** POST /webhooks/whatsapp: delivery receipts and replies, signed by Meta. */
export async function whatsapp(req: Request, res: Response) {
  if (!env.WHATSAPP_APP_SECRET) throw Errors.unavailable('The WhatsApp webhook is not set up');
  const raw = rawBody(req);
  if (!isValidMetaSignature(raw, req.get('x-hub-signature-256'), env.WHATSAPP_APP_SECRET)) {
    await refuse(req, 'whatsapp');
  }
  res.json({ received: true, ...(await handleWhatsappWebhook(parseJson(raw))) });
}

/** POST /webhooks/resend: email delivery, opens, bounces and complaints, signed by Resend (Svix). */
export async function resend(req: Request, res: Response) {
  if (!env.RESEND_WEBHOOK_SECRET) throw Errors.unavailable('The email webhook is not set up');
  const raw = rawBody(req);
  const headers = {
    id: req.get('svix-id'),
    timestamp: req.get('svix-timestamp'),
    signature: req.get('svix-signature'),
  };
  if (!isValidSvixSignature(raw, headers, env.RESEND_WEBHOOK_SECRET)) await refuse(req, 'resend');
  res.json({ received: true, handled: await handleResendWebhook(parseJson(raw)) });
}
