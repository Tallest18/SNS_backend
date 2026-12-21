/**
 * Referral links and rewards (Sections 4.3 and 3A.1).
 *
 * - Every buyer (and every promoter) gets ONE site-wide code: `/e/<party>?ref=CODE`. The code only
 *   says who sent the buyer. It can't change a price, an event or a payment detail.
 * - The web app keeps the last code clicked in a 7-day cookie and sends it with the checkout. A code
 *   that is unknown, inactive, for another party, or the buyer's own is ignored, never an error.
 * - An attribution is written only when the order is PAID (inside the payment transaction). It is
 *   FLAGGED instead when the buyer shares a card, device, number or email with the referrer, or
 *   with another order referred by the same code (one person buying "friends" on spare numbers).
 * - It is CONFIRMED only when one of the order's tickets is scanned in at the door. Rewards count
 *   confirmed referrals only, and every reward waits for the host's review before it is paid out.
 * - A refund or chargeback REJECTS the attribution, and a reward still waiting for review is
 *   withdrawn if it no longer qualifies.
 * - Promoters earn commission (a % of the ticket money they bring in), worked out live from the
 *   same rules: paid orders are "pending", checked-in orders are "owed".
 */
import { REFERRALS } from '../../config/constants.js';
import { env } from '../../config/env.js';
import { Prisma, type ReferralCode } from '../../generated/prisma/client.js';
import { enqueue } from '../../jobs/queue.js';
import { writeAudit } from '../../lib/audit.js';
import { HUMAN_CODE_ALPHABET, randomFromAlphabet } from '../../lib/crypto.js';
import { Errors } from '../../lib/errors.js';
import { isAllowedFlyerUrl } from '../../lib/flyer.js';
import { logger } from '../../lib/logger.js';
import { maskPhone } from '../../lib/phone.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import { recordSecurityEvent } from '../../lib/security-events.js';
import { isValidTicketShareKey } from '../../lib/ticket-token.js';
import { recordServerEvent } from '../analytics/tracking.service.js';
import { eventEndsAt } from '../events/events-public.service.js';
import { referralRuleFor, renderShareHeadline, shareHeadlineTemplate } from '../settings/growth-settings.js';
import type { ReferralRule } from './referrals.schema.js';

type Tx = Prisma.TransactionClient;

// ── Codes ──

export function newReferralCode(): string {
  return randomFromAlphabet(REFERRALS.codeLength, HUMAN_CODE_ALPHABET);
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

/**
 * The owner's one site-wide code, created on first use. Must NOT run inside a transaction: a
 * collision (same code, or a parallel request creating it) is retried, which an aborted Postgres
 * transaction can't do.
 */
async function ensureOwnerCode(
  ownerKey: string,
  owner: { ownerType: 'CONTACT'; contactId: string } | { ownerType: 'PROMOTER'; promoterId: string },
): Promise<ReferralCode> {
  const existing = await prisma.referralCode.findUnique({ where: { ownerKey } });
  if (existing) return existing;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await prisma.referralCode.create({ data: { code: newReferralCode(), ownerKey, ...owner } });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const raced = await prisma.referralCode.findUnique({ where: { ownerKey } });
      if (raced) return raced;
    }
  }
  throw new Error('could not create a unique referral code');
}

export function ensureContactCode(contactId: string): Promise<ReferralCode> {
  return ensureOwnerCode(`contact:${contactId}`, { ownerType: 'CONTACT', contactId });
}

export function ensurePromoterCode(promoterId: string): Promise<ReferralCode> {
  return ensureOwnerCode(`promoter:${promoterId}`, { ownerType: 'PROMOTER', promoterId });
}

/** The public link for a code: always our own site, always one party. */
export function referralLink(eventSlug: string, code: string): string {
  const url = new URL(`/e/${eventSlug}`, env.WEB_BASE_URL);
  url.searchParams.set('ref', code);
  return url.toString();
}

/** Clicks on `?ref=` links (the web app reports each code once per browser session). */
export async function recordClick(code: string, eventSlug: string, now = new Date()): Promise<void> {
  const event = await prisma.event.findUnique({
    where: { slug: eventSlug },
    select: { id: true, status: true, startsAt: true, endsAt: true },
  });
  if (!event || event.status !== 'PUBLISHED' || now >= eventEndsAt(event)) return;
  const counted = await prisma.referralCode.updateMany({
    where: { code, isActive: true, OR: [{ eventId: null }, { eventId: event.id }] },
    data: { clicks: { increment: 1 } },
  });
  if (counted.count > 0) await recordServerEvent('REFERRAL_CLICK', event.id, code);
}

