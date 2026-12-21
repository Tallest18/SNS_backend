/**
 * Admin event management (Owner + Admin: `events:read` / `events:write` / `sales:pause`).
 * Every change is audit-logged with before/after values.
 */
import type { Event, EventStatus, Prisma, TicketTier } from '../../generated/prisma/client.js';
import { writeAudit } from '../../lib/audit.js';
import { verifyFlyerUpload } from '../../lib/cloudinary.js';
import { Errors } from '../../lib/errors.js';
import { isLocalBrandPath } from '../../lib/flyer.js';
import { alertHost } from '../../lib/host-alerts.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import { slugify, uniqueSlug } from '../../lib/slug.js';
import { toAdminTier } from '../tiers/tiers.service.js';
import type { EventCreateInput, EventUpdateInput, FlyerInput } from './events.schema.js';

/** Allowed status changes. Cancelling with sold tickets needs the refund flow (Phase 3). */
const TRANSITIONS: Record<EventStatus, EventStatus[]> = {
  DRAFT: ['PUBLISHED', 'CANCELLED'],
  PUBLISHED: ['DRAFT', 'SOLD_OUT', 'PAST', 'CANCELLED'],
  SOLD_OUT: ['PUBLISHED', 'PAST', 'CANCELLED'],
  PAST: ['PUBLISHED'],
  CANCELLED: [],
};

const adminInclude = {
  series: { select: { id: true, slug: true, name: true } },
  venue: true,
  tiers: { orderBy: { sortOrder: 'asc' as const } },
};

type AdminEventRow = Event & {
  series: { id: string; slug: string; name: string };
  venue: Prisma.VenueGetPayload<object> | null;
  tiers: TicketTier[];
};

interface EventStats {
  /** Paying orders only: free (comp) orders are reported separately. */
  paidOrders: number;
  grossKobo: number;
  /** Free tickets that can still get someone in (counts against compTicketLimit). */
  compTickets: number;
  /** Tickets scanned in at the door. */
  checkedIn: number;
}

const NO_STATS: EventStats = { paidOrders: 0, grossKobo: 0, compTickets: 0, checkedIn: 0 };

function toAdminEvent(event: AdminEventRow, stats: EventStats = NO_STATS) {
  const ticketsSold = event.tiers.reduce((sum, t) => sum + t.quantitySold * t.seatsPerUnit, 0);
  const ticketCapacity = event.tiers.reduce((sum, t) => sum + t.capacity * t.seatsPerUnit, 0);
  return {
    id: event.id,
    slug: event.slug,
    title: event.title,
    series: event.series,
    editionLabel: event.editionLabel,
    editionSort: event.editionSort,
    theme: event.theme,
    tagline: event.tagline,
    description: event.description,
    status: event.status,
    startsAt: event.startsAt.toISOString(),
    endsAt: event.endsAt?.toISOString() ?? null,
    doorsOpenAt: event.doorsOpenAt?.toISOString() ?? null,
    timezone: event.timezone,
    venue: event.venue,
    venueRevealMode: event.venueRevealMode,
    venueRevealHoursBefore: event.venueRevealHoursBefore,
    minAge: event.minAge,
    dressCode: event.dressCode,
    whatToBring: event.whatToBring,
    lineup: event.lineup,
    faqs: event.faqs,
    maxTicketsPerBuyer: event.maxTicketsPerBuyer,
    feeBearer: event.feeBearer,
    transferCutoffHours: event.transferCutoffHours,
    compTicketLimit: event.compTicketLimit,
    waitlistEnabled: event.waitlistEnabled,
    salesPaused: event.salesPaused,
    salesPausedAt: event.salesPausedAt?.toISOString() ?? null,
    salesPausedReason: event.salesPausedReason,
    flyer: event.flyerUrl
      ? {
          url: event.flyerUrl,
          alt: event.flyerAlt,
          width: event.flyerWidth,
          height: event.flyerHeight,
          publicId: event.flyerPublicId,
        }
      : null,
    publishedAt: event.publishedAt?.toISOString() ?? null,
    createdAt: event.createdAt.toISOString(),
    updatedAt: event.updatedAt.toISOString(),
    tiers: event.tiers.map(toAdminTier),
    stats: { ticketsSold, ticketCapacity, ...stats },
  };
}
export type AdminEvent = ReturnType<typeof toAdminEvent>;

