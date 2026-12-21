/**
 * Payment truth and ticket issuing (Section 3A.1).
 *
 * An order becomes PAID only here, and only after Paystack's verify-transaction API confirms:
 *   status "success" · the exact amount in kobo · currency NGN · our reference · order not yet paid.
 * Any mismatch → order FLAGGED, no tickets, CRITICAL security event and a WhatsApp alert to the host.
 *
 * Everything is idempotent: a payment can never issue tickets twice (conditional status updates,
 * unique payment reference, unique provider transaction id, webhook idempotency table).
 */
import { z } from 'zod';
import { config } from '../../config/env.js';
import { Prisma, type Order, type Payment } from '../../generated/prisma/client.js';
import { enqueue } from '../../jobs/queue.js';
import { writeAudit } from '../../lib/audit.js';
import { alertHost } from '../../lib/host-alerts.js';
import { logger } from '../../lib/logger.js';
import { formatNaira } from '../../lib/money.js';
import { verifyTransaction, type VerifiedTransaction } from '../../lib/paystack.js';
import { prisma } from '../../lib/prisma.js';
import { recordSecurityEvent } from '../../lib/security-events.js';
import { newTicketCode } from '../../lib/ticket-token.js';
import { guestSchema } from '../checkout/checkout.schema.js';
import { releaseOrderTx, upsertContact } from '../checkout/checkout.service.js';
import { recordOrderPaid } from '../analytics/tracking.service.js';
import { reverseOrderPointsTx } from '../loyalty/points.service.js';
import { checkSalesMilestones } from '../notifications/notifications.service.js';
import { afterOrderPaid, attributePaidOrderTx, rejectReferralTx } from '../referrals/referrals.service.js';
import { markConvertedTx } from '../waitlist/waitlist.service.js';

const TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const;
const SYSTEM = { type: 'SYSTEM' } as const;

/** Thrown inside a transaction when a late payment arrives and its tickets have since sold out. */
export class SoldOutError extends Error {
  constructor(public readonly tierName: string) {
    super(`${tierName} sold out before the payment arrived`);
  }
}

// ── Ticket issuing ──

/**
 * Creates the tickets for an order: the buyer holds the first one, then each guest from checkout
 * gets one, and any extra tickets stay with the buyer (they can transfer them later).
 */
export async function issueTicketsTx(
  tx: Prisma.TransactionClient,
  order: Pick<
    Order,
    'id' | 'eventId' | 'contactId' | 'buyerName' | 'buyerPhone' | 'buyerEmail' | 'guests' | 'isComp'
  >,
): Promise<number> {
  const items = await tx.orderItem.findMany({ where: { orderId: order.id }, include: { tier: true } });
  const parsedGuests = z.array(guestSchema).safeParse(order.guests);
  const guests = parsedGuests.success ? parsedGuests.data : [];

  const holders: { contactId: string; name: string; phone: string; email: string | null }[] = [
    { contactId: order.contactId, name: order.buyerName, phone: order.buyerPhone, email: order.buyerEmail },
  ];
  for (const guest of guests) {
    holders.push({
      contactId: await upsertContact(tx, guest),
      name: guest.name,
      phone: guest.phone,
      email: null,
    });
  }

  const rows: Prisma.TicketCreateManyInput[] = [];
  for (const item of items) {
    const count = item.quantity * Math.max(1, item.tier.seatsPerUnit);
    for (let i = 0; i < count; i++) {
      const holder = holders[rows.length] ?? holders[0]!;
      rows.push({
        code: newTicketCode(),
        orderId: order.id,
        orderItemId: item.id,
        eventId: order.eventId,
        tierId: item.tierId,
        holderContactId: holder.contactId,
        holderName: holder.name,
        holderPhone: holder.phone,
        holderEmail: holder.email,
        isComp: order.isComp,
      });
    }
  }
  await tx.ticket.createMany({ data: rows });
  return rows.length;
}

