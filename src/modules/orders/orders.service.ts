/**
 * Admin orders: search, detail, resend, refund, comp (free) tickets and the Owner-only manual
 * payment override (Section 3A.1).
 *
 * - There is NO "mark as paid" for staff. Only the Owner can override, with a fresh 2FA code and a
 *   written reason; it's audited, raises a CRITICAL security event and alerts the host on WhatsApp.
 * - Refunds go through Paystack's refund API, void the tickets at once and free the seats.
 * - Comp tickets need Owner/Admin, are capped per event, audited and reported separately (isComp).
 * - Staff views mask phone numbers and emails.
 */
import { randomFromAlphabet, HUMAN_CODE_ALPHABET } from '../../lib/crypto.js';
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { alertHost } from '../../lib/host-alerts.js';
import { formatNaira } from '../../lib/money.js';
import { createRefund, PaystackError } from '../../lib/paystack.js';
import { maskEmail, maskPhone, normalizePhone } from '../../lib/phone.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import { recordSecurityEvent } from '../../lib/security-events.js';
import { formatTicketCode, newOrderReference, normaliseTicketCode } from '../../lib/ticket-token.js';
import { enqueue } from '../../jobs/queue.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { recordOrderPaid } from '../analytics/tracking.service.js';
import { upsertContact } from '../checkout/checkout.service.js';
import { eventEndsAt } from '../events/events-public.service.js';
import {
  convertReservationsTx,
  issueTicketsTx,
  restorePromoTx,
  SoldOutError,
  voidOrderTicketsTx,
} from '../payments/payments.service.js';
import type { CompInput, OrderListQuery } from './orders.schema.js';

const TX_OPTIONS = { maxWait: 10_000, timeout: 20_000 } as const;

// ── Reading ──

function searchFilter(q: string | undefined): Prisma.OrderWhereInput {
  if (!q) return {};
  if (/^SNS-[A-Z0-9]{16}$/i.test(q)) return { reference: q.toUpperCase() };
  const phone = normalizePhone(q);
  if (phone) return { OR: [{ buyerPhone: phone }, { tickets: { some: { holderPhone: phone } } }] };
  const code = normaliseTicketCode(q);
  return {
    OR: [
      { buyerName: { contains: q, mode: 'insensitive' } },
      { tickets: { some: { holderName: { contains: q, mode: 'insensitive' } } } },
      ...(code.length === 10 ? [{ tickets: { some: { code } } }] : []),
    ],
  };
}

