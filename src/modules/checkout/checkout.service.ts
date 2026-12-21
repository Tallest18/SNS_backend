/**
 * Checkout: validate → price on the server → hold inventory (15 min) → create the order → hand
 * over to Paystack's own checkout page.
 *
 * - No overselling: each hold is ONE conditional UPDATE (`sold + held + q <= capacity`) inside the
 *   order transaction, so concurrent buyers can never take more than exists. The DB CHECK
 *   constraint is a second guard.
 * - Nothing here ever marks an order paid. That only happens in payments.service.ts after a signed
 *   webhook AND Paystack's verify-transaction API agree on status, amount, currency and reference.
 */
import { config, env } from '../../config/env.js';
import { RESERVATION_HOLD_MINUTES } from '../../config/constants.js';
import { Prisma, type Event, type PromoCode } from '../../generated/prisma/client.js';
import { enqueue } from '../../jobs/queue.js';
import { safeEqual } from '../../lib/crypto.js';
import { Errors } from '../../lib/errors.js';
import { alertHost } from '../../lib/host-alerts.js';
import { logger } from '../../lib/logger.js';
import { splitName } from '../../lib/names.js';
import { initializeTransaction, PaystackError } from '../../lib/paystack.js';
import { prisma } from '../../lib/prisma.js';
import { isAllowedRedirectUrl } from '../../lib/redirect.js';
import type { RequestMeta } from '../../lib/request.js';
import {
  formatTicketCode,
  isValidOrderAccessKey,
  newOrderReference,
  orderAccessKey,
  ticketShareKey,
  ticketViewKey,
} from '../../lib/ticket-token.js';
import {
  eventEndsAt,
  tierAccessInclude,
  tierState,
  toPublicTier,
  type TierWithAccess,
} from '../events/events-public.service.js';
import { memberFor, type Member } from '../loyalty/member.service.js';
import { assertCodeCheckAllowed, recordWrongCode, type CodeCheckContext } from '../promo/code-guard.js';
import { orderTrafficSource, recordCheckoutStarted } from '../analytics/tracking.service.js';
import { referralForCheckout } from '../referrals/referrals.service.js';
import { hashUnlockCode } from '../tiers/tiers.service.js';
import { CONSENT_WORDING, type CheckoutInput, type QuoteInput } from './checkout.schema.js';
import { PAYSTACK_LOCAL_FEES, priceOrder, type FeeRule, type Quote } from './pricing.js';

const HOLD_MS = RESERVATION_HOLD_MINUTES * 60_000;
/** Long enough for 50 buyers queueing for the same tier on a small connection pool. */
const TX_OPTIONS = { maxWait: 10_000, timeout: 15_000 } as const;

type Db = Prisma.TransactionClient | typeof prisma;

// ── Fees ──

export async function feeRuleFor(event: Pick<Event, 'feeBearer'>, db: Db = prisma): Promise<FeeRule> {
  const row = await db.setting.findUnique({ where: { key: 'fees' } });
  const stored = (row?.value ?? {}) as { feeBearer?: unknown };
  const fallback = stored.feeBearer === 'HOST' ? 'HOST' : 'BUYER';
  return { bearer: event.feeBearer ?? fallback, ...PAYSTACK_LOCAL_FEES };
}

// ── Validation shared by quote and checkout ──

interface ResolvedLine {
  tier: TierWithAccess;
  quantity: number;
}

interface Resolved {
  event: Event;
  lines: ResolvedLine[];
  /** The code that is used for this order (null when the member price is better). */
  promo: (PromoCode & { tiers: { id: string }[] }) | null;
  member: Member | null;
  quote: Quote;
}

const NOT_AVAILABLE = "One of those ticket types isn't available";
const PROMO_INVALID = "That promo code isn't valid for these tickets";

/**
 * `guard` (from the routes) counts wrong promo and access codes per IP / number and blocks
 * guessing (promo/code-guard.ts). Internal callers without a request leave it out.
 *
 * `contactId` is the signed-in guest, if any. Their loyalty perks are only used when they ask for
 * them (`asMember`).
 */