// ── Checkout ──

/**
 * The referral code to store on a new order, or null. Silently ignores anything unusable, so a
 * stale cookie never stops anyone buying a ticket.
 */
export async function referralForCheckout(
  code: string | undefined,
  eventId: string,
  buyerPhone: string,
): Promise<string | null> {
  if (!code) return null;
  const referral = await prisma.referralCode.findUnique({
    where: { code },
    include: {
      contact: { select: { phone: true, flaggedAt: true } },
      promoter: { select: { isActive: true } },
    },
  });
  if (!referral || !referral.isActive) return null;
  if (referral.eventId && referral.eventId !== eventId) return null;
  if (referral.ownerType === 'PROMOTER' && !referral.promoter?.isActive) return null;
  // Your own link doesn't count.
  if (referral.ownerType === 'CONTACT' && referral.contact?.phone === buyerPhone) return null;
  return referral.id;
}

// ── Payment → attribution (inside the payment transaction) ──

interface PaidOrder {
  id: string;
  eventId: string;
  referralCodeId: string | null;
  buyerPhone: string;
  buyerEmail: string | null;
  deviceHash: string | null;
}

const sameText = (a: string | null | undefined, b: string | null | undefined) =>
  Boolean(a && b && a.trim().toLowerCase() === b.trim().toLowerCase());

async function fraudSignals(tx: Tx, order: PaidOrder, cardFingerprint: string | null): Promise<string[]> {
  const code = await tx.referralCode.findUniqueOrThrow({
    where: { id: order.referralCodeId! },
    include: {
      contact: { select: { id: true, phone: true, email: true } },
      promoter: { select: { user: { select: { email: true } } } },
    },
  });
  const reasons: string[] = [];

  if (code.ownerType === 'PROMOTER') {
    if (sameText(code.promoter?.user.email, order.buyerEmail)) reasons.push("the promoter's own email");
    return reasons;
  }
  const referrer = code.contact;
  if (!referrer) return reasons;
  if (referrer.phone === order.buyerPhone) reasons.push("the referrer's own WhatsApp number");
  if (sameText(referrer.email, order.buyerEmail)) reasons.push("the referrer's email");

  // The referrer's own purchases: same card or same phone/browser as this one?
  const referrerOrders = await tx.order.findMany({
    where: { contactId: referrer.id, id: { not: order.id } },
    select: { deviceHash: true, payments: { select: { cardFingerprint: true } } },
    take: 200,
  });
  if (
    cardFingerprint &&
    referrerOrders.some((o) => o.payments.some((p) => p.cardFingerprint === cardFingerprint))
  )
    reasons.push("the referrer's card");
  if (order.deviceHash && referrerOrders.some((o) => o.deviceHash === order.deviceHash))
    reasons.push("the referrer's phone or browser");

  // Other orders this code brought to the same party: one person buying "friends" on spare numbers.
  const siblings = await tx.referralAttribution.findMany({
    where: { referralCodeId: code.id, eventId: order.eventId, orderId: { not: order.id } },
    select: { order: { select: { deviceHash: true, payments: { select: { cardFingerprint: true } } } } },
    take: 200,
  });
  if (
    cardFingerprint &&
    siblings.some((s) => s.order.payments.some((p) => p.cardFingerprint === cardFingerprint))
  )
    reasons.push('the same card as another referred order');
  if (order.deviceHash && siblings.some((s) => s.order.deviceHash === order.deviceHash))
    reasons.push('the same phone or browser as another referred order');
  return reasons;
}

/**
 * Records the referral for an order that has just been paid. Runs once per order (orderId is
 * unique on ReferralAttribution). Returns the flag reasons, if any, for the security log.
 */
