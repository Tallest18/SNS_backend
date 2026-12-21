/**
 * Incoming webhooks from WhatsApp (Meta) and Resend (email): delivery receipts and opt-outs.
 *
 * - Signatures are checked over the raw bytes before anything is read (the controller does that).
 * - WhatsApp "STOP" turns marketing off for that number on WhatsApp and SMS, at once. "START" turns
 *   WhatsApp back on: the message comes from the number itself, so it is the person's own choice.
 * - Receipts only move a message forward (sent → delivered → read → clicked), because providers
 *   deliver them late, twice and out of order.
 * - A bounced address or a spam complaint stops marketing email to it for good.
 */
import { createHmac } from 'node:crypto';
import { z } from 'zod';
import type { MessageStatus } from '../../generated/prisma/client.js';
import { safeEqual } from '../../lib/crypto.js';
import { logger } from '../../lib/logger.js';
import { sendMessage } from '../../lib/messaging.js';
import { claimOnce } from '../../lib/once.js';
import { normalizePhone } from '../../lib/phone.js';
import { prisma } from '../../lib/prisma.js';
import { CONSENT_WORDING } from '../checkout/checkout.schema.js';
import { optOut, recordConsent, suppress } from '../contacts/consent.service.js';

// ── Signatures ──

/** Meta: `X-Hub-Signature-256: sha256=<hex HMAC of the raw body with the app secret>`. */
export function isValidMetaSignature(raw: Buffer, header: string | undefined, appSecret: string): boolean {
  if (!header?.startsWith('sha256=')) return false;
  const expected = createHmac('sha256', appSecret).update(raw).digest('hex');
  return safeEqual(header.slice('sha256='.length), expected);
}

const SVIX_TOLERANCE_SECONDS = 5 * 60;