async function resolve(
  input: QuoteInput,
  now: Date,
  guard?: CodeCheckContext,
  contactId?: string | null,
): Promise<Resolved> {
  if (input.asMember && !contactId) {
    throw Errors.unauthenticated('Sign in with your WhatsApp number to use your member perks');
  }
  const member = input.asMember && contactId ? await memberFor(contactId) : null;
  const event = await prisma.event.findUnique({
    where: { slug: input.eventSlug },
    include: { tiers: { include: tierAccessInclude } },
  });
  if (!event || event.status === 'DRAFT') throw Errors.notFound('Event not found');
  if (event.status === 'CANCELLED') throw Errors.conflict('This event was cancelled');
  if (event.status !== 'PUBLISHED' || now >= eventEndsAt(event)) {
    throw Errors.conflict('Ticket sales for this event have ended');
  }
  if (event.salesPaused) throw Errors.conflict('Ticket sales are paused right now. Please check back soon.');

  // A blocked guesser learns nothing: the limit is checked before any code is looked at.
  const triesCode = Boolean(input.promoCode) || input.items.some((item) => item.unlockCode !== undefined);
  if (guard && triesCode) await assertCodeCheckAllowed(guard, now);

  const lines: ResolvedLine[] = [];
  for (const item of input.items) {
    const tier = event.tiers.find((t) => t.id === item.tierId);
    if (!tier || !tier.isActive || tier.visibility === 'HIDDEN') throw Errors.badRequest(NOT_AVAILABLE);
    if (tier.visibility === 'CODE_UNLOCK') {
      const ok =
        item.unlockCode !== undefined &&
        tier.unlockCodeHash !== null &&
        safeEqual(hashUnlockCode(item.unlockCode), tier.unlockCodeHash);
      if (!ok) {
        if (guard && item.unlockCode !== undefined) await recordWrongCode(guard, 'unlock', event.id, now);
        throw Errors.badRequest(NOT_AVAILABLE);
      }
    }
    const state = tierState(tier, event, now, member);
    if (state === 'SOLD_OUT') throw Errors.conflict(`${tier.name} is sold out`);
    if (state !== 'ON_SALE') throw Errors.conflict(`${tier.name} isn't on sale right now`);
    if (item.quantity < tier.minPerOrder || item.quantity > tier.maxPerOrder) {
      throw Errors.badRequest(
        `Choose between ${tier.minPerOrder} and ${tier.maxPerOrder} ${tier.name} tickets`,
      );
    }
    lines.push({ tier, quantity: item.quantity });
  }

  let promo: Resolved['promo'] = null;
  if (input.promoCode) {
    promo = await prisma.promoCode.findUnique({
      where: { code: input.promoCode },
      include: { tiers: { select: { id: true } } },
    });
    const usable =
      promo &&
      promo.isActive &&
      (!promo.eventId || promo.eventId === event.id) &&
      (!promo.startsAt || promo.startsAt <= now) &&
      (!promo.expiresAt || promo.expiresAt > now) &&
      (promo.maxUses === null || promo.usedCount < promo.maxUses) &&
      (promo.tiers.length === 0 || lines.some((l) => promo!.tiers.some((t) => t.id === l.tier.id)));
    if (!usable) {
      if (guard) await recordWrongCode(guard, 'promo', event.id, now);
      throw Errors.badRequest(PROMO_INVALID);
    }
  }

  const fees = await feeRuleFor(event);
  const quote = priceOrder(
    lines,
    fees,
    promo
      ? {
          discountType: promo.discountType,
          percentOff: promo.percentOff,
          amountOffKobo: promo.amountOffKobo,
          tierIds: promo.tiers.map((t) => t.id),
        }
      : null,
  );
  // A member price never stacks with a code. The buyer gets the better one, and a code that isn't
  // used isn't spent either.
  if (member?.tier.discountBps) {
    const memberQuote = priceOrder(lines, fees, { memberBps: member.tier.discountBps });
    if (memberQuote.ticketsTotalKobo <= quote.ticketsTotalKobo) {
      return { event, lines, promo: null, member, quote: memberQuote };
    }
  }
  return { event, lines, promo, member, quote };
}

