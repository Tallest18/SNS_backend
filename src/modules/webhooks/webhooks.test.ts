/**
 * Paystack webhooks (Section 3A.1): only signed webhooks are processed, the verify API must agree
 * on everything, duplicates are ignored, and every mismatch is flagged without issuing tickets.
 */
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { config } from '../../config/env.js';
import { getRecordedJobs } from '../../jobs/queue.js';
import { signWebhookBody } from '../../lib/paystack.js';
import { prisma } from '../../lib/prisma.js';
import {
  chargeSuccess,
  createFakePaystack,
  sendWebhook,
  type FakePaystack,
} from '../../test/fake-paystack.js';
import { createChristmasParty } from '../../test/fixtures.js';
import { makeApp, type TestApp } from '../../test/helpers.js';
import { expireOrder } from '../payments/payments.service.js';

let app: TestApp;
let paystack: FakePaystack;
let party: Awaited<ReturnType<typeof createChristmasParty>>;

beforeEach(async () => {
  app = makeApp();
  paystack = createFakePaystack();
  paystack.install();
  party = await createChristmasParty();
});

afterEach(() => paystack.uninstall());

/** Starts a real checkout: 2 Girls tickets, one for the buyer and one for a guest. */
async function pendingOrder(phone = '0803 123 4567') {
  const res = await request(app)
    .post('/api/v1/checkout')
    .set('Idempotency-Key', randomUUID())
    .send({
      eventSlug: party.event.slug,
      items: [{ tierId: party.tiers.girls.id, quantity: 2 }],
      buyer: { name: 'Ada Obi', phone, email: 'ada@example.com' },
      guests: [{ name: 'Bisi Ade', phone: '0803 000 0001' }],
      ageConfirmed: true,
    });
  expect(res.status).toBe(201);
  return prisma.order.findUniqueOrThrow({ where: { reference: res.body.checkout.reference } });
}

const alerts = () => getRecordedJobs('host-alert').map((j) => j.data.kind);

describe('signature', () => {
  it('rejects a forged or missing signature, logs it, and changes nothing', async () => {
    const order = await pendingOrder();
    const payload = chargeSuccess(order.reference, order.totalKobo);
    const forged = await sendWebhook(app, payload, {
      signature: signWebhookBody(JSON.stringify(payload), 'sk_test_x'),
    });
    expect(forged.status).toBe(401);
    const missing = await request(app)
      .post('/api/v1/webhooks/paystack')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify(payload));
    expect(missing.status).toBe(401);

    expect(await prisma.securityEvent.count({ where: { type: 'WEBHOOK_SIGNATURE_INVALID' } })).toBe(2);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('PENDING');
    expect(await prisma.ticket.count()).toBe(0);
    expect(await prisma.webhookEvent.count()).toBe(0);
    expect(paystack.calls.filter((c) => c.path.startsWith('/transaction/verify'))).toHaveLength(0);
  });

  it('rejects malformed JSON and oversized bodies even when signed', async () => {
    const bad = '{"event": "charge.success", ';
    const res = await request(app)
      .post('/api/v1/webhooks/paystack')
      .set('Content-Type', 'application/json')
      .set('x-paystack-signature', signWebhookBody(bad))
      .send(bad);
    expect(res.status).toBe(400);
    const huge = JSON.stringify({ event: 'x', data: { pad: 'a'.repeat(300_000) } });
    const big = await request(app)
      .post('/api/v1/webhooks/paystack')
      .set('Content-Type', 'application/json')
      .set('x-paystack-signature', signWebhookBody(huge))
      .send(huge);
    expect(big.status).toBe(413);
  });

  it('optionally only accepts Paystackâ€™s IP addresses', async () => {
    const original = config.paystackWebhookIps;
    (config as { paystackWebhookIps: string[] }).paystackWebhookIps = ['52.31.139.75'];
    try {
      const res = await sendWebhook(app, chargeSuccess('SNS-AAAAAAAAAAAAAAAA', 100));
      expect(res.status).toBe(403);
      expect(await prisma.securityEvent.count({ where: { type: 'WEBHOOK_IP_BLOCKED' } })).toBe(1);
    } finally {
      (config as { paystackWebhookIps: readonly string[] }).paystackWebhookIps = original;
    }
  });
});

