/**
 * Promo codes (Sections 4.3 and 3A.1): admin-only management with an audit trail, long random
 * generated codes, limits that hold at checkout, and code guessing stopped by a bot check and
 * then a temporary block (per IP and per WhatsApp number). Access codes for hidden tiers follow
 * the same rules.
 */
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CODE_GUESSING } from '../../config/constants.js';
import { prisma } from '../../lib/prisma.js';
import type { TurnstileVerifier } from '../../middleware/turnstile.js';
import { buyTickets, createFakePaystack, type FakePaystack } from '../../test/fake-paystack.js';
import { createChristmasParty, createTier } from '../../test/fixtures.js';
import { bearer, createStaffUser, makeApp, signIn, type TestApp } from '../../test/helpers.js';
import { hashUnlockCode } from '../tiers/tiers.service.js';
import { assertCodeCheckAllowed, recordWrongCode } from './code-guard.js';

let app: TestApp;
let paystack: FakePaystack;
let party: Awaited<ReturnType<typeof createChristmasParty>>;
let adminToken: string;

beforeEach(async () => {
  app = makeApp();
  paystack = createFakePaystack();
  paystack.install();
  party = await createChristmasParty();
  adminToken = (await signIn(app, await createStaffUser({ role: 'OWNER', totp: true }))).accessToken;
});

afterEach(() => paystack.uninstall());

const admin = {
  post: (path: string, body: object) =>
    request(app)
      .post(`/api/v1/admin/promo-codes${path}`)
      .set(...bearer(adminToken))
      .send(body),
  patch: (id: string, body: object) =>
    request(app)
      .patch(`/api/v1/admin/promo-codes/${id}`)
      .set(...bearer(adminToken))
      .send(body),
  delete: (id: string) =>
    request(app)
      .delete(`/api/v1/admin/promo-codes/${id}`)
      .set(...bearer(adminToken)),
  list: (query = '') =>
    request(app)
      .get(`/api/v1/admin/promo-codes${query}`)
      .set(...bearer(adminToken)),
};

const quote = (target: TestApp, promoCode: string, extra: object = {}) =>
  request(target)
    .post('/api/v1/checkout/quote')
    .send({
      eventSlug: party.event.slug,
      items: [{ tierId: party.tiers.girls.id, quantity: 1 }],
      promoCode,
      ...extra,
    });

