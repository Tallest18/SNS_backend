/**
 * Tickets: the ticket page behind the WhatsApp link, QR images, the public /verify check, the
 * attendee "My tickets" actions, and the server-side QR check the door scanner uses (Phase 4).
 *
 * Access rules:
 * - Ticket links carry an HMAC view key bound to the ticket's token version (dies on transfer).
 * - My tickets: only the ticket's current holder (403 for anyone else's ticket, 404 if it doesn't exist).
 * - /verify shows valid / used / invalid and the event name. Never a name, phone or email.
 */
import QRCode from 'qrcode';
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import { recordSecurityEvent } from '../../lib/security-events.js';
import {
  formatTicketCode,
  isValidTicketViewKey,
  normaliseTicketCode,
  signTicketToken,
  ticketShareKey,
  verifyTicketToken,
} from '../../lib/ticket-token.js';
import { enqueue } from '../../jobs/queue.js';
import type { Event, Ticket, TicketTier, Venue } from '../../generated/prisma/client.js';
import { upsertContact } from '../checkout/checkout.service.js';
import { eventEndsAt, venueRevealed } from '../events/events-public.service.js';

type TicketWithEvent = Ticket & { tier: TicketTier; event: Event & { venue: Venue | null } };

const include = { tier: true, event: { include: { venue: true } } } as const;

/** Ticket holders see the address unless the host chose "N hours before" and it isn't time yet. */
function holderVenue(event: Event & { venue: Venue | null }, now: Date) {
  const revealed = event.venueRevealMode !== 'HOURS_BEFORE' || venueRevealed(event, now);
  const venue = event.venue;
  return {
    area: venue?.area ?? null,
    city: venue?.city ?? 'Lagos',
    revealed: revealed && Boolean(venue),
    name: revealed ? (venue?.name ?? null) : null,
    address: revealed ? (venue?.address ?? null) : null,
    mapUrl: revealed ? (venue?.mapUrl ?? null) : null,
    revealNote:
      !revealed && event.venueRevealHoursBefore
        ? `The address is shared ${event.venueRevealHoursBefore} hours before the party.`
        : null,
  };
}

function transferDeadline(event: Event): Date {
  return new Date(event.startsAt.getTime() - event.transferCutoffHours * 3_600_000);
}

function ticketView(ticket: TicketWithEvent, now = new Date()) {
  const { event } = ticket;
  return {
    id: ticket.id,
    code: formatTicketCode(ticket.code),
    status: ticket.status,
    holderName: ticket.holderName,
    isComp: ticket.isComp,
    checkedInAt: ticket.checkedInAt?.toISOString() ?? null,
    tier: { name: ticket.tier.name, description: ticket.tier.description, type: ticket.tier.type },
    event: {
      slug: event.slug,
      title: event.title,
      startsAt: event.startsAt.toISOString(),
      doorsOpenAt: event.doorsOpenAt?.toISOString() ?? null,
      minAge: event.minAge,
      dressCode: event.dressCode,
      whatToBring: event.whatToBring,
      past: now >= eventEndsAt(event),
    },
    venue: holderVenue(event, now),
    // The QR is only shown while the ticket can still get someone in.
    qrToken: ticket.status === 'VALID' ? signTicketToken(ticket) : null,
    transferableUntil: transferDeadline(event).toISOString(),
    // Opens only the holder's "I'm pulling up" share card, never the ticket (Phase 5).
    shareKey: ticket.status === 'VALID' || ticket.status === 'CHECKED_IN' ? ticketShareKey(ticket) : null,
  };
}

// ── Ticket links (WhatsApp / email) ──

async function loadByViewKey(ticketId: string, key: string): Promise<TicketWithEvent> {
  const ticket = await prisma.ticket.findUnique({ where: { id: ticketId }, include });
  // Same answer for "no such ticket" and "wrong key", so links can't be probed.
  if (!ticket || !isValidTicketViewKey(ticket, key)) throw Errors.notFound('Ticket not found');
  return ticket;
}

export async function getTicketByLink(ticketId: string, key: string) {
  return ticketView(await loadByViewKey(ticketId, key));
}

export async function ticketQrPng(ticketId: string, key: string): Promise<Buffer> {
  const ticket = await loadByViewKey(ticketId, key);
  if (ticket.status !== 'VALID') throw Errors.notFound('Ticket not found');
  return QRCode.toBuffer(signTicketToken(ticket), {
    type: 'png',
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 600,
  });
}

// ── Public verify ──

export async function verifyTicketCode(input: string) {
  const code = normaliseTicketCode(input);
  const ticket =
    code.length === 10
      ? await prisma.ticket.findUnique({
          where: { code },
          include: { event: { select: { title: true, startsAt: true } } },
        })
      : null;
  if (!ticket) return { result: 'INVALID' as const, event: null };
  const result = ticket.status === 'VALID' ? 'VALID' : ticket.status === 'CHECKED_IN' ? 'USED' : 'INVALID';
  return {
    result: result as 'VALID' | 'USED' | 'INVALID',
    event: { title: ticket.event.title, startsAt: ticket.event.startsAt.toISOString() },
  };
}

// ── Server-side QR check (door scanner, Phase 4) ──

export type TokenCheck =
  | { result: 'VALID'; ticket: Ticket }
  | { result: 'ALREADY_USED'; ticket: Ticket }
  | { result: 'INVALID'; reason: 'SIGNATURE' | 'WRONG_EVENT' | 'NOT_FOUND' | 'SUPERSEDED' | 'VOID' };

