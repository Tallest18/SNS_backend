/**
 * Referral links and rewards (Sections 4.3 and 3A.1): a code never changes a price, unusable codes
 * are ignored, self-referral and shared cards/devices/emails are flagged, rewards only count guests
 * who were scanned in and wait for the host's review, refunds withdraw them, the leaderboard is
 * opt-in and leaks nothing, share cards can't open tickets, and promoters only see their own sales.
 */
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getRecordedJobs } from '../../jobs/queue.js';
import { prisma } from '../../lib/prisma.js';
import { signTicketToken, ticketShareKey, ticketViewKey } from '../../lib/ticket-token.js';
import { buyTickets, createFakePaystack, sendWebhook, type FakePaystack } from '../../test/fake-paystack.js';
import { createChristmasParty, createEvent, hoursFromNow } from '../../test/fixtures.js';
import { bearer, createStaffUser, makeApp, signIn, type TestApp, type TestUser } from '../../test/helpers.js';
import { createSession } from '../auth/sessions.js';
import { signAccessToken } from '../auth/tokens.js';
import { confirmReferralForOrder } from './referrals.service.js';

let app: TestApp;
let paystack: FakePaystack;
let party: Awaited<ReturnType<typeof createChristmasParty>>;
let owner: TestUser;

beforeEach(async () => {
  app = makeApp();
  paystack = createFakePaystack();
  paystack.install();
  // Starts in two hours: tickets on sale AND the door scanner open.
  party = await createChristmasParty({ startsAt: hoursFromNow(2) });
  owner = await createStaffUser({ role: 'OWNER', totp: true });
});

afterEach(() => paystack.uninstall());

async function contactToken(contactId: string): Promise<string> {
  const { session } = await createSession({
    subject: { kind: 'contact', contactId },
    ttlDays: 1,
    mfaVerified: false,
  });
  return (await signAccessToken({ sub: contactId, sid: session.id, kind: 'contact' })).token;
}

type BuyOptions = Omit<Parameters<typeof buyTickets>[1], 'eventSlug' | 'tierId'>;
const buy = (options: BuyOptions = {}) =>
  buyTickets(app, { eventSlug: party.event.slug, tierId: party.tiers.girls.id, paystack, ...options });

/** Ada buys first; her site-wide code is created when her payment lands. */
async function referrer(options: BuyOptions = {}) {
  const order = await buy({ name: 'Ada Obi', phone: '0803 123 4567', email: 'ada@example.com', ...options });
  const code = await prisma.referralCode.findUniqueOrThrow({
    where: { ownerKey: `contact:${order.contactId}` },
  });
  return { order, code };
}

let friendNumber = 100;
/** A friend with their own number and email, buying through a code. */
function friend(code: string, options: BuyOptions = {}) {
  friendNumber += 1;
  return buy({
    name: `Friend ${friendNumber}`,
    phone: `0803 555 0${friendNumber}`,
    email: `friend${friendNumber}@example.com`,
    referralCode: code,
    ...options,
  });
}

const attributionOf = (orderId: string) => prisma.referralAttribution.findUnique({ where: { orderId } });

/** Scans one of the order's tickets in (as the door would) and runs the queued job. */
async function checkInOrder(orderId: string) {
  const ticket = await prisma.ticket.findFirstOrThrow({ where: { orderId } });
  await prisma.ticket.update({
    where: { id: ticket.id },
    data: { status: 'CHECKED_IN', checkedInAt: new Date() },
  });
  await confirmReferralForOrder(orderId);
}

async function setSiteRule(friendsNeeded: number) {
  await prisma.setting.upsert({
    where: { key: 'referral' },
    create: {
      key: 'referral',
      value: { enabled: true, friendsNeeded, reward: 'DRINK_VOUCHER', label: 'a free drink at the bar' },
    },
    update: {
      value: { enabled: true, friendsNeeded, reward: 'DRINK_VOUCHER', label: 'a free drink at the bar' },
    },
  });
}

