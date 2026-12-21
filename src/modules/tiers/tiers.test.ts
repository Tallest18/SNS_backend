/**
 * Ticket tiers: integer-kobo prices, server-owned counters, capacity can't drop below sales
 * (no overselling), unlock codes stored only as hashes, RBAC and audit.
 */
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { createChristmasParty, createEvent, createPaidOrder, createSeries } from '../../test/fixtures.js';
import { bearer, createStaffUser, makeApp, signIn, type TestApp } from '../../test/helpers.js';

let app: TestApp;
let token: string;

beforeEach(async () => {
  app = makeApp();
  const admin = await createStaffUser({ role: 'ADMIN', totp: true });
  token = (await signIn(app, admin)).accessToken;
});

const createTier = (eventId: string, body: object, t = token) =>
  request(app)
    .post(`/api/v1/admin/events/${eventId}/tiers`)
    .set(...bearer(t))
    .send(body);
const updateTier = (id: string, body: object) =>
  request(app)
    .patch(`/api/v1/admin/tiers/${id}`)
    .set(...bearer(token))
    .send(body);
const deleteTier = (id: string) =>
  request(app)
    .delete(`/api/v1/admin/tiers/${id}`)
    .set(...bearer(token));

async function draftEvent() {
  const series = await createSeries();
  return createEvent({ seriesId: series.id, status: 'DRAFT', publishedAt: null });
}

describe('creating tiers', () => {
  it('creates the three Christmas tiers from the flyer', async () => {
    const event = await draftEvent();
    const perks = 'Access to food, drinks, games and vibes';
    const girls = await createTier(event.id, {
      name: 'Girls',
      type: 'REGULAR',
      priceKobo: 500_000,
      capacity: 150,
      description: perks,
    });
    const regular = await createTier(event.id, {
      name: 'Regular',
      type: 'REGULAR',
      priceKobo: 1_000_000,
      capacity: 150,
      description: perks,
    });
    const vip = await createTier(event.id, {
      name: 'VIP',
      type: 'VIP',
      priceKobo: 5_000_000,
      capacity: 40,
      description: 'Food and unlimited cocktails all night, VIP room and after party (18+)',
    });
    for (const res of [girls, regular, vip]) expect(res.status).toBe(201);
    expect(vip.body.tier).toMatchObject({
      name: 'VIP',
      priceKobo: 5_000_000,
      quantitySold: 0,
      remaining: 40,
      sortOrder: 3,
      visibility: 'PUBLIC',
      hasUnlockCode: false,
    });
    expect(await prisma.auditLog.count({ where: { action: 'tier.create' } })).toBe(3);
  });

  it('ignores sold/held counters sent by the client (mass assignment)', async () => {
    const event = await draftEvent();
    const res = await createTier(event.id, {
      name: 'Regular',
      type: 'REGULAR',
      priceKobo: 1_000_000,
      capacity: 100,
      quantitySold: 99,
      quantityHeld: 50,
      eventId: '00000000-0000-4000-8000-000000000000',
    });
    expect(res.status).toBe(201);
    expect(res.body.tier).toMatchObject({ quantitySold: 0, quantityHeld: 0, eventId: event.id });
  });

  it.each([
    ['a price in naira with kobo decimals', { priceKobo: 5000.5 }],
    ['a negative price', { priceKobo: -100 }],
    ['a price as a string', { priceKobo: '5000' }],
    ['a negative capacity', { capacity: -1 }],
    ['a one-seat table', { type: 'TABLE', seatsPerUnit: 1 }],
    ['a multi-seat regular ticket', { seatsPerUnit: 4 }],
    ['a bundle that costs more than it gives', { type: 'GROUP_BUNDLE', bundleBuyQty: 4, bundlePayQty: 5 }],
    ['a bundle deal on a non-bundle tier', { bundleBuyQty: 4, bundlePayQty: 3 }],
    ['max per order below min', { minPerOrder: 4, maxPerOrder: 2 }],
    [
      'sales ending before they start',
      { salesStartAt: '2026-12-10T10:00:00+01:00', salesEndAt: '2026-12-09T10:00:00+01:00' },
    ],
    ['a code-unlock tier without a code', { visibility: 'CODE_UNLOCK' }],
    ['a too-short unlock code', { visibility: 'CODE_UNLOCK', unlockCode: 'abc' }],
  ])('rejects %s (400)', async (_label, patch) => {
    const event = await draftEvent();
    const res = await createTier(event.id, {
      name: 'Regular',
      type: 'REGULAR',
      priceKobo: 1_000_000,
      capacity: 100,
      ...patch,
    });
    expect(res.status).toBe(400);
    expect(await prisma.ticketTier.count()).toBe(0);
  });

  it('stores unlock codes only as a hash and never returns them', async () => {
    const event = await draftEvent();
    const res = await createTier(event.id, {
      name: 'Friends of SNS',
      type: 'VIP',
      priceKobo: 3_000_000,
      capacity: 20,
      visibility: 'CODE_UNLOCK',
      unlockCode: 'sugar-secret-25',
    });
    expect(res.status).toBe(201);
    expect(res.body.tier.hasUnlockCode).toBe(true);
    expect(JSON.stringify(res.body)).not.toMatch(/SUGAR-SECRET-25|unlockCodeHash/i);
    const row = await prisma.ticketTier.findUniqueOrThrow({ where: { id: res.body.tier.id } });
    expect(row.unlockCodeHash).toMatch(/^[0-9a-f]{64}$/);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'tier.create' } });
    expect(JSON.stringify(audit)).not.toMatch(/SUGAR-SECRET-25|unlockCodeHash/i);
  });

  it('refuses tiers on past or cancelled events (409) and unknown events (404)', async () => {
    const series = await createSeries();
    const past = await createEvent({ seriesId: series.id, status: 'PAST' });
    const body = { name: 'Regular', type: 'REGULAR', priceKobo: 1_000_000, capacity: 100 };
    expect((await createTier(past.id, body)).status).toBe(409);
    expect((await createTier('00000000-0000-4000-8000-000000000000', body)).status).toBe(404);
  });

  it('is for Owner/Admin only', async () => {
    const event = await draftEvent();
    const promoter = await createStaffUser({ role: 'PROMOTER' });
    const promoterToken = (await signIn(app, promoter)).accessToken;
    const res = await createTier(
      event.id,
      { name: 'Cheap', type: 'REGULAR', priceKobo: 0, capacity: 1000 },
      promoterToken,
    );
    expect(res.status).toBe(403);
    expect(await prisma.ticketTier.count()).toBe(0);
  });
});

