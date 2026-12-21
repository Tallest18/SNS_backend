/**
 * Funnel tracking (Section 4.9): page view → checkout started → paid.
 *
 * - Page views and share taps come from the browser (POST /public/analytics). They carry a random
 *   id for the tab session, stored only as a keyed hash, and no name, number or cookie.
 * - "Checkout started", "paid", "joined the waitlist" and referral clicks are written here by the
 *   server, so the important steps can't be faked from a browser.
 * - Money never comes from these rows: sales figures are read from orders.
 * - Tracking never gets in the way: every write is best effort and errors are only logged.
 */
import { env } from '../../config/env.js';
import type { AnalyticsEventType, Prisma, TrafficSource } from '../../generated/prisma/client.js';
import { pepperedHash } from '../../lib/crypto.js';
import { logger } from '../../lib/logger.js';
import { prisma } from '../../lib/prisma.js';
import type { TrackInput } from './analytics.schema.js';
import { classifyTraffic } from './traffic.js';

const ownHost = new URL(env.WEB_BASE_URL).hostname;

/** Visit ids are only ever stored as a keyed hash. */
export const visitHash = (visitId: string) => pepperedHash(`visit:${visitId}`).slice(0, 32);

/** Link previews, crawlers and test robots don't count as visits. */
const ROBOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|whatsapp\/|headless|lighthouse|curl|wget/i;

export interface TrackContext {
  userAgent?: string | undefined;
  /** `DNT: 1` or `Sec-GPC: 1`: the browser asked not to be tracked. */
  optedOut: boolean;
}

async function write(data: Prisma.AnalyticsEventUncheckedCreateInput): Promise<void> {
  try {
    await prisma.analyticsEvent.create({ data });
  } catch (error) {
    logger.warn({ err: error, type: data.type }, 'analytics event not recorded');
  }
}

async function eventIdForSlug(slug: string | undefined): Promise<string | null> {
  if (!slug) return null;
  const event = await prisma.event.findUnique({ where: { slug }, select: { id: true, status: true } });
  return event && event.status !== 'DRAFT' ? event.id : null;
}

/** A page view or share tap from the website. Returns false when it was ignored. */
export async function trackVisit(input: TrackInput, context: TrackContext): Promise<boolean> {
  if (context.optedOut || (context.userAgent && ROBOT.test(context.userAgent))) return false;
  const slug = /^\/e\/([^/]+)/.exec(input.path)?.[1];
  const eventId = await eventIdForSlug(slug);
  if (slug && !eventId) return false; // a party that doesn't exist (or isn't public)
  await write({
    type: input.type,
    eventId,
    path: input.path,
    anonId: visitHash(input.visitId),
    referralCode: input.referralCode ?? null,
    utmSource: input.utm?.source ?? null,
    utmMedium: input.utm?.medium ?? null,
    utmCampaign: input.utm?.campaign ?? null,
    referrerHost: input.referrerHost ?? null,
    trafficSource: classifyTraffic({
      utmSource: input.utm?.source,
      utmMedium: input.utm?.medium,
      referrerHost: input.referrerHost,
      referralCode: input.referralCode,
      ownHost,
    }),
  });
  return true;
}

export interface CheckoutVisit {
  visitId?: string | undefined;
  referrerHost?: string | undefined;
  utm?:
    { source?: string | undefined; medium?: string | undefined; campaign?: string | undefined } | undefined;
  referralCode?: string | undefined;
}

/** The order's traffic source, decided once at checkout and kept on the order. */
export function orderTrafficSource(visit: CheckoutVisit): TrafficSource {
  return classifyTraffic({
    utmSource: visit.utm?.source,
    utmMedium: visit.utm?.medium,
    referrerHost: visit.referrerHost,
    referralCode: visit.referralCode,
    ownHost,
  });
}

/** Written when an order is created (the buyer filled in their details and went to pay). */
export async function recordCheckoutStarted(
  order: { id: string; eventId: string; trafficSource: TrafficSource | null },
  eventSlug: string,
  visit: CheckoutVisit,
): Promise<void> {
  await write({
    type: 'CHECKOUT_STARTED',
    eventId: order.eventId,
    orderId: order.id,
    path: `/e/${eventSlug}/checkout`,
    anonId: visit.visitId ? visitHash(visit.visitId) : null,
    referralCode: visit.referralCode ?? null,
    utmSource: visit.utm?.source ?? null,
    utmMedium: visit.utm?.medium ?? null,
    utmCampaign: visit.utm?.campaign ?? null,
    referrerHost: visit.referrerHost ?? null,
    trafficSource: order.trafficSource,
  });
}

/** Written once an order is paid (verified payment or the Owner's override). Copies the checkout's visit. */
export async function recordOrderPaid(orderId: string): Promise<void> {
  const started = await prisma.analyticsEvent.findFirst({
    where: { orderId, type: 'CHECKOUT_STARTED' },
    orderBy: { createdAt: 'asc' },
  });
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { eventId: true, trafficSource: true },
  });
  if (!order) return;
  const already = await prisma.analyticsEvent.count({ where: { orderId, type: 'ORDER_PAID' } });
  if (already > 0) return;
  await write({
    type: 'ORDER_PAID',
    eventId: order.eventId,
    orderId,
    anonId: started?.anonId ?? null,
    referralCode: started?.referralCode ?? null,
    utmSource: started?.utmSource ?? null,
    utmMedium: started?.utmMedium ?? null,
    utmCampaign: started?.utmCampaign ?? null,
    referrerHost: started?.referrerHost ?? null,
    trafficSource: order.trafficSource,
  });
}

/** Server-side steps that need nothing but the party: waitlist joins and referral link clicks. */
export async function recordServerEvent(
  type: Extract<AnalyticsEventType, 'WAITLIST_JOINED' | 'REFERRAL_CLICK'>,
  eventId: string,
  referralCode?: string,
): Promise<void> {
  await write({
    type,
    eventId,
    referralCode: referralCode ?? null,
    ...(type === 'REFERRAL_CLICK' ? { trafficSource: 'REFERRAL' as const } : {}),
  });
}

/** Daily housekeeping: raw visit rows older than ANALYTICS.keepDays go. */
export async function pruneAnalytics(keepDays: number, now = new Date()): Promise<number> {
  const { count } = await prisma.analyticsEvent.deleteMany({
    where: { createdAt: { lt: new Date(now.getTime() - keepDays * 24 * 60 * 60 * 1000) } },
  });
  return count;
}