function quoteView(resolved: Resolved) {
  const { quote, lines } = resolved;
  return {
    lines: quote.lines.map((line, i) => ({ ...line, tierName: lines[i]!.tier.name })),
    subtotalKobo: quote.subtotalKobo,
    discountKobo: discountOf(quote),
    /** The part of `discountKobo` that is the member price. */
    memberDiscountKobo: quote.memberDiscountKobo,
    feeKobo: quote.feeKobo,
    totalKobo: quote.totalKobo,
    feeBearer: quote.feeBearer,
    ticketCount: quote.ticketCount,
    promoApplied: Boolean(resolved.promo),
  };
}

const discountOf = (quote: Quote) =>
  quote.bundleDiscountKobo + quote.promoDiscountKobo + quote.memberDiscountKobo;

export async function getQuote(
  input: QuoteInput,
  now = new Date(),
  guard?: CodeCheckContext,
  contactId?: string | null,
) {
  return quoteView(await resolve(input, now, guard, contactId));
}

// ── Access codes for hidden (code-unlock) tiers ──

/** The code-unlock tiers an access code opens for one party. Guessing is limited like promo codes. */
export async function unlockTiers(
  eventSlug: string,
  code: string,
  guard: CodeCheckContext,
  now = new Date(),
) {
  const event = await prisma.event.findUnique({
    where: { slug: eventSlug },
    include: {
      tiers: {
        where: { isActive: true, visibility: 'CODE_UNLOCK' },
        include: tierAccessInclude,
        orderBy: { sortOrder: 'asc' },
      },
    },
  });
  if (!event || event.status === 'DRAFT') throw Errors.notFound('Event not found');
  if (event.status !== 'PUBLISHED' || now >= eventEndsAt(event)) {
    throw Errors.conflict('Ticket sales for this event have ended');
  }
  await assertCodeCheckAllowed(guard, now);
  const hash = hashUnlockCode(code);
  const tiers = event.tiers.filter((t) => t.unlockCodeHash !== null && safeEqual(hash, t.unlockCodeHash));
  if (tiers.length === 0) {
    await recordWrongCode(guard, 'unlock', event.id, now);
    throw Errors.badRequest("That code doesn't unlock any tickets for this party");
  }
  return { tiers: tiers.map((tier) => toPublicTier(tier, event, now)) };
}

// ── Contacts & consent ──

/**
 * Finds or creates the contact for a WhatsApp number. A native upsert (INSERT … ON CONFLICT), so
 * two checkouts for the same new number at the same moment can't collide.
 */
export async function upsertContact(db: Db, person: { name: string; phone: string }): Promise<string> {
  const contact = await db.contact.upsert({
    where: { phone: person.phone },
    create: { phone: person.phone, ...splitName(person.name), source: 'CHECKOUT' },
    update: {},
  });
  if (!contact.firstName) {
    await db.contact.update({ where: { id: contact.id }, data: splitName(person.name) });
  }
  return contact.id;
}

/** Adds an email to a contact that has none, unless another contact already uses it (best effort). */
async function attachEmail(contactId: string, email: string | undefined): Promise<void> {
  if (!email) return;
  try {
    const taken = await prisma.contact.findFirst({ where: { email }, select: { id: true } });
    if (!taken) await prisma.contact.updateMany({ where: { id: contactId, email: null }, data: { email } });
  } catch (error) {
    logger.warn({ err: error, contactId }, 'could not attach email to contact');
  }
}

// ── Checkout ──

export interface CheckoutResult {
  reference: string;
  status: string;
  expiresAt: string;
  authorizationUrl: string;
  publicKey: string;
  /** Lets this browser see the tickets on the success page. Keep it out of logs and URLs. */
  accessKey: string;
  totals: ReturnType<typeof quoteView>;
}