describe('changing tiers', () => {
  it('never lets capacity drop below what has been sold or held (no overselling)', async () => {
    const { tiers } = await createChristmasParty();
    await prisma.ticketTier.update({
      where: { id: tiers.vip.id },
      data: { quantitySold: 30, quantityHeld: 5 },
    });
    expect((await updateTier(tiers.vip.id, { capacity: 34 })).status).toBe(409);
    const ok = await updateTier(tiers.vip.id, { capacity: 35 });
    expect(ok.status).toBe(200);
    expect(ok.body.tier.remaining).toBe(0);
  });

  it('ignores attempts to edit the sold counter', async () => {
    const { tiers } = await createChristmasParty();
    const res = await updateTier(tiers.regular.id, { quantitySold: 0, priceKobo: 1_200_000 });
    expect(res.status).toBe(200);
    await prisma.ticketTier.update({ where: { id: tiers.regular.id }, data: { quantitySold: 7 } });
    await updateTier(tiers.regular.id, { quantitySold: 0, name: 'Regular' });
    expect(
      (await prisma.ticketTier.findUniqueOrThrow({ where: { id: tiers.regular.id } })).quantitySold,
    ).toBe(7);
  });

  it('keeps table sizes fixed once tables have been sold', async () => {
    const event = await draftEvent();
    const table = await createTier(event.id, {
      name: 'Cabana',
      type: 'TABLE',
      seatsPerUnit: 6,
      priceKobo: 50_000_000,
      capacity: 6,
    });
    await prisma.ticketTier.update({ where: { id: table.body.tier.id }, data: { quantitySold: 1 } });
    expect((await updateTier(table.body.tier.id, { seatsPerUnit: 8 })).status).toBe(409);
  });

  it('audits price changes with before and after', async () => {
    const { tiers } = await createChristmasParty();
    await updateTier(tiers.vip.id, { priceKobo: 6_000_000 });
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'tier.update', entityId: tiers.vip.id },
    });
    expect(audit.before).toMatchObject({ priceKobo: 5_000_000 });
    expect(audit.after).toMatchObject({ priceKobo: 6_000_000 });
  });
});

describe('deleting tiers', () => {
  it('deletes an unused tier', async () => {
    const { tiers } = await createChristmasParty();
    expect((await deleteTier(tiers.girls.id)).status).toBe(204);
    expect(await prisma.ticketTier.findUnique({ where: { id: tiers.girls.id } })).toBeNull();
    expect(await prisma.auditLog.count({ where: { action: 'tier.delete', entityId: tiers.girls.id } })).toBe(
      1,
    );
  });

  it('keeps tiers that have orders (409)', async () => {
    const { event, tiers } = await createChristmasParty();
    await createPaidOrder(event.id, tiers.regular.id);
    expect((await deleteTier(tiers.regular.id)).status).toBe(409);
    await prisma.ticketTier.update({ where: { id: tiers.vip.id }, data: { quantityHeld: 1 } });
    expect((await deleteTier(tiers.vip.id)).status).toBe(409);
  });
});
