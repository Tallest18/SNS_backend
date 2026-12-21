/**
 * Loyalty (Section 4.8): points are earned once and only for real things, refunds take them back,
 * and perks (member price, early access) can't be passed to someone else or stacked.
 */
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getRecordedJobs } from '../../jobs/queue.js';
import { runJob } from '../../jobs/handlers.js';
import { prisma } from '../../lib/prisma.js';
import { createFakePaystack, type FakePaystack } from '../../test/fake-paystack.js';
import { createChristmasParty, createContact, giveTicket, hoursFromNow } from '../../test/fixtures.js';
import { bearer, contactToken, createStaffUser, makeApp, signIn, type TestApp } from '../../test/helpers.js';
import { confirmPayment, voidOrderTicketsTx } from '../payments/payments.service.js';
import { grossUp } from '../checkout/pricing.js';
import { awardCheckIn, awardOrder, awardReferral, sweepLoyalty } from './points.service.js';

let app: TestApp;
let paystack: FakePaystack;
let party: Awaited<ReturnType<typeof createChristmasParty>>;
let tiers: { sugar: string; keeper: string; inner: string };

beforeEach(async () => {
  app = makeApp();
  paystack = createFakePaystack();
  paystack.install();
  party = await createChristmasParty();
  const make = (name: string, minPoints: number, data: object = {}) =>
    prisma.loyaltyTier.create({ data: { name, slug: name.toLowerCase(), minPoints, ...data } });
  tiers = {
    sugar: (await make('Sugar', 0)).id,
    keeper: (await make('Keeper', 500, { priorityEntry: true })).id,
    inner: (await make('Inner', 1500, { discountBps: 1000, priorityEntry: true })).id,
  };
});
afterEach(() => paystack.uninstall());

const account = (contactId: string) =>
  prisma.loyaltyAccount.findUnique({ where: { contactId }, include: { tier: true } });

async function member(points: number, tierId: string, data: Parameters<typeof createContact>[0] = {}) {
  const contact = await createContact(data);
  await prisma.loyaltyAccount.create({
    data: { contactId: contact.id, tierId, pointsBalance: points, lifetimePoints: points },
  });
  return contact;
}

const adminToken = async () =>
  (await signIn(app, await createStaffUser({ role: 'ADMIN', totp: true }))).accessToken;

function buy(body: Record<string, unknown>, token?: string) {
  const req = request(app).post('/api/v1/checkout').set('Idempotency-Key', randomUUID());
  if (token) void req.set(...bearer(token));
  return req.send({
    eventSlug: party.event.slug,
    items: [{ tierId: party.tiers.girls.id, quantity: 2 }],
    ageConfirmed: true,
    ...body,
  });
}

