/**
 * Analytics (Phase 8): funnel tracking that can't carry personal data or keys, the dashboard's money
 * figures, returning guests, editions side by side, the guest list export, and who may see any of it.
 */
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import {
  buyTickets,
  chargeSuccess,
  createFakePaystack,
  sendWebhook,
  type FakePaystack,
} from '../../test/fake-paystack.js';
import {
  createChristmasParty,
  createContact,
  createEvent,
  createTier,
  daysFromNow,
  giveTicket,
} from '../../test/fixtures.js';
import { bearer, createStaffUser, makeApp, signIn, type TestApp } from '../../test/helpers.js';
import type { Role } from '../../config/roles.js';
import { visitHash } from './tracking.service.js';
import { classifyTraffic } from './traffic.js';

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

const VISIT = 'visit_0123456789abcdef';
const track = (body: object, headers: Record<string, string> = {}) =>
  request(app).post('/api/v1/public/analytics').set(headers).send(body);
const tokenFor = async (role: Role) =>
  (await signIn(app, await createStaffUser({ role, totp: role === 'OWNER' || role === 'ADMIN' })))
    .accessToken;
const report = async (token: string) =>
  (
    await request(app)
      .get(`/api/v1/admin/analytics/events/${party.event.id}`)
      .set(...bearer(token))
  ).body.report;

describe('where a visit came from', () => {
  it('uses the host’s tags first, then friends’ links, then the app the link was opened from', () => {
    expect(classifyTraffic({ utmSource: 'whatsapp' })).toBe('WHATSAPP');
    expect(classifyTraffic({ utmSource: 'WhatsApp_Status' })).toBe('WHATSAPP');
    expect(classifyTraffic({ referrerHost: 'com.whatsapp' })).toBe('WHATSAPP');
    expect(classifyTraffic({ referrerHost: 'l.instagram.com' })).toBe('INSTAGRAM');
    expect(classifyTraffic({ referrerHost: 't.co' })).toBe('X');
    expect(classifyTraffic({ referralCode: 'ABC2345', referrerHost: 'com.whatsapp' })).toBe('REFERRAL');
    expect(classifyTraffic({ utmSource: 'whatsapp', referralCode: 'ABC2345' })).toBe('WHATSAPP');
    expect(classifyTraffic({ utmSource: 'flyer-qr' })).toBe('OTHER');
    expect(classifyTraffic({ referrerHost: 'blog.example.com' })).toBe('OTHER');
    expect(classifyTraffic({ referrerHost: 'sns.ng', ownHost: 'sns.ng' })).toBe('DIRECT');
    expect(classifyTraffic({})).toBe('DIRECT');
  });
});

