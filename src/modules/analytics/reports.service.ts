/**
 * Admin analytics (Section 4.9): the overview, one party's numbers, and editions side by side.
 *
 * Definitions (also in DECISIONS.md):
 *  - Gross = what buyers paid for orders that were paid (fees they paid included), dated by payment.
 *    Free (comp) tickets are never money; they are counted separately (Section 3A.1).
 *  - Paystack fees = what Paystack reported taking. Refunds = refunds made or in progress.
 *  - Net = gross − Paystack fees − refunds.
 *  - Tickets sold = tickets from paid orders that still work (refunded and voided ones drop out).
 *  - Visits are tab sessions, not people (tracking.service.ts). Funnel steps count visits.
 *  - A returning guest held a ticket to an earlier party and was checked in there.
 *
 * Read-only, with parameterised SQL only where Prisma can't group the way the charts need.
 */
import { ANALYTICS, APP_TIMEZONE } from '../../config/constants.js';
import { Prisma, type OrderStatus, type TrafficSource } from '../../generated/prisma/client.js';
import { lagosDateKey, lagosDayStart } from '../../lib/dates.js';
import { Errors } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import { eventEndsAt } from '../events/events-public.service.js';
import { TRAFFIC_LABELS } from './traffic.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const SOLD: OrderStatus[] = ['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'];
const LIVE_TICKETS = ['VALID', 'CHECKED_IN'] as const;

export interface MoneySummary {
  orders: number;
  tickets: number;
  compTickets: number;
  grossKobo: number;
  buyerFeesKobo: number;
  paystackFeesKobo: number;
  refundsKobo: number;
  netKobo: number;
}

interface Window {
  eventId?: string;
  from?: Date;
  to?: Date;
}

function soldOrders(window: Window): Prisma.OrderWhereInput {
  return {
    isComp: false,
    status: { in: SOLD },
    paidAt: window.from || window.to ? { gte: window.from, lt: window.to } : { not: null },
    ...(window.eventId ? { eventId: window.eventId } : {}),
  };
}

export async function moneySummary(window: Window): Promise<MoneySummary> {
  const where = soldOrders(window);
  const [orders, refunds, tickets, compTickets] = await Promise.all([
    prisma.order.aggregate({
      where,
      _sum: { totalKobo: true, feeKobo: true, processorFeeKobo: true },
      _count: { _all: true },
    }),
    prisma.refund.aggregate({
      where: { status: { in: ['PENDING', 'PROCESSED'] }, order: where },
      _sum: { amountKobo: true },
    }),
    prisma.ticket.count({ where: { status: { in: [...LIVE_TICKETS] }, isComp: false, order: where } }),
    prisma.ticket.count({
      where: {
        status: { in: [...LIVE_TICKETS] },
        isComp: true,
        ...(window.eventId ? { eventId: window.eventId } : {}),
        ...(window.from || window.to ? { createdAt: { gte: window.from, lt: window.to } } : {}),
      },
    }),
  ]);
  const grossKobo = orders._sum.totalKobo ?? 0;
  const paystackFeesKobo = orders._sum.processorFeeKobo ?? 0;
  const refundsKobo = refunds._sum.amountKobo ?? 0;
  return {
    orders: orders._count._all,
    tickets,
    compTickets,
    grossKobo,
    buyerFeesKobo: orders._sum.feeKobo ?? 0,
    paystackFeesKobo,
    refundsKobo,
    netKobo: grossKobo - paystackFeesKobo - refundsKobo,
  };
}

export interface DaySales {
  date: string;
  orders: number;
  tickets: number;
  grossKobo: number;
}

/** Sales per Lagos calendar day, with empty days filled in. */
export async function salesByDay(from: Date, to: Date, eventId?: string): Promise<DaySales[]> {
  const rows = await prisma.$queryRaw<{ day: string; orders: bigint; tickets: bigint; gross: bigint }[]>`
    SELECT to_char((o."paidAt" AT TIME ZONE 'UTC') AT TIME ZONE ${APP_TIMEZONE}, 'YYYY-MM-DD') AS "day",
           COUNT(*) AS "orders",
           COALESCE(SUM((SELECT COUNT(*) FROM "Ticket" t WHERE t."orderId" = o."id")), 0) AS "tickets",
           COALESCE(SUM(o."totalKobo"), 0) AS "gross"
      FROM "Order" o
     WHERE o."isComp" = false
       AND o."status"::text IN (${Prisma.join(SOLD)})
       AND o."paidAt" >= ${from} AND o."paidAt" < ${to}
       ${eventId ? Prisma.sql`AND o."eventId" = ${eventId}` : Prisma.empty}
     GROUP BY 1`;
  const byDay = new Map(rows.map((r) => [r.day, r]));
  const days: DaySales[] = [];
  for (let t = lagosDayStart(from).getTime(); t < to.getTime(); t += DAY_MS) {
    const date = lagosDateKey(new Date(t));
    const row = byDay.get(date);
    days.push({
      date,
      orders: Number(row?.orders ?? 0),
      tickets: Number(row?.tickets ?? 0),
      grossKobo: Number(row?.gross ?? 0),
    });
  }
  return days;
}

