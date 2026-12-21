/**
 * Checkout (Section 3A.1): server-side pricing, no overselling under load, idempotency, holds that
 * expire, and a status endpoint that can never mark anything paid.
 */
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getRecordedJobs } from '../../jobs/queue.js';
import { prisma } from '../../lib/prisma.js';
import { orderAccessKey } from '../../lib/ticket-token.js';
import { createFakePaystack, type FakePaystack } from '../../test/fake-paystack.js';
import { createChristmasParty, createTier, hoursFromNow } from '../../test/fixtures.js';
import { makeApp, type TestApp } from '../../test/helpers.js';
import { hashUnlockCode } from '../tiers/tiers.service.js';
import { expireOrder, sweepExpiredOrders } from '../payments/payments.service.js';
import { createCheckout } from './checkout.service.js';
import { grossUp } from './pricing.js';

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

const buyer = { name: 'Ada Obi', phone: '0803 123 4567', email: 'ada@example.com' };

function body(overrides: Record<string, unknown> = {}) {
  return {
    eventSlug: party.event.slug,
    items: [{ tierId: party.tiers.girls.id, quantity: 2 }],
    buyer,
    ageConfirmed: true,
    ...overrides,
  };
}

const checkout = (payload: unknown, key: string | null = randomUUID()) => {
  const req = request(app).post('/api/v1/checkout');
  return (key ? req.set('Idempotency-Key', key) : req).send(payload as object);
};

