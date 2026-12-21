/**
 * Incoming Paystack webhooks, processed at most once each.
 *
 * The signature has already been checked (controller). Each event gets a row in WebhookEvent keyed
 * by (provider, eventKey), which is UNIQUE, so a redelivered event is acknowledged and skipped.
 * If processing crashes, the row is marked FAILED and we answer 500 so Paystack retries later.
 */
import { z } from 'zod';
import { Prisma } from '../../generated/prisma/client.js';
import { logger } from '../../lib/logger.js';
import { prisma } from '../../lib/prisma.js';
import { confirmPayment, handleDisputeWebhook, handleRefundWebhook } from '../payments/payments.service.js';

const PROVIDER = 'paystack';
/** A RECEIVED row older than this belongs to a crashed attempt and may be retried. */
const STALE_CLAIM_MS = 2 * 60_000;

const envelopeSchema = z.object({
  event: z.string().min(1).max(100),
  data: z.record(z.string(), z.unknown()),
});

export type WebhookResult = 'processed' | 'ignored' | 'duplicate';

function str(value: unknown): string | undefined {
  return typeof value === 'string' || typeof value === 'number' ? String(value).slice(0, 120) : undefined;
}

function eventKeyOf(event: string, data: Record<string, unknown>): string {
  const transaction = (data.transaction ?? {}) as Record<string, unknown>;
  const id =
    event === 'charge.success'
      ? str(data.reference)
      : (str(data.id) ??
        str(data.transaction_reference) ??
        str(transaction.reference) ??
        str(data.reference));
  return `${event}:${id ?? 'unknown'}`;
}

/** What we keep of a webhook: ids and amounts, never customer, card or bank details. */
function storedPayload(event: string, data: Record<string, unknown>) {
  const pick = (key: string) => (data[key] === undefined ? undefined : data[key]);
  return {
    event,
    data: {
      id: pick('id'),
      reference: pick('reference'),
      transaction_reference: pick('transaction_reference'),
      status: pick('status'),
      amount: pick('amount'),
      currency: pick('currency'),
      channel: pick('channel'),
      paid_at: pick('paid_at'),
    },
  } as Prisma.InputJsonValue;
}

async function claim(eventKey: string, event: string, data: Record<string, unknown>, ip: string) {
  try {
    return await prisma.webhookEvent.create({
      data: {
        provider: PROVIDER,
        eventKey,
        eventType: event,
        signatureValid: true,
        payload: storedPayload(event, data),
        ip,
      },
    });
  } catch (error) {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
  }
  // Seen before. Retry only if the earlier attempt failed or crashed mid-way.
  const retry = await prisma.webhookEvent.updateMany({
    where: {
      provider: PROVIDER,
      eventKey,
      OR: [
        { status: 'FAILED' },
        { status: 'RECEIVED', updatedAt: { lt: new Date(Date.now() - STALE_CLAIM_MS) } },
      ],
    },
    data: { status: 'RECEIVED', error: null },
  });
  if (retry.count !== 1) return null;
  return prisma.webhookEvent.findUnique({ where: { provider_eventKey: { provider: PROVIDER, eventKey } } });
}

export async function handlePaystackEvent(body: unknown, ip: string): Promise<WebhookResult> {
  const { event, data } = envelopeSchema.parse(body);
  const eventKey = eventKeyOf(event, data);
  const row = await claim(eventKey, event, data, ip);
  if (!row) return 'duplicate';

  try {
    let handled = false;
    switch (event) {
      case 'charge.success': {
        const reference = str(data.reference);
        if (reference) {
          const outcome = await confirmPayment(reference, 'webhook');
          handled = outcome !== 'UNKNOWN' && outcome !== 'NOT_PAID';
        }
        break;
      }
      case 'refund.processed':
      case 'refund.failed':
        handled = await handleRefundWebhook(event, data);
        break;
      case 'charge.dispute.create':
        handled = await handleDisputeWebhook(data);
        break;
      default:
        handled = false;
    }
    await prisma.webhookEvent.update({
      where: { id: row.id },
      data: { status: handled ? 'PROCESSED' : 'IGNORED', processedAt: new Date() },
    });
    return handled ? 'processed' : 'ignored';
  } catch (error) {
    logger.error({ err: error, eventKey }, 'paystack webhook processing failed');
    await prisma.webhookEvent.update({
      where: { id: row.id },
      data: {
        status: 'FAILED',
        error: error instanceof Error ? error.message.slice(0, 500) : 'unknown error',
      },
    });
    throw error;
  }
}