describe('managing promo codes', () => {
  it('generates long random codes, or takes a custom one of 6+ characters (unique)', async () => {
    const generated = await admin.post('', {
      eventId: party.event.id,
      discountType: 'PERCENT',
      percentOff: 10,
    });
    expect(generated.status).toBe(201);
    expect(generated.body.promoCode.code).toMatch(/^SNS-[A-Z2-9]{10}$/);
    expect(generated.body.promoCode).toMatchObject({ state: 'LIVE', maxUsesPerBuyer: 1, usedCount: 0 });

    const custom = await admin.post('', {
      code: 'xmas-girls',
      discountType: 'FIXED',
      amountOffKobo: 100_000,
    });
    expect(custom.body.promoCode.code).toBe('XMAS-GIRLS');
    expect(
      (await admin.post('', { code: 'XMAS-GIRLS', discountType: 'PERCENT', percentOff: 5 })).status,
    ).toBe(409);
    expect((await admin.post('', { code: 'SNS10', discountType: 'PERCENT', percentOff: 5 })).status).toBe(
      400,
    );
    expect(await prisma.auditLog.count({ where: { action: 'promo.create' } })).toBe(2);
  });

  it('rejects impossible discounts, tiers from another party and dates in the wrong order', async () => {
    const other = await createChristmasParty();
    const bad = [
      { discountType: 'PERCENT', percentOff: 101 },
      { discountType: 'PERCENT' },
      { discountType: 'FIXED', amountOffKobo: 5_000 }, // under ₦100
      { discountType: 'PERCENT', percentOff: 10, amountOffKobo: 100_000 },
      { discountType: 'PERCENT', percentOff: 10, tierIds: [party.tiers.vip.id] }, // no party
      { discountType: 'PERCENT', percentOff: 10, eventId: party.event.id, tierIds: [other.tiers.vip.id] },
      {
        discountType: 'PERCENT',
        percentOff: 10,
        startsAt: '2027-01-10T10:00:00Z',
        expiresAt: '2027-01-09T10:00:00Z',
      },
      { discountType: 'PERCENT', percentOff: 10, usedCount: 0 }, // not a field the host sets
    ];
    for (const body of bad) expect((await admin.post('', body)).status).toBe(400);
  });

  it('applies at checkout within its limits, and a switched-off code stops working at once', async () => {
    const created = await admin.post('', {
      code: 'GIRLS-ONLY',
      eventId: party.event.id,
      discountType: 'PERCENT',
      percentOff: 20,
      tierIds: [party.tiers.girls.id],
      maxUses: 2,
    });
    const id = created.body.promoCode.id as string;
    const discounted = await quote(app, 'girls-only');
    expect(discounted.body.quote.discountKobo).toBe(100_000);
    expect(discounted.body.quote.promoApplied).toBe(true);
    // Not for VIP.
    const vip = await request(app)
      .post('/api/v1/checkout/quote')
      .send({
        eventSlug: party.event.slug,
        items: [{ tierId: party.tiers.vip.id, quantity: 1 }],
        promoCode: 'GIRLS-ONLY',
      });
    expect(vip.status).toBe(400);

    const order = await buyTickets(app, {
      eventSlug: party.event.slug,
      tierId: party.tiers.girls.id,
      promoCode: 'GIRLS-ONLY',
    });
    expect(order.discountKobo).toBe(100_000);
    // One use per buyer by default.
    await expect(
      buyTickets(app, { eventSlug: party.event.slug, tierId: party.tiers.girls.id, promoCode: 'GIRLS-ONLY' }),
    ).rejects.toThrow(/already used/);

    const listed = await admin.list(`?eventId=${party.event.id}`);
    expect(listed.body.promoCodes[0]).toMatchObject({
      usedCount: 1,
      stats: { paidOrders: 1, revenueKobo: order.totalKobo, discountKobo: 100_000 },
    });
    expect((await admin.patch(id, { maxUses: 0 })).status).toBe(400);
    expect((await admin.patch(id, { isActive: false })).body.promoCode.state).toBe('OFF');
    expect((await quote(app, 'GIRLS-ONLY')).status).toBe(400);
    expect(await prisma.auditLog.count({ where: { action: 'promo.deactivate', entityId: id } })).toBe(1);

    // Used codes are kept for the records; unused ones can be deleted.
    expect((await admin.delete(id)).status).toBe(409);
    const spare = await admin.post('', { discountType: 'PERCENT', percentOff: 5 });
    expect((await admin.delete(spare.body.promoCode.id)).status).toBe(204);
  });

  it('is for Owner/Admin only', async () => {
    for (const role of ['DOOR_STAFF', 'PROMOTER'] as const) {
      const token = (await signIn(app, await createStaffUser({ role }))).accessToken;
      const list = await request(app)
        .get('/api/v1/admin/promo-codes')
        .set(...bearer(token));
      const create = await request(app)
        .post('/api/v1/admin/promo-codes')
        .set(...bearer(token))
        .send({ discountType: 'PERCENT', percentOff: 100 });
      expect([list.status, create.status]).toEqual([403, 403]);
    }
    expect((await request(app).get('/api/v1/admin/promo-codes')).status).toBe(401);
    expect(await prisma.promoCode.count()).toBe(0);
  });
});