/** Moves the order's held (or, for a late payment, re-reserved) inventory to sold. */
export async function convertReservationsTx(tx: Prisma.TransactionClient, orderId: string): Promise<void> {
  const reservations = await tx.reservation.findMany({ where: { orderId }, include: { tier: true } });
  for (const reservation of reservations) {
    const converted = await tx.reservation.updateMany({
      where: { id: reservation.id, status: 'ACTIVE' },
      data: { status: 'CONVERTED' },
    });
    if (converted.count === 1) {
      await tx.ticketTier.update({
        where: { id: reservation.tierId },
        data: {
          quantityHeld: { decrement: reservation.quantity },
          quantitySold: { increment: reservation.quantity },
        },
      });
      continue;
    }
    if (reservation.status === 'CONVERTED') continue;
    // The hold had lapsed: take the tickets again only if they are still available.
    const taken = await tx.$executeRaw`
      UPDATE "TicketTier"
         SET "quantitySold" = "quantitySold" + ${reservation.quantity},
             "updatedAt" = (now() AT TIME ZONE 'UTC')
       WHERE "id" = ${reservation.tierId}
         AND "quantitySold" + "quantityHeld" + ${reservation.quantity} <= "capacity"`;
    if (taken !== 1) throw new SoldOutError(reservation.tier.name);
    await tx.reservation.update({ where: { id: reservation.id }, data: { status: 'CONVERTED' } });
  }
}

/** Re-counts a promo redemption that was released when the hold expired (late payment). */
export async function restorePromoTx(tx: Prisma.TransactionClient, order: Order): Promise<void> {
  if (!order.promoCodeId) return;
  const existing = await tx.promoRedemption.findUnique({ where: { orderId: order.id } });
  if (existing) return;
  await tx.promoRedemption.create({
    data: {
      promoCodeId: order.promoCodeId,
      orderId: order.id,
      contactId: order.contactId,
      discountKobo: order.discountKobo,
    },
  });
  await tx.promoCode.update({ where: { id: order.promoCodeId }, data: { usedCount: { increment: 1 } } });
}

/** Only the fields we need from Paystack; no customer or card details are stored. */
function sanitiseVerify(verified: VerifiedTransaction) {
  return {
    id: verified.id,
    status: verified.status,
    reference: verified.reference,
    amount: verified.amount,
    currency: verified.currency,
    channel: verified.channel ?? null,
    fees: verified.fees ?? null,
    paid_at: verified.paid_at ?? null,
  };
}

// ── Flagging ──

async function flagOrder(
  order: Order,
  payment: Payment,
  reason: string,
  verified: VerifiedTransaction | null,
): Promise<void> {
  const changed = await prisma.$transaction(async (tx) => {
    const moved = await tx.order.updateMany({
      where: { id: order.id, status: { in: ['PENDING', 'EXPIRED', 'CANCELLED'] } },
      data: { status: 'FLAGGED', flaggedAt: new Date(), flaggedReason: reason },
    });
    if (moved.count !== 1) return false;
    // No tickets: give back anything still held.
    const reservations = await tx.reservation.findMany({ where: { orderId: order.id, status: 'ACTIVE' } });
    for (const r of reservations) {
      const released = await tx.reservation.updateMany({
        where: { id: r.id, status: 'ACTIVE' },
        data: { status: 'RELEASED' },
      });
      if (released.count === 1) {
        await tx.ticketTier.update({
          where: { id: r.tierId },
          data: { quantityHeld: { decrement: r.quantity } },
        });
      }
    }
    if (verified) {
      await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: verified.status === 'success' ? 'SUCCESS' : 'FAILED',
          // Minor units of whatever currency Paystack reported. The column itself only allows NGN,
          // so the real currency stays in rawVerifyPayload.
          paidAmountKobo: verified.amount,
          verifiedAt: new Date(),
          rawVerifyPayload: sanitiseVerify(verified),
        },
      });
    }
    return true;
  }, TX_OPTIONS);
  if (!changed) return;

  const paid = verified ? `${formatNaira(verified.amount)} ${verified.currency}` : 'unknown';
  await recordSecurityEvent('PAYMENT_MISMATCH', 'CRITICAL', {
    details: { orderId: order.id, reference: order.reference, reason, expectedKobo: order.totalKobo, paid },
  });
  await writeAudit({
    actor: SYSTEM,
    action: 'order.flagged',
    entityType: 'Order',
    entityId: order.id,
    after: { status: 'FLAGGED', reason },
  });
  await alertHost(
    'PAYMENT_FLAGGED',
    `Order ${order.reference}: ${reason}. Expected ${formatNaira(order.totalKobo)}, Paystack says ${paid}. ` +
      'No tickets were issued. Check it in Admin → Orders.',
  );
}

// ── Confirming a payment ──

export type ConfirmOutcome = 'PAID' | 'ALREADY_PAID' | 'FLAGGED' | 'NOT_PAID' | 'UNKNOWN';

/**
 * Confirms a Paystack payment by reference. Called for a signed `charge.success` webhook, and by the
 * expiry sweeper as a safety net when a webhook never arrived (`reconcile`).
 */