describe('charge.success', () => {
  it('marks the order paid only after verify agrees, issues one ticket per person and queues delivery', async () => {
    const order = await pendingOrder();
    const res = await sendWebhook(app, chargeSuccess(order.reference, order.totalKobo));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true, result: 'processed' });

    const paid = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      include: { tickets: { orderBy: { createdAt: 'asc' } }, payments: true, reservations: true },
    });
    expect(paid.status).toBe('PAID');
    expect(paid.tickets.map((t) => t.holderName).sort()).toEqual(['Ada Obi', 'Bisi Ade']);
    expect(new Set(paid.tickets.map((t) => t.holderContactId)).size).toBe(2);
    expect(paid.reservations[0]!.status).toBe('CONVERTED');
    expect(paid.payments[0]).toMatchObject({ status: 'SUCCESS', paidAmountKobo: order.totalKobo });
    // Nothing about the customer or card is stored from Paystack's response.
    expect(JSON.stringify(paid.payments[0]!.rawVerifyPayload)).not.toMatch(/customer|email|authorization/);

    const tier = await prisma.ticketTier.findUniqueOrThrow({ where: { id: party.tiers.girls.id } });
    expect([tier.quantityHeld, tier.quantitySold]).toEqual([0, 2]);
    expect(getRecordedJobs('deliver-tickets')).toMatchObject([
      { data: { orderId: order.id, reason: 'purchase' } },
    ]);
    expect(await prisma.auditLog.count({ where: { action: 'order.paid', entityId: order.id } })).toBe(1);
    const stored = await prisma.webhookEvent.findFirstOrThrow();
    expect(stored.status).toBe('PROCESSED');
    expect(JSON.stringify(stored.payload)).not.toContain('customer');
  });

  it('a redelivered webhook is acknowledged but never issues tickets twice', async () => {
    const order = await pendingOrder();
    const payload = chargeSuccess(order.reference, order.totalKobo);
    const results = await Promise.all([
      sendWebhook(app, payload),
      sendWebhook(app, payload),
      sendWebhook(app, payload),
    ]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(results.map((r) => r.body.result).sort()).toEqual(['duplicate', 'duplicate', 'processed']);
    expect(await prisma.ticket.count()).toBe(2);
    expect(getRecordedJobs('deliver-tickets')).toHaveLength(1);
  });

  it('ignores what the webhook body claims: the verify API is the source of truth', async () => {
    const order = await pendingOrder();
    // Signed, but the body's amount is nonsense: it isn't used.
    await sendWebhook(app, chargeSuccess(order.reference, 1));
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('PAID');

    const other = await pendingOrder('0803 123 4568');
    paystack.transactions.get(other.reference)!.verify = { status: 'failed' };
    const res = await sendWebhook(app, chargeSuccess(other.reference, other.totalKobo));
    expect(res.body.result).toBe('ignored');
    expect((await prisma.order.findUniqueOrThrow({ where: { id: other.id } })).status).toBe('PENDING');
  });

  it.each([
    ['underpaid', { amount: 100_000 }],
    ['a different currency', { currency: 'USD' }],
    ['a different reference', { reference: 'SNS-ZZZZZZZZZZZZZZZZ' }],
    ['overpaid', { amount: 99_999_999 }],
  ])(
    'flags the order (no tickets, CRITICAL event, host alert) when Paystack reports %s',
    async (_label, verify) => {
      const order = await pendingOrder();
      paystack.transactions.get(order.reference)!.verify = verify;
      const res = await sendWebhook(app, chargeSuccess(order.reference, order.totalKobo));
      expect(res.status).toBe(200);
      const flagged = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
      expect(flagged.status).toBe('FLAGGED');
      expect(flagged.flaggedReason).toBeTruthy();
      expect(await prisma.ticket.count()).toBe(0);
      const event = await prisma.securityEvent.findFirstOrThrow({ where: { type: 'PAYMENT_MISMATCH' } });
      expect(event.severity).toBe('CRITICAL');
      expect(alerts()).toContain('PAYMENT_FLAGGED');
      // The held tickets go back on sale.
      const tier = await prisma.ticketTier.findUniqueOrThrow({ where: { id: party.tiers.girls.id } });
      expect([tier.quantityHeld, tier.quantitySold]).toEqual([0, 0]);
    },
  );

  it('flags a Paystack transaction that is replayed for a second order', async () => {
    const first = await pendingOrder();
    const second = await pendingOrder('0803 123 4568');
    paystack.transactions.get(first.reference)!.verify = { id: 777 };
    paystack.transactions.get(second.reference)!.verify = { id: 777 };
    await sendWebhook(app, chargeSuccess(first.reference, first.totalKobo));
    await sendWebhook(app, chargeSuccess(second.reference, second.totalKobo));
    expect((await prisma.order.findUniqueOrThrow({ where: { id: first.id } })).status).toBe('PAID');
    expect((await prisma.order.findUniqueOrThrow({ where: { id: second.id } })).status).toBe('FLAGGED');
    expect(await prisma.ticket.count({ where: { orderId: second.id } })).toBe(0);
  });

  it('logs and ignores payments for references we never issued', async () => {
    const res = await sendWebhook(app, chargeSuccess('SNS-UNKNOWNREF00000', 500_000));
    expect(res.status).toBe(200);
    expect(res.body.result).toBe('ignored');
    expect(await prisma.securityEvent.count({ where: { type: 'PAYMENT_UNKNOWN_REFERENCE' } })).toBe(1);
  });

  it('answers 500 when Paystack canâ€™t be reached, so Paystack retries, and succeeds on the retry', async () => {
    const order = await pendingOrder();
    const payload = chargeSuccess(order.reference, order.totalKobo);
    paystack.failWith = 'network';
    expect((await sendWebhook(app, payload)).status).toBe(503);
    expect((await prisma.webhookEvent.findFirstOrThrow()).status).toBe('FAILED');
    paystack.failWith = null;
    const retry = await sendWebhook(app, payload);
    expect(retry.body.result).toBe('processed');
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('PAID');
  });
});