describe('earning points', () => {
  it('a paid order earns points for the ticket money (not the fee), once', async () => {
    const res = await buy({ buyer: { name: 'Ada Obi', phone: '+2348031234567' } });
    const { reference } = res.body.checkout;
    const order = await prisma.order.findUniqueOrThrow({ where: { reference } });
    await runJob('loyalty-order', { orderId: order.id });
    expect(await account(order.contactId)).toBeNull(); // not paid yet: nothing

    await confirmPayment(reference, 'webhook');
    expect(getRecordedJobs('loyalty-order').map((j) => j.data.orderId)).toEqual([order.id]);
    for (let i = 0; i < 3; i++) await runJob('loyalty-order', { orderId: order.id });
    await Promise.all([awardOrder(order.id), awardOrder(order.id)]);
    expect(order.feeKobo).toBeGreaterThan(0);
    // ₦10,000 of tickets at ₦100 a point.
    expect(await account(order.contactId)).toMatchObject({ pointsBalance: 100, tier: { name: 'Sugar' } });
    expect(await prisma.pointsTransaction.count()).toBe(1);
  });

  it('coming earns points once per person per party, however many tickets they hold', async () => {
    const ada = await createContact();
    const came = { status: 'CHECKED_IN' as const, checkedInAt: new Date() };
    const first = await giveTicket(ada, party.event, party.tiers.girls, came);
    const second = await giveTicket(ada, party.event, party.tiers.vip, came);
    const noShow = await giveTicket(await createContact(), party.event, party.tiers.girls);
    expect(await awardCheckIn(first.id)).toBe(true);
    expect(await awardCheckIn(second.id)).toBe(false);
    expect(await awardCheckIn(noShow.id)).toBe(false);
    expect((await account(ada.id))!.pointsBalance).toBe(50);
  });

  it('a referral earns points only when it is confirmed at the door, never while flagged', async () => {
    const referrer = await createContact();
    const friend = await createContact();
    const ticket = await giveTicket(friend, party.event, party.tiers.girls);
    const code = await prisma.referralCode.create({
      data: {
        code: 'ABCDEFG',
        ownerType: 'CONTACT',
        ownerKey: `contact:${referrer.id}`,
        contactId: referrer.id,
      },
    });
    const attribution = await prisma.referralAttribution.create({
      data: {
        referralCodeId: code.id,
        orderId: ticket.orderId,
        eventId: party.event.id,
        status: 'FLAGGED',
      },
    });
    expect(await awardReferral(ticket.orderId)).toBe(false);
    await prisma.referralAttribution.update({ where: { id: attribution.id }, data: { status: 'PAID' } });
    expect(await awardReferral(ticket.orderId)).toBe(false);
    await runJob('referral-checkin', { orderId: ticket.orderId });
    await runJob('referral-checkin', { orderId: ticket.orderId });
    expect((await account(referrer.id))!.pointsBalance).toBe(100);
    expect(await account(friend.id)).toBeNull();
  });

  it('a refund or chargeback takes back everything the order earned, once', async () => {
    const ada = await createContact();
    const ticket = await giveTicket(ada, party.event, party.tiers.vip, {
      status: 'CHECKED_IN',
      checkedInAt: new Date(),
    });
    await awardOrder(ticket.orderId); // ₦50,000 = 500 points
    await awardCheckIn(ticket.id);
    expect(await account(ada.id)).toMatchObject({ pointsBalance: 550, tier: { name: 'Keeper' } });
    const refund = () =>
      prisma.$transaction(async (tx) => {
        await tx.order.update({ where: { id: ticket.orderId }, data: { status: 'REFUNDED' } });
        await voidOrderTicketsTx(tx, ticket.orderId, 'REFUNDED', 'test', false);
      });
    await refund();
    await refund();
    expect(await account(ada.id)).toMatchObject({ pointsBalance: 0, tier: { name: 'Sugar' } });
    // A points job that runs late can't give them back.
    expect(await awardOrder(ticket.orderId)).toBe(false);
    const points = (await prisma.pointsTransaction.findMany()).map((t) => t.points).sort((a, b) => a - b);
    expect(points).toEqual([-500, -50, 50, 500]);
  });

  it('free tickets, deleted guests and a switched-off programme earn nothing', async () => {
    const ada = await createContact();
    const ticket = await giveTicket(ada, party.event, party.tiers.girls);
    await prisma.order.update({ where: { id: ticket.orderId }, data: { isComp: true } });
    expect(await awardOrder(ticket.orderId)).toBe(false);
    await prisma.order.update({ where: { id: ticket.orderId }, data: { isComp: false } });
    await prisma.contact.update({ where: { id: ada.id }, data: { anonymisedAt: new Date() } });
    expect(await awardOrder(ticket.orderId)).toBe(false);
    await prisma.contact.update({ where: { id: ada.id }, data: { anonymisedAt: null } });
    await prisma.setting.create({ data: { key: 'loyalty', value: { enabled: false } } });
    expect(await awardOrder(ticket.orderId)).toBe(false);
    expect(await prisma.pointsTransaction.count()).toBe(0);
  });

  it('the hourly check catches a paid order whose job was lost', async () => {
    const ada = await createContact();
    await giveTicket(ada, party.event, party.tiers.girls);
    expect(await sweepLoyalty()).toBe(1);
    expect(await sweepLoyalty()).toBe(0);
    expect((await account(ada.id))!.pointsBalance).toBe(50);
  });

  it('no route lets a guest give themselves points', async () => {
    const ada = await createContact();
    const token = await contactToken(ada.id);
    const tries = [
      request(app).post(`/api/v1/admin/loyalty/members/${ada.id}/points`),
      request(app).post('/api/v1/me/loyalty'),
      request(app).put('/api/v1/admin/loyalty/rules'),
    ];
    for (const req of tries) {
      const res = await req.set(...bearer(token)).send({ points: 5000, note: 'please' });
      expect([403, 404]).toContain(res.status);
    }
    expect(await account(ada.id)).toBeNull();
  });
});