export async function listOrders(query: OrderListQuery) {
  const where: Prisma.OrderWhereInput = {
    ...(query.eventId ? { eventId: query.eventId } : {}),
    ...(query.status ? { status: query.status } : {}),
    ...(query.comp ? { isComp: query.comp === 'true' } : {}),
    ...searchFilter(query.q),
  };
  const rows = await prisma.order.findMany({
    where,
    include: {
      event: { select: { id: true, title: true, slug: true } },
      _count: { select: { tickets: true } },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: query.limit + 1,
    ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
  });
  const page = rows.slice(0, query.limit);
  return {
    data: page.map((o) => ({
      id: o.id,
      reference: o.reference,
      status: o.status,
      isComp: o.isComp,
      buyerName: o.buyerName,
      buyerPhone: maskPhone(o.buyerPhone),
      buyerEmail: o.buyerEmail ? maskEmail(o.buyerEmail) : null,
      totalKobo: o.totalKobo,
      ticketCount: o._count.tickets,
      event: o.event,
      createdAt: o.createdAt.toISOString(),
      paidAt: o.paidAt?.toISOString() ?? null,
      flaggedReason: o.flaggedReason,
    })),
    nextCursor: rows.length > query.limit ? (page.at(-1)?.id ?? null) : null,
  };
}

export async function getOrder(id: string) {
  const order = await prisma.order.findUnique({
    where: { id },
    include: {
      event: { select: { id: true, title: true, slug: true, startsAt: true, endsAt: true } },
      items: { include: { tier: { select: { name: true } } } },
      tickets: { include: { tier: { select: { name: true } } }, orderBy: { createdAt: 'asc' } },
      payments: { orderBy: { createdAt: 'asc' } },
      refunds: { orderBy: { createdAt: 'asc' } },
      promoCode: { select: { code: true } },
    },
  });
  if (!order) throw Errors.notFound('Order not found');
  return {
    id: order.id,
    reference: order.reference,
    status: order.status,
    isComp: order.isComp,
    compReason: order.compReason,
    buyerName: order.buyerName,
    buyerPhone: maskPhone(order.buyerPhone),
    buyerEmail: order.buyerEmail ? maskEmail(order.buyerEmail) : null,
    event: {
      id: order.event.id,
      title: order.event.title,
      slug: order.event.slug,
      startsAt: order.event.startsAt.toISOString(),
      endsAt: eventEndsAt(order.event).toISOString(),
    },
    subtotalKobo: order.subtotalKobo,
    discountKobo: order.discountKobo,
    memberDiscountKobo: order.memberDiscountKobo,
    feeKobo: order.feeKobo,
    totalKobo: order.totalKobo,
    processorFeeKobo: order.processorFeeKobo,
    feeBearer: order.feeBearer,
    promoCode: order.promoCode?.code ?? null,
    createdAt: order.createdAt.toISOString(),
    paidAt: order.paidAt?.toISOString() ?? null,
    expiresAt: order.expiresAt?.toISOString() ?? null,
    flaggedAt: order.flaggedAt?.toISOString() ?? null,
    flaggedReason: order.flaggedReason,
    items: order.items.map((i) => ({
      tierName: i.tier.name,
      quantity: i.quantity,
      unitPriceKobo: i.unitPriceKobo,
      discountKobo: i.bundleDiscountKobo + i.promoDiscountKobo + i.memberDiscountKobo,
      totalKobo: i.totalKobo,
    })),
    tickets: order.tickets.map((t) => ({
      id: t.id,
      code: formatTicketCode(t.code),
      tierName: t.tier.name,
      holderName: t.holderName,
      holderPhone: t.holderPhone ? maskPhone(t.holderPhone) : null,
      status: t.status,
      checkedInAt: t.checkedInAt?.toISOString() ?? null,
    })),
    payments: order.payments.map((p) => ({
      id: p.id,
      provider: p.provider,
      status: p.status,
      amountKobo: p.amountKobo,
      paidAmountKobo: p.paidAmountKobo,
      channel: p.channel,
      paidAt: p.paidAt?.toISOString() ?? null,
      overrideReason: p.overrideReason,
    })),
    refunds: order.refunds.map((r) => ({
      id: r.id,
      amountKobo: r.amountKobo,
      status: r.status,
      reason: r.reason,
      createdAt: r.createdAt.toISOString(),
    })),
  };
}

// ── Resend ──

export async function resendOrder(id: string, actorId: string, meta: RequestMeta) {
  const order = await prisma.order.findUnique({ where: { id } });
  if (!order) throw Errors.notFound('Order not found');
  if (order.status !== 'PAID') throw Errors.conflict('Only paid orders have tickets to send');
  await enqueue('deliver-tickets', { orderId: order.id, reason: 'resend' });
  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: 'order.resend',
    entityType: 'Order',
    entityId: id,
    meta,
  });
  return { queued: true };
}

// ── Refund ──