describe('POST /public/analytics', () => {
  it('counts a page view without keeping the visit id or anything personal', async () => {
    const res = await track({
      type: 'PAGE_VIEW',
      path: `/e/${party.event.slug}`,
      visitId: VISIT,
      utm: { source: 'whatsapp', medium: 'status' },
    });
    expect(res.status).toBe(204);
    const row = await prisma.analyticsEvent.findFirstOrThrow();
    expect(row).toMatchObject({
      type: 'PAGE_VIEW',
      eventId: party.event.id,
      trafficSource: 'WHATSAPP',
      contactId: null,
      anonId: visitHash(VISIT),
    });
    expect(JSON.stringify(row)).not.toContain(VISIT);
  });

  it('refuses pages whose address holds a key, and anything it does not expect', async () => {
    const base = { type: 'PAGE_VIEW', visitId: VISIT };
    for (const body of [
      { ...base, path: '/t/abc123def456' }, // ticket link
      { ...base, path: '/feedback/some-signed-token' },
      { ...base, path: '/u/unsubscribe-token' },
      { ...base, path: `/e/${party.event.slug}?k=secret` },
      { ...base, path: 'https://evil.example/' },
      { ...base, path: '/', phone: '08031234567' }, // personal data has nowhere to go
      { ...base, path: '/', type: 'ORDER_PAID' }, // the server writes the money steps
      { ...base, path: '/', visitId: 'short' },
    ]) {
      expect((await track(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await prisma.analyticsEvent.count()).toBe(0);
  });

  it('ignores robots, browsers that ask not to be tracked, and parties that are not public', async () => {
    const view = { type: 'PAGE_VIEW', path: `/e/${party.event.slug}`, visitId: VISIT };
    expect((await track(view, { 'User-Agent': 'WhatsApp/2.24.1 A' })).status).toBe(204);
    expect((await track(view, { DNT: '1' })).status).toBe(204);
    expect((await track(view, { 'Sec-GPC': '1' })).status).toBe(204);
    const draft = await createEvent({ seriesId: party.series.id, status: 'DRAFT' });
    expect((await track({ ...view, path: `/e/${draft.slug}` })).status).toBe(204);
    expect(await prisma.analyticsEvent.count()).toBe(0);
  });
});

describe('the funnel: visit → checkout → paid', () => {
  it('links the three steps to one visit and keeps the source on the order', async () => {
    await track({
      type: 'PAGE_VIEW',
      path: `/e/${party.event.slug}`,
      visitId: VISIT,
      referrerHost: 'com.whatsapp',
    });
    const res = await request(app)
      .post('/api/v1/checkout')
      .set('Idempotency-Key', 'analytics-test-key-0001')
      .send({
        eventSlug: party.event.slug,
        items: [{ tierId: party.tiers.regular.id, quantity: 1 }],
        buyer: { name: 'Ada Obi', phone: '0803 123 4567' },
        ageConfirmed: true,
        visit: { id: VISIT, referrerHost: 'com.whatsapp' },
      });
    expect(res.status).toBe(201);
    const order = await prisma.order.findUniqueOrThrow({ where: { reference: res.body.checkout.reference } });
    expect(order.trafficSource).toBe('WHATSAPP');
    await sendWebhook(app, chargeSuccess(order.reference, order.totalKobo));

    const steps = await prisma.analyticsEvent.findMany({ orderBy: { createdAt: 'asc' } });
    expect(steps.map((s) => s.type)).toEqual(['PAGE_VIEW', 'CHECKOUT_STARTED', 'ORDER_PAID']);
    expect(new Set(steps.map((s) => s.anonId))).toEqual(new Set([visitHash(VISIT)]));

    const numbers = await report(await tokenFor('ADMIN'));
    expect(numbers.funnel).toEqual({ visits: 1, checkouts: 1, paid: 1 });
    expect(numbers.sources).toEqual([
      expect.objectContaining({ source: 'WHATSAPP', label: 'WhatsApp', visits: 1, orders: 1 }),
    ]);
  });

  it('never lets a bad visit value stop a sale', async () => {
    const res = await request(app)
      .post('/api/v1/checkout')
      .set('Idempotency-Key', 'analytics-test-key-0002')
      .send({
        eventSlug: party.event.slug,
        items: [{ tierId: party.tiers.girls.id, quantity: 1 }],
        buyer: { name: 'Ada Obi', phone: '0803 123 4567' },
        ageConfirmed: true,
        visit: { id: 'not a visit id', referrerHost: '<script>' },
      });
    expect(res.status).toBe(201);
    const started = await prisma.analyticsEvent.findFirstOrThrow({ where: { type: 'CHECKOUT_STARTED' } });
    expect(started.anonId).toBeNull();
  });
});

describe('the dashboard', () => {
  it('is for the Owner and Admins only', async () => {
    const paths = ['/overview', `/events/${party.event.id}`, '/editions'];
    for (const path of paths) {
      expect((await request(app).get(`/api/v1/admin/analytics${path}`)).status).toBe(401);
    }
    for (const role of ['DOOR_STAFF', 'PROMOTER'] as const) {
      const token = await tokenFor(role);
      for (const path of paths) {
        const res = await request(app)
          .get(`/api/v1/admin/analytics${path}`)
          .set(...bearer(token));
        expect(res.status, `${role} ${path}`).toBe(403);
      }
    }
    const owner = await tokenFor('OWNER');
    for (const path of paths) {
      const res = await request(app)
        .get(`/api/v1/admin/analytics${path}`)
        .set(...bearer(owner));
      expect(res.status).toBe(200);
    }
  });

  it('adds up gross, Paystack fees, refunds and net, and counts free tickets apart', async () => {
    const kept = await buyTickets(app, { eventSlug: party.event.slug, tierId: party.tiers.regular.id });
    const refunded = await buyTickets(app, {
      eventSlug: party.event.slug,
      tierId: party.tiers.vip.id,
      phone: '0803 765 4321',
    });
    await prisma.$transaction([
      prisma.order.update({ where: { id: refunded.id }, data: { status: 'REFUNDED' } }),
      prisma.ticket.updateMany({ where: { orderId: refunded.id }, data: { status: 'REFUNDED' } }),
      prisma.refund.create({
        data: { orderId: refunded.id, amountKobo: refunded.totalKobo, status: 'PROCESSED', reason: 'test' },
      }),
    ]);
    const admin = await tokenFor('ADMIN');
    const comp = await request(app)
      .post('/api/v1/admin/orders/comps')
      .set(...bearer(admin))
      .send({
        eventId: party.event.id,
        tierId: party.tiers.regular.id,
        quantity: 2,
        name: 'DJ Spinall',
        phone: '0803 000 1111',
        reason: 'Resident DJ plus one',
      });
    expect(comp.status).toBe(201);

    const gross = kept.totalKobo + refunded.totalKobo;
    const expected = {
      orders: 2,
      tickets: 1,
      compTickets: 2,
      grossKobo: gross,
      paystackFeesKobo: 2 * 7_767,
      refundsKobo: refunded.totalKobo,
      netKobo: gross - 2 * 7_767 - refunded.totalKobo,
    };
    const overview = (
      await request(app)
        .get('/api/v1/admin/analytics/overview')
        .set(...bearer(admin))
    ).body.overview;
    expect(overview.allTime).toMatchObject(expected);
    expect(overview.today).toMatchObject(expected);
    expect(overview.salesByDay).toHaveLength(30);
    expect(overview.salesByDay.at(-1)).toMatchObject({ orders: 2, grossKobo: gross });
    expect(overview.upcoming[0]).toMatchObject({ id: party.event.id, grossKobo: gross });

    const numbers = await report(admin);
    expect(numbers.money).toMatchObject(expected);
    const regular = numbers.tiers.find((t: { name: string }) => t.name === 'Regular');
    expect(regular).toMatchObject({ tickets: 1, compTickets: 2, grossKobo: kept.totalKobo - kept.feeKobo });
    expect(numbers.checkIn).toEqual({ tickets: 3, checkedIn: 0 });
  });

  it('tells returning guests from new ones, and lines editions up oldest first', async () => {
    const earlier = await createEvent({
      seriesId: party.series.id,
      startsAt: daysFromNow(-30),
      status: 'PAST',
      editionLabel: '2.0',
      editionSort: 2,
    });
    const earlierTier = await createTier({ eventId: earlier.id });
    const regular = await createContact();
    const newcomer = await createContact();
    await giveTicket(regular, earlier, earlierTier, { status: 'CHECKED_IN', checkedInAt: daysFromNow(-30) });
    await giveTicket(regular, party.event, party.tiers.regular);
    await giveTicket(newcomer, party.event, party.tiers.regular);

    const admin = await tokenFor('ADMIN');
    expect((await report(admin)).audience).toEqual({ people: 2, returning: 1, new: 1 });
    const res = await request(app)
      .get(`/api/v1/admin/analytics/editions?seriesId=${party.series.id}`)
      .set(...bearer(admin));
    expect(res.body.editions.map((e: { editionLabel: string }) => e.editionLabel)).toEqual(['2.0', '3.0']);
    expect(res.body.editions[0]).toMatchObject({ isPast: true, checkedIn: 1, ticketsTotal: 1 });
    expect(res.body.editions[1]).toMatchObject({ people: 2, returning: 1 });
  });
});

describe('guest list export', () => {
  it('masks numbers, shows only the end of each ticket code, is safe in Excel and is audited', async () => {
    const guest = await createContact({ phone: '+2348031234567' });
    const ticket = await giveTicket(guest, party.event, party.tiers.vip, { holderName: '=HYPERLINK("x")' });
    const admin = await tokenFor('ADMIN');

    const json = await request(app)
      .get(`/api/v1/admin/events/${party.event.id}/guest-list`)
      .set(...bearer(admin));
    expect(json.status).toBe(200);
    expect(json.body.guestList.guests).toEqual([
      expect.objectContaining({ tier: 'VIP', codeEnd: ticket.code.slice(-4), phone: '+234 803 *** 4567' }),
    ]);
    expect(JSON.stringify(json.body)).not.toContain(ticket.code);

    const csv = await request(app)
      .get(`/api/v1/admin/events/${party.event.id}/guest-list?format=csv`)
      .set(...bearer(admin));
    expect(csv.headers['content-type']).toMatch(/^text\/csv/);
    expect(csv.headers['content-disposition']).toContain(`guest-list-${party.event.slug}.csv`);
    expect(csv.text).toContain(`"'=HYPERLINK(""x"")"`);
    expect(csv.text).not.toContain('8031234567');
    expect(csv.text).not.toContain(ticket.code);
    const audits = await prisma.auditLog.findMany({ where: { action: 'event.guest_list' } });
    expect(audits.map((a) => (a.after as { format: string }).format).sort()).toEqual(['csv', 'json']);
  });

  it('is refused to door staff and promoters', async () => {
    for (const role of ['DOOR_STAFF', 'PROMOTER'] as const) {
      const res = await request(app)
        .get(`/api/v1/admin/events/${party.event.id}/guest-list?format=csv`)
        .set(...bearer(await tokenFor(role)));
      expect(res.status).toBe(403);
    }
  });
});