/** Audit snapshot: the editable fields only. */
function snapshot(event: Event) {
  return {
    title: event.title,
    slug: event.slug,
    editionLabel: event.editionLabel,
    theme: event.theme,
    status: event.status,
    startsAt: event.startsAt,
    endsAt: event.endsAt,
    venueId: event.venueId,
    venueRevealMode: event.venueRevealMode,
    minAge: event.minAge,
    salesPaused: event.salesPaused,
    flyerUrl: event.flyerUrl,
  };
}

async function statsFor(eventIds: string[]): Promise<Map<string, EventStats>> {
  if (eventIds.length === 0) return new Map();
  const [rows, comps, checkedIn] = await Promise.all([
    prisma.order.groupBy({
      by: ['eventId'],
      where: { eventId: { in: eventIds }, status: 'PAID', isComp: false },
      _count: { _all: true },
      _sum: { subtotalKobo: true, discountKobo: true },
    }),
    prisma.ticket.groupBy({
      by: ['eventId'],
      where: { eventId: { in: eventIds }, isComp: true, status: { in: ['VALID', 'CHECKED_IN'] } },
      _count: { _all: true },
    }),
    prisma.ticket.groupBy({
      by: ['eventId'],
      where: { eventId: { in: eventIds }, status: 'CHECKED_IN' },
      _count: { _all: true },
    }),
  ]);
  const stats = new Map<string, EventStats>();
  for (const r of rows) {
    stats.set(r.eventId, {
      ...NO_STATS,
      paidOrders: r._count._all,
      grossKobo: (r._sum.subtotalKobo ?? 0) - (r._sum.discountKobo ?? 0),
    });
  }
  for (const c of comps) {
    stats.set(c.eventId, { ...(stats.get(c.eventId) ?? NO_STATS), compTickets: c._count._all });
  }
  for (const c of checkedIn) {
    stats.set(c.eventId, { ...(stats.get(c.eventId) ?? NO_STATS), checkedIn: c._count._all });
  }
  return stats;
}

async function loadEvent(id: string): Promise<AdminEventRow> {
  const event = await prisma.event.findUnique({ where: { id }, include: adminInclude });
  if (!event) throw Errors.notFound('Event not found');
  return event;
}

async function paidOrderCount(eventId: string): Promise<number> {
  return prisma.order.count({ where: { eventId, status: { in: ['PAID', 'PARTIALLY_REFUNDED'] } } });
}

type FlyerColumns = Pick<Event, 'flyerUrl' | 'flyerAlt' | 'flyerWidth' | 'flyerHeight' | 'flyerPublicId'>;

/** Turns flyer input into columns. Uploaded images are re-verified with Cloudinary first. */
async function resolveFlyer(input: FlyerInput | null | undefined): Promise<FlyerColumns | undefined> {
  if (input === undefined) return undefined;
  if (input === null) {
    return { flyerUrl: null, flyerAlt: null, flyerWidth: null, flyerHeight: null, flyerPublicId: null };
  }
  if (input.publicId) {
    const verified = await verifyFlyerUpload(input.publicId);
    return {
      flyerUrl: verified.url,
      flyerAlt: input.alt,
      flyerWidth: verified.width,
      flyerHeight: verified.height,
      flyerPublicId: verified.publicId,
    };
  }
  if (input.url && isLocalBrandPath(input.url)) {
    return {
      flyerUrl: input.url,
      flyerAlt: input.alt,
      flyerWidth: input.width ?? null,
      flyerHeight: input.height ?? null,
      flyerPublicId: null,
    };
  }
  throw Errors.badRequest('Flyers must be uploaded through SNS admin (or be a /brand/ file)');
}

function checkTimes(startsAt: Date, endsAt: Date | null, doorsOpenAt: Date | null) {
  if (endsAt && endsAt <= startsAt) throw Errors.badRequest('The end time must be after the start time');
  if (doorsOpenAt && doorsOpenAt > startsAt) throw Errors.badRequest('Doors must open before the start time');
}

function checkReveal(mode: Event['venueRevealMode'], hours: number | null | undefined) {
  if (mode === 'HOURS_BEFORE' && !hours) {
    throw Errors.badRequest('Say how many hours before the party the address is revealed');
  }
}

async function assertRelationsExist(seriesId?: string, venueId?: string | null) {
  if (seriesId && !(await prisma.eventSeries.findUnique({ where: { id: seriesId } }))) {
    throw Errors.badRequest('Series not found');
  }
  if (venueId && !(await prisma.venue.findUnique({ where: { id: venueId } }))) {
    throw Errors.badRequest('Venue not found');
  }
}