describe('late payments', () => {
  it('a payment after the hold expired still gets tickets if they are available', async () => {
    const order = await pendingOrder();
    paystack.transactions.get(order.reference)!.verify = { status: 'abandoned' };
    await expireOrder(order.id, new Date(order.expiresAt!.getTime() + 1));
    paystack.transactions.get(order.reference)!.verify = {};

    await sendWebhook(app, chargeSuccess(order.reference, order.totalKobo));
    const paid = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(paid.status).toBe('PAID');
    const tier = await prisma.ticketTier.findUniqueOrThrow({ where: { id: party.tiers.girls.id } });
    expect([tier.quantityHeld, tier.quantitySold]).toEqual([0, 2]);
  });

  it('flags a late payment when the tickets sold out meanwhile (refund needed)', async () => {
    const order = await pendingOrder();
    paystack.transactions.get(order.reference)!.verify = { status: 'abandoned' };
    await expireOrder(order.id, new Date(order.expiresAt!.getTime() + 1));
    await prisma.ticketTier.update({ where: { id: party.tiers.girls.id }, data: { quantitySold: 200 } });
    paystack.transactions.get(order.reference)!.verify = {};

    await sendWebhook(app, chargeSuccess(order.reference, order.totalKobo));
    const flagged = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(flagged.status).toBe('FLAGGED');
    expect(flagged.flaggedReason).toContain('sold out');
    expect(await prisma.ticket.count()).toBe(0);
    const tier = await prisma.ticketTier.findUniqueOrThrow({ where: { id: party.tiers.girls.id } });
    expect(tier.quantitySold).toBe(200);
  });

  it('flags money that arrives for a cancelled order', async () => {
    const order = await pendingOrder();
    await prisma.order.update({ where: { id: order.id }, data: { status: 'CANCELLED' } });
    await sendWebhook(app, chargeSuccess(order.reference, order.totalKobo));
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('FLAGGED');
    expect(await prisma.ticket.count()).toBe(0);
  });
});

describe('refunds and chargebacks', () => {
  async function paidOrder() {
    const order = await pendingOrder();
    await sendWebhook(app, chargeSuccess(order.reference, order.totalKobo));
    return order;
  }

  it('a refund made in the Paystack dashboard voids the tickets and frees the seats', async () => {
    const order = await paidOrder();
    const res = await sendWebhook(app, {
      event: 'refund.processed',
      data: {
        id: 9001,
        transaction_reference: order.reference,
        amount: order.totalKobo,
        status: 'processed',
      },
    });
    expect(res.body.result).toBe('processed');
    const refunded = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      include: { tickets: true },
    });
    expect(refunded.status).toBe('REFUNDED');
    expect(refunded.tickets.every((t) => t.status === 'REFUNDED')).toBe(true);
    const tier = await prisma.ticketTier.findUniqueOrThrow({ where: { id: party.tiers.girls.id } });
    expect(tier.quantitySold).toBe(0);
    expect(alerts()).toContain('REFUND');
  });

  it('a chargeback voids the tickets, flags the order and the buyer, and alerts the host', async () => {
    const order = await paidOrder();
    const res = await sendWebhook(app, {
      event: 'charge.dispute.create',
      data: { id: 55, transaction: { reference: order.reference }, status: 'awaiting-merchant-feedback' },
    });
    expect(res.body.result).toBe('processed');
    const flagged = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      include: { tickets: true },
    });
    expect(flagged.status).toBe('FLAGGED');
    expect(flagged.tickets.every((t) => t.status === 'VOID')).toBe(true);
    expect(
      (await prisma.contact.findUniqueOrThrow({ where: { id: order.contactId } })).flaggedAt,
    ).not.toBeNull();
    expect(await prisma.securityEvent.count({ where: { type: 'CHARGEBACK' } })).toBe(1);
    expect(alerts()).toContain('CHARGEBACK');
    // Seats are NOT resold: the money may still come back to the host.
    const tier = await prisma.ticketTier.findUniqueOrThrow({ where: { id: party.tiers.girls.id } });
    expect(tier.quantitySold).toBe(2);
  });

  it('ignores event types it does not handle', async () => {
    const res = await sendWebhook(app, { event: 'transfer.success', data: { id: 1 } });
    expect(res.body.result).toBe('ignored');
  });
});
