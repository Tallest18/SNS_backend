/**
 * Automated messages (Section 4.10), WhatsApp first:
 *  - Reminders 24 hours and 3 hours before: the venue (always, even if it was hidden until now),
 *    what to bring, and the person's ticket link.
 *  - The day after: a thank-you to everyone who came, with the photos and a short feedback form.
 *  - "Early access is open" to loyalty members who agreed to marketing (Section 4.8).
 *  - "Your photos are up" to guests the host tagged in a published album (Section 4.7).
 *  - Host alerts: 50% and 90% of tickets sold, and a ticket type selling out.
 *
 * A sweep runs every minute (worker.ts). Each message claims a once-only key before it is sent, so
 * restarts, retries and several workers never message anyone twice. One message per person per
 * party, however many tickets they hold.
 *
 * Reminders and ticket messages are part of the ticket people bought, so they don't need marketing
 * consent. The thank-you is friendlier than that: it skips anyone who has told SNS to stop.
 */
import { AUTOMATIONS, GALLERY } from '../../config/constants.js';
import { env } from '../../config/env.js';
import type { Event, Prisma, Ticket, Venue } from '../../generated/prisma/client.js';
import { formatLagosShort } from '../../lib/dates.js';
import { alertHost } from '../../lib/host-alerts.js';
import { logger } from '../../lib/logger.js';
import { destinationHash, sendMessage, type OutboundMessage } from '../../lib/messaging.js';
import { greetingName } from '../../lib/names.js';
import { claimOnce, releaseOnce } from '../../lib/once.js';
import { prisma } from '../../lib/prisma.js';
import { hasOptedOut } from '../contacts/consent.service.js';
import { eventEndsAt, tierAccessInclude, venueRevealed } from '../events/events-public.service.js';
import { feedbackLink } from '../feedback/feedback.service.js';
import { earlyAccessOpensAt } from '../loyalty/member.service.js';
import { loyaltyRules } from '../loyalty/points.service.js';
import { ticketLink } from '../tickets/tickets.delivery.js';

const HOUR = 3_600_000;

type Holder = Pick<
  Ticket,
  'id' | 'tokenVersion' | 'holderContactId' | 'holderName' | 'holderPhone' | 'holderEmail' | 'createdAt'
>;

/** Sends once per key. A failed send is tried again by a later sweep, up to `maxTries` in total. */
async function sendOnce(key: string, message: OutboundMessage): Promise<boolean> {
  if (!(await claimOnce(key))) return false;
  try {
    await sendMessage(message);
    return true;
  } catch (error) {
    logger.warn({ err: error, purpose: message.purpose }, 'automated message failed');
    for (let attempt = 2; attempt <= AUTOMATIONS.maxTries; attempt++) {
      if (await claimOnce(`${key}:try-${attempt}`)) {
        await releaseOnce(key);
        break;
      }
    }
    return false;
  }
}

/** One entry per person: the first ticket each person holds, and how many they have. */
function byPerson(tickets: Holder[]): { who: string; ticket: Holder; count: number }[] {
  const people = new Map<string, { who: string; ticket: Holder; count: number }>();
  for (const ticket of tickets) {
    if (!ticket.holderPhone && !ticket.holderEmail) continue;
    // The key is stored for a long time, so it never contains a raw number or address.
    const who =
      ticket.holderContactId ??
      destinationHash(ticket.holderPhone ? 'WHATSAPP' : 'EMAIL', (ticket.holderPhone ?? ticket.holderEmail)!);
    const seen = people.get(who);
    if (seen) seen.count++;
    else people.set(who, { who, ticket, count: 1 });
  }
  return [...people.values()];
}

/** People whose key hasn't been claimed yet. */
async function pending<T extends { who: string }>(people: T[], keyOf: (who: string) => string): Promise<T[]> {
  const keys = people.map((p) => keyOf(p.who));
  const done = new Set(
    (await prisma.onceKey.findMany({ where: { key: { in: keys } }, select: { key: true } })).map(
      (k) => k.key,
    ),
  );
  return people.filter((p) => !done.has(keyOf(p.who)));
}