describe('code guessing', () => {
  const human: TurnstileVerifier = { enabled: true, verify: (token) => Promise.resolve(token === 'human') };

  it('needs a bot check after 3 wrong codes, then blocks for 30 minutes after 10', async () => {
    const guarded = makeApp({ turnstile: human });
    await prisma.promoCode.create({ data: { code: 'REAL-CODE-1', discountType: 'PERCENT', percentOff: 10 } });

    for (let i = 0; i < CODE_GUESSING.turnstileAfter; i++) {
      expect((await quote(guarded, `GUESS${i}AAA`)).status).toBe(400);
    }
    const challenged = await quote(guarded, 'GUESS9AAA');
    expect(challenged.status).toBe(403);
    expect(challenged.body.error).toMatchObject({
      code: 'TURNSTILE_FAILED',
      details: { reason: 'CODE_GUESSING' },
    });
    // A real code is also held back until the check passes: no free answers.
    expect((await quote(guarded, 'REAL-CODE-1')).status).toBe(403);
    expect((await quote(guarded, 'REAL-CODE-1', { turnstileToken: 'human' })).body.quote.promoApplied).toBe(
      true,
    );

    for (let i = CODE_GUESSING.turnstileAfter; i < CODE_GUESSING.blockAfter; i++) {
      expect((await quote(guarded, `MORE${i}AAAA`, { turnstileToken: 'human' })).status).toBe(400);
    }
    const blocked = await quote(guarded, 'REAL-CODE-1', { turnstileToken: 'human' });
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(25 * 60);
    expect(blocked.body.error.message).toMatch(/Too many wrong codes/);
    expect(await prisma.securityEvent.count({ where: { type: 'PROMO_BRUTE_FORCE' } })).toBe(1);
    // Buying without a code still works.
    const plain = await request(guarded)
      .post('/api/v1/checkout/quote')
      .send({ eventSlug: party.event.slug, items: [{ tierId: party.tiers.girls.id, quantity: 1 }] });
    expect(plain.status).toBe(200);
  });

  it('counts per WhatsApp number at checkout, so changing IP does not help, and lifts after the window', async () => {
    const off: TurnstileVerifier = { enabled: false, verify: () => Promise.resolve(true) };
    const phone = '+2348031234567';
    for (let i = 0; i < CODE_GUESSING.blockAfter; i++) {
      await recordWrongCode({ ip: `10.0.0.${i}`, phone, turnstile: off }, 'promo', party.event.id);
    }
    await prisma.promoCode.create({ data: { code: 'REAL-CODE-2', discountType: 'PERCENT', percentOff: 10 } });
    const checkout = await request(app)
      .post('/api/v1/checkout')
      .set('Idempotency-Key', randomUUID())
      .send({
        eventSlug: party.event.slug,
        items: [{ tierId: party.tiers.girls.id, quantity: 1 }],
        promoCode: 'REAL-CODE-2',
        buyer: { name: 'Ada Obi', phone: '0803 123 4567' },
        ageConfirmed: true,
      });
    expect(checkout.status).toBe(429);
    expect(await prisma.order.count()).toBe(0);

    const later = new Date(Date.now() + (CODE_GUESSING.windowMinutes + 1) * 60_000);
    await expect(
      assertCodeCheckAllowed({ ip: '127.0.0.1', phone, turnstile: off }, later),
    ).resolves.toBeUndefined();
    // Phone numbers are never stored in the security log, only a peppered hash.
    expect(JSON.stringify(await prisma.securityEvent.findMany())).not.toMatch(/2348031234567/);
  });
});

describe('access codes for hidden tiers', () => {
  it('unlocks the right tier, never shows hidden tiers publicly, and counts wrong codes', async () => {
    const secret = await createTier({
      eventId: party.event.id,
      name: 'Friends of SNS',
      priceKobo: 300_000,
      visibility: 'CODE_UNLOCK',
      unlockCodeHash: hashUnlockCode('VIPFRIENDS'),
    });
    const publicEvent = await request(app).get(`/api/v1/public/events/${party.event.slug}`);
    expect(JSON.stringify(publicEvent.body)).not.toContain(secret.id);

    const unlock = (code: string) =>
      request(app).post('/api/v1/checkout/unlock').send({ eventSlug: party.event.slug, code });
    const ok = await unlock('vipfriends');
    expect(ok.status).toBe(200);
    expect(ok.body.tiers).toEqual([
      expect.objectContaining({ id: secret.id, name: 'Friends of SNS', priceKobo: 300_000 }),
    ]);
    expect(JSON.stringify(ok.body)).not.toMatch(/unlockCodeHash|quantitySold/);

    expect((await unlock('NOTREAL')).status).toBe(400);
    expect(await prisma.securityEvent.count({ where: { type: 'PROMO_CODE_REJECTED' } })).toBe(1);

    const order = await request(app)
      .post('/api/v1/checkout/quote')
      .send({
        eventSlug: party.event.slug,
        items: [{ tierId: secret.id, quantity: 1, unlockCode: 'VIPFRIENDS' }],
      });
    expect(order.status).toBe(200);
  });
});
