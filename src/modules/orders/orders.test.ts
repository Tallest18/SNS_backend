/**
 * Admin orders (Section 3A.1/3A.3): RBAC, masked buyer details, refunds behind a 2FA step-up, an
 * Owner-only manual override with a written reason, and capped, audited comp tickets.
 */
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Role } from '../../config/roles.js';
import { getRecordedJobs } from '../../jobs/queue.js';
import { prisma } from '../../lib/prisma.js';
import { formatTicketCode } from '../../lib/ticket-token.js';
import { buyTickets, createFakePaystack, sendWebhook, type FakePaystack } from '../../test/fake-paystack.js';
import { createChristmasParty } from '../../test/fixtures.js';
import {
  bearer,
  createStaffUser,
  makeApp,
  nextTotpCode,
  signIn,
  type TestApp,
  type TestUser,
} from '../../test/helpers.js';

let app: TestApp;
let paystack: FakePaystack;
let party: Awaited<ReturnType<typeof createChristmasParty>>;
let owner: TestUser;
let admin: TestUser;

beforeEach(async () => {
  app = makeApp();
  paystack = createFakePaystack();
  paystack.install();
  party = await createChristmasParty();
  owner = await createStaffUser({ role: 'OWNER', totp: true });
  admin = await createStaffUser({ role: 'ADMIN', totp: true });
});

afterEach(() => paystack.uninstall());

/** Signing in with 2FA counts as a fresh step-up (valid for 5 minutes). */
const freshToken = async (user: TestUser) => (await signIn(app, user)).accessToken;

/** A token WITHOUT a recent 2FA confirmation (as after a silent refresh). */
async function staleToken(user: TestUser): Promise<string> {
  const session = await signIn(app, user);
  const refreshed = await session.agent.post('/api/v1/auth/refresh').set('X-CSRF-Token', session.csrfToken);
  return refreshed.body.accessToken as string;
}

const buy = (phone = '0803 123 4567') =>
  buyTickets(app, { eventSlug: party.event.slug, tierId: party.tiers.girls.id, quantity: 2, phone });

async function pendingOrderId(): Promise<string> {
  const res = await request(app)
    .post('/api/v1/checkout')
    .set('Idempotency-Key', `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`)
    .send({
      eventSlug: party.event.slug,
      items: [{ tierId: party.tiers.girls.id, quantity: 1 }],
      buyer: { name: 'Bank Transfer', phone: '0803 222 3333' },
      ageConfirmed: true,
    });
  return (await prisma.order.findUniqueOrThrow({ where: { reference: res.body.checkout.reference } })).id;
}

const alerts = () => getRecordedJobs('host-alert').map((j) => j.data.kind);

describe('who can see orders', () => {
  it('refuses anonymous callers, door staff and promoters', async () => {
    expect((await request(app).get('/api/v1/admin/orders')).status).toBe(401);
    for (const role of ['DOOR_STAFF', 'PROMOTER'] as Role[]) {
      const { accessToken } = await signIn(app, await createStaffUser({ role }));
      expect(
        (
          await request(app)
            .get('/api/v1/admin/orders')
            .set(...bearer(accessToken))
        ).status,
      ).toBe(403);
    }
  });

  it('lists and searches orders with phone numbers and emails masked', async () => {
    const order = await buy();
    await buy('0803 999 0000');
    const token = await freshToken(admin);
    const list = await request(app)
      .get('/api/v1/admin/orders')
      .set(...bearer(token));
    expect(list.status).toBe(200);
    expect(list.body.data).toHaveLength(2);
    expect(JSON.stringify(list.body)).not.toMatch(/2348031234567|ada@example\.com/);
    expect(list.body.data[0].buyerPhone).toMatch(/\*\*\*/);

    for (const q of [order.reference, '08031234567', formatTicketCode(order.tickets[0]!.code)]) {
      const found = await request(app)
        .get('/api/v1/admin/orders')
        .query({ q })
        .set(...bearer(token));
      expect(found.body.data.map((o: { id: string }) => o.id)).toEqual([order.id]);
    }

    const detail = await request(app)
      .get(`/api/v1/admin/orders/${order.id}`)
      .set(...bearer(token));
    expect(detail.body.order.tickets).toHaveLength(2);
    expect(JSON.stringify(detail.body)).not.toMatch(/2348031234567|ada@example\.com|rawVerifyPayload/);
  });
});