/** Resend signs with Svix: HMAC of "id.timestamp.body", at most five minutes old (no replays). */
export function isValidSvixSignature(
  raw: Buffer,
  headers: { id?: string | undefined; timestamp?: string | undefined; signature?: string | undefined },
  secret: string,
  now = Date.now(),
): boolean {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature || !/^\d{1,12}$/.test(timestamp)) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > SVIX_TOLERANCE_SECONDS) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.`).update(raw).digest('base64');
  return signature.split(' ').some((part) => part.startsWith('v1,') && safeEqual(part.slice(3), expected));
}

// ── Receipts ──

const RANK: Record<MessageStatus, number> = {
  QUEUED: 0,
  FAILED: 1,
  SENT: 1,
  DELIVERED: 2,
  READ: 3,
  CLICKED: 4,
};

async function applyReceipt(
  providerMessageId: string,
  status: 'DELIVERED' | 'READ' | 'CLICKED' | 'FAILED',
  at: Date,
  error?: string,
): Promise<boolean> {
  const log = await prisma.messageLog.findFirst({ where: { providerMessageId } });
  if (!log) return false;
  if (status === 'FAILED') {
    // Already delivered: a late failure notice for a retry doesn't undo that.
    if (RANK[log.status] >= RANK.DELIVERED) return true;
    await prisma.messageLog.update({
      where: { id: log.id },
      data: { status: 'FAILED', error: (error ?? 'The provider could not deliver it').slice(0, 500) },
    });
    return true;
  }
  await prisma.messageLog.update({
    where: { id: log.id },
    data: {
      ...(RANK[status] > RANK[log.status] ? { status, error: null } : {}),
      ...(log.deliveredAt ? {} : { deliveredAt: at }),
      ...(status === 'READ' && !log.readAt ? { readAt: at } : {}),
      ...(status === 'CLICKED' && !log.clickedAt ? { clickedAt: at } : {}),
    },
  });
  return true;
}

// ── WhatsApp ──

const statusSchema = z.object({
  id: z.string().min(1).max(200),
  status: z.string(),
  timestamp: z.union([z.string(), z.number()]).optional(),
  errors: z.array(z.object({ title: z.string().optional(), code: z.number().optional() })).optional(),
});
const inboundSchema = z.object({
  id: z.string().min(1).max(200),
  from: z.string().min(6).max(20),
  text: z.object({ body: z.string() }).optional(),
  /** A tap on a quick-reply button of a template, e.g. "Stop promotions". */
  button: z.object({ text: z.string() }).optional(),
});
const whatsappSchema = z.object({
  entry: z
    .array(
      z.object({
        changes: z
          .array(
            z.object({
              value: z.object({
                statuses: z.array(z.unknown()).optional(),
                messages: z.array(z.unknown()).optional(),
              }),
            }),
          )
          .default([]),
      }),
    )
    .default([]),
});

const STOP_WORDS =
  /^(please )?(stop|stop ?all|stop promotions|unsubscribe|opt ?out|end|quit|cancel)( please)?$/;
const START_WORDS = /^(start|unstop|subscribe|opt ?in)$/;

export function replyIntent(text: string): 'stop' | 'start' | null {
  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (STOP_WORDS.test(words)) return 'stop';
  if (START_WORDS.test(words)) return 'start';
  return null;
}

async function handleReply(message: z.infer<typeof inboundSchema>): Promise<void> {
  const intent = replyIntent(message.text?.body ?? message.button?.text ?? '');
  if (!intent) return; // a normal chat message: the host answers it in WhatsApp
  const phone = normalizePhone(`+${message.from.replace(/\D/g, '')}`);
  if (!phone) return;
  // Meta repeats a webhook until it gets a 200: act on (and answer) each message once.
  if (!(await claimOnce(`whatsapp-reply:${message.id}`))) return;

  const contact = await prisma.contact.findUnique({ where: { phone } });
  if (intent === 'stop') {
    if (contact) await optOut(prisma, contact.id, ['WHATSAPP', 'SMS'], 'whatsapp-stop');
    else {
      // Not in the audience (yet): remember it, so a later import can't start the messages.
      await suppress(prisma, 'WHATSAPP', phone, 'whatsapp-stop');
      await suppress(prisma, 'SMS', phone, 'whatsapp-stop');
    }
  } else {
    if (!contact) return;
    await recordConsent(prisma, {
      contactId: contact.id,
      channel: 'WHATSAPP',
      granted: true,
      source: 'whatsapp-start',
      wording: CONSENT_WORDING.WHATSAPP,
    });
  }
  try {
    await sendMessage({
      channel: 'WHATSAPP',
      to: phone,
      purpose: 'TRANSACTIONAL',
      ...(contact ? { contactId: contact.id } : {}),
      text:
        intent === 'stop'
          ? "Done: you won't get SNS party news any more. Tickets you buy will still come here. Changed your mind? Reply START."
          : "You're back on the list! 💖 Reply STOP at any time.",
    });
  } catch (error) {
    // The opt-out is saved either way; only the confirmation didn't go out.
    logger.warn({ err: error }, 'could not confirm a STOP / START reply');
  }
}

export async function handleWhatsappWebhook(body: unknown): Promise<{ receipts: number; replies: number }> {
  const parsed = whatsappSchema.safeParse(body);
  const counts = { receipts: 0, replies: 0 };
  if (!parsed.success) return counts;
  for (const { value } of parsed.data.entry.flatMap((entry) => entry.changes)) {
    for (const raw of value.statuses ?? []) {
      const status = statusSchema.safeParse(raw);
      if (!status.success) continue;
      const { id, status: name, timestamp, errors } = status.data;
      const at = timestamp ? new Date(Number(timestamp) * 1000) : new Date();
      if (name === 'delivered') await applyReceipt(id, 'DELIVERED', at);
      else if (name === 'read') await applyReceipt(id, 'READ', at);
      else if (name === 'failed') await applyReceipt(id, 'FAILED', at, errors?.[0]?.title);
      else continue;
      counts.receipts++;
    }
    for (const raw of value.messages ?? []) {
      const message = inboundSchema.safeParse(raw);
      if (!message.success) continue;
      await handleReply(message.data);
      counts.replies++;
    }
  }
  return counts;
}

// ── Email (Resend) ──

const resendSchema = z.object({
  type: z.string(),
  created_at: z.string().optional(),
  data: z.object({
    email_id: z.string().min(1).max(200),
    bounce: z.object({ type: z.string().optional(), message: z.string().optional() }).optional(),
  }),
});

export async function handleResendWebhook(body: unknown): Promise<boolean> {
  const parsed = resendSchema.safeParse(body);
  if (!parsed.success) return false;
  const { type, created_at: createdAt, data } = parsed.data;
  const parsedAt = createdAt ? new Date(createdAt) : new Date();
  const at = Number.isNaN(parsedAt.getTime()) ? new Date() : parsedAt;
  switch (type) {
    case 'email.delivered':
      return applyReceipt(data.email_id, 'DELIVERED', at);
    case 'email.opened':
      return applyReceipt(data.email_id, 'READ', at);
    case 'email.clicked':
      return applyReceipt(data.email_id, 'CLICKED', at);
    case 'email.bounced':
    case 'email.complained': {
      const log = await prisma.messageLog.findFirst({
        where: { providerMessageId: data.email_id },
        select: { contactId: true, toHash: true },
      });
      if (!log) return false;
      const complained = type === 'email.complained';
      if (!complained) {
        await applyReceipt(data.email_id, 'FAILED', at, data.bounce?.message ?? 'The email bounced');
        // "Transient" = a full mailbox or a server that was down: worth trying again next time.
        if (data.bounce?.type && data.bounce.type !== 'Permanent') return true;
      }
      const source = complained ? 'email-complaint' : 'email-bounce';
      await prisma.suppressedDestination.createMany({
        data: log.toHash ? [{ hash: log.toHash, reason: source }] : [],
        skipDuplicates: true,
      });
      if (log.contactId) await optOut(prisma, log.contactId, ['EMAIL'], source);
      return true;
    }
    default:
      return false;
  }
}