export async function confirmPayment(
  reference: string,
  source: 'webhook' | 'reconcile',
): Promise<ConfirmOutcome> {
  const payment = await prisma.payment.findUnique({ where: { reference }, include: { order: true } });
  if (!payment || payment.provider !== 'PAYSTACK') {
    await recordSecurityEvent('PAYMENT_UNKNOWN_REFERENCE', 'WARN', {
      details: { reference: reference.slice(0, 64), source },
    });
    return 'UNKNOWN';
  }
  const order = payment.order;
  if (order.status === 'FLAGGED') return 'FLAGGED';
  if (order.status !== 'PENDING' && order.status !== 'EXPIRED' && order.status !== 'CANCELLED') {
    return 'ALREADY_PAID';
  }

  // The webhook says "paid"; Paystack's API must agree, field by field.
  const verified = await verifyTransaction(reference);
  if (verified.status !== 'success') {
    if (source === 'webhook') {
      await recordSecurityEvent('PAYMENT_MISMATCH', 'WARN', {
        details: { reference, reason: `verify status is "${verified.status}"` },
      });
    }
    return 'NOT_PAID';
  }
  const problems: string[] = [];
  if (verified.reference !== reference) problems.push('reference does not match');
  if (verified.currency !== 'NGN') problems.push(`currency is ${verified.currency}, not NGN`);
  if (
    !Number.isInteger(verified.amount) ||
    verified.amount !== payment.amountKobo ||
    verified.amount !== order.totalKobo
  ) {
    problems.push(verified.amount < order.totalKobo ? 'underpaid' : 'amount does not match');
  }
  if (order.status === 'CANCELLED') {
    // Money arrived for an order we had already cancelled: a person decides (refund or override).
    problems.push('paid after the order was cancelled: refund it or issue the tickets with an override');
  }
  if (problems.length > 0) {
    await flagOrder(order, payment, problems.join('; '), verified);
    return 'FLAGGED';
  }

  let issued = 0;
  let referralFlags: string[] | null = null;
  try {
    issued = await prisma.$transaction(async (tx) => {
      const claimed = await tx.order.updateMany({
        where: { id: order.id, status: { in: ['PENDING', 'EXPIRED'] } },
        data: {
          status: 'PAID',
          paidAt: verified.paid_at ? new Date(verified.paid_at) : new Date(),
          processorFeeKobo: verified.fees ?? null,
        },
      });
      if (claimed.count !== 1) return 0; // someone else confirmed it a moment ago
      await convertReservationsTx(tx, order.id);
      if (order.status === 'EXPIRED') await restorePromoTx(tx, order);
      await tx.payment.update({
        where: { id: payment.id },
        data: {
          status: 'SUCCESS',
          providerTransactionId: String(verified.id),
          paidAmountKobo: verified.amount,
          paidAt: verified.paid_at ? new Date(verified.paid_at) : new Date(),
          verifiedAt: new Date(),
          channel: verified.channel ?? null,
          cardFingerprint: verified.authorization?.signature ?? null,
          rawVerifyPayload: sanitiseVerify(verified),
        },
      });
      const count = await issueTicketsTx(tx, order);
      // Growth (Phase 5): the referral that brought this buyer, and their waitlist entry.
      referralFlags = await attributePaidOrderTx(tx, order, verified.authorization?.signature ?? null);
      await markConvertedTx(tx, order.eventId, order.contactId);
      return count;
    }, TX_OPTIONS);
  } catch (error) {
    if (error instanceof SoldOutError) {
      await flagOrder(
        order,
        payment,
        `paid after the hold expired and ${error.tierName} had sold out: refund needed`,
        verified,
      );
      return 'FLAGGED';
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      // The same Paystack transaction was already used for another payment (replay).
      await flagOrder(
        order,
        payment,
        'this Paystack transaction was already used for another order',
        verified,
      );
      return 'FLAGGED';
    }
    throw error;
  }
  if (issued === 0) return 'ALREADY_PAID';
  await afterOrderPaid(order, referralFlags);
  await recordOrderPaid(order.id);

  await writeAudit({
    actor: SYSTEM,
    action: 'order.paid',
    entityType: 'Order',
    entityId: order.id,
    after: { status: 'PAID', totalKobo: order.totalKobo, tickets: issued, via: source },
  });
  await enqueue('deliver-tickets', { orderId: order.id, reason: 'purchase' });
  await enqueue('loyalty-order', { orderId: order.id });
  await checkSalesMilestones(order.eventId);
  if (source === 'reconcile') {
    await alertHost(
      'WEBHOOK_MISSING',
      `Order ${order.reference} was paid but Paystack's webhook never reached SNS. Tickets were issued after ` +
        'checking with Paystack directly. Check the webhook URL in Paystack → Settings → API Keys & Webhooks.',
    );
  }
  return 'PAID';
}