describe('refunds', () => {
  it('need a fresh 2FA step-up and a written reason', async () => {
    const order = await buy();
    const stale = await request(app)
      .post(`/api/v1/admin/orders/${order.id}/refund`)
      .set(...bearer(await staleToken(admin)))
      .send({ reason: 'Buyer cannot attend the party' });
    expect(stale.status).toBe(403);
    expect(stale.body.error.code).toBe('STEP_UP_REQUIRED');
    const noReason = await request(app)
      .post(`/api/v1/admin/orders/${order.id}/refund`)
      .set(...bearer(await freshToken(admin)))
      .send({ reason: 'no' });
    expect(noReason.status).toBe(400);
    expect(paystack.refunds).toHaveLength(0);
  });

  it('refunds through Paystack, voids the tickets at once, frees the seats and alerts the host', async () => {
    const order = await buy();
    const res = await request(app)
      .post(`/api/v1/admin/orders/${order.id}/refund`)
      .set(...bearer(await freshToken(admin)))
      .send({ reason: 'Buyer cannot attend the party' });
    expect(res.status).toBe(200);
    expect(res.body.order.status).toBe('REFUNDED');
    expect(paystack.refunds).toEqual([
      { transaction: order.reference, note: 'Buyer cannot attend the party' },
    ]);

    const tickets = await prisma.ticket.findMany({ where: { orderId: order.id } });
    expect(tickets.every((t) => t.status === 'REFUNDED')).toBe(true);
    const tier = await prisma.ticketTier.findUniqueOrThrow({ where: { id: party.tiers.girls.id } });
    expect(tier.quantitySold).toBe(0);
    const refund = await prisma.refund.findFirstOrThrow({ where: { orderId: order.id } });
    expect(refund).toMatchObject({ status: 'PENDING', initiatedById: admin.user.id });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'order.refund' } });
    expect(audit.reason).toBe('Buyer cannot attend the party');
    expect(alerts()).toContain('REFUND');

    // Paystack confirms later: the refund is marked processed, nothing is voided twice.
    await sendWebhook(app, {
      event: 'refund.processed',
      data: { id: 1, transaction_reference: order.reference, amount: order.totalKobo },
    });
    expect((await prisma.refund.findFirstOrThrow({ where: { orderId: order.id } })).status).toBe('PROCESSED');
    expect(await prisma.refund.count()).toBe(1);

    const twice = await request(app)
      .post(`/api/v1/admin/orders/${order.id}/refund`)
      .set(...bearer(await freshToken(admin)))
      .send({ reason: 'Trying to refund again' });
    expect(twice.status).toBe(409);
  });

  it('keeps the tickets valid when Paystack refuses the refund', async () => {
    const order = await buy();
    paystack.failWith = 'error';
    const res = await request(app)
      .post(`/api/v1/admin/orders/${order.id}/refund`)
      .set(...bearer(await freshToken(admin)))
      .send({ reason: 'Buyer cannot attend the party' });
    expect(res.status).toBe(503);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('PAID');
    expect(await prisma.ticket.count({ where: { orderId: order.id, status: 'VALID' } })).toBe(2);
  });
});

describe('manual payment override (Owner only)', () => {
  const reason = 'Bank transfer received 19 Jan, checked in the bank app';

  it('is refused for Admins even with 2FA, and for an Owner without a fresh step-up', async () => {
    const id = await pendingOrderId();
    const asAdmin = await request(app)
      .post(`/api/v1/admin/orders/${id}/override`)
      .set(...bearer(await freshToken(admin)))
      .send({ reason });
    expect(asAdmin.status).toBe(403);
    const stale = await request(app)
      .post(`/api/v1/admin/orders/${id}/override`)
      .set(...bearer(await staleToken(owner)))
      .send({ reason });
    expect(stale.body.error.code).toBe('STEP_UP_REQUIRED');
    const noReason = await request(app)
      .post(`/api/v1/admin/orders/${id}/override`)
      .set(...bearer(await freshToken(owner)))
      .send({});
    expect(noReason.status).toBe(400);
    expect((await prisma.order.findUniqueOrThrow({ where: { id } })).status).toBe('PENDING');
    expect(await prisma.ticket.count()).toBe(0);
  });

  it('issues the tickets with the reason recorded, a CRITICAL security event and a host alert', async () => {
    const id = await pendingOrderId();
    const session = await signIn(app, owner);
    const stepUp = await request(app)
      .post('/api/v1/auth/step-up')
      .set(...bearer(session.accessToken))
      .send({ code: nextTotpCode(owner.totpSecret!) });
    const res = await request(app)
      .post(`/api/v1/admin/orders/${id}/override`)
      .set(...bearer(stepUp.body.accessToken ?? session.accessToken))
      .send({ reason });
    expect(res.status).toBe(200);
    expect(res.body.order.status).toBe('PAID');
    expect(res.body.order.tickets).toHaveLength(1);
    const payment = await prisma.payment.findFirstOrThrow({
      where: { orderId: id, provider: 'MANUAL_OVERRIDE' },
    });
    expect(payment).toMatchObject({ overrideById: owner.user.id, overrideReason: reason, status: 'SUCCESS' });
    const event = await prisma.securityEvent.findFirstOrThrow({ where: { type: 'PAYMENT_OVERRIDE' } });
    expect(event.severity).toBe('CRITICAL');
    expect((await prisma.auditLog.findFirstOrThrow({ where: { action: 'payment.override' } })).reason).toBe(
      reason,
    );
    expect(alerts()).toContain('PAYMENT_OVERRIDE');
    expect(getRecordedJobs('deliver-tickets').at(-1)).toMatchObject({ data: { orderId: id } });
    const tier = await prisma.ticketTier.findUniqueOrThrow({ where: { id: party.tiers.girls.id } });
    expect([tier.quantityHeld, tier.quantitySold]).toEqual([0, 1]);

    // Never twice.
    const again = await request(app)
      .post(`/api/v1/admin/orders/${id}/override`)
      .set(...bearer(await freshToken(owner)))
      .send({ reason });
    expect(again.status).toBe(409);
  });
});