function paystackEmail(reference: string, email: string | null): string {
  if (email) return email;
  // Paystack requires an email. Without one, use a non-deliverable address tied to the order.
  const host = new URL(env.WEB_BASE_URL).hostname;
  const domain =
    host === 'localhost' || !host.includes('.') ? 'example.com' : `guest.${host.replace(/^www\./, '')}`;
  return `${reference.toLowerCase()}@${domain}`;
}

const KEY_ALERT_INTERVAL_MS = 30 * 60_000;
let lastKeyAlertAt = 0;

/**
 * Paystack refused OUR secret key (rotated in the dashboard, revoked, or a typo): every checkout
 * fails until the host fixes it, so tell them (at most every 30 minutes per API instance).
 */
async function alertKeyRejected(now = Date.now()): Promise<void> {
  logger.error('Paystack rejected the API secret key: online checkout is failing');
  if (now - lastKeyAlertAt < KEY_ALERT_INTERVAL_MS) return;
  lastKeyAlertAt = now;
  await alertHost(
    'PAYMENTS_DOWN',
    'Paystack rejected the API key, so buyers cannot pay online. Check PAYSTACK_SECRET_KEY on the API server ' +
      '(Paystack dashboard → Settings → API Keys & Webhooks), or pause sales until it is fixed.',
  );
}

export function callbackUrlFor(reference: string): string {
  const url = new URL('/checkout/return', env.WEB_BASE_URL);
  url.searchParams.set('reference', reference);
  const href = url.toString();
  // Defence in depth: the callback can only ever point at our own site.
  if (!isAllowedRedirectUrl(href, config.redirectAllowedHosts)) throw new Error('callback URL not allowed');
  return href;
}