/** WhatsApp when we have a number, otherwise email. */
function addressed(
  holder: Pick<Holder, 'holderPhone' | 'holderEmail' | 'holderContactId'>,
  message: Pick<OutboundMessage, 'purpose' | 'text' | 'subject' | 'template'>,
): OutboundMessage {
  const base = {
    purpose: message.purpose,
    text: message.text,
    ...(holder.holderContactId ? { contactId: holder.holderContactId } : {}),
  };
  return holder.holderPhone
    ? {
        ...base,
        channel: 'WHATSAPP',
        to: holder.holderPhone,
        ...(message.template ? { template: message.template } : {}),
      }
    : {
        ...base,
        channel: 'EMAIL',
        to: holder.holderEmail!,
        ...(message.subject ? { subject: message.subject } : {}),
      };
}

const holderSelect = {
  id: true,
  tokenVersion: true,
  holderContactId: true,
  holderName: true,
  holderPhone: true,
  holderEmail: true,
  createdAt: true,
} satisfies Prisma.TicketSelect;

// ── Reminders ──

const myTicketsLink = () => new URL('/my-tickets', env.WEB_BASE_URL).toString();

/**
 * The address, for ticket holders. The 24-hour reminder still respects "reveal N hours before the
 * party" when the host set one; the 3-hour reminder always gives it.
 */
function whereText(kind: '24h' | '3h', event: Event & { venue: Venue | null }, now: Date): string {
  if (!event.venue) return 'The address is on your ticket.';
  if (kind === '24h' && event.venueRevealMode === 'HOURS_BEFORE' && !venueRevealed(event, now)) {
    return `The address is shared ${event.venueRevealHoursBefore} hours before the party.`;
  }
  const { name, address, mapUrl } = event.venue;
  return `${name}, ${address}${mapUrl ? ` · ${mapUrl}` : ''}`;
}

export function reminderText(
  kind: '24h' | '3h',
  event: Event & { venue: Venue | null },
  firstName: string,
  link: string,
  now = new Date(),
): string {
  const bring = [...event.whatToBring, event.dressCode ? `Wear: ${event.dressCode}` : ''].filter(Boolean);
  return [
    kind === '24h'
      ? `⏰ ${firstName}, ${event.title} is almost here: ${formatLagosShort(event.startsAt)}.`
      : `🎉 ${firstName}, it's party time! ${event.title} starts ${formatLagosShort(event.startsAt)}.`,
    ``,
    `📍 ${whereText(kind, event, now)}`,
    ...(bring.length > 0 ? [`🎒 ${bring.join(' · ')}`] : []),
    ...(event.minAge > 0 ? [`🪪 ${event.minAge}+ only: bring a valid ID.`] : []),
    ``,
    `Your QR for the door: ${link}`,
  ].join('\n');
}

export async function sweepReminders(
  now = new Date(),
  budget: number = AUTOMATIONS.perSweep,
): Promise<number> {
  let sent = 0;
  for (const { kind, hoursBefore, untilHoursBefore } of AUTOMATIONS.reminders) {
    const events = await prisma.event.findMany({
      where: {
        status: { in: ['PUBLISHED', 'SOLD_OUT'] },
        startsAt: {
          gt: new Date(now.getTime() + untilHoursBefore * HOUR),
          lte: new Date(now.getTime() + hoursBefore * HOUR),
        },
      },
      include: { venue: true },
    });
    for (const event of events) {
      if (sent >= budget) return sent;
      const opensAt = new Date(event.startsAt.getTime() - hoursBefore * HOUR);
      const tickets = await prisma.ticket.findMany({
        where: {
          eventId: event.id,
          status: 'VALID',
          // Someone who bought after the reminder time just got their ticket, with the same details.
          createdAt: { lt: opensAt },
        },
        select: holderSelect,
        orderBy: { createdAt: 'asc' },
      });
      const keyOf = (who: string) => `reminder-${kind}:${event.id}:${who}`;
      const people = (await pending(byPerson(tickets), keyOf)).slice(0, budget - sent);
      for (const { who, ticket, count } of people) {
        const firstName = greetingName(ticket.holderName);
        const link = count > 1 ? myTicketsLink() : ticketLink(ticket);
        const ok = await sendOnce(
          keyOf(who),
          addressed(ticket, {
            purpose: 'REMINDER',
            subject: `${kind === '24h' ? 'Tomorrow' : 'Today'}: ${event.title}`,
            text: reminderText(kind, event, firstName, link, now),
            template: {
              kind: 'reminder',
              params: [
                firstName,
                event.title,
                formatLagosShort(event.startsAt),
                whereText(kind, event, now),
                link,
              ],
            },
          }),
        );
        if (ok) sent++;
      }
    }
  }
  return sent;
}