const slugTaken = async (slug: string) => Boolean(await prisma.event.findUnique({ where: { slug } }));

// ───────────────────────────── queries ─────────────────────────────

export async function listAdminEvents() {
  const events = await prisma.event.findMany({
    include: adminInclude,
    orderBy: [{ startsAt: 'desc' }],
  });
  const stats = await statsFor(events.map((e) => e.id));
  return events.map((event) => toAdminEvent(event, stats.get(event.id)));
}

export async function getAdminEvent(id: string) {
  const event = await loadEvent(id);
  return toAdminEvent(event, (await statsFor([id])).get(id));
}

// ───────────────────────────── mutations ─────────────────────────────

export async function createEvent(actorId: string, input: EventCreateInput, meta: RequestMeta) {
  await assertRelationsExist(input.seriesId, input.venueId);
  checkTimes(input.startsAt, input.endsAt ?? null, input.doorsOpenAt ?? null);
  checkReveal(input.venueRevealMode ?? 'AFTER_PURCHASE', input.venueRevealHoursBefore);

  let slug: string;
  if (input.slug) {
    if (await slugTaken(input.slug))
      throw Errors.conflict('That web address (slug) is already used by another event');
    slug = input.slug;
  } else {
    slug = await uniqueSlug(slugify(input.title), slugTaken);
  }
  const flyer = await resolveFlyer(input.flyer);

  const event = await prisma.$transaction(async (tx) => {
    const created = await tx.event.create({
      data: {
        seriesId: input.seriesId,
        slug,
        title: input.title,
        editionLabel: input.editionLabel,
        editionSort: input.editionSort,
        theme: input.theme ?? null,
        tagline: input.tagline ?? null,
        description: input.description ?? null,
        startsAt: input.startsAt,
        endsAt: input.endsAt ?? null,
        doorsOpenAt: input.doorsOpenAt ?? null,
        venueId: input.venueId ?? null,
        ...(input.venueRevealMode ? { venueRevealMode: input.venueRevealMode } : {}),
        venueRevealHoursBefore: input.venueRevealHoursBefore ?? null,
        ...(input.minAge !== undefined ? { minAge: input.minAge } : {}),
        dressCode: input.dressCode ?? null,
        whatToBring: input.whatToBring ?? [],
        lineup: (input.lineup ?? []) as Prisma.InputJsonValue,
        faqs: (input.faqs ?? []) as Prisma.InputJsonValue,
        ...(input.maxTicketsPerBuyer !== undefined ? { maxTicketsPerBuyer: input.maxTicketsPerBuyer } : {}),
        feeBearer: input.feeBearer ?? null,
        ...(input.transferCutoffHours !== undefined
          ? { transferCutoffHours: input.transferCutoffHours }
          : {}),
        ...(input.compTicketLimit !== undefined ? { compTicketLimit: input.compTicketLimit } : {}),
        ...(input.waitlistEnabled !== undefined ? { waitlistEnabled: input.waitlistEnabled } : {}),
        ...(flyer ?? {}),
        status: 'DRAFT',
      },
    });
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: 'event.create',
        entityType: 'Event',
        entityId: created.id,
        after: snapshot(created),
        meta,
      },
      tx,
    );
    return created;
  });
  return getAdminEvent(event.id);
}

export async function updateEvent(actorId: string, id: string, input: EventUpdateInput, meta: RequestMeta) {
  const before = await loadEvent(id);
  await assertRelationsExist(input.seriesId, input.venueId);

  if (input.slug && input.slug !== before.slug) {
    if (before.status !== 'DRAFT') {
      throw Errors.conflict(
        'The web address can only change while the event is a draft (links may be shared)',
      );
    }
    if (await slugTaken(input.slug)) throw Errors.conflict('That web address (slug) is already used');
  }
  const startsAt = input.startsAt ?? before.startsAt;
  const endsAt = input.endsAt !== undefined ? input.endsAt : before.endsAt;
  const doorsOpenAt = input.doorsOpenAt !== undefined ? input.doorsOpenAt : before.doorsOpenAt;
  checkTimes(startsAt, endsAt, doorsOpenAt);
  checkReveal(
    input.venueRevealMode ?? before.venueRevealMode,
    input.venueRevealHoursBefore !== undefined ? input.venueRevealHoursBefore : before.venueRevealHoursBefore,
  );
  const flyer = await resolveFlyer(input.flyer);

  const { flyer: _flyer, lineup, faqs, ...rest } = input;
  const data: Prisma.EventUncheckedUpdateInput = {
    ...rest,
    ...(lineup !== undefined ? { lineup: lineup as Prisma.InputJsonValue } : {}),
    ...(faqs !== undefined ? { faqs: faqs as Prisma.InputJsonValue } : {}),
    ...(flyer ?? {}),
  };

  await prisma.$transaction(async (tx) => {
    const after = await tx.event.update({ where: { id }, data });
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: 'event.update',
        entityType: 'Event',
        entityId: id,
        before: snapshot(before),
        after: snapshot(after),
        meta,
      },
      tx,
    );
  });
  return getAdminEvent(id);
}