// ── Hold expiry ──

/** Expires one order whose hold has run out, checking with Paystack first (missed-webhook safety net). */
export async function expireOrder(
  orderId: string,
  now = new Date(),
): Promise<'EXPIRED' | 'PAID' | 'SKIPPED'> {
  const order = await prisma.order.findUnique({ where: { id: orderId } });
  if (!order || order.status !== 'PENDING' || !order.expiresAt || order.expiresAt > now) return 'SKIPPED';
  if (config.paystackEnabled) {
    try {
      const outcome = await confirmPayment(order.reference, 'reconcile');
      if (outcome === 'PAID' || outcome === 'ALREADY_PAID') return 'PAID';
      if (outcome === 'FLAGGED') return 'SKIPPED';
    } catch (error) {
      // Not found at Paystack (never opened checkout) or Paystack unreachable: release the hold.
      // A payment that still arrives later is handled by the webhook (late-payment path).
      logger.info({ orderId, err: error instanceof Error ? error.message : error }, 'expiring unpaid order');
    }
  }
  const released = await prisma.$transaction((tx) => releaseOrderTx(tx, orderId, 'EXPIRED'), TX_OPTIONS);
  return released ? 'EXPIRED' : 'SKIPPED';
}

/** Safety net run every minute: expire any hold that's overdue. */
export async function sweepExpiredOrders(now = new Date()): Promise<number> {
  const due = await prisma.order.findMany({
    where: { status: 'PENDING', expiresAt: { lt: now } },
    select: { id: true },
    orderBy: { expiresAt: 'asc' },
    take: 100,
  });
  let expired = 0;
  for (const { id } of due) {
    try {
      if ((await expireOrder(id, now)) === 'EXPIRED') expired++;
    } catch (error) {
      logger.error({ err: error, orderId: id }, 'failed to expire order');
    }
  }
  return expired;
}

// ── Refunds and chargebacks ──

/**
 * Voids an order's tickets and (optionally) returns its inventory for resale. Runs once per order:
 * the caller has already moved the order out of PAID with a conditional update.
 */
export async function voidOrderTicketsTx(
  tx: Prisma.TransactionClient,
  orderId: string,
  status: 'REFUNDED' | 'VOID',
  reason: string,
  releaseInventory: boolean,
): Promise<number> {
  // A refunded or reversed order no longer counts as a referral (withdraws a reward still in review).
  await rejectReferralTx(tx, orderId, `order ${status === 'REFUNDED' ? 'refunded' : 'voided'}: ${reason}`);
  // The points it earned go back too (Phase 7).
  await reverseOrderPointsTx(tx, orderId);
  const voided = await tx.ticket.updateMany({
    where: { orderId, status: { in: ['VALID', 'CHECKED_IN'] } },
    data: { status, voidedAt: new Date(), voidReason: reason.slice(0, 200) },
  });
  if (releaseInventory) {
    const items = await tx.orderItem.findMany({ where: { orderId } });
    for (const item of items) {
      await tx.ticketTier.updateMany({
        where: { id: item.tierId, quantitySold: { gte: item.quantity } },
        data: { quantitySold: { decrement: item.quantity } },
      });
    }
  }
  return voided.count;
}

const refundWebhookSchema = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  transaction_reference: z.string().optional(),
  transaction: z.object({ reference: z.string().optional() }).partial().optional(),
  amount: z.number().optional(),
});

function referenceOf(data: z.infer<typeof refundWebhookSchema>): string | undefined {
  return data.transaction_reference ?? data.transaction?.reference;
}