describe('member price', () => {
  it('needs a signed-in member, and an order on their own number', async () => {
    const phone = '+2348035550001';
    const ada = await member(2000, tiers.inner, { phone });
    const token = await contactToken(ada.id);
    const quote = (asMember: boolean, auth?: string) => {
      const req = request(app).post('/api/v1/checkout/quote');
      if (auth) void req.set(...bearer(auth));
      return req.send({
        eventSlug: party.event.slug,
        items: [{ tierId: party.tiers.girls.id, quantity: 2 }],
        asMember,
      });
    };
    expect((await quote(true)).status).toBe(401);
    expect((await quote(false, token)).body.quote.memberDiscountKobo).toBe(0); // never by surprise
    expect((await quote(true, token)).body.quote).toMatchObject({
      discountKobo: 100_000,
      memberDiscountKobo: 100_000,
      totalKobo: grossUp(900_000),
    });

    const forFriend = await buy(
      { asMember: true, buyer: { name: 'Friend', phone: '+2348035550002' } },
      token,
    );
    expect(forFriend.status).toBe(400);
    const own = await buy({ asMember: true, buyer: { name: 'Ada Obi', phone } }, token);
    expect(own.status).toBe(201);
    const order = await prisma.order.findFirstOrThrow({ include: { items: true } });
    expect(order).toMatchObject({ discountKobo: 100_000, memberDiscountKobo: 100_000 });
    expect(order.items[0]).toMatchObject({ memberDiscountKobo: 100_000, totalKobo: 900_000 });
    expect(paystack.transactions.get(order.reference)!.amount).toBe(grossUp(900_000));
  });

  it('does not stack with a promo code: the buyer gets the better one, and an unused code is not spent', async () => {
    const phone = '+2348035550001';
    const token = await contactToken((await member(2000, tiers.inner, { phone })).id);
    const promo = (code: string, percentOff: number) =>
      prisma.promoCode.create({ data: { code, discountType: 'PERCENT', percentOff, maxUses: 1 } });
    await promo('FIVE', 5);
    await promo('TWENTY', 20);
    const order = async (promoCode: string) =>
      (await buy({ asMember: true, promoCode, buyer: { name: 'Ada Obi', phone } }, token)).body.checkout
        .totals;
    expect(await order('FIVE')).toMatchObject({ memberDiscountKobo: 100_000, promoApplied: false });
    expect((await prisma.promoCode.findUniqueOrThrow({ where: { code: 'FIVE' } })).usedCount).toBe(0);
    expect(await order('TWENTY')).toMatchObject({
      discountKobo: 200_000,
      memberDiscountKobo: 0,
      promoApplied: true,
    });
  });

  it('a flagged guest and a tier without a discount pay the normal price', async () => {
    const flagged = await member(2000, tiers.inner, { phone: '+2348035550003', flaggedAt: new Date() });
    const keeper = await member(600, tiers.keeper, { phone: '+2348035550004' });
    for (const contact of [flagged, keeper]) {
      const res = await buy(
        { asMember: true, buyer: { name: 'Ada Obi', phone: contact.phone } },
        await contactToken(contact.id),
      );
      expect(res.body.checkout.totals.memberDiscountKobo).toBe(0);
    }
  });
});

describe('early access', () => {
  beforeEach(async () => {
    await prisma.ticketTier.update({
      where: { id: party.tiers.girls.id },
      data: { salesStartAt: hoursFromNow(10), earlyAccessTierId: tiers.keeper, earlyAccessHours: 24 },
    });
  });

  it('opens for that loyalty tier and above, and for nobody else', async () => {
    const result = async (contact: { id: string; phone: string | null }) =>
      (
        await buy(
          { asMember: true, buyer: { name: 'Ada Obi', phone: contact.phone } },
          await contactToken(contact.id),
        )
      ).status;
    expect((await buy({ buyer: { name: 'Anyone', phone: '+2348035550009' } })).status).toBe(409);
    expect(await result(await member(10, tiers.sugar))).toBe(409);
    expect(await result(await member(600, tiers.keeper))).toBe(201);
    expect(await result(await member(2000, tiers.inner))).toBe(201);
    expect(await result(await member(2000, tiers.inner, { flaggedAt: new Date() }))).toBe(409);
    // Being a member isn't enough: the order has to ask for it.
    const keeper = await member(600, tiers.keeper);
    const quiet = await buy(
      { buyer: { name: 'Ada Obi', phone: keeper.phone } },
      await contactToken(keeper.id),
    );
    expect(quiet.status).toBe(409);
  });

  it('not before it opens', async () => {
    await prisma.ticketTier.update({
      where: { id: party.tiers.girls.id },
      data: { salesStartAt: hoursFromNow(30) },
    });
    const keeper = await member(600, tiers.keeper);
    const res = await buy(
      { asMember: true, buyer: { name: 'Ada Obi', phone: keeper.phone } },
      await contactToken(keeper.id),
    );
    expect(res.status).toBe(409);
  });

  it('everyone can see that it exists; only the member sees it open', async () => {
    const page = await request(app).get(`/api/v1/public/events/${party.event.slug}`);
    const girls = page.body.event.tiers.find((t: { name: string }) => t.name === 'Girls');
    expect(girls).toMatchObject({ state: 'NOT_STARTED', earlyAccess: { tierName: 'Keeper' } });
    const perks = async (contactId: string) =>
      (
        await request(app)
          .get(`/api/v1/me/loyalty/events/${party.event.slug}`)
          .set(...bearer(await contactToken(contactId)))
      ).body.perks;
    const keeper = await perks((await member(600, tiers.keeper, { phone: '+2348035554521' })).id);
    expect(keeper.earlyTiers).toMatchObject([{ id: party.tiers.girls.id, state: 'ON_SALE' }]);
    expect(keeper.member.phone).not.toContain('803555');
    expect(await perks((await createContact()).id)).toEqual({ member: null, earlyTiers: [] });
  });

  it('is set by staff on a ticket type, with a start date and a real loyalty tier', async () => {
    const token = await adminToken();
    const update = (body: object) =>
      request(app)
        .patch(`/api/v1/admin/tiers/${party.tiers.vip.id}`)
        .set(...bearer(token))
        .send(body);
    const access = { earlyAccessTierId: tiers.inner, earlyAccessHours: 48 };
    expect((await update(access)).status).toBe(400); // no start of sales
    const start = { salesStartAt: hoursFromNow(72).toISOString() };
    expect((await update({ ...start, earlyAccessTierId: tiers.inner })).status).toBe(400); // how early?
    expect((await update({ ...start, ...access, earlyAccessTierId: randomUUID() })).status).toBe(400);
    expect((await update({ ...start, ...access })).body.tier).toMatchObject(access);
  });
});