// ── The day after ──

export async function sweepThankYous(
  now = new Date(),
  budget: number = AUTOMATIONS.perSweep,
): Promise<number> {
  const { hoursAfter, untilHoursAfter } = AUTOMATIONS.thanks;
  // endsAt can be empty, so look a little wider and check each party's real end below.
  const events = await prisma.event.findMany({
    where: {
      status: { in: ['PUBLISHED', 'SOLD_OUT', 'PAST'] },
      startsAt: { gt: new Date(now.getTime() - (untilHoursAfter + 48) * HOUR), lt: now },
    },
    include: { gallery: { select: { isPublished: true } } },
  });
  let sent = 0;
  for (const event of events) {
    const hoursSince = (now.getTime() - eventEndsAt(event).getTime()) / HOUR;
    if (hoursSince < hoursAfter || hoursSince > untilHoursAfter) continue;
    const tickets = await prisma.ticket.findMany({
      where: { eventId: event.id, status: 'CHECKED_IN' },
      select: holderSelect,
      orderBy: { createdAt: 'asc' },
    });
    const keyOf = (who: string) => `thanks:${event.id}:${who}`;
    for (const { who, ticket } of await pending(byPerson(tickets), keyOf)) {
      if (sent >= budget) return sent;
      const channel = ticket.holderPhone ? 'WHATSAPP' : 'EMAIL';
      if (ticket.holderContactId && (await hasOptedOut(prisma, ticket.holderContactId, channel))) continue;
      const firstName = greetingName(ticket.holderName);
      const photos = event.gallery?.isPublished
        ? new URL(`/gallery/${event.slug}`, env.WEB_BASE_URL).toString()
        : null;
      const link = photos ?? new URL(`/e/${event.slug}`, env.WEB_BASE_URL).toString();
      const ok = await sendOnce(
        keyOf(who),
        addressed(ticket, {
          purpose: 'TRANSACTIONAL',
          subject: `Thank you for coming to ${event.title}`,
          text: [
            `💖 ${firstName}, thank you for coming to ${event.title}!`,
            ...(photos ? [`📸 The photos are up: ${photos}`] : []),
            `⭐ How was it? Tell us in 30 seconds: ${feedbackLink({ id: ticket.id, holderContactId: ticket.holderContactId })}`,
            ``,
            channel === 'WHATSAPP' ? 'Reply STOP if you would rather not hear from us.' : '',
          ]
            .join('\n')
            .trim(),
          template: {
            kind: 'thanks',
            params: [
              firstName,
              event.title,
              link,
              feedbackLink({ id: ticket.id, holderContactId: ticket.holderContactId }),
            ],
          },
        }),
      );
      if (ok) sent++;
    }
  }
  return sent;
}

// ── Loyalty early access ──

interface EarlyOffer {
  event: Event;
  /** The lowest tier that can buy something early right now. */
  minPoints: number;
  /** When everyone else can. */
  salesStartAt: Date;
}

/** Parties where members can buy now and everyone else has to wait. */
async function openEarlyOffers(now: Date): Promise<EarlyOffer[]> {
  const tiers = await prisma.ticketTier.findMany({
    where: {
      isActive: true,
      visibility: 'PUBLIC',
      earlyAccessTierId: { not: null },
      salesStartAt: { gt: now },
      event: { status: 'PUBLISHED', salesPaused: false, startsAt: { gt: now } },
    },
    include: { ...tierAccessInclude, event: true },
    orderBy: { salesStartAt: 'asc' },
  });
  const offers = new Map<string, EarlyOffer>();
  for (const { event, ...tier } of tiers) {
    const opensAt = earlyAccessOpensAt(tier);
    if (!opensAt || opensAt > now || tier.quantitySold + tier.quantityHeld >= tier.capacity) continue;
    const minPoints = tier.earlyAccessTier!.minPoints;
    const known = offers.get(event.id);
    if (known) known.minPoints = Math.min(known.minPoints, minPoints);
    else offers.set(event.id, { event, minPoints, salesStartAt: tier.salesStartAt! });
  }
  return [...offers.values()];
}