export async function attributePaidOrderTx(
  tx: Tx,
  order: PaidOrder,
  cardFingerprint: string | null,
): Promise<string[] | null> {
  if (!order.referralCodeId) return null;
  const existing = await tx.referralAttribution.findUnique({ where: { orderId: order.id } });
  if (existing) return null;
  const reasons = await fraudSignals(tx, order, cardFingerprint);
  await tx.referralAttribution.create({
    data: {
      referralCodeId: order.referralCodeId,
      orderId: order.id,
      eventId: order.eventId,
      status: reasons.length > 0 ? 'FLAGGED' : 'PAID',
      flaggedReason: reasons.length > 0 ? `Shares ${reasons.join(', ')}` : null,
    },
  });
  return reasons;
}

/** After the payment transaction: log flags, and make sure the buyer has their own code to share. */
export async function afterOrderPaid(order: { id: string; contactId: string }, flags: string[] | null) {
  if (flags && flags.length > 0) {
    await recordSecurityEvent('REFERRAL_FLAGGED', 'WARN', {
      contactId: order.contactId,
      details: { orderId: order.id, reasons: flags },
    });
  }
  try {
    await ensureContactCode(order.contactId);
  } catch (error) {
    logger.error({ err: error, orderId: order.id }, 'could not create the buyer referral code');
  }
}

// ── Check-in, refunds and rewards ──

/**
 * Re-counts a contact's confirmed referrals for one party and creates, updates, withdraws or
 * restores their reward. Promoters are paid commission instead (see promoterStats).
 */
export async function evaluateRewardsTx(tx: Tx, referralCodeId: string, eventId: string): Promise<void> {
  const code = await tx.referralCode.findUnique({
    where: { id: referralCodeId },
    select: { ownerType: true, contactId: true },
  });
  if (!code || code.ownerType !== 'CONTACT' || !code.contactId) return;
  const event = await tx.event.findUnique({ where: { id: eventId }, select: { referralRule: true } });
  if (!event) return;
  const { rule } = await referralRuleFor(event, tx);
  const confirmed = await tx.referralAttribution.count({
    where: { referralCodeId, eventId, status: 'CONFIRMED' },
  });
  const existing = await tx.referralReward.findFirst({ where: { referralCodeId, eventId } });

  if (!existing) {
    if (!rule.enabled || confirmed < rule.friendsNeeded) return;
    // Upsert (INSERT … ON CONFLICT): two check-ins at the same moment can't create two rewards.
    await tx.referralReward.upsert({
      where: { referralCodeId_eventId_type: { referralCodeId, eventId, type: rule.reward } },
      create: {
        referralCodeId,
        eventId,
        contactId: code.contactId,
        type: rule.reward,
        qualifyingCount: confirmed,
        notes: rule.label,
      },
      update: { qualifyingCount: confirmed },
    });
    return;
  }
  const qualifies = confirmed >= rule.friendsNeeded;
  const systemRejected = existing.status === 'REJECTED' && existing.reviewedById === null;
  await tx.referralReward.update({
    where: { id: existing.id },
    data: {
      qualifyingCount: confirmed,
      ...(existing.status === 'PENDING_REVIEW' && !qualifies ? { status: 'REJECTED' } : {}),
      ...(systemRejected && qualifies && rule.enabled ? { status: 'PENDING_REVIEW' } : {}),
    },
  });
}

/** A ticket from this order was scanned in: the referral now counts. Safe to run twice. */
export async function confirmReferralForOrder(orderId: string, now = new Date()): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const attribution = await tx.referralAttribution.findUnique({ where: { orderId } });
    if (!attribution) return false;
    const moved = await tx.referralAttribution.updateMany({
      where: { id: attribution.id, status: 'PAID' },
      data: { status: 'CONFIRMED', confirmedAt: now },
    });
    if (moved.count !== 1) return false;
    await evaluateRewardsTx(tx, attribution.referralCodeId, attribution.eventId);
    return true;
  });
}

/** Refund, chargeback or void: the referral no longer counts (inside the reversal transaction). */
export async function rejectReferralTx(tx: Tx, orderId: string, reason: string): Promise<void> {
  const attribution = await tx.referralAttribution.findUnique({ where: { orderId } });
  if (!attribution || attribution.status === 'REJECTED') return;
  await tx.referralAttribution.update({
    where: { id: attribution.id },
    data: { status: 'REJECTED', flaggedReason: reason.slice(0, 200) },
  });
  await evaluateRewardsTx(tx, attribution.referralCodeId, attribution.eventId);
}