export async function refundOrder(id: string, actorId: string, reason: string, meta: RequestMeta) {
  const order = await prisma.order.findUnique({ where: { id }, include: { payments: true, event: true } });
  if (!order) throw Errors.notFound('Order not found');
  if (order.status !== 'PAID') throw Errors.conflict('Only paid orders can be refunded');

  const paystackPayment = order.payments.find((p) => p.provider === 'PAYSTACK' && p.status === 'SUCCESS');
  let providerRefundId: string | null = null;
  if (!order.isComp && paystackPayment) {
    try {
      providerRefundId = String((await createRefund(paystackPayment.reference, reason)).id);
    } catch (error) {
      if (error instanceof PaystackError)
        throw Errors.unavailable(`Paystack did not accept the refund: ${error.message}`);
      throw error;
    }
  }

  await prisma.$transaction(async (tx) => {
    const moved = await tx.order.updateMany({
      where: { id, status: 'PAID' },
      data: order.isComp ? { status: 'CANCELLED', cancelledAt: new Date() } : { status: 'REFUNDED' },
    });
    if (moved.count !== 1) throw Errors.conflict('This order changed a moment ago. Refresh and try again.');
    if (!order.isComp) {
      if (paystackPayment) {
        await tx.payment.update({ where: { id: paystackPayment.id }, data: { status: 'REFUNDED' } });
      }
      await tx.refund.create({
        data: {
          orderId: id,
          paymentId: paystackPayment?.id ?? null,
          amountKobo: order.totalKobo,
          // Manual-override payments were taken outside Paystack: the host refunds those by hand.
          status: paystackPayment ? 'PENDING' : 'PROCESSED',
          providerRefundId,
          reason,
          initiatedById: actorId,
          ...(paystackPayment ? {} : { processedAt: new Date() }),
        },
      });
    }
    await voidOrderTicketsTx(tx, id, order.isComp ? 'VOID' : 'REFUNDED', reason, true);
  }, TX_OPTIONS);

  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: order.isComp ? 'order.comp_cancel' : 'order.refund',
    entityType: 'Order',
    entityId: id,
    before: { status: 'PAID' },
    after: { status: order.isComp ? 'CANCELLED' : 'REFUNDED', amountKobo: order.totalKobo },
    reason,
    meta,
  });
  await alertHost(
    'REFUND',
    order.isComp
      ? `Comp order ${order.reference} for ${order.event.title} was cancelled. Reason: ${reason}`
      : `Order ${order.reference} (${formatNaira(order.totalKobo)}) for ${order.event.title} is being refunded. ` +
          `Its tickets no longer work. Reason: ${reason}`,
  );
  return getOrder(id);
}

// ── Manual payment override (Owner only, 2FA step-up) ──

export async function overridePayment(id: string, actorId: string, reason: string, meta: RequestMeta) {
  const order = await prisma.order.findUnique({
    where: { id },
    include: { event: true, _count: { select: { tickets: true } } },
  });
  if (!order) throw Errors.notFound('Order not found');
  if (order.isComp) throw Errors.conflict('Comp orders are already free');
  if (!['PENDING', 'EXPIRED', 'FLAGGED', 'CANCELLED'].includes(order.status)) {
    throw Errors.conflict('Only unpaid or flagged orders can be overridden');
  }
  if (order._count.tickets > 0)
    throw Errors.conflict('This order already had tickets (e.g. a chargeback). Issue new tickets instead.');
  if (new Date() >= eventEndsAt(order.event)) throw Errors.conflict('This event is over');

  try {
    await prisma.$transaction(async (tx) => {
      const claimed = await tx.order.updateMany({
        where: { id, status: order.status },
        data: { status: 'PAID', paidAt: new Date() },
      });
      if (claimed.count !== 1)
        throw Errors.conflict('This order changed a moment ago. Refresh and try again.');
      await convertReservationsTx(tx, id);
      if (order.status !== 'PENDING') await restorePromoTx(tx, order);
      await tx.payment.create({
        data: {
          orderId: id,
          provider: 'MANUAL_OVERRIDE',
          reference: `${order.reference}-OVR-${randomFromAlphabet(6, HUMAN_CODE_ALPHABET)}`,
          status: 'SUCCESS',
          amountKobo: order.totalKobo,
          paidAt: new Date(),
          overrideById: actorId,
          overrideReason: reason,
        },
      });
      await issueTicketsTx(tx, order);
    }, TX_OPTIONS);
  } catch (error) {
    if (error instanceof SoldOutError)
      throw Errors.conflict(`${error.tierName} is sold out; this order can't be honoured`);
    throw error;
  }

  const actor = await prisma.user.findUnique({ where: { id: actorId }, select: { name: true } });
  await recordSecurityEvent('PAYMENT_OVERRIDE', 'CRITICAL', {
    userId: actorId,
    ip: meta.ip,
    details: { orderId: id, reference: order.reference, previousStatus: order.status },
  });
  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: 'payment.override',
    entityType: 'Order',
    entityId: id,
    before: { status: order.status },
    after: { status: 'PAID', amountKobo: order.totalKobo },
    reason,
    meta,
  });
  await alertHost(
    'PAYMENT_OVERRIDE',
    `${actor?.name ?? 'The Owner'} marked order ${order.reference} (${formatNaira(order.totalKobo)}) as PAID manually. ` +
      `Reason: ${reason}`,
  );
  await enqueue('deliver-tickets', { orderId: id, reason: 'purchase' });
  await enqueue('loyalty-order', { orderId: id });
  await recordOrderPaid(id);
  return getOrder(id);
}