describe('quote', () => {
  it('prices on the server from the database (buyer pays the Paystack fee by default)', async () => {
    const res = await request(app)
      .post('/api/v1/checkout/quote')
      .send({ eventSlug: party.event.slug, items: [{ tierId: party.tiers.girls.id, quantity: 2 }] });
    expect(res.status).toBe(200);
    expect(res.body.quote).toMatchObject({
      subtotalKobo: 1_000_000,
      totalKobo: grossUp(1_000_000),
      feeBearer: 'BUYER',
      ticketCount: 2,
    });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('rejects any attempt to send a price, total or status (strict schema)', async () => {
    for (const extra of [
      { totalKobo: 100 },
      { items: [{ tierId: party.tiers.vip.id, quantity: 1, priceKobo: 100 }] },
      { status: 'PAID' },
    ]) {
      const res = await request(app)
        .post('/api/v1/checkout/quote')
        .send({
          eventSlug: party.event.slug,
          items: [{ tierId: party.tiers.vip.id, quantity: 1 }],
          ...extra,
        });
      expect(res.status).toBe(400);
    }
  });

  it('hides hidden tiers and code-locked tiers without the right code (same answer for both)', async () => {
    const hidden = await createTier({ eventId: party.event.id, name: 'Staff', visibility: 'HIDDEN' });
    const locked = await createTier({
      eventId: party.event.id,
      name: 'Secret Keepers',
      visibility: 'CODE_UNLOCK',
      unlockCodeHash: hashUnlockCode('SUGAR2027'),
      priceKobo: 300_000,
    });
    const quote = (items: unknown) =>
      request(app).post('/api/v1/checkout/quote').send({ eventSlug: party.event.slug, items });
    const a = await quote([{ tierId: hidden.id, quantity: 1 }]);
    const b = await quote([{ tierId: locked.id, quantity: 1 }]);
    const c = await quote([{ tierId: locked.id, quantity: 1, unlockCode: 'WRONG1' }]);
    expect([a.status, b.status, c.status]).toEqual([400, 400, 400]);
    expect(a.body.error.message).toBe(b.body.error.message);
    expect(b.body.error.message).toBe(c.body.error.message);
    const ok = await quote([{ tierId: locked.id, quantity: 1, unlockCode: 'sugar2027' }]);
    expect(ok.status).toBe(200);
  });

  it('refuses paused, ended, cancelled and draft events, and tiers from another event', async () => {
    const quote = (slug: string, tierId = party.tiers.girls.id) =>
      request(app)
        .post('/api/v1/checkout/quote')
        .send({ eventSlug: slug, items: [{ tierId, quantity: 1 }] });
    await prisma.event.update({ where: { id: party.event.id }, data: { salesPaused: true } });
    expect((await quote(party.event.slug)).status).toBe(409);

    const ended = await createChristmasParty({ startsAt: hoursFromNow(-30) });
    expect((await quote(ended.event.slug, ended.tiers.girls.id)).status).toBe(409);
    const draft = await createChristmasParty({ status: 'DRAFT' });
    expect((await quote(draft.event.slug, draft.tiers.girls.id)).status).toBe(404);
    const cancelled = await createChristmasParty({ status: 'CANCELLED' });
    expect((await quote(cancelled.event.slug, cancelled.tiers.girls.id)).status).toBe(409);
    const other = await createChristmasParty();
    expect((await quote(other.event.slug, party.tiers.girls.id)).status).toBe(400);
  });

  it('enforces per-order limits and tier sales windows', async () => {
    const res = await request(app)
      .post('/api/v1/checkout/quote')
      .send({ eventSlug: party.event.slug, items: [{ tierId: party.tiers.girls.id, quantity: 11 }] });
    expect(res.status).toBe(400);
    const later = await createTier({ eventId: party.event.id, name: 'Late', salesStartAt: hoursFromNow(5) });
    const notYet = await request(app)
      .post('/api/v1/checkout/quote')
      .send({ eventSlug: party.event.slug, items: [{ tierId: later.id, quantity: 1 }] });
    expect(notYet.status).toBe(409);
  });
});

describe('starting a checkout', () => {
  it('holds the tickets, creates a PENDING order and hands over to Paystack with the server price', async () => {
    const res = await checkout(body());
    expect(res.status).toBe(201);
    const result = res.body.checkout;
    expect(result.status).toBe('PENDING');
    expect(result.authorizationUrl).toMatch(/^https:\/\/checkout\.paystack\.com\//);
    expect(result.publicKey).toMatch(/^pk_test_/);
    expect(JSON.stringify(res.body)).not.toContain('sk_test_');
    expect(result.accessKey).toHaveLength(24);

    const order = await prisma.order.findUniqueOrThrow({
      where: { reference: result.reference },
      include: { reservations: true, payments: true, tickets: true },
    });
    expect(order.status).toBe('PENDING');
    expect(order.totalKobo).toBe(grossUp(1_000_000));
    expect(order.buyerPhone).toBe('+2348031234567');
    expect(order.tickets).toHaveLength(0); // no tickets before Paystack confirms
    expect(order.reservations).toMatchObject([{ status: 'ACTIVE', quantity: 2 }]);
    expect(order.payments[0]).toMatchObject({ provider: 'PAYSTACK', status: 'INITIALIZED' });
    const tier = await prisma.ticketTier.findUniqueOrThrow({ where: { id: party.tiers.girls.id } });
    expect(tier.quantityHeld).toBe(2);
    expect(tier.quantitySold).toBe(0);

    const sent = paystack.transactions.get(result.reference)!;
    expect(sent.amount).toBe(order.totalKobo);
    expect(sent.callbackUrl).toBe(`http://localhost:3000/checkout/return?reference=${result.reference}`);
    expect(JSON.stringify(sent.metadata)).not.toMatch(/Ada|0803|2348031234567/); // ids only

    // The hold is released by a delayed job (plus the every-minute sweep as a safety net).
    const jobs = getRecordedJobs('expire-order');
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.options?.delayMs).toBeGreaterThanOrEqual(15 * 60_000);
  });

  it('requires an Idempotency-Key, and a retry with the same key never creates a second order', async () => {
    expect((await checkout(body(), null)).status).toBe(400);
    expect((await checkout(body(), 'short')).status).toBe(400);

    const key = randomUUID();
    const [first, second] = await Promise.all([checkout(body(), key), checkout(body(), key)]);
    expect([first.status, second.status]).toEqual([201, 201]);
    expect(first.body.checkout.reference).toBe(second.body.checkout.reference);
    expect(await prisma.order.count()).toBe(1);
    const tier = await prisma.ticketTier.findUniqueOrThrow({ where: { id: party.tiers.girls.id } });
    expect(tier.quantityHeld).toBe(2);
  });

  it('needs the age confirmation for an 18+ party', async () => {
    const res = await checkout(body({ ageConfirmed: false }));
    expect(res.status).toBe(400);
    expect(await prisma.order.count()).toBe(0);
  });

  it('stores marketing consent only when ticked, with the exact wording shown', async () => {
    await checkout(body());
    expect(await prisma.consentRecord.count()).toBe(0);
    await checkout(body({ buyer: { ...buyer, phone: '0803 123 4568' }, consent: { whatsapp: true } }));
    const records = await prisma.consentRecord.findMany();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ channel: 'WHATSAPP', granted: true, source: 'checkout' });
    expect(records[0]!.wording).toContain('STOP');
  });

  it('limits guests to the tickets bought and needs a different number for each', async () => {
    const tooMany = await checkout(
      body({
        guests: [
          { name: 'Bisi', phone: '08030000001' },
          { name: 'Chi', phone: '08030000002' },
        ],
      }),
    );
    expect(tooMany.status).toBe(400);
    const samePhone = await checkout(body({ guests: [{ name: 'Bisi', phone: buyer.phone }] }));
    expect(samePhone.status).toBe(400);
    const ok = await checkout(body({ guests: [{ name: 'Bisi Ade', phone: '08030000001' }] }));
    expect(ok.status).toBe(201);
  });

  it('enforces the per-buyer limit across orders (anti-scalping)', async () => {
    await prisma.event.update({ where: { id: party.event.id }, data: { maxTicketsPerBuyer: 3 } });
    expect((await checkout(body())).status).toBe(201);
    const again = await checkout(body());
    expect(again.status).toBe(409);
    expect(again.body.error.message).toContain('up to 3');
  });

  it('releases the hold and answers 503 when Paystack is down', async () => {
    paystack.failWith = 'network';
    const res = await checkout(body());
    expect(res.status).toBe(503);
    const order = await prisma.order.findFirstOrThrow();
    expect(order.status).toBe('CANCELLED');
    const tier = await prisma.ticketTier.findUniqueOrThrow({ where: { id: party.tiers.girls.id } });
    expect(tier.quantityHeld).toBe(0);
  });

  it('alerts the host once when Paystack rejects our API key (every checkout would fail)', async () => {
    paystack.failWith = 'bad-key';
    expect((await checkout(body())).status).toBe(503);
    expect((await checkout(body())).status).toBe(503);
    const alerts = getRecordedJobs('host-alert').filter((j) => j.data.kind === 'PAYMENTS_DOWN');
    expect(alerts).toHaveLength(1);
    expect(await prisma.order.count({ where: { status: 'PENDING' } })).toBe(0);
  });

  it('requires a valid Turnstile token when bot protection is on', async () => {
    const guarded = makeApp({
      turnstile: { enabled: true, verify: (token) => Promise.resolve(token === 'ok') },
    });
    const send = (token?: string) =>
      request(guarded)
        .post('/api/v1/checkout')
        .set('Idempotency-Key', randomUUID())
        .send({ ...body(), ...(token ? { turnstileToken: token } : {}) });
    expect((await send()).status).toBe(403);
    expect((await send('bot')).status).toBe(403);
    expect(await prisma.order.count()).toBe(0);
    expect((await send('ok')).status).toBe(201);
  });

  it('rate-limits checkout attempts per IP', async () => {
    let last = 0;
    for (let i = 0; i < 21; i++) last = (await checkout({ nonsense: true })).status;
    expect(last).toBe(429);
  });
});

