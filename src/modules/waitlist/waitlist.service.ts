/**
 * Waitlist ("Notify me", Section 4.1): for parties that are announced but not on sale yet, and for
 * sold-out ones.
 *
 * - Joining needs a name and a WhatsApp number, Turnstile, and is rate-limited per IP. The answer
 *   is the same whether or not the number was already on the list, so it can't be used to check
 *   who is going.
 * - The waitlist message itself was asked for. Marketing news is a separate, unticked opt-in that
 *   is stored with its wording, like at checkout (NDPA 2023).
 * - The host decides when to message the list (Admin → event → Waitlist), at most once every
 *   10 minutes per party, and only while tickets are actually on sale. The worker sends one
 *   message per person, claiming each entry first, so a retry never messages anyone twice.
 * - Buying a ticket moves the buyer's entry to CONVERTED (payments.service.ts).
 */
import { WAITLIST } from '../../config/constants.js';
import { env } from '../../config/env.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { enqueue } from '../../jobs/queue.js';
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { sendMessage } from '../../lib/messaging.js';
import { fullName, splitName } from '../../lib/names.js';
import { maskPhone } from '../../lib/phone.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import { recordServerEvent } from '../analytics/tracking.service.js';
import { CONSENT_WORDING } from '../checkout/checkout.schema.js';
import { grantFromForm } from '../contacts/consent.service.js';
import { eventEndsAt, publicEventStatus } from '../events/events-public.service.js';
import type { WaitlistJoinInput, WaitlistMessage } from './waitlist.schema.js';

export async function joinWaitlist(
  slug: string,
  input: WaitlistJoinInput,
  meta: RequestMeta,
  now = new Date(),
) {
  const event = await prisma.event.findUnique({
    where: { slug },
    include: { tiers: { where: { isActive: true, visibility: 'PUBLIC' } } },
  });
  if (!event || event.status === 'DRAFT') throw Errors.notFound('Event not found');
  if (event.status === 'CANCELLED') throw Errors.conflict('This event was cancelled');
  if (now >= eventEndsAt(event)) throw Errors.conflict('This party has already happened');
  if (!event.waitlistEnabled) throw Errors.conflict('The waitlist for this party is closed');
  const tierId = event.tiers.some((t) => t.id === input.tierId) ? input.tierId! : null;

  await prisma.$transaction(async (tx) => {
    const contact = await tx.contact.upsert({
      where: { phone: input.phone },
      create: { phone: input.phone, ...splitName(input.name), source: 'WAITLIST' },
      update: {},
    });
    if (!contact.firstName) {
      await tx.contact.update({ where: { id: contact.id }, data: splitName(input.name) });
    }
    if (input.email && !contact.email) {
      const taken = await tx.contact.findFirst({ where: { email: input.email }, select: { id: true } });
      if (!taken) await tx.contact.update({ where: { id: contact.id }, data: { email: input.email } });
    }
    // Joining again (after a message, or after buying for another tier) puts them back on the list.
    await tx.waitlistEntry.upsert({
      where: { eventId_contactId: { eventId: event.id, contactId: contact.id } },
      create: { eventId: event.id, contactId: contact.id, tierId },
      update: { status: 'WAITING', tierId, notifiedAt: null },
    });
    if (input.consent.whatsapp) {
      await grantFromForm(tx, {
        contactId: contact.id,
        destination: input.phone,
        channel: 'WHATSAPP',
        source: 'waitlist',
        wording: CONSENT_WORDING.WHATSAPP,
        ip: meta.ip,
      });
    }
  });
  await recordServerEvent('WAITLIST_JOINED', event.id);
  return { joined: true };
}

// ── Admin ──

async function eventOrThrow(eventId: string) {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    include: { tiers: { where: { isActive: true, visibility: 'PUBLIC' } } },
  });
  if (!event) throw Errors.notFound('Event not found');
  return event;
}

async function lastNotify(eventId: string) {
  return prisma.auditLog.findFirst({
    where: { action: 'waitlist.notify', entityType: 'Event', entityId: eventId },
    orderBy: { createdAt: 'desc' },
    select: { createdAt: true },
  });
}

export async function waitlistForEvent(eventId: string) {
  await eventOrThrow(eventId);
  const [groups, entries, last] = await Promise.all([
    prisma.waitlistEntry.groupBy({ by: ['status'], where: { eventId }, _count: { _all: true } }),
    prisma.waitlistEntry.findMany({
      where: { eventId, status: { not: 'REMOVED' } },
      include: {
        contact: { select: { firstName: true, lastName: true, phone: true } },
        tier: { select: { name: true } },
      },
      orderBy: { createdAt: 'asc' },
      take: 500,
    }),
    lastNotify(eventId),
  ]);
  const count = (status: string) => groups.find((g) => g.status === status)?._count._all ?? 0;
  return {
    counts: {
      waiting: count('WAITING'),
      notified: count('NOTIFIED'),
      converted: count('CONVERTED'),
      removed: count('REMOVED'),
    },
    lastNotifiedAt: last?.createdAt.toISOString() ?? null,
    // Staff views mask phone numbers (Section 3A.4).
    entries: entries.map((e) => ({
      id: e.id,
      name: fullName(e.contact),
      phone: maskPhone(e.contact.phone),
      tier: e.tier?.name ?? null,
      status: e.status,
      joinedAt: e.createdAt.toISOString(),
      notifiedAt: e.notifiedAt?.toISOString() ?? null,
    })),
  };
}