// ── The guest's own referral page (My tickets) ──

function shortName(firstName: string | null, lastName: string | null): string | null {
  const first = firstName?.trim().split(/\s+/)[0];
  if (!first) return null;
  const initial = lastName?.trim().charAt(0);
  return initial ? `${first} ${initial.toUpperCase()}.` : first;
}

async function progressFor(codeId: string, events: { id: string; referralRule: Prisma.JsonValue | null }[]) {
  const out = new Map<
    string,
    { paid: number; confirmed: number; rule: ReferralRule; reward: string | null }
  >();
  for (const event of events) {
    const [paid, confirmed, reward, { rule }] = await Promise.all([
      prisma.referralAttribution.count({
        where: { referralCodeId: codeId, eventId: event.id, status: { in: ['PAID', 'CONFIRMED'] } },
      }),
      prisma.referralAttribution.count({
        where: { referralCodeId: codeId, eventId: event.id, status: 'CONFIRMED' },
      }),
      prisma.referralReward.findFirst({ where: { referralCodeId: codeId, eventId: event.id } }),
      referralRuleFor(event),
    ]);
    out.set(event.id, { paid, confirmed, rule, reward: reward?.status ?? null });
  }
  return out;
}

export async function getMyReferral(contactId: string, now = new Date()) {
  const [contact, code] = await Promise.all([
    prisma.contact.findUniqueOrThrow({
      where: { id: contactId },
      select: { firstName: true, lastName: true },
    }),
    ensureContactCode(contactId),
  ]);
  // Parties you can still invite people to, plus any you've already brought someone to.
  const events = await prisma.event.findMany({
    where: {
      OR: [
        { status: 'PUBLISHED', startsAt: { gt: new Date(now.getTime() - 12 * 3_600_000) } },
        { referralAttributions: { some: { referralCodeId: code.id } } },
      ],
    },
    select: {
      id: true,
      slug: true,
      title: true,
      startsAt: true,
      endsAt: true,
      status: true,
      referralRule: true,
    },
    orderBy: { startsAt: 'desc' },
    take: 6,
  });
  const progress = await progressFor(code.id, events);
  return {
    code: code.code,
    leaderboardOptIn: code.leaderboardOptIn,
    leaderboardName: code.leaderboardName ?? shortName(contact.firstName, contact.lastName),
    events: events.map((event) => {
      const p = progress.get(event.id)!;
      const open = event.status === 'PUBLISHED' && now < eventEndsAt(event);
      return {
        slug: event.slug,
        title: event.title,
        startsAt: event.startsAt.toISOString(),
        open,
        link: open ? referralLink(event.slug, code.code) : null,
        friendsPaid: p.paid,
        friendsCheckedIn: p.confirmed,
        reward: p.rule.enabled ? { friendsNeeded: p.rule.friendsNeeded, label: p.rule.label } : null,
        rewardStatus: p.reward,
      };
    }),
  };
}

export async function updateMyReferral(
  contactId: string,
  input: { leaderboardOptIn: boolean; leaderboardName?: string | undefined },
) {
  const code = await ensureContactCode(contactId);
  const contact = await prisma.contact.findUniqueOrThrow({
    where: { id: contactId },
    select: { firstName: true, lastName: true },
  });
  const name =
    input.leaderboardName ?? code.leaderboardName ?? shortName(contact.firstName, contact.lastName);
  if (input.leaderboardOptIn && !name) throw Errors.badRequest('Choose the name to show on the leaderboard');
  await prisma.referralCode.update({
    where: { id: code.id },
    data: { leaderboardOptIn: input.leaderboardOptIn, leaderboardName: name },
  });
  await writeAudit({
    actor: { type: 'CONTACT', contactId },
    action: input.leaderboardOptIn ? 'referral.leaderboard-opt-in' : 'referral.leaderboard-opt-out',
    entityType: 'ReferralCode',
    entityId: code.id,
  });
  return getMyReferral(contactId);
}

// ── Public leaderboard (opt-in only) ──

