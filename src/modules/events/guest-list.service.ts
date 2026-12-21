/**
 * Guest list export (Section 4.9: "guest list export (CSV/PDF)").
 *
 * - The list is for checking names at the door or sharing with the venue, so it holds what that needs
 *   and no more: names, ticket type, the last 4 characters of the ticket code, masked phone numbers
 *   (Section 3A.4) and check-in status. Full numbers only leave through the audited audience export.
 * - A ticket's last 4 characters can't get anyone in (the scanner needs the signed QR or the full code).
 * - The web app prints the same list to PDF; the CSV opens safely in Excel (lib/csv.ts).
 * - Every download is in the audit log.
 */
import { writeAudit } from '../../lib/audit.js';
import { toCsv } from '../../lib/csv.js';
import { formatLagosShort } from '../../lib/dates.js';
import { Errors } from '../../lib/errors.js';
import { maskPhone } from '../../lib/phone.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';

export interface GuestRow {
  name: string;
  tier: string;
  codeEnd: string;
  phone: string;
  isComp: boolean;
  checkedInAt: string | null;
  boughtBy: string | null;
}

export async function guestList(eventId: string, actorId: string, format: 'json' | 'csv', meta: RequestMeta) {
  const event = await prisma.event.findUnique({
    where: { id: eventId },
    select: {
      id: true,
      title: true,
      slug: true,
      editionLabel: true,
      startsAt: true,
      venue: { select: { name: true } },
    },
  });
  if (!event) throw Errors.notFound('Event not found');

  const tickets = await prisma.ticket.findMany({
    where: { eventId, status: { in: ['VALID', 'CHECKED_IN'] } },
    select: {
      code: true,
      holderName: true,
      holderPhone: true,
      isComp: true,
      checkedInAt: true,
      tier: { select: { name: true } },
      order: { select: { buyerName: true } },
    },
    orderBy: [{ holderName: 'asc' }, { createdAt: 'asc' }],
  });
  const guests: GuestRow[] = tickets.map((t) => ({
    name: t.holderName,
    tier: t.tier.name,
    codeEnd: t.code.slice(-4),
    phone: t.holderPhone ? maskPhone(t.holderPhone) : '',
    isComp: t.isComp,
    checkedInAt: t.checkedInAt?.toISOString() ?? null,
    boughtBy: t.order.buyerName !== t.holderName ? t.order.buyerName : null,
  }));

  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: 'event.guest_list',
    entityType: 'Event',
    entityId: eventId,
    after: { format, guests: guests.length },
    meta,
  });

  const summary = {
    event: {
      id: event.id,
      title: event.title,
      slug: event.slug,
      editionLabel: event.editionLabel,
      startsAt: event.startsAt.toISOString(),
      venue: event.venue?.name ?? null,
    },
    generatedAt: new Date().toISOString(),
    totals: { guests: guests.length, checkedIn: guests.filter((g) => g.checkedInAt).length },
  };
  if (format === 'json') return { ...summary, guests };

  const csv = toCsv(
    ['Name', 'Ticket type', 'Ticket ends with', 'Phone', 'Free ticket', 'Checked in', 'Bought by'],
    guests.map((g) => [
      g.name,
      g.tier,
      g.codeEnd,
      g.phone,
      g.isComp,
      g.checkedInAt ? formatLagosShort(new Date(g.checkedInAt)) : '',
      g.boughtBy,
    ]),
  );
  return { ...summary, csv, filename: `guest-list-${event.slug}.csv` };
}