// ── Visits and the funnel ──

export interface Funnel {
  visits: number;
  checkouts: number;
  paid: number;
}

type FunnelRow = { eventId: string; source: TrafficSource | null; type: string; n: bigint };

/** Unique visits per step, per party and source. Checkouts without a visit id count once per order. */
async function funnelRows(eventIds: string[]): Promise<FunnelRow[]> {
  if (eventIds.length === 0) return [];
  return prisma.$queryRaw<FunnelRow[]>`
    SELECT a."eventId", a."trafficSource" AS "source", a."type"::text AS "type",
           COUNT(DISTINCT COALESCE(a."anonId", a."orderId", a."id")) AS "n"
      FROM "AnalyticsEvent" a
     WHERE a."eventId" IN (${Prisma.join(eventIds)})
       AND a."type"::text IN ('PAGE_VIEW', 'CHECKOUT_STARTED', 'ORDER_PAID')
     GROUP BY 1, 2, 3`;
}

const STEP: Record<string, keyof Funnel> = {
  PAGE_VIEW: 'visits',
  CHECKOUT_STARTED: 'checkouts',
  ORDER_PAID: 'paid',
};

function addStep(target: Funnel, row: FunnelRow) {
  const step = STEP[row.type];
  if (step) target[step] += Number(row.n);
}

const emptyFunnel = (): Funnel => ({ visits: 0, checkouts: 0, paid: 0 });

/** Returning vs new guests per party (people holding a working ticket). */
async function audienceRows(eventIds: string[]) {
  if (eventIds.length === 0) return new Map<string, { people: number; returning: number }>();
  const rows = await prisma.$queryRaw<{ eventId: string; people: bigint; returning: bigint }[]>`
    SELECT h."eventId",
           COUNT(*) AS "people",
           COUNT(*) FILTER (WHERE EXISTS (
             SELECT 1 FROM "Ticket" t2 JOIN "Event" e2 ON e2."id" = t2."eventId"
              WHERE t2."holderContactId" = h."holderContactId"
                AND t2."status" = 'CHECKED_IN'
                AND e2."startsAt" < e."startsAt")) AS "returning"
      FROM (SELECT DISTINCT t."eventId", t."holderContactId"
              FROM "Ticket" t
             WHERE t."eventId" IN (${Prisma.join(eventIds)})
               AND t."status"::text IN ('VALID', 'CHECKED_IN')
               AND t."holderContactId" IS NOT NULL) h
      JOIN "Event" e ON e."id" = h."eventId"
     GROUP BY h."eventId"`;
  return new Map(rows.map((r) => [r.eventId, { people: Number(r.people), returning: Number(r.returning) }]));
}

async function checkInCounts(eventIds: string[]) {
  const rows = await prisma.ticket.groupBy({
    by: ['eventId', 'status'],
    where: { eventId: { in: eventIds }, status: { in: [...LIVE_TICKETS] } },
    _count: { _all: true },
  });
  const counts = new Map<string, { tickets: number; checkedIn: number }>();
  for (const row of rows) {
    const entry = counts.get(row.eventId) ?? { tickets: 0, checkedIn: 0 };
    entry.tickets += row._count._all;
    if (row.status === 'CHECKED_IN') entry.checkedIn += row._count._all;
    counts.set(row.eventId, entry);
  }
  return counts;
}

// ── Overview ──