describe('comp (free) tickets', () => {
  const comp = (token: string, overrides: Record<string, unknown> = {}) =>
    request(app)
      .post('/api/v1/admin/orders/comps')
      .set(...bearer(token))
      .send({
        eventId: party.event.id,
        tierId: party.tiers.vip.id,
        quantity: 2,
        name: 'DJ Spinz',
        phone: '0803 444 5555',
        reason: 'Resident DJ and plus one',
        ...overrides,
      });

  it('issues audited, separately counted free tickets and alerts the host', async () => {
    const res = await comp(await freshToken(admin));
    expect(res.status).toBe(201);
    expect(res.body.order).toMatchObject({
      isComp: true,
      totalKobo: 0,
      compReason: 'Resident DJ and plus one',
    });
    expect(await prisma.ticket.count({ where: { isComp: true } })).toBe(2);
    expect(
      (await prisma.ticketTier.findUniqueOrThrow({ where: { id: party.tiers.vip.id } })).quantitySold,
    ).toBe(2);
    expect(await prisma.auditLog.count({ where: { action: 'order.comp' } })).toBe(1);
    expect(alerts()).toContain('COMP_TICKETS');
    expect(getRecordedJobs('deliver-tickets').at(-1)).toMatchObject({ data: { reason: 'comp' } });
    // Comp orders never show up on the public order-status endpoint.
    const ref = (await prisma.order.findFirstOrThrow({ where: { isComp: true } })).reference;
    expect((await request(app).get(`/api/v1/checkout/orders/${ref}`)).status).toBe(404);
  });

  it('enforces the per-event comp limit', async () => {
    await prisma.event.update({ where: { id: party.event.id }, data: { compTicketLimit: 3 } });
    const token = await freshToken(admin);
    expect((await comp(token)).status).toBe(201);
    const over = await comp(token, { phone: '0803 444 5556' });
    expect(over.status).toBe(409);
    expect(over.body.error.message).toContain('Comp limit');
    expect(await prisma.ticket.count({ where: { isComp: true } })).toBe(2);
  });

  it('is not available to door staff or promoters', async () => {
    const { accessToken } = await signIn(app, await createStaffUser({ role: 'DOOR_STAFF' }));
    expect((await comp(accessToken)).status).toBe(403);
    expect(await prisma.ticket.count()).toBe(0);
  });
});

describe('resend', () => {
  it('queues the tickets again for a paid order only', async () => {
    const order = await buy();
    const token = await freshToken(admin);
    const res = await request(app)
      .post(`/api/v1/admin/orders/${order.id}/resend`)
      .set(...bearer(token));
    expect(res.status).toBe(202);
    expect(getRecordedJobs('deliver-tickets').at(-1)).toMatchObject({
      data: { orderId: order.id, reason: 'resend' },
    });
    const pending = await pendingOrderId();
    expect(
      (
        await request(app)
          .post(`/api/v1/admin/orders/${pending}/resend`)
          .set(...bearer(token))
      ).status,
    ).toBe(409);
  });
});
