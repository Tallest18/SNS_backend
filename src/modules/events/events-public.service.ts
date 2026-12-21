/**
 * What the PUBLIC (unauthenticated) site may see about events.
 *
 * Security rules (tested in events-public.test.ts):
 *  - DRAFT events don't exist publicly (404), cancelled ones are not listed.
 *  - Only ACTIVE + PUBLIC tiers are shown; hidden and code-unlock tiers never are.
 *  - The exact venue (name, address, map link) is hidden until the event's reveal rule allows it.
 *  - No internal fields: unlock-code hashes, hold counts, comp limits, publisher ids...
 *  - Exact remaining stock is only shown when it's low ("Only 12 left!"), so sales volumes
 *    aren't exposed to competitors.
 */
import type { Event, EventSeries, LoyaltyTier, TicketTier, Venue } from '../../generated/prisma/client.js';
import { Errors } from '../../lib/errors.js';
import { isAllowedFlyerUrl } from '../../lib/flyer.js';
import { prisma } from '../../lib/prisma.js';
import { earlyAccessOpensAt, hasEarlyAccess, type Member } from '../loyalty/member.service.js';

/** If an event has no end time, treat it as over this long after it starts. */
const DEFAULT_EVENT_HOURS = 8;
const LOW_STOCK_CEILING = 25;

export type PublicTierState = 'ON_SALE' | 'NOT_STARTED' | 'ENDED' | 'SOLD_OUT' | 'PAUSED';
export type PublicEventStatus = 'ON_SALE' | 'COMING_SOON' | 'SOLD_OUT' | 'PAST' | 'CANCELLED';

/** A ticket type with the loyalty tier it opens early for (if any). */
export type TierWithAccess = TicketTier & {
  earlyAccessTier?: Pick<LoyaltyTier, 'name' | 'minPoints'> | null;
};
/** Include this wherever a ticket type's state or public view is worked out. */
export const tierAccessInclude = {
  earlyAccessTier: { select: { name: true, minPoints: true } },
} as const;

type EventWithRelations = Event & {
  series: Pick<EventSeries, 'slug' | 'name'>;
  venue: Venue | null;
  tiers: TierWithAccess[];
};

const publicInclude = {
  series: { select: { slug: true, name: true } },
  venue: true,
  tiers: {
    where: { isActive: true, visibility: 'PUBLIC' as const },
    include: tierAccessInclude,
    orderBy: { sortOrder: 'asc' as const },
  },
};

export function eventEndsAt(event: Pick<Event, 'startsAt' | 'endsAt'>): Date {
  return event.endsAt ?? new Date(event.startsAt.getTime() + DEFAULT_EVENT_HOURS * 3_600_000);
}

function remainingOf(tier: TicketTier): number {
  return Math.max(0, tier.capacity - tier.quantitySold - tier.quantityHeld);
}

/** `member` (a signed-in guest with a loyalty tier) may buy early; everyone else leaves it out. */
export function tierState(
  tier: TierWithAccess,
  event: Event,
  now: Date,
  member: Member | null = null,
): PublicTierState {
  if (remainingOf(tier) === 0) return 'SOLD_OUT';
  if (now >= eventEndsAt(event)) return 'ENDED';
  if (tier.salesEndAt && now >= tier.salesEndAt) return 'ENDED';
  if (tier.salesStartAt && now < tier.salesStartAt && !hasEarlyAccess(tier, member, now))
    return 'NOT_STARTED';
  if (event.salesPaused) return 'PAUSED';
  return 'ON_SALE';
}

function isLowStock(tier: TicketTier, state: PublicTierState): boolean {
  if (state !== 'ON_SALE' && state !== 'PAUSED') return false;
  const threshold = Math.min(LOW_STOCK_CEILING, Math.max(5, Math.ceil(tier.capacity * 0.15)));
  return remainingOf(tier) <= threshold;
}

export function publicEventStatus(event: Event, tiers: TierWithAccess[], now: Date): PublicEventStatus {
  if (event.status === 'CANCELLED') return 'CANCELLED';
  if (event.status === 'PAST' || now >= eventEndsAt(event)) return 'PAST';
  if (event.status === 'SOLD_OUT') return 'SOLD_OUT';
  const states = tiers.map((tier) => tierState(tier, event, now));
  if (states.some((s) => s === 'ON_SALE' || s === 'PAUSED')) return 'ON_SALE';
  if (states.length > 0 && states.every((s) => s === 'SOLD_OUT')) return 'SOLD_OUT';
  return 'COMING_SOON';
}

export function toPublicTier(tier: TierWithAccess, event: Event, now: Date, member: Member | null = null) {
  const state = tierState(tier, event, now, member);
  const opensEarlyAt = earlyAccessOpensAt(tier);
  const lowStock = isLowStock(tier, state);
  return {
    id: tier.id,
    name: tier.name,
    description: tier.description,
    type: tier.type,
    priceKobo: tier.priceKobo,
    seatsPerUnit: tier.seatsPerUnit,
    bundle:
      tier.bundleBuyQty && tier.bundlePayQty ? { buy: tier.bundleBuyQty, payFor: tier.bundlePayQty } : null,
    minPerOrder: tier.minPerOrder,
    maxPerOrder: tier.maxPerOrder,
    salesStartAt: tier.salesStartAt?.toISOString() ?? null,
    salesEndAt: tier.salesEndAt?.toISOString() ?? null,
    state,
    lowStock,
    ...(lowStock ? { remaining: remainingOf(tier) } : {}),
    /** Members of this loyalty tier (or a higher one) can buy from `opensAt`. Null once sales are open. */
    earlyAccess:
      state === 'NOT_STARTED' && opensEarlyAt
        ? { tierName: tier.earlyAccessTier!.name, opensAt: opensEarlyAt.toISOString() }
        : null,
  };
}
export type PublicTier = ReturnType<typeof toPublicTier>;