export async function leaderboard(eventSlug: string) {
  const event = await prisma.event.findUnique({
    where: { slug: eventSlug },
    select: { id: true, slug: true, title: true, status: true },
  });
  if (!event || event.status === 'DRAFT' || event.status === 'CANCELLED') {
    throw Errors.notFound('Event not found');
  }
  const groups = await prisma.referralAttribution.groupBy({
    by: ['referralCodeId'],
    where: {
      eventId: event.id,
      status: { in: ['PAID', 'CONFIRMED'] },
      referralCode: { leaderboardOptIn: true, isActive: true },
    },
    _count: { _all: true },
  });
  const top = groups
    .sort((a, b) => b._count._all - a._count._all || a.referralCodeId.localeCompare(b.referralCodeId))
    .slice(0, REFERRALS.leaderboardSize);
  const codes = await prisma.referralCode.findMany({
    where: { id: { in: top.map((g) => g.referralCodeId) } },
    select: {
      id: true,
      leaderboardName: true,
      contact: { select: { firstName: true, lastName: true } },
      promoter: { select: { displayName: true } },
    },
  });
  const nameOf = (id: string) => {
    const code = codes.find((c) => c.id === id);
    return (
      code?.leaderboardName ??
      code?.promoter?.displayName ??
      shortName(code?.contact?.firstName ?? null, code?.contact?.lastName ?? null) ??
      'SNS guest'
    );
  };
  let rank = 0;
  let previous = -1;
  return {
    event: { slug: event.slug, title: event.title },
    // Only a name and a count: no codes, ids or contact details.
    entries: top.map((group, index) => {
      if (group._count._all !== previous) rank = index + 1;
      previous = group._count._all;
      return { rank, name: nameOf(group.referralCodeId), friends: group._count._all };
    }),
  };
}

// ── Share cards ──

/**
 * Data for the holder's "I'm pulling up" share card. The share key opens only this (never the
 * ticket), so a copied image link can't get anyone through the door.
 */
export async function getShareCard(ticketId: string, key: string, now = new Date()) {
  const ticket = await prisma.ticket.findUnique({
    where: { id: ticketId },
    include: {
      event: true,
      holderContact: { select: { id: true, firstName: true } },
    },
  });
  if (!ticket || !isValidTicketShareKey(ticket, key) || !['VALID', 'CHECKED_IN'].includes(ticket.status)) {
    throw Errors.notFound('Share card not found');
  }
  const { event } = ticket;
  const open = event.status === 'PUBLISHED' && now < eventEndsAt(event);
  const code = ticket.holderContact && open ? await ensureContactCode(ticket.holderContact.id) : null;
  const firstName = (ticket.holderContact?.firstName ?? ticket.holderName).trim().split(/\s+/)[0] ?? null;
  return {
    event: {
      slug: event.slug,
      title: event.title,
      theme: event.theme,
      editionLabel: event.editionLabel,
      startsAt: event.startsAt.toISOString(),
      flyer:
        event.flyerUrl && isAllowedFlyerUrl(event.flyerUrl)
          ? { url: event.flyerUrl, width: event.flyerWidth, height: event.flyerHeight }
          : null,
    },
    headline: renderShareHeadline(await shareHeadlineTemplate(), event),
    firstName: firstName && firstName.length <= 30 ? firstName : null,
    referralCode: code?.code ?? null,
    link: code
      ? referralLink(event.slug, code.code)
      : new URL(`/e/${event.slug}`, env.WEB_BASE_URL).toString(),
  };
}

// ── Promoters ──

interface PromoterEventStats {
  event: { id: string; slug: string; title: string; startsAt: string };
  orders: number;
  tickets: number;
  /** Ticket money from these orders (what buyers paid, minus the processing fee). */
  revenueKobo: number;
  /** Orders with at least one guest scanned in. */
  checkedInOrders: number;
  commissionPendingKobo: number;
  commissionOwedKobo: number;
}