async function existingCheckout(idempotencyKey: string, eventSlug: string): Promise<CheckoutResult | null> {
  const order = await prisma.order.findUnique({
    where: { idempotencyKey },
    include: { event: { select: { slug: true } }, payments: true, items: { include: { tier: true } } },
  });
  if (!order) return null;
  if (order.event.slug !== eventSlug)
    throw Errors.conflict('This checkout key was already used for another event');
  const payment = order.payments.find((p) => p.provider === 'PAYSTACK');
  if (
    order.status !== 'PENDING' ||
    !payment?.authorizationUrl ||
    !order.expiresAt ||
    order.expiresAt <= new Date()
  ) {
    throw Errors.conflict('This checkout has already finished. Start a new one to buy more tickets.');
  }
  return {
    reference: order.reference,
    status: order.status,
    expiresAt: order.expiresAt.toISOString(),
    authorizationUrl: payment.authorizationUrl,
    publicKey: env.PAYSTACK_PUBLIC_KEY ?? '',
    accessKey: orderAccessKey(order),
    totals: {
      lines: order.items.map((item) => ({
        tierId: item.tierId,
        tierName: item.tier.name,
        quantity: item.quantity,
        tickets: item.quantity * Math.max(1, item.tier.seatsPerUnit),
        unitPriceKobo: item.unitPriceKobo,
        subtotalKobo: item.subtotalKobo,
        bundleDiscountKobo: item.bundleDiscountKobo,
        promoDiscountKobo: item.promoDiscountKobo,
        memberDiscountKobo: item.memberDiscountKobo,
        totalKobo: item.totalKobo,
      })),
      subtotalKobo: order.subtotalKobo,
      discountKobo: order.discountKobo,
      memberDiscountKobo: order.memberDiscountKobo,
      feeKobo: order.feeKobo,
      totalKobo: order.totalKobo,
      feeBearer: order.feeBearer,
      ticketCount: order.items.reduce(
        (n, item) => n + item.quantity * Math.max(1, item.tier.seatsPerUnit),
        0,
      ),
      promoApplied: order.promoCodeId !== null,
    },
  };
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

export async function createCheckout(
  input: CheckoutInput,
  idempotencyKey: string,
  meta: RequestMeta,
  now = new Date(),
  guard?: CodeCheckContext,
  contactId?: string | null,
): Promise<CheckoutResult> {
  if (!config.paystackEnabled) {
    throw Errors.unavailable(
      'Online payments are not set up yet. Please message us on WhatsApp for tickets.',
    );
  }
  const replay = await existingCheckout(idempotencyKey, input.eventSlug);
  if (replay) return replay;

  const resolved = await resolve(input, now, guard, contactId);
  const { event, lines, promo, member, quote } = resolved;
  // Perks belong to the number that was verified with a code, not to whoever is holding the phone.
  if (member && member.phone !== input.buyer.phone) {
    throw Errors.badRequest('Member perks only work for an order on the WhatsApp number you signed in with');
  }

  if (event.minAge > 0 && !input.ageConfirmed) {
    throw Errors.badRequest(`Please confirm you are ${event.minAge} or older`);
  }
  if (quote.totalKobo <= 0) throw Errors.badRequest('Free tickets are given out by the host directly');
  if (input.guests.length > quote.ticketCount - 1) {
    throw Errors.badRequest(
      `You can add up to ${quote.ticketCount - 1} guests for ${quote.ticketCount} tickets`,
    );
  }
  const guestPhones = input.guests.map((g) => g.phone);
  if (new Set([input.buyer.phone, ...guestPhones]).size !== guestPhones.length + 1) {
    throw Errors.badRequest('Each guest needs their own WhatsApp number');
  }

  // Per-buyer limit (scalpers): purchase units in paid orders and live holds for this event.
  const requestedUnits = lines.reduce((n, l) => n + l.quantity, 0);
  const priorUnits = await prisma.orderItem.aggregate({
    _sum: { quantity: true },
    where: {
      order: {
        eventId: event.id,
        buyerPhone: input.buyer.phone,
        OR: [{ status: 'PAID' }, { status: 'PENDING', expiresAt: { gt: now } }],
      },
    },
  });
  if ((priorUnits._sum.quantity ?? 0) + requestedUnits > event.maxTicketsPerBuyer) {
    throw Errors.conflict(`You can buy up to ${event.maxTicketsPerBuyer} tickets for this event`);
  }

  // Who sent this buyer (?ref=). Never changes the price; an unusable code is simply ignored.
  const referralCodeId = await referralForCheckout(input.referralCode, event.id, input.buyer.phone);
  // Where the buyer came from (analytics): WhatsApp, Instagram, a friend's link... Never the price.
  const visit = {
    visitId: input.visit?.id,
    referrerHost: input.visit?.referrerHost,
    utm: input.utm,
    referralCode: referralCodeId ? input.referralCode : undefined,
  };
  const trafficSource = orderTrafficSource(visit);

  const reference = newOrderReference();
  const expiresAt = new Date(now.getTime() + HOLD_MS);

  let orderId: string;
  try {
    orderId = await prisma.$transaction(async (tx) => {
      const contactId = await upsertContact(tx, input.buyer);
      for (const guest of input.guests) await upsertContact(tx, guest);

      if (promo?.maxUsesPerBuyer) {
        const used = await tx.promoRedemption.count({ where: { promoCodeId: promo.id, contactId } });
        if (used >= promo.maxUsesPerBuyer) throw Errors.badRequest('You have already used that promo code');
      }

      // Hold the tickets: one atomic conditional UPDATE per tier (no overselling, even under load).
      for (const { tier, quantity } of lines) {
        const updated = await tx.$executeRaw`
          UPDATE "TicketTier"
             SET "quantityHeld" = "quantityHeld" + ${quantity},
                 "updatedAt" = (now() AT TIME ZONE 'UTC')
           WHERE "id" = ${tier.id}
             AND "isActive" = true
             AND "quantitySold" + "quantityHeld" + ${quantity} <= "capacity"`;
        if (updated !== 1) throw Errors.conflict(`Sorry, there aren't enough ${tier.name} tickets left`);
      }
      if (promo) {
        const claimed = await tx.promoCode.updateMany({
          where: { id: promo.id, ...(promo.maxUses !== null ? { usedCount: { lt: promo.maxUses } } : {}) },
          data: { usedCount: { increment: 1 } },
        });
        if (claimed.count !== 1) throw Errors.badRequest(PROMO_INVALID);
      }

      const order = await tx.order.create({
        data: {
          reference,
          idempotencyKey,
          eventId: event.id,
          contactId,
          buyerName: input.buyer.name,
          buyerPhone: input.buyer.phone,
          buyerEmail: input.buyer.email ?? null,
          status: 'PENDING',
          subtotalKobo: quote.subtotalKobo,
          discountKobo: discountOf(quote),
          memberDiscountKobo: quote.memberDiscountKobo,
          feeKobo: quote.feeKobo,
          totalKobo: quote.totalKobo,
          feeBearer: quote.feeBearer,
          promoCodeId: promo?.id ?? null,
          referralCodeId,
          ageConfirmedAt: input.ageConfirmed ? now : null,
          guests: input.guests,
          utmSource: input.utm?.source ?? null,
          utmMedium: input.utm?.medium ?? null,
          utmCampaign: input.utm?.campaign ?? null,
          trafficSource,
          ip: meta.ip,
          // Referral-fraud signal: the same phone/browser buying "friends" for one referrer.
          deviceHash: meta.deviceHash ?? null,
          expiresAt,
          items: {
            create: quote.lines.map((line) => ({
              tierId: line.tierId,
              quantity: line.quantity,
              unitPriceKobo: line.unitPriceKobo,
              subtotalKobo: line.subtotalKobo,
              bundleDiscountKobo: line.bundleDiscountKobo,
              promoDiscountKobo: line.promoDiscountKobo,
              memberDiscountKobo: line.memberDiscountKobo,
              totalKobo: line.totalKobo,
            })),
          },
          reservations: {
            create: lines.map(({ tier, quantity }) => ({ tierId: tier.id, quantity, expiresAt })),
          },
          payments: { create: { provider: 'PAYSTACK', reference, amountKobo: quote.totalKobo } },
          ...(promo
            ? {
                promoRedemption: {
                  create: { promoCodeId: promo.id, contactId, discountKobo: quote.promoDiscountKobo },
                },
              }
            : {}),
        },
      });

      for (const channel of ['WHATSAPP', 'EMAIL'] as const) {
        const granted = channel === 'WHATSAPP' ? input.consent.whatsapp : input.consent.email;
        if (!granted || (channel === 'EMAIL' && !input.buyer.email)) continue;
        await tx.consentRecord.create({
          data: {
            contactId,
            channel,
            granted: true,
            source: 'checkout',
            wording: CONSENT_WORDING[channel],
            ip: meta.ip,
          },
        });
      }
      return order.id;
    }, TX_OPTIONS);
  } catch (error) {
    if (isUniqueViolation(error)) {
      // A double tap raced us with the same Idempotency-Key: return the first attempt.
      const raced = await existingCheckout(idempotencyKey, input.eventSlug);
      if (raced) return raced;
    }
    throw error;
  }

  let authorizationUrl: string;
  try {
    const init = await initializeTransaction({
      reference,
      amountKobo: quote.totalKobo,
      email: paystackEmail(reference, input.buyer.email ?? null),
      callbackUrl: callbackUrlFor(reference),
      metadata: { orderId, eventId: event.id },
    });
    authorizationUrl = init.authorizationUrl;
  } catch (error) {
    await releaseOrder(orderId, 'CANCELLED').catch((err: unknown) =>
      logger.error({ err, orderId }, 'failed to release a checkout after Paystack failed'),
    );
    if (error instanceof PaystackError) {
      if (error.httpStatus === 401 || error.httpStatus === 403) await alertKeyRejected();
      throw Errors.unavailable('The payment provider is not responding. Please try again in a moment.');
    }
    throw error;
  }
  await prisma.payment.update({ where: { reference }, data: { authorizationUrl } });
  await attachEmail(
    (await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { contactId: true } })).contactId,
    input.buyer.email,
  );
  await enqueue('expire-order', { orderId }, { delayMs: HOLD_MS + 30_000 });
  await recordCheckoutStarted({ id: orderId, eventId: event.id, trafficSource }, input.eventSlug, visit);

  return {
    reference,
    status: 'PENDING',
    expiresAt: expiresAt.toISOString(),
    authorizationUrl,
    publicKey: env.PAYSTACK_PUBLIC_KEY ?? '',
    accessKey: orderAccessKey({ id: orderId }),
    totals: quoteView(resolved),
  };
}