export async function overview(now = new Date()) {
  const today = lagosDayStart(now);
  const tomorrow = new Date(today.getTime() + DAY_MS);
  const chartFrom = new Date(today.getTime() - (ANALYTICS.overviewDays - 1) * DAY_MS);

  const [todayMoney, week, month, allTime, chart, upcomingEvents, lastEvent, attention] = await Promise.all([
    moneySummary({ from: today, to: tomorrow }),
    moneySummary({ from: new Date(today.getTime() - 6 * DAY_MS), to: tomorrow }),
    moneySummary({ from: chartFrom, to: tomorrow }),
    moneySummary({}),
    salesByDay(chartFrom, tomorrow),
    prisma.event.findMany({
      where: {
        status: { in: ['PUBLISHED', 'SOLD_OUT'] },
        startsAt: { gte: new Date(now.getTime() - DAY_MS) },
      },
      orderBy: { startsAt: 'asc' },
      take: 6,
      include: { tiers: { select: { capacity: true, quantitySold: true, quantityHeld: true } } },
    }),
    prisma.event.findFirst({
      where: { status: { notIn: ['DRAFT', 'CANCELLED'] }, startsAt: { lte: now } },
      orderBy: { startsAt: 'desc' },
      select: { id: true, title: true, slug: true, startsAt: true, endsAt: true },
    }),
    needsAttention(),
  ]);

  const upcoming = upcomingEvents.filter((e) => eventEndsAt(e) > now);
  const upcomingIds = upcoming.map((e) => e.id);
  const [gross, checkIns] = await Promise.all([
    prisma.order.groupBy({
      by: ['eventId'],
      where: { ...soldOrders({}), eventId: { in: upcomingIds } },
      _sum: { totalKobo: true },
    }),
    checkInCounts(lastEvent ? [lastEvent.id] : []),
  ]);

  return {
    generatedAt: now.toISOString(),
    today: todayMoney,
    week,
    month,
    allTime,
    salesByDay: chart,
    upcoming: upcoming.map((e) => {
      const capacity = e.tiers.reduce((n, t) => n + t.capacity, 0);
      const sold = e.tiers.reduce((n, t) => n + t.quantitySold, 0);
      return {
        id: e.id,
        title: e.title,
        slug: e.slug,
        editionLabel: e.editionLabel,
        status: e.status,
        salesPaused: e.salesPaused,
        startsAt: e.startsAt.toISOString(),
        capacity,
        sold,
        held: e.tiers.reduce((n, t) => n + t.quantityHeld, 0),
        grossKobo: gross.find((g) => g.eventId === e.id)?._sum.totalKobo ?? 0,
      };
    }),
    lastCheckIn: lastEvent
      ? {
          eventId: lastEvent.id,
          title: lastEvent.title,
          startsAt: lastEvent.startsAt.toISOString(),
          ...(checkIns.get(lastEvent.id) ?? { tickets: 0, checkedIn: 0 }),
        }
      : null,
    attention,
  };
}

/** Things waiting for the host, each linked from the overview. */
async function needsAttention() {
  const [flaggedOrders, deletionRequests, enquiries, photoRemovals, rewards, flaggedReferrals, testimonials] =
    await Promise.all([
      prisma.order.count({ where: { status: 'FLAGGED' } }),
      prisma.dataDeletionRequest.count({ where: { status: 'PENDING' } }),
      prisma.partnerEnquiry.count({ where: { status: 'NEW' } }),
      prisma.photoRemovalRequest.count({ where: { status: 'PENDING' } }),
      prisma.referralReward.count({ where: { status: 'PENDING_REVIEW' } }),
      prisma.referralAttribution.count({ where: { status: 'FLAGGED' } }),
      prisma.testimonial.count({ where: { status: 'PENDING' } }),
    ]);
  return {
    flaggedOrders,
    deletionRequests,
    enquiries,
    photoRemovals,
    rewards,
    flaggedReferrals,
    testimonials,
  };
}

// ── One party ──