/** Sales a promoter brought in: through their link OR one of their promo codes. */
export async function promoterStats(promoterId: string) {
  const promoter = await prisma.promoter.findUnique({
    where: { id: promoterId },
    include: {
      promoCodes: {
        select: { id: true, code: true, usedCount: true, maxUses: true, isActive: true, expiresAt: true },
        orderBy: { createdAt: 'desc' },
      },
    },
  });
  if (!promoter) throw Errors.notFound('Promoter not found');
  const code = await ensurePromoterCode(promoterId);
  const orders = await prisma.order.findMany({
    where: {
      status: 'PAID',
      isComp: false,
      OR: [{ referralCode: { promoterId } }, { promoCode: { promoterId } }],
    },
    select: {
      eventId: true,
      totalKobo: true,
      feeKobo: true,
      event: { select: { id: true, slug: true, title: true, startsAt: true } },
      tickets: { select: { status: true } },
      referralAttribution: { select: { status: true } },
    },
    take: 5_000,
  });
  const bps = promoter.isActive ? (promoter.commissionBps ?? 0) : 0;
  const byEvent = new Map<string, PromoterEventStats>();
  for (const order of orders) {
    // A referral the host flagged or rejected earns nothing until it's cleared.
    const status = order.referralAttribution?.status;
    if (status === 'FLAGGED' || status === 'REJECTED') continue;
    const revenue = order.totalKobo - order.feeKobo;
    const checkedIn = order.tickets.some((t) => t.status === 'CHECKED_IN');
    const commission = Math.floor((revenue * bps) / 10_000);
    const row = byEvent.get(order.eventId) ?? {
      event: { ...order.event, startsAt: order.event.startsAt.toISOString() },
      orders: 0,
      tickets: 0,
      revenueKobo: 0,
      checkedInOrders: 0,
      commissionPendingKobo: 0,
      commissionOwedKobo: 0,
    };
    row.orders += 1;
    row.tickets += order.tickets.length;
    row.revenueKobo += revenue;
    if (checkedIn) {
      row.checkedInOrders += 1;
      row.commissionOwedKobo += commission;
    } else {
      row.commissionPendingKobo += commission;
    }
    byEvent.set(order.eventId, row);
  }
  const events = [...byEvent.values()].sort((a, b) => b.event.startsAt.localeCompare(a.event.startsAt));
  const sum = (pick: (e: PromoterEventStats) => number) => events.reduce((n, e) => n + pick(e), 0);
  const openEvents = await prisma.event.findMany({
    where: { status: 'PUBLISHED', startsAt: { gt: new Date() } },
    select: { slug: true, title: true },
    orderBy: { startsAt: 'asc' },
    take: 5,
  });
  return {
    promoter: {
      id: promoter.id,
      displayName: promoter.displayName,
      commissionBps: promoter.commissionBps,
      isActive: promoter.isActive,
    },
    referralCode: code.code,
    clicks: code.clicks,
    links: openEvents.map((e) => ({ slug: e.slug, title: e.title, url: referralLink(e.slug, code.code) })),
    totals: {
      orders: sum((e) => e.orders),
      tickets: sum((e) => e.tickets),
      revenueKobo: sum((e) => e.revenueKobo),
      commissionPendingKobo: sum((e) => e.commissionPendingKobo),
      commissionOwedKobo: sum((e) => e.commissionOwedKobo),
    },
    events,
    promoCodes: promoter.promoCodes.map((p) => ({ ...p, expiresAt: p.expiresAt?.toISOString() ?? null })),
  };
}

/** GET /promoter/me: only ever the signed-in promoter's own figures. */
export async function myPromoterDashboard(userId: string) {
  const promoter = await prisma.promoter.findUnique({ where: { userId }, select: { id: true } });
  if (!promoter) throw Errors.notFound('No promoter profile for this account. Ask the host to set one up.');
  return promoterStats(promoter.id);
}

export async function listPromoters() {
  const promoters = await prisma.promoter.findMany({
    include: { user: { select: { email: true, status: true } } },
    orderBy: { createdAt: 'asc' },
  });
  return Promise.all(
    promoters.map(async (p) => {
      const stats = await promoterStats(p.id);
      return {
        ...stats.promoter,
        email: p.user.email,
        accountStatus: p.user.status,
        referralCode: stats.referralCode,
        clicks: stats.clicks,
        totals: stats.totals,
      };
    }),
  );
}