describe('the host’s settings', () => {
  it('changing thresholds moves members; deleting a tier drops them to the one below', async () => {
    const token = await adminToken();
    const ada = await member(600, tiers.keeper);
    const call = (method: 'patch' | 'delete', id: string, body?: object) =>
      request(app)
        [method](`/api/v1/admin/loyalty/tiers/${id}`)
        .set(...bearer(token))
        .send(body);
    expect((await call('patch', tiers.keeper, { minPoints: 1500 })).status).toBe(409); // taken
    expect((await call('patch', tiers.keeper, { minPoints: 700 })).status).toBe(200);
    expect((await account(ada.id))!.tier!.name).toBe('Sugar');
    await call('patch', tiers.keeper, { minPoints: 500 });
    expect((await account(ada.id))!.tier!.name).toBe('Keeper');
    const deleted = await call('delete', tiers.keeper);
    expect(deleted.body.programme.tiers).toHaveLength(2);
    expect((await account(ada.id))!.tier!.name).toBe('Sugar');
    expect(await prisma.auditLog.count({ where: { action: { startsWith: 'loyalty.tier.' } } })).toBe(3);
  });

  it('a correction needs a reason, is audited, and never goes below zero', async () => {
    const token = await adminToken();
    const ada = await member(600, tiers.keeper);
    const adjust = (body: object) =>
      request(app)
        .post(`/api/v1/admin/loyalty/members/${ada.id}/points`)
        .set(...bearer(token))
        .send(body);
    expect((await adjust({ points: 50 })).status).toBe(400);
    expect((await adjust({ points: -601, note: 'Mistake' })).status).toBe(400);
    const res = await adjust({ points: -200, note: 'Wrong person' });
    expect(res.body.member).toMatchObject({ points: 400, tier: { name: 'Sugar' } });
    expect(await prisma.auditLog.count({ where: { action: 'loyalty.points.adjust' } })).toBe(1);

    // The guest sees a plain line, not the staff note.
    const mine = await request(app)
      .get('/api/v1/me/loyalty')
      .set(...bearer(await contactToken(ada.id)));
    expect(mine.body.loyalty).toMatchObject({ points: 400, nextTier: { name: 'Keeper', pointsToGo: 100 } });
    expect(JSON.stringify(mine.body)).not.toContain('Wrong person');
  });

  it('Owner and Admin only, with sane limits', async () => {
    const door = (await signIn(app, await createStaffUser({ role: 'DOOR_STAFF' }))).accessToken;
    const res = await request(app)
      .get('/api/v1/admin/loyalty')
      .set(...bearer(door));
    expect(res.status).toBe(403);
    const token = await adminToken();
    const create = (body: object) =>
      request(app)
        .post('/api/v1/admin/loyalty/tiers')
        .set(...bearer(token))
        .send({ name: 'Gold', minPoints: 3000, ...body });
    expect((await create({ discountBps: 10_000 })).status).toBe(400); // free tickets for everyone
    expect((await create({ minPoints: -1 })).status).toBe(400);
    expect((await create({})).status).toBe(201);
  });
});