export async function setEventStatus(actorId: string, id: string, status: EventStatus, meta: RequestMeta) {
  const before = await loadEvent(id);
  if (before.status === status) return getAdminEvent(id);
  if (!TRANSITIONS[before.status].includes(status)) {
    throw Errors.conflict(`An event can't go from ${before.status} to ${status}`);
  }
  if ((status === 'DRAFT' || status === 'CANCELLED') && (await paidOrderCount(id)) > 0) {
    throw Errors.conflict(
      status === 'DRAFT'
        ? 'Tickets have already been sold. Pause sales instead of unpublishing.'
        : 'Tickets have already been sold. Cancelling with refunds arrives with checkout (Phase 3); pause sales for now.',
    );
  }
  await prisma.$transaction(async (tx) => {
    const after = await tx.event.update({
      where: { id },
      data: { status, ...(status === 'PUBLISHED' && !before.publishedAt ? { publishedAt: new Date() } : {}) },
    });
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: 'event.status',
        entityType: 'Event',
        entityId: id,
        before: { status: before.status },
        after: { status: after.status },
        meta,
      },
      tx,
    );
  });
  return getAdminEvent(id);
}

/** Kill switch (Section 3A.5): stops every sale for the event instantly. */
export async function pauseSales(actorId: string, id: string, reason: string, meta: RequestMeta) {
  const before = await loadEvent(id);
  if (!before.salesPaused) {
    await prisma.$transaction(async (tx) => {
      await tx.event.update({
        where: { id },
        data: { salesPaused: true, salesPausedAt: new Date(), salesPausedReason: reason },
      });
      await writeAudit(
        {
          actor: { type: 'USER', userId: actorId },
          action: 'event.sales_paused',
          entityType: 'Event',
          entityId: id,
          before: { salesPaused: false },
          after: { salesPaused: true },
          reason,
          meta,
        },
        tx,
      );
    });
    await alertHost('SALES_PAUSED', `Sales for "${before.title}" were paused. Reason: ${reason}`);
  }
  return getAdminEvent(id);
}

export async function resumeSales(actorId: string, id: string, meta: RequestMeta) {
  const before = await loadEvent(id);
  if (before.salesPaused) {
    await prisma.$transaction(async (tx) => {
      await tx.event.update({
        where: { id },
        data: { salesPaused: false, salesPausedAt: null, salesPausedReason: null },
      });
      await writeAudit(
        {
          actor: { type: 'USER', userId: actorId },
          action: 'event.sales_resumed',
          entityType: 'Event',
          entityId: id,
          before: { salesPaused: true },
          after: { salesPaused: false },
          meta,
        },
        tx,
      );
    });
    await alertHost('SALES_RESUMED', `Sales for "${before.title}" were resumed.`);
  }
  return getAdminEvent(id);
}

/** Only drafts that never had an order can be deleted; everything else is kept for the record. */
export async function deleteEvent(actorId: string, id: string, meta: RequestMeta) {
  const before = await loadEvent(id);
  if (before.status !== 'DRAFT') throw Errors.conflict('Only draft events can be deleted');
  if ((await prisma.order.count({ where: { eventId: id } })) > 0) {
    throw Errors.conflict('This event has orders and cannot be deleted');
  }
  await prisma.$transaction(async (tx) => {
    await tx.event.delete({ where: { id } });
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: 'event.delete',
        entityType: 'Event',
        entityId: id,
        before: snapshot(before),
        meta,
      },
      tx,
    );
  });
}