// ── Releasing holds ──

/**
 * Releases a PENDING order's holds (expired or cancelled). Idempotent and race-safe with payment
 * fulfilment: each reservation moves out of ACTIVE exactly once.
 */
export function releaseOrder(orderId: string, outcome: 'EXPIRED' | 'CANCELLED'): Promise<boolean> {
  return prisma.$transaction((tx) => releaseOrderTx(tx, orderId, outcome), TX_OPTIONS);
}

export async function releaseOrderTx(
  tx: Prisma.TransactionClient,
  orderId: string,
  outcome: 'EXPIRED' | 'CANCELLED',
): Promise<boolean> {
  const order = await tx.order.updateMany({
    where: { id: orderId, status: 'PENDING' },
    data: { status: outcome, ...(outcome === 'CANCELLED' ? { cancelledAt: new Date() } : {}) },
  });
  if (order.count !== 1) return false;
  const reservations = await tx.reservation.findMany({ where: { orderId, status: 'ACTIVE' } });
  for (const reservation of reservations) {
    const moved = await tx.reservation.updateMany({
      where: { id: reservation.id, status: 'ACTIVE' },
      data: { status: outcome === 'EXPIRED' ? 'EXPIRED' : 'RELEASED' },
    });
    if (moved.count === 1) {
      await tx.ticketTier.update({
        where: { id: reservation.tierId },
        data: { quantityHeld: { decrement: reservation.quantity } },
      });
    }
  }
  await tx.payment.updateMany({
    where: { orderId, status: 'INITIALIZED' },
    data: { status: outcome === 'EXPIRED' ? 'ABANDONED' : 'FAILED' },
  });
  const redemption = await tx.promoRedemption.findUnique({ where: { orderId } });
  if (redemption) {
    await tx.promoRedemption.delete({ where: { id: redemption.id } });
    await tx.promoCode.updateMany({
      where: { id: redemption.promoCodeId, usedCount: { gt: 0 } },
      data: { usedCount: { decrement: 1 } },
    });
  }
  return true;
}