describe('referral links at checkout', () => {
  it('credits the referrer when the order is paid, and the code never changes the price', async () => {
    const { code } = await referrer();
    expect(code.code).toMatch(/^[A-Z2-9]{7}$/);

    const quote = (extra: object) =>
      request(app)
        .post('/api/v1/checkout/quote')
        .send({
          eventSlug: party.event.slug,
          items: [{ tierId: party.tiers.girls.id, quantity: 1 }],
          ...extra,
        });
    // The quote doesn't even accept a referral code: it can't touch the price.
    expect((await quote({ referralCode: code.code })).status).toBe(400);

    const plain = await friend(code.code.toLowerCase(), { referralCode: undefined });
    const referred = await friend(code.code.toLowerCase());
    expect(referred.totalKobo).toBe(plain.totalKobo);
    expect(referred.referralCodeId).toBe(code.id);
    expect(await attributionOf(referred.id)).toMatchObject({ status: 'PAID', referralCodeId: code.id });
    expect(await attributionOf(plain.id)).toBeNull();

    // Every buyer gets exactly one site-wide code, however many times they buy.
    await referrer();
    expect(await prisma.referralCode.count({ where: { ownerKey: `contact:${code.contactId}` } })).toBe(1);
    const friendCode = await prisma.referralCode.findUnique({
      where: { ownerKey: `contact:${referred.contactId}` },
    });
    expect(friendCode?.code).not.toBe(code.code);
  });

  it('ignores unknown, inactive, other-party, malformed and self-referral codes without blocking the sale', async () => {
    const { code, order: own } = await referrer();
    const otherParty = await createEvent({ seriesId: party.series.id });
    const scoped = await prisma.referralCode.create({
      data: { code: 'OTHERPTY', ownerType: 'CONTACT', contactId: own.contactId, eventId: otherParty.id },
    });
    const off = await prisma.referralCode.create({
      data: { code: 'SWITCHEDOFF', ownerType: 'CONTACT', contactId: own.contactId, isActive: false },
    });

    for (const ref of ['NOPE2345', scoped.code, off.code, '<script>', 'a'.repeat(200)]) {
      const order = await friend(ref);
      expect(order.status).toBe('PAID');
      expect(order.referralCodeId).toBeNull();
    }
    // Your own link doesn't count.
    const self = await buy({ phone: '0803 123 4567', referralCode: code.code });
    expect(self.referralCodeId).toBeNull();
    expect(await prisma.referralAttribution.count()).toBe(0);
  });

  it('flags referrals that share a card, phone/browser or email with the referrer or each other', async () => {
    const adaPhone = request.agent(app);
    const { code } = await referrer({ agent: adaPhone, card: 'CARD_ADA' });

    const sameDevice = await friend(code.code, { agent: adaPhone });
    const sameCard = await friend(code.code, { card: 'CARD_ADA' });
    const sameEmail = await friend(code.code, { email: 'ADA@example.com' });
    const first = await friend(code.code, { card: 'CARD_SPARE' });
    const spareNumber = await friend(code.code, { card: 'CARD_SPARE' });
    const honest = await friend(code.code);

    expect((await attributionOf(sameDevice.id))?.flaggedReason).toMatch(/referrer's phone or browser/);
    expect((await attributionOf(sameCard.id))?.flaggedReason).toMatch(/referrer's card/);
    expect((await attributionOf(sameEmail.id))?.flaggedReason).toMatch(/referrer's email/);
    expect((await attributionOf(first.id))?.status).toBe('PAID');
    expect((await attributionOf(spareNumber.id))?.flaggedReason).toMatch(
      /same card as another referred order/,
    );
    expect((await attributionOf(honest.id))?.status).toBe('PAID');
    for (const order of [sameDevice, sameCard, sameEmail, spareNumber]) {
      expect((await attributionOf(order.id))?.status).toBe('FLAGGED');
    }
    const events = await prisma.securityEvent.findMany({ where: { type: 'REFERRAL_FLAGGED' } });
    expect(events).toHaveLength(4);
    // No phone numbers or emails in the security log.
    expect(JSON.stringify(events)).not.toMatch(/@example\.com|234803/);
  });
});

describe('rewards', () => {
  it('count only guests scanned in at the door, then wait for the host to review them', async () => {
    await setSiteRule(2);
    const { code } = await referrer();
    const a = await friend(code.code);
    const b = await friend(code.code);
    const flagged = await friend(code.code, { email: 'ada@example.com' });
    expect(await prisma.referralReward.count()).toBe(0); // paid isn't enough

    // A real door scan queues the confirmation.
    const door = await createStaffUser({ role: 'DOOR_STAFF' });
    await prisma.eventStaff.create({ data: { eventId: party.event.id, userId: door.user.id } });
    const signed = await signIn(app, door);
    await signed.agent
      .post('/api/v1/scan/device')
      .set(...bearer(signed.accessToken))
      .send({ label: 'Door 1' });
    const ticketA = await prisma.ticket.findFirstOrThrow({ where: { orderId: a.id } });
    const scan = await signed.agent
      .post(`/api/v1/scan/events/${party.event.id}/check-in`)
      .set(...bearer(signed.accessToken))
      .send({ token: signTicketToken(ticketA) });
    expect(scan.body.scan.result).toBe('VALID');
    expect(getRecordedJobs('referral-checkin').map((j) => j.data)).toEqual([{ orderId: a.id }]);
    expect(await confirmReferralForOrder(a.id)).toBe(true);
    expect(await confirmReferralForOrder(a.id)).toBe(false); // a retried job changes nothing
    expect((await attributionOf(a.id))?.status).toBe('CONFIRMED');
    expect(await prisma.referralReward.count()).toBe(0); // 1 of 2

    await checkInOrder(flagged.id); // a flagged referral never counts
    expect(await prisma.referralReward.count()).toBe(0);

    await checkInOrder(b.id);
    const reward = await prisma.referralReward.findFirstOrThrow();
    expect(reward).toMatchObject({
      status: 'PENDING_REVIEW',
      type: 'DRINK_VOUCHER',
      qualifyingCount: 2,
      contactId: code.contactId,
      notes: 'a free drink at the bar',
    });
  });

  it('a refund withdraws a reward still waiting for review', async () => {
    await setSiteRule(2);
    const { code } = await referrer();
    const a = await friend(code.code);
    const b = await friend(code.code);
    await checkInOrder(a.id);
    await checkInOrder(b.id);
    expect((await prisma.referralReward.findFirstOrThrow()).status).toBe('PENDING_REVIEW');

    const refund = await sendWebhook(app, {
      event: 'refund.processed',
      data: { id: 9001, transaction_reference: b.reference, amount: b.totalKobo, status: 'processed' },
    });
    expect(refund.body.result).toBe('processed');
    expect((await attributionOf(b.id))?.status).toBe('REJECTED');
    expect(await prisma.referralReward.findFirstOrThrow()).toMatchObject({
      status: 'REJECTED',
      qualifyingCount: 1,
      reviewedById: null,
    });

    // Another friend comes and gets scanned in: the reward is back for review.
    await checkInOrder((await friend(code.code)).id);
    expect(await prisma.referralReward.findFirstOrThrow()).toMatchObject({
      status: 'PENDING_REVIEW',
      qualifyingCount: 2,
    });
  });

  it('the host approves and pays rewards once each, with an audit trail; nobody else can', async () => {
    await setSiteRule(1);
    const { code } = await referrer();
    await checkInOrder((await friend(code.code)).id);
    const reward = await prisma.referralReward.findFirstOrThrow();
    const admin = await signIn(app, owner);
    const decide = (token: string, action: string) =>
      request(app)
        .post(`/api/v1/admin/referrals/rewards/${reward.id}/decision`)
        .set(...bearer(token))
        .send({ action });

    const list = await request(app)
      .get('/api/v1/admin/referrals/rewards')
      .set(...bearer(admin.accessToken));
    expect(list.body.rewards[0]).toMatchObject({ status: 'PENDING_REVIEW', friendsCheckedIn: 1 });
    expect(list.body.rewards[0].referrer.phone).toMatch(/\*\*\*/); // masked

    expect((await decide(admin.accessToken, 'mark-paid')).status).toBe(409); // approve first
    expect((await decide(admin.accessToken, 'approve')).status).toBe(200);
    expect((await decide(admin.accessToken, 'approve')).status).toBe(409);
    expect((await decide(admin.accessToken, 'mark-paid')).body.reward.status).toBe('PAID');
    expect(await prisma.auditLog.count({ where: { entityId: reward.id } })).toBe(2);

    for (const role of ['DOOR_STAFF', 'PROMOTER'] as const) {
      const other = await signIn(app, await createStaffUser({ role }));
      const res = await request(app)
        .get('/api/v1/admin/referrals/rewards')
        .set(...bearer(other.accessToken));
      expect(res.status).toBe(403);
    }
  });

  it('the host can clear a flagged referral (it then counts) or reject it', async () => {
    await setSiteRule(1);
    const { code } = await referrer();
    const flagged = await friend(code.code, { email: 'ada@example.com' });
    await checkInOrder(flagged.id);
    expect(await prisma.referralReward.count()).toBe(0);
    const attribution = (await attributionOf(flagged.id))!;
    const admin = await signIn(app, owner);

    const listed = await request(app)
      .get('/api/v1/admin/referrals/flagged')
      .set(...bearer(admin.accessToken));
    expect(listed.body.referrals).toHaveLength(1);
    expect(JSON.stringify(listed.body)).not.toMatch(/2348035550/);

    const clear = await request(app)
      .post(`/api/v1/admin/referrals/flagged/${attribution.id}/decision`)
      .set(...bearer(admin.accessToken))
      .send({ action: 'clear', note: 'Her sister, checked on WhatsApp' });
    expect(clear.body.referral.status).toBe('CONFIRMED');
    expect(await prisma.referralReward.count()).toBe(1);
    const again = await request(app)
      .post(`/api/v1/admin/referrals/flagged/${attribution.id}/decision`)
      .set(...bearer(admin.accessToken))
      .send({ action: 'reject', note: 'changed my mind' });
    expect(again.status).toBe(409);
  });

  it('each party can have its own rule, or none', async () => {
    const admin = await signIn(app, owner);
    const set = (rule: object | null) =>
      request(app)
        .put(`/api/v1/admin/referrals/events/${party.event.id}/rule`)
        .set(...bearer(admin.accessToken))
        .send({ rule });
    expect((await set({ enabled: true, friendsNeeded: 0, reward: 'DRINK_VOUCHER', label: 'x' })).status).toBe(
      400,
    );
    expect((await set({ enabled: true, friendsNeeded: 5, reward: 'POINTS', label: 'points' })).status).toBe(
      400,
    );
    const off = await set({
      enabled: false,
      friendsNeeded: 1,
      reward: 'DRINK_VOUCHER',
      label: 'a free drink',
    });
    expect(off.body.summary).toMatchObject({ usesSiteRule: false, rule: { enabled: false } });

    const { code } = await referrer();
    await checkInOrder((await friend(code.code)).id);
    expect(await prisma.referralReward.count()).toBe(0); // rewards switched off for this party

    expect((await set(null)).body.summary.usesSiteRule).toBe(true);
  });
});

describe('my referral link and the leaderboard', () => {
  it('shows a signed-in guest their link and progress, and nobody else', async () => {
    const { order, code } = await referrer();
    await friend(code.code);
    expect((await request(app).get('/api/v1/me/referral')).status).toBe(401);
    const res = await request(app)
      .get('/api/v1/me/referral')
      .set(...bearer(await contactToken(order.contactId)));
    expect(res.status).toBe(200);
    expect(res.body.referral).toMatchObject({
      code: code.code,
      leaderboardOptIn: false,
      leaderboardName: 'Ada O.',
    });
    const progress = res.body.referral.events.find((e: { slug: string }) => e.slug === party.event.slug);
    expect(progress).toMatchObject({ friendsPaid: 1, friendsCheckedIn: 0, reward: { friendsNeeded: 3 } });
    expect(progress.link).toBe(`http://localhost:3000/e/${party.event.slug}?ref=${code.code}`);

    const staff = await signIn(app, owner);
    expect(
      (
        await request(app)
          .get('/api/v1/me/referral')
          .set(...bearer(staff.accessToken))
      ).status,
    ).toBe(403);
  });

  it('lists only referrers who opted in, by name and count: no codes, numbers or flagged sales', async () => {
    const { order: ada, code: adaCode } = await referrer();
    const bisi = await buy({ name: 'Bisi Ade', phone: '0803 777 0001', email: null });
    const bisiCode = await prisma.referralCode.findUniqueOrThrow({
      where: { ownerKey: `contact:${bisi.contactId}` },
    });
    await friend(adaCode.code);
    await friend(adaCode.code);
    await friend(adaCode.code, { email: 'ada@example.com' }); // flagged: not counted
    await friend(bisiCode.code);

    const optIn = (contactId: string, body: object) =>
      contactToken(contactId).then((token) =>
        request(app)
          .put('/api/v1/me/referral')
          .set(...bearer(token))
          .send(body),
      );
    expect(
      (await optIn(ada.contactId, { leaderboardOptIn: true, leaderboardName: '<b>Ada</b>' })).status,
    ).toBe(400);
    expect(
      (await optIn(ada.contactId, { leaderboardOptIn: true, leaderboardName: 'Ada the Great' })).status,
    ).toBe(200);

    const board = await request(app).get(`/api/v1/public/referrals/leaderboard/${party.event.slug}`);
    expect(board.status).toBe(200);
    expect(board.body.leaderboard.entries).toEqual([{ rank: 1, name: 'Ada the Great', friends: 2 }]);
    const raw = JSON.stringify(board.body);
    expect(raw).not.toContain(adaCode.code);
    expect(raw).not.toMatch(/234803|Bisi|example\.com/);

    await optIn(ada.contactId, { leaderboardOptIn: false });
    const after = await request(app).get(`/api/v1/public/referrals/leaderboard/${party.event.slug}`);
    expect(after.body.leaderboard.entries).toEqual([]);
  });

  it('counts link clicks without revealing whether a code exists', async () => {
    const { code } = await referrer();
    const click = (body: object) => request(app).post('/api/v1/public/referrals/click').send(body);
    expect((await click({ code: code.code, eventSlug: party.event.slug })).status).toBe(204);
    expect((await click({ code: 'NOPE2345', eventSlug: party.event.slug })).status).toBe(204);
    expect((await prisma.referralCode.findUniqueOrThrow({ where: { id: code.id } })).clicks).toBe(1);
  });
});

describe('share cards', () => {
  it('open with the share key only, never the ticket, and die on transfer', async () => {
    const order = await buy();
    const ticket = await prisma.ticket.findFirstOrThrow({ where: { orderId: order.id } });
    const card = (key: string) =>
      request(app).get(`/api/v1/public/share-cards/${ticket.id}`).query({ k: key });

    const ok = await card(ticketShareKey(ticket));
    expect(ok.status).toBe(200);
    const code = await prisma.referralCode.findUniqueOrThrow({
      where: { ownerKey: `contact:${order.contactId}` },
    });
    expect(ok.body.card).toMatchObject({
      headline: `I'm pulling up to ${party.event.title}`,
      firstName: 'Ada',
      referralCode: code.code,
      link: `http://localhost:3000/e/${party.event.slug}?ref=${code.code}`,
    });
    expect(JSON.stringify(ok.body)).not.toMatch(/S1\.|qrToken|234803|example\.com/);

    // The view key doesn't open the card, and the share key doesn't open the ticket.
    expect((await card(ticketViewKey(ticket))).status).toBe(404);
    const viaTicket = await request(app)
      .get(`/api/v1/tickets/${ticket.id}`)
      .query({ k: ticketShareKey(ticket) });
    expect(viaTicket.status).toBe(404);
    expect((await card('x'.repeat(24))).status).toBe(404);
    expect(
      (
        await request(app)
          .get(`/api/v1/public/share-cards/${randomUUID()}`)
          .query({ k: ticketShareKey(ticket) })
      ).status,
    ).toBe(404);

    await prisma.ticket.update({ where: { id: ticket.id }, data: { tokenVersion: { increment: 1 } } });
    expect((await card(ticketShareKey(ticket))).status).toBe(404);
  });

  it('uses the headline the host sets in settings (validated, audited)', async () => {
    const admin = await signIn(app, owner);
    const put = (body: object) =>
      request(app)
        .put('/api/v1/admin/settings/growth')
        .set(...bearer(admin.accessToken))
        .send(body);
    expect((await put({ shareHeadline: 'Pulling up to {evil}' })).status).toBe(400);
    expect((await put({ shareHeadline: 'Catch me at {theme}!' })).status).toBe(200);
    expect(await prisma.auditLog.count({ where: { action: 'settings.growth' } })).toBe(1);

    await prisma.event.update({ where: { id: party.event.id }, data: { theme: 'Christmas House Party' } });
    const order = await buy();
    const ticket = await prisma.ticket.findFirstOrThrow({ where: { orderId: order.id } });
    const res = await request(app)
      .get(`/api/v1/public/share-cards/${ticket.id}`)
      .query({ k: ticketShareKey(ticket) });
    expect(res.body.card.headline).toBe('Catch me at Christmas House Party!');
  });
});

describe('promoters', () => {
  async function promoter(commissionBps: number | null) {
    const user = await createStaffUser({ role: 'PROMOTER' });
    const profile = await prisma.promoter.create({
      data: { userId: user.user.id, displayName: `Promoter ${randomUUID().slice(0, 4)}`, commissionBps },
    });
    const code = await prisma.referralCode.create({
      data: {
        code: `P${randomUUID()
          .slice(0, 6)
          .toUpperCase()
          .replace(/[^A-Z0-9]/g, 'X')}`,
        ownerType: 'PROMOTER',
        promoterId: profile.id,
        ownerKey: `promoter:${profile.id}`,
      },
    });
    return { user, profile, code };
  }

  it('see only their own sales; commission is pending until the guest is scanned in', async () => {
    const mine = await promoter(1_000); // 10%
    const theirs = await promoter(500);
    const order = await friend(mine.code.code);
    const promoCode = await prisma.promoCode.create({
      data: { code: 'THEIRS-2026', discountType: 'PERCENT', percentOff: 10, promoterId: theirs.profile.id },
    });
    await buy({ phone: '0803 999 0001', email: null, promoCode: promoCode.code });

    const dashboard = async (user: TestUser) => {
      const signed = await signIn(app, user);
      return request(app)
        .get('/api/v1/promoter/me')
        .set(...bearer(signed.accessToken));
    };
    const revenue = order.totalKobo - order.feeKobo;
    let res = await dashboard(mine.user);
    expect(res.status).toBe(200);
    expect(res.body.dashboard.totals).toEqual({
      orders: 1,
      tickets: 1,
      revenueKobo: revenue,
      commissionPendingKobo: Math.floor(revenue / 10),
      commissionOwedKobo: 0,
    });
    expect(res.body.dashboard.referralCode).toBe(mine.code.code);
    expect(JSON.stringify(res.body)).not.toMatch(/THEIRS|234803|example\.com/);

    await checkInOrder(order.id);
    res = await dashboard(mine.user);
    expect(res.body.dashboard.totals).toMatchObject({
      commissionPendingKobo: 0,
      commissionOwedKobo: Math.floor(revenue / 10),
    });

    const other = await dashboard(theirs.user);
    expect(other.body.dashboard.totals.orders).toBe(1); // their promo code sale, not mine
    expect(other.body.dashboard.promoCodes[0].code).toBe('THEIRS-2026');

    const door = await signIn(app, await createStaffUser({ role: 'DOOR_STAFF' }));
    expect(
      (
        await request(app)
          .get('/api/v1/promoter/me')
          .set(...bearer(door.accessToken))
      ).status,
    ).toBe(403);
  });

  it('commission is set by the host, audited, and promoters cannot change it', async () => {
    const mine = await promoter(null);
    const admin = await signIn(app, owner);
    const list = await request(app)
      .get('/api/v1/admin/referrals/promoters')
      .set(...bearer(admin.accessToken));
    expect(list.body.promoters).toHaveLength(1);

    const patch = (token: string, body: object) =>
      request(app)
        .patch(`/api/v1/admin/referrals/promoters/${mine.profile.id}`)
        .set(...bearer(token))
        .send(body);
    expect((await patch(admin.accessToken, { commissionBps: 9_000 })).status).toBe(400);
    expect((await patch(admin.accessToken, { commissionBps: 750 })).body.promoter.commissionBps).toBe(750);
    expect(await prisma.auditLog.count({ where: { action: 'promoter.update' } })).toBe(1);

    const self = await signIn(app, mine.user);
    expect((await patch(self.accessToken, { commissionBps: 5_000 })).status).toBe(403);
  });
});
