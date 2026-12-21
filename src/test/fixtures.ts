/** Database fixtures for event/tier tests (written straight to the DB, bypassing the API). */
import { randomInt, randomUUID } from 'node:crypto';
import type {
  Contact,
  Event,
  EventSeries,
  Prisma,
  Ticket,
  TicketTier,
  Venue,
} from '../generated/prisma/client.js';
import { prisma } from '../lib/prisma.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export function hoursFromNow(hours: number): Date {
  return new Date(Date.now() + hours * HOUR);
}

export function daysFromNow(days: number): Date {
  return new Date(Date.now() + days * DAY);
}

export async function createSeries(data: Partial<Prisma.EventSeriesCreateInput> = {}): Promise<EventSeries> {
  return prisma.eventSeries.create({
    data: { slug: `sns-${randomUUID().slice(0, 8)}`, name: 'Sugar & Secrets', ...data },
  });
}

export async function createVenue(data: Partial<Prisma.VenueCreateInput> = {}): Promise<Venue> {
  return prisma.venue.create({
    data: {
      name: 'The Secret Garden',
      address: '12 Hidden Close, GRA, Ikeja',
      area: 'Ikeja',
      city: 'Lagos',
      mapUrl: 'https://maps.example.com/secret-garden',
      notes: 'Gate code 4321 (internal)',
      ...data,
    },
  });
}

export async function createEvent(
  data: Partial<Prisma.EventUncheckedCreateInput> & { seriesId: string },
): Promise<Event> {
  return prisma.event.create({
    data: {
      slug: `party-${randomUUID().slice(0, 8)}`,
      title: 'SNS Mainland Christmas House Party',
      editionLabel: '3.0',
      editionSort: 3,
      startsAt: daysFromNow(11),
      status: 'PUBLISHED',
      publishedAt: new Date(),
      ...data,
    },
  });
}

export async function createTier(
  data: Partial<Prisma.TicketTierUncheckedCreateInput> & { eventId: string },
): Promise<TicketTier> {
  return prisma.ticketTier.create({
    data: { name: 'Regular', type: 'REGULAR', priceKobo: 1_000_000, capacity: 200, ...data },
  });
}

/** A paid order (and its buyer) for `eventId`: enough for "tickets were sold" checks. */
export async function createPaidOrder(eventId: string, tierId?: string) {
  const suffix = String(Math.floor(Math.random() * 100_000)).padStart(5, '0');
  const contact = await prisma.contact.create({ data: { phone: `+23480312${suffix}`, firstName: 'Ada' } });
  return prisma.order.create({
    data: {
      reference: `SNS-${randomUUID().slice(0, 12)}`,
      eventId,
      contactId: contact.id,
      buyerName: 'Ada Guest',
      buyerPhone: contact.phone!,
      status: 'PAID',
      subtotalKobo: 1_000_000,
      totalKobo: 1_000_000,
      feeBearer: 'BUYER',
      paidAt: new Date(),
      ...(tierId
        ? {
            items: {
              create: {
                tierId,
                quantity: 1,
                unitPriceKobo: 1_000_000,
                subtotalKobo: 1_000_000,
                totalKobo: 1_000_000,
              },
            },
          }
        : {}),
    },
  });
}

/** A published party in 11 days with the Christmas flyer's three tiers. */
export async function createChristmasParty(overrides: Partial<Prisma.EventUncheckedCreateInput> = {}) {
  const series = await createSeries();
  const venue = await createVenue();
  const event = await createEvent({ seriesId: series.id, venueId: venue.id, ...overrides });
  const girls = await createTier({ eventId: event.id, name: 'Girls', priceKobo: 500_000, sortOrder: 1 });
  const regular = await createTier({
    eventId: event.id,
    name: 'Regular',
    priceKobo: 1_000_000,
    sortOrder: 2,
  });
  const vip = await createTier({
    eventId: event.id,
    name: 'VIP',
    type: 'VIP',
    priceKobo: 5_000_000,
    capacity: 40,
    sortOrder: 3,
  });
  return { series, venue, event, tiers: { girls, regular, vip } };
}

/** Someone in the audience, with the marketing channels they said yes (or no) to. */
export async function createContact(
  data: Partial<Prisma.ContactUncheckedCreateInput> & {
    yes?: ('WHATSAPP' | 'EMAIL' | 'SMS')[];
    no?: ('WHATSAPP' | 'EMAIL' | 'SMS')[];
  } = {},
): Promise<Contact> {
  const { yes = [], no = [], ...fields } = data;
  const contact = await prisma.contact.create({
    data: { phone: `+234803${String(randomInt(10_000_000)).padStart(7, '0')}`, firstName: 'Ada', ...fields },
  });
  for (const [channels, granted] of [
    [yes, true],
    [no, false],
  ] as const) {
    for (const channel of channels) {
      await prisma.consentRecord.create({
        data: { contactId: contact.id, channel, granted, source: 'checkout' },
      });
    }
  }
  return prisma.contact.findUniqueOrThrow({ where: { id: contact.id } });
}

/** A ticket `contact` holds for a party, from a paid order of their own. */
export async function giveTicket(
  contact: Contact,
  event: Event,
  tier: TicketTier,
  data: Partial<Prisma.TicketUncheckedCreateInput> = {},
): Promise<Ticket> {
  const order = await prisma.order.create({
    data: {
      reference: `SNS-${randomUUID().slice(0, 12)}`,
      eventId: event.id,
      contactId: contact.id,
      buyerName: contact.firstName ?? 'Guest',
      buyerPhone: contact.phone ?? '',
      status: 'PAID',
      subtotalKobo: tier.priceKobo,
      totalKobo: tier.priceKobo,
      feeBearer: 'BUYER',
      paidAt: new Date(),
      items: {
        create: {
          tierId: tier.id,
          quantity: 1,
          unitPriceKobo: tier.priceKobo,
          subtotalKobo: tier.priceKobo,
          totalKobo: tier.priceKobo,
        },
      },
    },
    include: { items: true },
  });
  return prisma.ticket.create({
    data: {
      code: randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase(),
      orderId: order.id,
      orderItemId: order.items[0]!.id,
      eventId: event.id,
      tierId: tier.id,
      holderContactId: contact.id,
      holderName: contact.firstName ?? 'Guest',
      holderPhone: contact.phone,
      holderEmail: contact.email,
      ...data,
    },
  });
}