describe('no overselling', () => {
  it('50 buyers racing for the last 5 tickets: exactly 5 get a hold', async () => {
    const tier = await createTier({
      eventId: party.event.id,
      name: 'Last call',
      capacity: 5,
      priceKobo: 500_000,
    });
    const attempts = Array.from({ length: 50 }, (_, i) =>
      createCheckout(
        {
          eventSlug: party.event.slug,
          items: [{ tierId: tier.id, quantity: 1 }],
          asMember: false,
          buyer: { name: `Buyer ${i}`, phone: `+234803${String(1_000_000 + i)}` },
          guests: [],
          consent: { whatsapp: false, email: false },
          ageConfirmed: true,
        },
        randomUUID(),
        { ip: '127.0.0.1' },
      ),
    );
    const results = await Promise.allSettled(attempts);
    const won = results.filter((r) => r.status === 'fulfilled');
    const lost = results.filter((r) => r.status === 'rejected');
    expect(won).toHaveLength(5);
    expect(lost).toHaveLength(45);
    for (const r of lost) expect((r as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
    const after = await prisma.ticketTier.findUniqueOrThrow({ where: { id: tier.id } });
    expect(after.quantityHeld).toBe(5);
    expect(after.quantitySold + after.quantityHeld).toBeLessThanOrEqual(after.capacity);
  }, 60_000);
});

describe('hold expiry', () => {
  it('an unpaid hold expires and the tickets go back on sale', async () => {
    const res = await checkout(body());
    const order = await prisma.order.findUniqueOrThrow({ where: { reference: res.body.checkout.reference } });
    // Paystack says the buyer never finished paying.
    paystack.transactions.get(order.reference)!.verify = { status: 'abandoned' };

    expect(await expireOrder(order.id)).toBe('SKIPPED'); // not due yet
    const later = new Date(order.expiresAt!.getTime() + 1_000);
    expect(await expireOrder(order.id, later)).toBe('EXPIRED');
    expect(await expireOrder(order.id, later)).toBe('SKIPPED'); // idempotent

    const after = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      include: { reservations: true },
    });
    expect(after.status).toBe('EXPIRED');
    expect(after.reservations[0]!.status).toBe('EXPIRED');
    const tier = await prisma.ticketTier.findUniqueOrThrow({ where: { id: party.tiers.girls.id } });
    expect(tier.quantityHeld).toBe(0);
  });

  it('the sweeper catches a payment whose webhook never arrived (and alerts the host)', async () => {
    const res = await checkout(body());
    const order = await prisma.order.findUniqueOrThrow({ where: { reference: res.body.checkout.reference } });
    const later = new Date(order.expiresAt!.getTime() + 60_000);
    expect(await sweepExpiredOrders(later)).toBe(0); // paid, so nothing expired
    const paid = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      include: { tickets: true },
    });
    expect(paid.status).toBe('PAID');
    expect(paid.tickets).toHaveLength(2);
    expect(getRecordedJobs('host-alert').map((j) => j.data.kind)).toContain('WEBHOOK_MISSING');
  });

  it('an order that never reached Paystack is released', async () => {
    const res = await checkout(body());
    const order = await prisma.order.findUniqueOrThrow({ where: { reference: res.body.checkout.reference } });
    paystack.transactions.delete(order.reference); // Paystack: "reference not found"
    expect(await sweepExpiredOrders(new Date(order.expiresAt!.getTime() + 1))).toBe(1);
  });
});