export function venueRevealed(event: Event, now: Date): boolean {
  if (event.venueRevealMode === 'PUBLIC') return true;
  if (event.venueRevealMode === 'HOURS_BEFORE' && event.venueRevealHoursBefore) {
    return now.getTime() >= event.startsAt.getTime() - event.venueRevealHoursBefore * 3_600_000;
  }
  return false;
}

function toPublicVenue(event: Event, venue: Venue | null, now: Date) {
  if (!venue) return null;
  const revealed = venueRevealed(event, now);
  return {
    area: venue.area,
    city: venue.city,
    revealed,
    name: revealed ? venue.name : null,
    address: revealed ? venue.address : null,
    mapUrl: revealed ? venue.mapUrl : null,
    revealNote: revealed
      ? null
      : event.venueRevealMode === 'HOURS_BEFORE'
        ? `The exact address is revealed ${event.venueRevealHoursBefore} hours before the party.`
        : 'The exact address is sent to ticket holders on WhatsApp.',
  };
}

function toFlyer(event: Event) {
  // Defence in depth: the admin API only stores allowed URLs, but never render anything else.
  if (!event.flyerUrl || !isAllowedFlyerUrl(event.flyerUrl)) return null;
  return {
    url: event.flyerUrl,
    alt: event.flyerAlt ?? `${event.title} flyer`,
    width: event.flyerWidth,
    height: event.flyerHeight,
  };
}

/** lineup / faqs are JSON columns: keep only well-formed entries. */
function jsonList<T extends Record<string, string>>(value: unknown, keys: (keyof T)[]): T[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is T =>
      typeof item === 'object' &&
      item !== null &&
      keys.every((key) => typeof (item as Record<string, unknown>)[key as string] === 'string'),
  );
}

function toPublicSummary(event: EventWithRelations, now: Date) {
  const prices = event.tiers.map((t) => t.priceKobo);
  return {
    slug: event.slug,
    title: event.title,
    series: event.series,
    editionLabel: event.editionLabel,
    theme: event.theme,
    tagline: event.tagline,
    startsAt: event.startsAt.toISOString(),
    endsAt: event.endsAt?.toISOString() ?? null,
    timezone: event.timezone,
    status: publicEventStatus(event, event.tiers, now),
    salesPaused: event.salesPaused,
    minAge: event.minAge,
    flyer: toFlyer(event),
    area: event.venue?.area ?? null,
    city: event.venue?.city ?? null,
    priceFromKobo: prices.length ? Math.min(...prices) : null,
  };
}
export type PublicEventSummary = ReturnType<typeof toPublicSummary>;

function toPublicDetail(event: EventWithRelations, now: Date) {
  return {
    ...toPublicSummary(event, now),
    description: event.description,
    doorsOpenAt: event.doorsOpenAt?.toISOString() ?? null,
    dressCode: event.dressCode,
    whatToBring: event.whatToBring,
    lineup: jsonList<{ name: string; role: string }>(event.lineup, ['name']),
    faqs: jsonList<{ question: string; answer: string }>(event.faqs, ['question', 'answer']),
    waitlistEnabled: event.waitlistEnabled,
    maxTicketsPerBuyer: event.maxTicketsPerBuyer,
    venue: toPublicVenue(event, event.venue, now),
    tiers: event.tiers.map((tier) => toPublicTier(tier, event, now)),
  };
}
export type PublicEventDetail = ReturnType<typeof toPublicDetail>;

export async function listPublicEvents(scope: 'upcoming' | 'past' | 'all', now = new Date()) {
  const events = await prisma.event.findMany({
    where: { status: { in: ['PUBLISHED', 'SOLD_OUT', 'PAST'] } },
    include: publicInclude,
    orderBy: [{ startsAt: 'asc' }],
  });
  const summaries = events.map((event) => toPublicSummary(event, now));
  const upcoming = summaries.filter((e) => e.status !== 'PAST');
  const past = summaries.filter((e) => e.status === 'PAST').reverse(); // newest first
  if (scope === 'upcoming') return upcoming;
  if (scope === 'past') return past;
  return [...upcoming, ...past];
}

async function findVisibleEvent(slug: string): Promise<EventWithRelations> {
  const event = await prisma.event.findUnique({ where: { slug }, include: publicInclude });
  if (!event || event.status === 'DRAFT') throw Errors.notFound('Event not found');
  return event;
}

export async function getPublicEvent(slug: string, now = new Date()): Promise<PublicEventDetail> {
  return toPublicDetail(await findVisibleEvent(slug), now);
}

/** Small, frequently polled payload for live "Only N left" updates. */
export async function getPublicAvailability(slug: string, now = new Date()) {
  const event = await findVisibleEvent(slug);
  return {
    status: publicEventStatus(event, event.tiers, now),
    salesPaused: event.salesPaused,
    tiers: event.tiers.map((tier) => {
      const { id, state, lowStock } = toPublicTier(tier, event, now);
      return { id, state, lowStock, ...(lowStock ? { remaining: remainingOf(tier) } : {}) };
    }),
  };
}