/** `refund.processed` / `refund.failed`: confirm admin refunds, and catch refunds made in Paystack's dashboard. */
export async function handleRefundWebhook(
  event: 'refund.processed' | 'refund.failed',
  raw: unknown,
): Promise<boolean> {
  const parsed = refundWebhookSchema.safeParse(raw);
  if (!parsed.success) return false;
  const data = parsed.data;
  const reference = referenceOf(data);
  if (!reference) return false;
  const payment = await prisma.payment.findUnique({ where: { reference }, include: { order: true } });
  if (!payment) return false;
  const providerRefundId = data.id !== undefined ? String(data.id) : null;

  if (event === 'refund.failed') {
    await prisma.refund.updateMany({
      where: { orderId: payment.orderId, status: 'PENDING' },
      data: { status: 'FAILED' },
    });
    await alertHost(
      'REFUND',
      `The refund for order ${payment.order.reference} FAILED at Paystack. Please check it.`,
    );
    return true;
  }

  const created = await prisma.$transaction(async (tx) => {
    const pending = await tx.refund.findFirst({
      where: {
        orderId: payment.orderId,
        OR: [{ providerRefundId }, { status: 'PENDING' }],
      },
    });
    if (pending) {
      await tx.refund.update({
        where: { id: pending.id },
        data: {
          status: 'PROCESSED',
          processedAt: new Date(),
          ...(providerRefundId ? { providerRefundId } : {}),
        },
      });
      return false;
    }
    // Refunded from Paystack's dashboard: void the tickets here too.
    const moved = await tx.order.updateMany({
      where: { id: payment.orderId, status: { in: ['PAID', 'FLAGGED'] } },
      data: { status: 'REFUNDED' },
    });
    await tx.refund.create({
      data: {
        orderId: payment.orderId,
        paymentId: payment.id,
        amountKobo: data.amount ?? payment.order.totalKobo,
        status: 'PROCESSED',
        providerRefundId,
        reason: 'Refunded in the Paystack dashboard',
        processedAt: new Date(),
      },
    });
    await tx.payment.update({ where: { id: payment.id }, data: { status: 'REFUNDED' } });
    if (moved.count === 1) {
      await voidOrderTicketsTx(
        tx,
        payment.orderId,
        'REFUNDED',
        'refunded in Paystack',
        payment.order.status === 'PAID',
      );
    }
    return true;
  }, TX_OPTIONS);

  if (created) {
    await writeAudit({
      actor: SYSTEM,
      action: 'order.refunded',
      entityType: 'Order',
      entityId: payment.orderId,
      after: { status: 'REFUNDED', via: 'paystack-dashboard' },
    });
    await alertHost(
      'REFUND',
      `Order ${payment.order.reference} was refunded in Paystack. Its tickets no longer work.`,
    );
  }
  return true;
}

const disputeWebhookSchema = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  transaction: z.object({ reference: z.string() }).partial().optional(),
  transaction_reference: z.string().optional(),
});

/** `charge.dispute.create`: the buyer is reversing the payment. Void the tickets now and flag the buyer. */
export async function handleDisputeWebhook(raw: unknown): Promise<boolean> {
  const parsed = disputeWebhookSchema.safeParse(raw);
  if (!parsed.success) return false;
  const data = parsed.data;
  const reference = data.transaction?.reference ?? data.transaction_reference;
  if (!reference) return false;
  const payment = await prisma.payment.findUnique({ where: { reference }, include: { order: true } });
  if (!payment) return false;
  const order = payment.order;

  const voided = await prisma.$transaction(async (tx) => {
    const moved = await tx.order.updateMany({
      where: { id: order.id, status: { in: ['PAID', 'PARTIALLY_REFUNDED'] } },
      data: { status: 'FLAGGED', flaggedAt: new Date(), flaggedReason: 'chargeback / dispute opened' },
    });
    if (moved.count !== 1) return null; // already handled (duplicate event) or not a paid order
    await tx.payment.update({ where: { id: payment.id }, data: { status: 'REVERSED' } });
    await tx.contact.update({
      where: { id: order.contactId },
      data: { flaggedAt: new Date(), flaggedReason: `chargeback on order ${order.reference}` },
    });
    return voidOrderTicketsTx(tx, order.id, 'VOID', 'chargeback', false);
  }, TX_OPTIONS);
  if (voided === null) return true;

  await recordSecurityEvent('CHARGEBACK', 'WARN', {
    contactId: order.contactId,
    details: { orderId: order.id, reference: order.reference },
  });
  await writeAudit({
    actor: SYSTEM,
    action: 'order.chargeback',
    entityType: 'Order',
    entityId: order.id,
    after: { status: 'FLAGGED', ticketsVoided: voided },
  });
  await alertHost(
    'CHARGEBACK',
    `A chargeback was opened on order ${order.reference} (${formatNaira(order.totalKobo)}). ` +
      `${voided} ticket(s) were cancelled and the buyer was flagged.`,
  );
  return true;
}