// ── Order status (success page polling) ──

export async function getOrderStatus(reference: string, accessKey: string | undefined) {
  const order = await prisma.order.findUnique({
    where: { reference },
    include: {
      event: { select: { slug: true, title: true, startsAt: true } },
      tickets: { include: { tier: { select: { name: true } } }, orderBy: { createdAt: 'asc' } },
    },
  });
  if (!order || order.isComp) throw Errors.notFound('Order not found');
  const canSeeTickets = accessKey !== undefined && isValidOrderAccessKey(order, accessKey);
  const status = order.status === 'PARTIALLY_REFUNDED' ? 'REFUNDED' : order.status;
  return {
    reference: order.reference,
    status,
    expiresAt: order.status === 'PENDING' ? (order.expiresAt?.toISOString() ?? null) : null,
    totalKobo: order.totalKobo,
    event: { slug: order.event.slug, title: order.event.title, startsAt: order.event.startsAt.toISOString() },
    ticketCount: order.tickets.length,
    // Tickets only for the browser that started this checkout, and only once paid.
    tickets:
      canSeeTickets && order.status === 'PAID'
        ? order.tickets.map((t) => ({
            id: t.id,
            code: formatTicketCode(t.code),
            holderName: t.holderName,
            tierName: t.tier.name,
            status: t.status,
            viewKey: ticketViewKey(t),
            shareKey: ticketShareKey(t),
          }))
        : null,
  };
}
