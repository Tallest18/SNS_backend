/**
 * Sends tickets: WhatsApp first (link + QR image), plus email with the QR attached when the holder
 * gave an email. Each holder gets only their own ticket. The link's key dies when the ticket is
 * transferred, so old messages stop working.
 */
import QRCode from 'qrcode';
import { env } from '../../config/env.js';
import { enqueue, type JobPayloads } from '../../jobs/queue.js';
import { formatLagosShort } from '../../lib/dates.js';
import { logger } from '../../lib/logger.js';
import { sendMessage } from '../../lib/messaging.js';
import { prisma } from '../../lib/prisma.js';
import { formatTicketCode, signTicketToken, ticketViewKey } from '../../lib/ticket-token.js';
import { getBrandSettings } from '../settings/settings.service.js';

const MAX_ATTEMPTS = 3;

export function ticketLink(ticket: { id: string; tokenVersion: number }): string {
  const url = new URL(`/t/${ticket.id}`, env.WEB_BASE_URL);
  url.searchParams.set('k', ticketViewKey(ticket));
  return url.toString();
}

function qrImageUrl(ticket: { id: string; tokenVersion: number }): string {
  const url = new URL(`/api/v1/tickets/${ticket.id}/qr.png`, env.API_BASE_URL);
  url.searchParams.set('k', ticketViewKey(ticket));
  return url.toString();
}

export async function deliverTickets(
  job: JobPayloads['deliver-tickets'] & { attempt?: number },
): Promise<void> {
  const order = await prisma.order.findUnique({
    where: { id: job.orderId },
    include: { event: true, tickets: { include: { tier: true }, orderBy: { createdAt: 'asc' } } },
  });
  if (!order) return;
  const brand = await getBrandSettings();
  const official = brand.whatsappNumber
    ? `+${brand.whatsappNumber.replace(/^\+/, '')}`
    : 'our official WhatsApp';
  const when = formatLagosShort(order.event.startsAt);
  const tickets = order.tickets.filter(
    (t) => t.status === 'VALID' && (!job.ticketIds || job.ticketIds.includes(t.id)),
  );

  const failed: string[] = [];
  for (const ticket of tickets) {
    const link = ticketLink(ticket);
    const firstName = ticket.holderName.split(/\s+/)[0] ?? ticket.holderName;
    const heading =
      job.reason === 'transfer'
        ? `🎁 A ticket was sent to you!`
        : job.reason === 'comp'
          ? `🎟️ You're on the list!`
          : `🎟️ You're in!`;
    const text = [
      `${heading} ${firstName}, here is your ticket for ${order.event.title}.`,
      `${when} · ${ticket.tier.name}`,
      ``,
      `Show the QR at the door: ${link}`,
      `Ticket code: ${formatTicketCode(ticket.code)}`,
      ``,
      `This ticket is just for you. Don't share the QR or the link.`,
      `Only trust tickets from ${brand.domain ?? 'our website'} or ${official}.`,
    ].join('\n');
    try {
      if (ticket.holderPhone) {
        await sendMessage({
          channel: 'WHATSAPP',
          to: ticket.holderPhone,
          purpose: 'TICKET',
          text,
          ...(ticket.holderContactId ? { contactId: ticket.holderContactId } : {}),
          template: {
            kind: 'ticket',
            params: [firstName, order.event.title, when, link],
            headerImageUrl: qrImageUrl(ticket),
          },
        });
      }
      if (ticket.holderEmail) {
        const png = await QRCode.toBuffer(signTicketToken(ticket), { type: 'png', margin: 2, width: 600 });
        await sendMessage({
          channel: 'EMAIL',
          to: ticket.holderEmail,
          purpose: 'TICKET',
          subject: `Your ticket: ${order.event.title}`,
          text,
          ...(ticket.holderContactId ? { contactId: ticket.holderContactId } : {}),
          attachments: [
            { filename: `sns-ticket-${ticket.code}.png`, contentType: 'image/png', content: png },
          ],
        });
      }
    } catch (error) {
      logger.warn({ err: error, ticketId: ticket.id }, 'ticket delivery failed');
      failed.push(ticket.id);
    }
  }

  // Retry only the tickets that failed, so nobody gets duplicates.
  const attempt = job.attempt ?? 1;
  if (failed.length > 0 && attempt < MAX_ATTEMPTS) {
    await enqueue(
      'deliver-tickets',
      { orderId: order.id, ticketIds: failed, reason: job.reason, attempt: attempt + 1 },
      { delayMs: 60_000 * attempt },
    );
  }
}