/** News, so only for members who said yes to WhatsApp marketing. Once per person per party. */
export async function sweepEarlyAccess(
  now = new Date(),
  budget: number = AUTOMATIONS.perSweep,
): Promise<number> {
  const offers = await openEarlyOffers(now);
  if (offers.length === 0 || !(await loyaltyRules()).enabled) return 0;
  let sent = 0;
  for (const { event, minPoints, salesStartAt } of offers) {
    if (sent >= budget) break;
    const members = await prisma.$queryRaw<
      { id: string; firstName: string | null; phone: string; tierName: string }[]
    >`
      SELECT c."id", c."firstName", c."phone", t."name" AS "tierName"
        FROM "Contact" c
        JOIN "LoyaltyAccount" a ON a."contactId" = c."id"
        JOIN "LoyaltyTier" t ON t."id" = a."tierId"
       WHERE t."minPoints" >= ${minPoints} AND c."marketingWhatsapp" AND c."phone" IS NOT NULL
         AND c."flaggedAt" IS NULL AND c."anonymisedAt" IS NULL
         AND NOT EXISTS (SELECT 1 FROM "OnceKey" k
                          WHERE k."key" = 'early:' || ${event.id}::text || ':' || c."id")
       ORDER BY t."minPoints" DESC, c."id"
       LIMIT ${budget - sent}`;
    const link = new URL(`/e/${event.slug}`, env.WEB_BASE_URL).toString();
    const opens = formatLagosShort(salesStartAt);
    for (const member of members) {
      const firstName = greetingName(member.firstName);
      const ok = await sendOnce(`early:${event.id}:${member.id}`, {
        channel: 'WHATSAPP',
        to: member.phone,
        purpose: 'BROADCAST',
        contactId: member.id,
        text: [
          `💎 ${firstName}, your early access is open! ${event.title} goes on sale to everyone on ${opens}.`,
          `You are ${member.tierName}, so you can get your ticket now: ${link}`,
          ``,
          `Sign in with this number at checkout. Reply STOP if you would rather not hear from us.`,
        ].join('\n'),
        template: { kind: 'early', params: [firstName, event.title, opens, link] },
      });
      if (ok) sent++;
    }
  }
  return sent;
}

// ── "Your photos are up" ──

/**
 * One message per person per album, sent a few minutes after the host's last tag so it covers all of
 * them. Nothing goes out before the album is published.
 */