/**
 * A QR is valid only if: the signature is ours, it is for THIS event, the ticket exists, its token
 * version is current (not transferred) and it is VALID. A QR that "looks right" means nothing alone.
 */
export async function checkTicketToken(
  token: string,
  eventId: string,
  now = Date.now(),
): Promise<TokenCheck> {
  const claims = verifyTicketToken(token, now);
  if (!claims) return { result: 'INVALID', reason: 'SIGNATURE' };
  if (claims.eventId !== eventId) return { result: 'INVALID', reason: 'WRONG_EVENT' };
  const ticket = await prisma.ticket.findUnique({ where: { id: claims.ticketId } });
  if (!ticket || ticket.eventId !== eventId) return { result: 'INVALID', reason: 'NOT_FOUND' };
  if (ticket.tokenVersion !== claims.tokenVersion) return { result: 'INVALID', reason: 'SUPERSEDED' };
  if (ticket.status === 'CHECKED_IN') return { result: 'ALREADY_USED', ticket };
  if (ticket.status !== 'VALID') return { result: 'INVALID', reason: 'VOID' };
  return { result: 'VALID', ticket };
}

// ── My tickets (attendee, signed in with a WhatsApp code) ──

async function loadOwned(contactId: string, ticketId: string): Promise<TicketWithEvent> {
  const ticket = await prisma.ticket.findUnique({ where: { id: ticketId }, include });
  if (!ticket) throw Errors.notFound('Ticket not found');
  if (ticket.holderContactId !== contactId) {
    await recordSecurityEvent('ACCESS_DENIED', 'WARN', {
      contactId,
      details: { resource: 'ticket', ticketId },
    });
    throw Errors.forbidden('This ticket belongs to someone else');
  }
  return ticket;
}

export async function listMyTickets(contactId: string) {
  const tickets = await prisma.ticket.findMany({
    where: { holderContactId: contactId },
    include,
    orderBy: [{ event: { startsAt: 'desc' } }, { createdAt: 'asc' }],
    take: 200,
  });
  const now = new Date();
  // The list never includes QR codes: each ticket's QR comes from /qr (rotating).
  return tickets.map((t) => ({ ...ticketView(t, now), qrToken: null }));
}

/** A QR that changes every 30 seconds, so screenshots stop working quickly. */
export async function rotatingQr(contactId: string, ticketId: string, now = Date.now()) {
  const ticket = await loadOwned(contactId, ticketId);
  if (ticket.status !== 'VALID') throw Errors.conflict('This ticket can no longer be used');
  return { qrToken: signTicketToken(ticket, 'rotating', now), refreshSeconds: 30 };
}

export async function transferTicket(
  contactId: string,
  ticketId: string,
  to: { name: string; phone: string },
  meta: RequestMeta,
  now = new Date(),
) {
  const ticket = await loadOwned(contactId, ticketId);
  if (ticket.status !== 'VALID') throw Errors.conflict('Only unused tickets can be transferred');
  if (now >= transferDeadline(ticket.event)) {
    throw Errors.conflict(`Transfers close ${ticket.event.transferCutoffHours} hours before the party`);
  }
  if (to.phone === ticket.holderPhone) throw Errors.badRequest('That is already the ticket holder');

  const updated = await prisma.$transaction(async (tx) => {
    const toContactId = await upsertContact(tx, to);
    // Conditional on the version we read: two transfers at once can't both win.
    const moved = await tx.ticket.updateMany({
      where: {
        id: ticket.id,
        tokenVersion: ticket.tokenVersion,
        status: 'VALID',
        holderContactId: contactId,
      },
      data: {
        holderContactId: toContactId,
        holderName: to.name,
        holderPhone: to.phone,
        holderEmail: null,
        tokenVersion: { increment: 1 },
      },
    });
    if (moved.count !== 1)
      throw Errors.conflict('This ticket changed a moment ago. Please refresh and try again.');
    await tx.ticketTransfer.create({
      data: {
        ticketId: ticket.id,
        fromName: ticket.holderName,
        fromPhone: ticket.holderPhone,
        toName: to.name,
        toPhone: to.phone,
        toContactId,
        initiatedByContactId: contactId,
        previousTokenVersion: ticket.tokenVersion,
      },
    });
    return tx.ticket.findUniqueOrThrow({ where: { id: ticket.id } });
  });

  await writeAudit({
    actor: { type: 'CONTACT', contactId },
    action: 'ticket.transfer',
    entityType: 'Ticket',
    entityId: ticket.id,
    before: { holderContactId: contactId, tokenVersion: ticket.tokenVersion },
    after: { holderContactId: updated.holderContactId, tokenVersion: updated.tokenVersion },
    meta,
  });
  await enqueue('deliver-tickets', { orderId: ticket.orderId, ticketIds: [ticket.id], reason: 'transfer' });
  return { id: updated.id, holderName: updated.holderName, status: updated.status };
}

export async function resendMyTicket(contactId: string, ticketId: string) {
  const ticket = await loadOwned(contactId, ticketId);
  if (ticket.status !== 'VALID') throw Errors.conflict('This ticket can no longer be used');
  await enqueue('deliver-tickets', { orderId: ticket.orderId, ticketIds: [ticket.id], reason: 'resend' });
  return { queued: true };
}