export async function updatePromoter(
  actorId: string,
  promoterId: string,
  input: {
    displayName?: string | undefined;
    commissionBps?: number | null | undefined;
    isActive?: boolean | undefined;
  },
  meta: RequestMeta,
) {
  const before = await prisma.promoter.findUnique({ where: { id: promoterId } });
  if (!before) throw Errors.notFound('Promoter not found');
  const after = await prisma.$transaction(async (tx) => {
    const updated = await tx.promoter.update({
      where: { id: promoterId },
      data: {
        ...(input.displayName !== undefined ? { displayName: input.displayName } : {}),
        ...(input.commissionBps !== undefined ? { commissionBps: input.commissionBps } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      },
    });
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: 'promoter.update',
        entityType: 'Promoter',
        entityId: promoterId,
        before: {
          displayName: before.displayName,
          commissionBps: before.commissionBps,
          isActive: before.isActive,
        },
        after: {
          displayName: updated.displayName,
          commissionBps: updated.commissionBps,
          isActive: updated.isActive,
        },
        meta,
      },
      tx,
    );
    return updated;
  });
  return {
    id: after.id,
    displayName: after.displayName,
    commissionBps: after.commissionBps,
    isActive: after.isActive,
  };
}

// ── Host review: rewards and flagged referrals ──

function referrerView(code: {
  ownerType: string;
  contact: { firstName: string | null; lastName: string | null; phone: string | null } | null;
  promoter: { displayName: string } | null;
}) {
  if (code.ownerType === 'PROMOTER')
    return { kind: 'PROMOTER' as const, name: code.promoter?.displayName ?? 'Promoter', phone: null };
  return {
    kind: 'GUEST' as const,
    name: [code.contact?.firstName, code.contact?.lastName].filter(Boolean).join(' ') || 'Guest',
    phone: maskPhone(code.contact?.phone),
  };
}

const referrerInclude = {
  contact: { select: { firstName: true, lastName: true, phone: true } },
  promoter: { select: { displayName: true } },
} as const;