export async function sweepPhotoNotices(
  now = new Date(),
  budget: number = AUTOMATIONS.perSweep,
): Promise<number> {
  const settled = new Date(now.getTime() - GALLERY.noticeDelayMinutes * 60_000);
  const people = await prisma.$queryRaw<
    {
      contactId: string;
      albumId: string;
      photos: number;
      title: string;
      slug: string;
      firstName: string | null;
      phone: string | null;
      email: string | null;
    }[]
  >`
    SELECT c."id" AS "contactId", a."id" AS "albumId", COUNT(*)::int AS "photos", e."title", e."slug",
           c."firstName", c."phone", c."email"
      FROM "PhotoTag" t
      JOIN "Photo" p ON p."id" = t."photoId" AND NOT p."isHidden"
      JOIN "GalleryAlbum" a ON a."id" = p."albumId" AND a."isPublished"
      JOIN "Event" e ON e."id" = a."eventId" AND e."status" IN ('PUBLISHED', 'SOLD_OUT', 'PAST')
      JOIN "Contact" c ON c."id" = t."contactId" AND c."anonymisedAt" IS NULL
     WHERE t."source" = 'ADMIN' AND t."notifiedAt" IS NULL
       AND NOT EXISTS (SELECT 1 FROM "OnceKey" k WHERE k."key" = 'photos:' || a."id" || ':' || c."id")
     GROUP BY c."id", a."id", e."id"
    HAVING MAX(t."createdAt") <= ${settled}
     ORDER BY MIN(t."createdAt")
     LIMIT ${budget}`;
  let sent = 0;
  for (const person of people) {
    const { contactId, albumId, photos, title } = person;
    const channel = person.phone ? 'WHATSAPP' : 'EMAIL';
    const optedOut = await hasOptedOut(prisma, contactId, channel);
    const firstName = greetingName(person.firstName);
    const link = new URL(`/gallery/${person.slug}?mine=1`, env.WEB_BASE_URL).toString();
    const ok =
      !optedOut &&
      (await sendOnce(
        `photos:${albumId}:${contactId}`,
        addressed(
          { holderPhone: person.phone, holderEmail: person.email, holderContactId: contactId },
          {
            purpose: 'TRANSACTIONAL',
            subject: `Your photos from ${title} are up`,
            text: [
              `📸 ${firstName}, your photos from ${title} are up! You are in ${photos === 1 ? 'one' : photos} of them.`,
              `See and download ${photos === 1 ? 'it' : 'them'}: ${link}`,
              ``,
              `Don't want a photo online? Tap "Remove this photo" under it.`,
            ].join('\n'),
            template: { kind: 'photos', params: [firstName, title, link] },
          },
        ),
      ));
    if (ok) sent++;
    if (ok || optedOut) {
      await prisma.photoTag.updateMany({
        where: { contactId, notifiedAt: null, photo: { albumId } },
        data: { notifiedAt: now },
      });
    }
  }
  return sent;
}

// ── Host alerts about sales ──

/** After a sale: tell the host when a ticket type sells out, or half the party is sold. */
export async function checkSalesMilestones(eventId: string): Promise<void> {
  try {
    const event = await prisma.event.findUnique({
      where: { id: eventId },
      select: { title: true, tiers: { where: { isActive: true }, orderBy: { sortOrder: 'asc' } } },
    });
    if (!event || event.tiers.length === 0) return;
    const capacity = event.tiers.reduce((n, t) => n + t.capacity, 0);
    const sold = event.tiers.reduce((n, t) => n + t.quantitySold, 0);

    for (const tier of event.tiers) {
      if (tier.capacity === 0 || tier.quantitySold < tier.capacity) continue;
      // The capacity is part of the key: add more tickets and sell out again = a new alert.
      if (await claimOnce(`sold-out:${tier.id}:${tier.capacity}`)) {
        await alertHost('TIER_SOLD_OUT', `${tier.name} for ${event.title} is sold out (${tier.capacity}).`);
      }
    }
    const share = (sold / capacity) * 100;
    const reached = [...AUTOMATIONS.salesMilestones].reverse().find((milestone) => share >= milestone);
    if (!reached) return;
    // Jumping straight past 50% sends one alert, not two.
    let isNew = false;
    for (const milestone of AUTOMATIONS.salesMilestones) {
      if (milestone > reached) continue;
      const claimed = await claimOnce(`sales-${milestone}:${eventId}`);
      if (milestone === reached) isNew = claimed;
    }
    if (isNew) {
      await alertHost(
        'SALES_MILESTONE',
        `${event.title} is ${reached}% sold: ${sold} of ${capacity} tickets.`,
      );
    }
  } catch (error) {
    // An alert must never break a payment.
    logger.error({ err: error, eventId }, 'sales milestone check failed');
  }
}

/** Keeps the "came before, but not lately" segment right. Called when a ticket is scanned in. */
export async function recordAttendance(ticketId: string): Promise<void> {
  const ticket = await prisma.ticket.findUnique({
    where: { id: ticketId },
    select: { holderContactId: true, checkedInAt: true, status: true },
  });
  if (!ticket?.holderContactId || !ticket.checkedInAt || ticket.status !== 'CHECKED_IN') return;
  await prisma.contact.updateMany({
    where: {
      id: ticket.holderContactId,
      anonymisedAt: null,
      OR: [{ lastAttendedAt: null }, { lastAttendedAt: { lt: ticket.checkedInAt } }],
    },
    data: { lastAttendedAt: ticket.checkedInAt },
  });
}