export async function eventAnalytics(eventId: string, now = new Date()) {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    include: {
      tiers: { orderBy: { sortOrder: 'asc' } },
      series: { select: { id: true, name: true } },
    },
  });
  if (!event) throw Errors.notFound('Event not found');

  const firstSale = await prisma.order.findFirst({
    where: soldOrders({ eventId }),
    orderBy: { paidAt: 'asc' },
    select: { paidAt: true },
  });
  const end = new Date(Math.min(now.getTime(), eventEndsAt(event).getTime()) + DAY_MS);
  const chartEnd = lagosDayStart(end);
  const earliest = new Date(chartEnd.getTime() - ANALYTICS.maxEventDays * DAY_MS);
  const chartStart = new Date(
    Math.max(
      earliest.getTime(),
      lagosDayStart(firstSale?.paidAt ?? event.publishedAt ?? event.createdAt).getTime(),
    ),
  );

  const sold = soldOrders({ eventId });
  const [
    money,
    days,
    tierItems,
    tierTickets,
    promos,
    referrals,
    sourceOrders,
    funnel,
    audience,
    checkIns,
    waitlist,
  ] = await Promise.all([
    moneySummary({ eventId }),
    chartStart < chartEnd ? salesByDay(chartStart, chartEnd, eventId) : Promise.resolve([]),
    prisma.orderItem.groupBy({ by: ['tierId'], where: { order: sold }, _sum: { totalKobo: true } }),
    prisma.ticket.groupBy({
      by: ['tierId', 'isComp'],
      where: { eventId, status: { in: [...LIVE_TICKETS] } },
      _count: { _all: true },
    }),
    prisma.order.groupBy({
      by: ['promoCodeId'],
      where: { ...sold, promoCodeId: { not: null } },
      _count: { _all: true },
      _sum: { totalKobo: true, discountKobo: true },
      orderBy: { _count: { promoCodeId: 'desc' } },
      take: ANALYTICS.topCount,
    }),
    prisma.order.groupBy({
      by: ['referralCodeId'],
      where: { ...sold, referralCodeId: { not: null } },
      _count: { _all: true },
      _sum: { totalKobo: true },
      orderBy: { _count: { referralCodeId: 'desc' } },
      take: ANALYTICS.topCount,
    }),
    prisma.order.groupBy({
      by: ['trafficSource'],
      where: sold,
      _count: { _all: true },
      _sum: { totalKobo: true },
    }),
    funnelRows([eventId]),
    audienceRows([eventId]),
    checkInCounts([eventId]),
    prisma.waitlistEntry.groupBy({ by: ['status'], where: { eventId }, _count: { _all: true } }),
  ]);

  const [codes, referralCodes] = await Promise.all([
    prisma.promoCode.findMany({
      where: { id: { in: promos.flatMap((p) => p.promoCodeId ?? []) } },
      select: { id: true, code: true },
    }),
    prisma.referralCode.findMany({
      where: { id: { in: referrals.flatMap((r) => r.referralCodeId ?? []) } },
      select: {
        id: true,
        code: true,
        ownerType: true,
        clicks: true,
        contact: { select: { firstName: true, lastName: true } },
        promoter: { select: { displayName: true } },
      },
    }),
  ]);

  const total = emptyFunnel();
  const bySource = new Map<TrafficSource, Funnel>();
  for (const row of funnel) {
    addStep(total, row);
    const source = row.source ?? 'DIRECT';
    const entry = bySource.get(source) ?? emptyFunnel();
    addStep(entry, row);
    bySource.set(source, entry);
  }
  const sources = (Object.keys(TRAFFIC_LABELS) as TrafficSource[])
    .map((source) => {
      const orders = sourceOrders.filter((o) => (o.trafficSource ?? 'DIRECT') === source);
      const steps = bySource.get(source) ?? emptyFunnel();
      return {
        source,
        label: TRAFFIC_LABELS[source],
        visits: steps.visits,
        checkouts: steps.checkouts,
        orders: orders.reduce((n, o) => n + o._count._all, 0),
        grossKobo: orders.reduce((n, o) => n + (o._sum.totalKobo ?? 0), 0),
      };
    })
    .filter((s) => s.visits + s.checkouts + s.orders > 0);

  const people = audience.get(eventId) ?? { people: 0, returning: 0 };
  const counts = checkIns.get(eventId) ?? { tickets: 0, checkedIn: 0 };
  const ticketsFor = (tierId: string, isComp: boolean) =>
    tierTickets.find((t) => t.tierId === tierId && t.isComp === isComp)?._count._all ?? 0;

  return {
    event: {
      id: event.id,
      title: event.title,
      slug: event.slug,
      editionLabel: event.editionLabel,
      status: event.status,
      startsAt: event.startsAt.toISOString(),
      endsAt: eventEndsAt(event).toISOString(),
      series: event.series,
    },
    money,
    capacity: {
      total: event.tiers.reduce((n, t) => n + t.capacity, 0),
      sold: event.tiers.reduce((n, t) => n + t.quantitySold, 0),
      held: event.tiers.reduce((n, t) => n + t.quantityHeld, 0),
    },
    checkIn: counts,
    salesByDay: days,
    tiers: event.tiers.map((t) => ({
      id: t.id,
      name: t.name,
      priceKobo: t.priceKobo,
      capacity: t.capacity,
      isActive: t.isActive,
      tickets: ticketsFor(t.id, false),
      compTickets: ticketsFor(t.id, true),
      grossKobo: tierItems.find((i) => i.tierId === t.id)?._sum.totalKobo ?? 0,
    })),
    promoCodes: promos.map((p) => ({
      code: codes.find((c) => c.id === p.promoCodeId)?.code ?? '(deleted)',
      orders: p._count._all,
      discountKobo: p._sum.discountKobo ?? 0,
      grossKobo: p._sum.totalKobo ?? 0,
    })),
    referrers: referrals.map((r) => {
      const code = referralCodes.find((c) => c.id === r.referralCodeId);
      const name =
        code?.ownerType === 'PROMOTER'
          ? (code.promoter?.displayName ?? 'Promoter')
          : [code?.contact?.firstName, code?.contact?.lastName?.slice(0, 1)].filter(Boolean).join(' ') ||
            'A guest';
      return {
        code: code?.code ?? '',
        name,
        kind: code?.ownerType === 'PROMOTER' ? ('PROMOTER' as const) : ('GUEST' as const),
        clicks: code?.clicks ?? 0,
        orders: r._count._all,
        grossKobo: r._sum.totalKobo ?? 0,
      };
    }),
    sources,
    funnel: total,
    audience: { people: people.people, returning: people.returning, new: people.people - people.returning },
    waitlist: {
      waiting: waitlist.find((w) => w.status === 'WAITING')?._count._all ?? 0,
      notified: waitlist.find((w) => w.status === 'NOTIFIED')?._count._all ?? 0,
      converted: waitlist.find((w) => w.status === 'CONVERTED')?._count._all ?? 0,
    },
  };
}