export async function listRewards(status?: 'PENDING_REVIEW' | 'APPROVED' | 'PAID' | 'REJECTED') {
  const rewards = await prisma.referralReward.findMany({
    where: status ? { status } : {},
    include: {
      referralCode: { select: { code: true, ownerType: true, ...referrerInclude } },
      event: { select: { slug: true, title: true, startsAt: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: 200,
  });
  return rewards.map((r) => ({
    id: r.id,
    status: r.status,
    type: r.type,
    label: r.notes,
    friendsCheckedIn: r.qualifyingCount,
    referrer: referrerView(r.referralCode),
    event: { ...r.event, startsAt: r.event.startsAt.toISOString() },
    reviewedAt: r.reviewedAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
  }));
}

const REWARD_TRANSITIONS = {
  approve: { from: ['PENDING_REVIEW'], to: 'APPROVED' },
  reject: { from: ['PENDING_REVIEW', 'APPROVED'], to: 'REJECTED' },
  'mark-paid': { from: ['APPROVED'], to: 'PAID' },
} as const;

export async function decideReward(
  actorId: string,
  rewardId: string,
  input: { action: keyof typeof REWARD_TRANSITIONS; note?: string | undefined },
  meta: RequestMeta,
) {
  const reward = await prisma.referralReward.findUnique({ where: { id: rewardId } });
  if (!reward) throw Errors.notFound('Reward not found');
  const step = REWARD_TRANSITIONS[input.action];
  await prisma.$transaction(async (tx) => {
    // Conditional: two admins clicking at once can't both move it.
    const moved = await tx.referralReward.updateMany({
      where: { id: rewardId, status: { in: [...step.from] } },
      data: {
        status: step.to,
        reviewedById: actorId,
        reviewedAt: new Date(),
        ...(input.note
          ? { notes: `${reward.notes ?? ''}${reward.notes ? ' · ' : ''}${input.note}`.slice(0, 1000) }
          : {}),
      },
    });
    if (moved.count !== 1)
      throw Errors.conflict(`This reward is ${reward.status.toLowerCase().replace('_', ' ')}`);
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: `referral-reward.${input.action}`,
        entityType: 'ReferralReward',
        entityId: rewardId,
        before: { status: reward.status },
        after: { status: step.to },
        ...(input.note ? { reason: input.note } : {}),
        meta,
      },
      tx,
    );
  });
  return (await listRewards()).find((r) => r.id === rewardId)!;
}

export async function listFlaggedReferrals() {
  const rows = await prisma.referralAttribution.findMany({
    where: { status: 'FLAGGED' },
    include: {
      referralCode: { select: { code: true, ownerType: true, ...referrerInclude } },
      order: {
        select: { reference: true, buyerName: true, buyerPhone: true, totalKobo: true, status: true },
      },
      event: { select: { slug: true, title: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: 200,
  });
  return rows.map((a) => ({
    id: a.id,
    reason: a.flaggedReason,
    referrer: referrerView(a.referralCode),
    order: {
      reference: a.order.reference,
      buyerName: a.order.buyerName,
      buyerPhone: maskPhone(a.order.buyerPhone),
      totalKobo: a.order.totalKobo,
      status: a.order.status,
    },
    event: a.event,
    createdAt: a.createdAt.toISOString(),
  }));
}

/** The host checked a flagged referral: count it after all ("clear"), or not ("reject"). */
export async function decideFlaggedReferral(
  actorId: string,
  attributionId: string,
  input: { action: 'clear' | 'reject'; note: string },
  meta: RequestMeta,
) {
  const attribution = await prisma.referralAttribution.findUnique({
    where: { id: attributionId },
    include: { order: { select: { status: true, tickets: { select: { status: true } } } } },
  });
  if (!attribution) throw Errors.notFound('Referral not found');
  if (input.action === 'clear' && attribution.order.status !== 'PAID') {
    throw Errors.conflict('This order is no longer paid, so the referral cannot count');
  }
  const checkedIn = attribution.order.tickets.some((t) => t.status === 'CHECKED_IN');
  const to = input.action === 'reject' ? 'REJECTED' : checkedIn ? 'CONFIRMED' : 'PAID';
  await prisma.$transaction(async (tx) => {
    const moved = await tx.referralAttribution.updateMany({
      where: { id: attributionId, status: 'FLAGGED' },
      data: {
        status: to,
        ...(to === 'CONFIRMED' ? { confirmedAt: new Date() } : {}),
        flaggedReason: `${attribution.flaggedReason ?? ''} · host: ${input.note}`.slice(0, 500),
      },
    });
    if (moved.count !== 1) throw Errors.conflict('This referral has already been reviewed');
    if (to === 'CONFIRMED') await evaluateRewardsTx(tx, attribution.referralCodeId, attribution.eventId);
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: `referral.${input.action}-flag`,
        entityType: 'ReferralAttribution',
        entityId: attributionId,
        before: { status: 'FLAGGED', reason: attribution.flaggedReason },
        after: { status: to },
        reason: input.note,
        meta,
      },
      tx,
    );
  });
  // The friend is already in: pay the points that were held back while this was flagged.
  if (to === 'CONFIRMED') await enqueue('referral-checkin', { orderId: attribution.orderId });
  return { id: attributionId, status: to };
}

// ── Per-party referral settings (admin event page) ──

export async function eventReferralSummary(eventId: string) {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: { id: true, referralRule: true },
  });
  if (!event) throw Errors.notFound('Event not found');
  const [{ rule, own }, byStatus, rewards] = await Promise.all([
    referralRuleFor(event),
    prisma.referralAttribution.groupBy({ by: ['status'], where: { eventId }, _count: { _all: true } }),
    prisma.referralReward.groupBy({ by: ['status'], where: { eventId }, _count: { _all: true } }),
  ]);
  const count = (rows: { status: string; _count: { _all: number } }[], status: string) =>
    rows.find((r) => r.status === status)?._count._all ?? 0;
  return {
    rule,
    usesSiteRule: !own,
    referrals: {
      paid: count(byStatus, 'PAID'),
      checkedIn: count(byStatus, 'CONFIRMED'),
      flagged: count(byStatus, 'FLAGGED'),
      rejected: count(byStatus, 'REJECTED'),
    },
    rewardsToReview: count(rewards, 'PENDING_REVIEW'),
  };
}

export async function setEventReferralRule(
  actorId: string,
  eventId: string,
  rule: ReferralRule | null,
  meta: RequestMeta,
) {
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { referralRule: true } });
  if (!event) throw Errors.notFound('Event not found');
  await prisma.$transaction(async (tx) => {
    await tx.event.update({
      where: { id: eventId },
      data: { referralRule: rule === null ? Prisma.DbNull : (rule as Prisma.InputJsonValue) },
    });
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: 'event.referral-rule',
        entityType: 'Event',
        entityId: eventId,
        before: { rule: event.referralRule },
        after: { rule },
        meta,
      },
      tx,
    );
  });
  return eventReferralSummary(eventId);
}