// ── Comp tickets ──

export async function issueComps(input: CompInput, actorId: string, meta: RequestMeta) {
  const event = await prisma.event.findUnique({ where: { id: input.eventId }, include: { tiers: true } });
  if (!event) throw Errors.notFound('Event not found');
  if (event.status === 'CANCELLED' || new Date() >= eventEndsAt(event))
    throw Errors.conflict('This event is over');
  const tier = event.tiers.find((t) => t.id === input.tierId);
  if (!tier) throw Errors.badRequest('That ticket type is not part of this event');
  const ticketCount = input.quantity * Math.max(1, tier.seatsPerUnit);
  const reference = newOrderReference();

  const orderId = await prisma.$transaction(async (tx) => {
    // Lock the event row so two admins can't both squeeze past the comp limit.
    await tx.$queryRaw`SELECT "id" FROM "Event" WHERE "id" = ${event.id} FOR UPDATE`;
    const issued = await tx.ticket.count({
      where: { eventId: event.id, isComp: true, status: { in: ['VALID', 'CHECKED_IN'] } },
    });
    if (issued + ticketCount > event.compTicketLimit) {
      throw Errors.conflict(
        `Comp limit reached: ${issued} of ${event.compTicketLimit} free tickets already issued`,
      );
    }
    const taken = await tx.$executeRaw`
      UPDATE "TicketTier"
         SET "quantitySold" = "quantitySold" + ${input.quantity},
             "updatedAt" = (now() AT TIME ZONE 'UTC')
       WHERE "id" = ${tier.id}
         AND "quantitySold" + "quantityHeld" + ${input.quantity} <= "capacity"`;
    if (taken !== 1) throw Errors.conflict(`There aren't enough ${tier.name} tickets left`);

    const contactId = await upsertContact(tx, input);
    const order = await tx.order.create({
      data: {
        reference,
        eventId: event.id,
        contactId,
        buyerName: input.name,
        buyerPhone: input.phone,
        buyerEmail: input.email ?? null,
        status: 'PAID',
        subtotalKobo: 0,
        totalKobo: 0,
        feeBearer: 'HOST',
        isComp: true,
        compIssuedById: actorId,
        compReason: input.reason,
        paidAt: new Date(),
        items: {
          create: {
            tierId: tier.id,
            quantity: input.quantity,
            unitPriceKobo: 0,
            subtotalKobo: 0,
            totalKobo: 0,
          },
        },
        payments: {
          create: {
            provider: 'COMP',
            reference: `${reference}-COMP`,
            status: 'SUCCESS',
            amountKobo: 0,
            paidAmountKobo: 0,
            paidAt: new Date(),
          },
        },
      },
    });
    await issueTicketsTx(tx, order);
    return order.id;
  }, TX_OPTIONS);

  const actor = await prisma.user.findUnique({ where: { id: actorId }, select: { name: true } });
  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: 'order.comp',
    entityType: 'Order',
    entityId: orderId,
    after: { eventId: event.id, tier: tier.name, tickets: ticketCount },
    reason: input.reason,
    meta,
  });
  await alertHost(
    'COMP_TICKETS',
    `${actor?.name ?? 'Staff'} issued ${ticketCount} free ${tier.name} ticket(s) for ${event.title}. Reason: ${input.reason}`,
  );
  await enqueue('deliver-tickets', { orderId, reason: 'comp' });
  return getOrder(orderId);
}