describe('order status (payment return page)', () => {
  it('never marks an order paid, and shows tickets only with the access key', async () => {
    const res = await checkout(body());
    const { reference, accessKey } = res.body.checkout;
    const status = await request(app).get(`/api/v1/checkout/orders/${reference}`).query({ key: accessKey });
    expect(status.status).toBe(200);
    expect(status.body.order).toMatchObject({ status: 'PENDING', tickets: null });
    expect((await prisma.order.findUniqueOrThrow({ where: { reference } })).status).toBe('PENDING');

    // Paid (via the webhook path elsewhere); simulate by issuing through the sweeper.
    const order = await prisma.order.findUniqueOrThrow({ where: { reference } });
    await sweepExpiredOrders(new Date(order.expiresAt!.getTime() + 1));
    const withKey = await request(app).get(`/api/v1/checkout/orders/${reference}`).query({ key: accessKey });
    expect(withKey.body.order.status).toBe('PAID');
    expect(withKey.body.order.tickets).toHaveLength(2);
    expect(withKey.body.order.tickets[0].viewKey).toHaveLength(24);

    const withoutKey = await request(app).get(`/api/v1/checkout/orders/${reference}`);
    expect(withoutKey.body.order.tickets).toBeNull();
    const wrongKey = await request(app)
      .get(`/api/v1/checkout/orders/${reference}`)
      .query({ key: orderAccessKey({ id: randomUUID() }) });
    expect(wrongKey.body.order.tickets).toBeNull();
    expect(JSON.stringify(withoutKey.body)).not.toMatch(/0803|2348031234567|ada@example/);
  });

  it('answers 404 for unknown or malformed references', async () => {
    expect((await request(app).get('/api/v1/checkout/orders/SNS-AAAAAAAAAAAAAAAA')).status).toBe(404);
    expect((await request(app).get('/api/v1/checkout/orders/not-a-ref')).status).toBe(400);
  });
});