export async function notifyWaitlist(
  actorId: string,
  eventId: string,
  message: WaitlistMessage,
  meta: RequestMeta,
  now = new Date(),
) {
  const event = await eventOrThrow(eventId);
  if (event.status !== 'PUBLISHED') throw Errors.conflict('Publish the party before messaging its waitlist');
  // Never tell people "tickets are on sale" when they aren't.
  if (publicEventStatus(event, event.tiers, now) !== 'ON_SALE' || event.salesPaused) {
    throw Errors.conflict('No tickets are on sale right now, so the waitlist was not messaged');
  }
  const last = await lastNotify(eventId);
  if (last && now.getTime() - last.createdAt.getTime() < WAITLIST.notifyEveryMinutes * 60_000) {
    throw Errors.conflict(
      `The waitlist was messaged a few minutes ago. Wait ${WAITLIST.notifyEveryMinutes} minutes between messages.`,
    );
  }
  const waiting = await prisma.waitlistEntry.count({ where: { eventId, status: 'WAITING' } });
  if (waiting === 0) throw Errors.conflict('Nobody is waiting for this party');
  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: 'waitlist.notify',
    entityType: 'Event',
    entityId: eventId,
    after: { message, waiting },
    meta,
  });
  await enqueue('notify-waitlist', { eventId, message });
  return { queued: waiting };
}

export async function removeEntry(actorId: string, eventId: string, entryId: string, meta: RequestMeta) {
  const moved = await prisma.waitlistEntry.updateMany({
    where: { id: entryId, eventId, status: { not: 'REMOVED' } },
    data: { status: 'REMOVED' },
  });
  if (moved.count !== 1) throw Errors.notFound('Waitlist entry not found');
  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: 'waitlist.remove',
    entityType: 'WaitlistEntry',
    entityId: entryId,
    meta,
  });
}

// ── Sending (worker) ──

export function waitlistText(message: WaitlistMessage, title: string, link: string): string {
  return message === 'ON_SALE'
    ? `Tickets for ${title} are on sale now! You asked us to tell you, so you're hearing it first. Get yours here: ${link}`
    : `Good news: more tickets for ${title} have just opened up. Grab yours before they go: ${link}`;
}

function waitlistLink(slug: string): string {
  const url = new URL(`/e/${slug}`, env.WEB_BASE_URL);
  url.searchParams.set('utm_source', 'whatsapp');
  url.searchParams.set('utm_medium', 'waitlist');
  return url.toString();
}

/**
 * Messages everyone still WAITING for a party. Each entry is claimed (WAITING → NOTIFIED) before
 * its message is sent; a failed send puts it back, so the next "notify" tries again and a retried
 * job never messages anyone twice.
 */
export async function sendWaitlistMessages(
  eventId: string,
  message: WaitlistMessage,
): Promise<{ sent: number; failed: number }> {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: { slug: true, title: true },
  });
  if (!event) return { sent: 0, failed: 0 };
  const link = waitlistLink(event.slug);
  const text = waitlistText(message, event.title, link);
  const ids = (
    await prisma.waitlistEntry.findMany({
      where: { eventId, status: 'WAITING' },
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    })
  ).map((e) => e.id);

  let sent = 0;
  let failed = 0;
  for (let i = 0; i < ids.length; i += WAITLIST.batchSize) {
    for (const id of ids.slice(i, i + WAITLIST.batchSize)) {
      const claimed = await prisma.waitlistEntry.updateMany({
        where: { id, status: 'WAITING' },
        data: { status: 'NOTIFIED', notifiedAt: new Date() },
      });
      if (claimed.count !== 1) continue;
      const entry = await prisma.waitlistEntry.findUniqueOrThrow({
        where: { id },
        include: { contact: { select: { id: true, phone: true, anonymisedAt: true } } },
      });
      if (!entry.contact.phone || entry.contact.anonymisedAt) continue;
      try {
        await sendMessage({
          channel: 'WHATSAPP',
          to: entry.contact.phone,
          purpose: 'TRANSACTIONAL',
          text,
          contactId: entry.contact.id,
          template: { kind: 'waitlist', params: [event.title, link] },
        });
        sent += 1;
      } catch (error) {
        failed += 1;
        logger.warn({ err: error, entryId: id }, 'waitlist message failed');
        await prisma.waitlistEntry.updateMany({
          where: { id, status: 'NOTIFIED' },
          data: { status: 'WAITING', notifiedAt: null },
        });
      }
    }
  }
  return { sent, failed };
}

/** The buyer was on this party's waitlist: they got in (inside the payment transaction). */
export async function markConvertedTx(
  tx: Prisma.TransactionClient,
  eventId: string,
  contactId: string,
): Promise<void> {
  await tx.waitlistEntry.updateMany({
    where: { eventId, contactId, status: { in: ['WAITING', 'NOTIFIED'] } },
    data: { status: 'CONVERTED' },
  });
}