// ── Editions side by side ──

export async function editions(seriesId: string | undefined, now = new Date()) {
  const events = await prisma.event.findMany({
    where: {
      status: { notIn: ['DRAFT', 'CANCELLED'] },
      ...(seriesId ? { seriesId } : {}),
    },
    orderBy: { startsAt: 'desc' },
    take: ANALYTICS.editions,
    include: { tiers: { select: { capacity: true } } },
  });
  const ids = events.map((e) => e.id);
  const [orders, refunds, tickets, funnel, audience, series] = await Promise.all([
    prisma.order.groupBy({
      by: ['eventId'],
      where: { ...soldOrders({}), eventId: { in: ids } },
      _sum: { totalKobo: true, processorFeeKobo: true },
      _count: { _all: true },
    }),
    prisma.refund.findMany({
      where: { status: { in: ['PENDING', 'PROCESSED'] }, order: { ...soldOrders({}), eventId: { in: ids } } },
      select: { amountKobo: true, order: { select: { eventId: true } } },
    }),
    prisma.ticket.groupBy({
      by: ['eventId', 'status', 'isComp'],
      where: { eventId: { in: ids }, status: { in: [...LIVE_TICKETS] } },
      _count: { _all: true },
    }),
    funnelRows(ids),
    audienceRows(ids),
    prisma.eventSeries.findMany({ select: { id: true, name: true }, orderBy: { name: 'asc' } }),
  ]);

  return {
    series,
    editions: events
      .map((e) => {
        const money = orders.find((o) => o.eventId === e.id);
        const grossKobo = money?._sum.totalKobo ?? 0;
        const refundsKobo = refunds
          .filter((r) => r.order.eventId === e.id)
          .reduce((n, r) => n + r.amountKobo, 0);
        const count = (filter: (t: (typeof tickets)[number]) => boolean) =>
          tickets.filter((t) => t.eventId === e.id && filter(t)).reduce((n, t) => n + t._count._all, 0);
        const sold = count((t) => !t.isComp);
        const steps = emptyFunnel();
        for (const row of funnel) if (row.eventId === e.id) addStep(steps, row);
        const people = audience.get(e.id) ?? { people: 0, returning: 0 };
        return {
          id: e.id,
          title: e.title,
          editionLabel: e.editionLabel,
          startsAt: e.startsAt.toISOString(),
          isPast: eventEndsAt(e) <= now,
          capacity: e.tiers.reduce((n, t) => n + t.capacity, 0),
          ticketsSold: sold,
          compTickets: count((t) => t.isComp),
          checkedIn: count((t) => t.status === 'CHECKED_IN'),
          ticketsTotal: count(() => true),
          orders: money?._count._all ?? 0,
          grossKobo,
          netKobo: grossKobo - (money?._sum.processorFeeKobo ?? 0) - refundsKobo,
          avgTicketKobo: sold > 0 ? Math.round(grossKobo / sold) : 0,
          visits: steps.visits,
          paidVisits: steps.paid,
          people: people.people,
          returning: people.returning,
        };
      })
      .reverse(),
  };
}
