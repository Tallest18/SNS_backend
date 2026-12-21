/** Ticket delivery: each person gets only their own ticket; failed sends are retried, never duplicated. */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import QRCode from 'qrcode';
import { clearRecordedJobs, getRecordedJobs } from '../../jobs/queue.js';
import { formatLagosShort } from '../../lib/dates.js';
import {
  ConsoleMessagingProvider,
  setMessagingProvider,
  type MessagingProvider,
  type OutboundMessage,
} from '../../lib/messaging.js';
import { prisma } from '../../lib/prisma.js';
import { isValidTicketViewKey, signTicketToken } from '../../lib/ticket-token.js';
import { buyTickets, createFakePaystack, type FakePaystack } from '../../test/fake-paystack.js';
import { createChristmasParty } from '../../test/fixtures.js';
import { makeApp, type TestApp } from '../../test/helpers.js';
import { deliverTickets } from './tickets.delivery.js';

let app: TestApp;
let paystack: FakePaystack;
let sent: OutboundMessage[];
let failFor: string | null;

beforeEach(() => {
  app = makeApp();
  paystack = createFakePaystack();
  paystack.install();
  sent = [];
  failFor = null;
  const capture: MessagingProvider = {
    name: 'capture',
    send: (message) => {
      if (failFor && message.to === failFor) return Promise.reject(new Error('WhatsApp is down'));
      sent.push(message);
      return Promise.resolve({ providerMessageId: `m-${sent.length}` });
    },
  };
  setMessagingProvider(capture);
});

afterEach(() => {
  paystack.uninstall();
  setMessagingProvider(new ConsoleMessagingProvider());
});

describe('deliverTickets', () => {
  it('sends each holder only their own ticket (WhatsApp template + email with the QR)', async () => {
    const party = await createChristmasParty();
    const order = await buyTickets(app, {
      eventSlug: party.event.slug,
      tierId: party.tiers.girls.id,
      quantity: 2,
      guests: [{ name: 'Bisi Ade', phone: '0803 000 0001' }],
    });
    await deliverTickets({ orderId: order.id, reason: 'purchase' });

    const whatsapp = sent.filter((m) => m.channel === 'WHATSAPP');
    expect(whatsapp.map((m) => m.to).sort()).toEqual(['+2348030000001', '+2348031234567']);
    for (const message of whatsapp) {
      const ticket = order.tickets.find((t) => t.holderPhone === message.to)!;
      const link = new URL(message.template!.params[3]!);
      expect(link.pathname).toBe(`/t/${ticket.id}`);
      expect(isValidTicketViewKey(ticket, link.searchParams.get('k')!)).toBe(true);
      expect(message.template!.headerImageUrl).toContain(`/api/v1/tickets/${ticket.id}/qr.png?k=`);
      expect(message.text).toContain("Don't share the QR");
      // The other person's ticket is never in this message.
      const other = order.tickets.find((t) => t.id !== ticket.id)!;
      expect(JSON.stringify(message)).not.toContain(other.id);
    }

    const email = sent.filter((m) => m.channel === 'EMAIL');
    expect(email).toHaveLength(1); // only the buyer gave an email
    expect(email[0]!.to).toBe('ada@example.com');
    expect(email[0]!.attachments![0]!.contentType).toBe('image/png');
    expect(await prisma.messageLog.count()).toBe(3);
    const logs = await prisma.messageLog.findMany();
    expect(JSON.stringify(logs)).not.toMatch(/2348031234567|ada@example\.com/);
  });

  it('retries only the tickets that failed, with a delay', async () => {
    const party = await createChristmasParty();
    const order = await buyTickets(app, {
      eventSlug: party.event.slug,
      tierId: party.tiers.girls.id,
      quantity: 2,
      guests: [{ name: 'Bisi Ade', phone: '0803 000 0001' }],
    });
    failFor = '+2348030000001';
    await deliverTickets({ orderId: order.id, reason: 'purchase' });
    const retry = getRecordedJobs('deliver-tickets').at(-1)!;
    const guestTicket = order.tickets.find((t) => t.holderPhone === '+2348030000001')!;
    expect(retry.data).toMatchObject({ ticketIds: [guestTicket.id], attempt: 2 });
    expect(retry.options?.delayMs).toBe(60_000);

    // Third failure: give up (the host can resend from the admin).
    clearRecordedJobs();
    await deliverTickets({ orderId: order.id, ticketIds: [guestTicket.id], reason: 'purchase', attempt: 3 });
    expect(getRecordedJobs('deliver-tickets')).toHaveLength(0);
  });

  it('never sends a void or refunded ticket', async () => {
    const party = await createChristmasParty();
    const order = await buyTickets(app, { eventSlug: party.event.slug, tierId: party.tiers.girls.id });
    await prisma.ticket.updateMany({ where: { orderId: order.id }, data: { status: 'VOID' } });
    await deliverTickets({ orderId: order.id, reason: 'resend' });
    expect(sent).toHaveLength(0);
  });

  it('the QR in the email encodes the signed ticket token (nothing else)', async () => {
    const party = await createChristmasParty();
    const order = await buyTickets(app, { eventSlug: party.event.slug, tierId: party.tiers.girls.id });
    await deliverTickets({ orderId: order.id, reason: 'purchase' });
    const png = sent.find((m) => m.channel === 'EMAIL')!.attachments![0]!.content;
    expect(png.subarray(1, 4).toString()).toBe('PNG');
    // QR rendering is deterministic: the same token gives byte-identical PNGs.
    const expected = await QRCode.toBuffer(signTicketToken(order.tickets[0]!), {
      type: 'png',
      margin: 2,
      width: 600,
    });
    expect(png.equals(expected)).toBe(true);
  });
});

describe('formatLagosShort', () => {
  it('shows Lagos time for the January party', () => {
    expect(formatLagosShort(new Date('2027-01-19T20:00:00Z'))).toBe('Tue 19 Jan, 9:00 pm');
  });
});
