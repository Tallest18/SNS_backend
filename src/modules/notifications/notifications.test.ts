/**
 * Automated messages: reminders with the address and the person's own ticket link, the thank-you the
 * day after, and sales alerts to the host. Each person gets each message once, whatever restarts.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { AUTOMATIONS } from '../../config/constants.js';
import { getRecordedJobs } from '../../jobs/queue.js';
import { runJob } from '../../jobs/handlers.js';
import { prisma } from '../../lib/prisma.js';
import {
  createChristmasParty,
  createContact,
  daysFromNow,
  giveTicket,
  hoursFromNow,
} from '../../test/fixtures.js';
import { recordMessages } from '../../test/helpers.js';
import {
  checkSalesMilestones,
  sweepEarlyAccess,
  sweepPhotoNotices,
  sweepReminders,
  sweepThankYous,
} from './notifications.service.js';

const HOUR = 3_600_000;
let messages: ReturnType<typeof recordMessages>;
beforeEach(() => {
  messages = recordMessages();
});

const boughtDaysAgo = { createdAt: daysFromNow(-5) };

describe('reminders', () => {
  it('24h and 3h before: one per person, with the address, what to bring and their ticket link', async () => {
    const party = await createChristmasParty({
      startsAt: hoursFromNow(23),
      whatToBring: ['Swimwear', 'Water gun'],
      dressCode: 'All white',
    });
    const ada = await createContact({ phone: '+2348031110001', firstName: 'Ada' });
    const bisi = await createContact({ phone: '+2348031110002', firstName: 'Bisi', no: ['WHATSAPP'] });
    const ticket = await giveTicket(ada, party.event, party.tiers.girls, boughtDaysAgo);
    await giveTicket(bisi, party.event, party.tiers.girls, boughtDaysAgo);
    await giveTicket(bisi, party.event, party.tiers.girls, boughtDaysAgo);
    const refunded = await createContact({ phone: '+2348031110003' });
    await giveTicket(refunded, party.event, party.tiers.girls, { ...boughtDaysAgo, status: 'REFUNDED' });

    expect(await sweepReminders()).toBe(2);
    expect(await sweepReminders()).toBe(0); // the next minute, or another worker
    expect(messages.sent.map((m) => m.to).sort()).toEqual(['+2348031110001', '+2348031110002']);
    const toAda = messages.sent.find((m) => m.to === '+2348031110001')!;
    expect(toAda.purpose).toBe('REMINDER');
    expect(toAda.text).toContain('The Secret Garden, 12 Hidden Close, GRA, Ikeja');
    expect(toAda.text).toContain('Swimwear · Water gun · Wear: All white');
    expect(toAda.text).toContain(`http://localhost:3000/t/${ticket.id}?k=`);
    expect(toAda.text).not.toContain('Gate code'); // internal venue notes stay internal
    expect(toAda.template!.params).toHaveLength(5);
    // Two tickets: one message, to the page that shows both.
    expect(messages.sent.find((m) => m.to === '+2348031110002')!.text).toContain('/my-tickets');

    expect(await sweepReminders(new Date(party.event.startsAt.getTime() - 2 * HOUR))).toBe(2);
    expect(messages.sent.at(-1)!.text).toMatch(/party time/);
  });

  it('keeps a "reveal 5 hours before" address secret at 24h and gives it at 3h', async () => {
    const party = await createChristmasParty({
      startsAt: hoursFromNow(23),
      venueRevealMode: 'HOURS_BEFORE',
      venueRevealHoursBefore: 5,
    });
    await giveTicket(await createContact(), party.event, party.tiers.girls, boughtDaysAgo);
    await sweepReminders();
    expect(JSON.stringify(messages.sent[0])).not.toContain('Hidden Close');
    expect(messages.sent[0]!.text).toContain('shared 5 hours before');
    await sweepReminders(new Date(party.event.startsAt.getTime() - 2 * HOUR));
    expect(messages.sent[1]!.text).toContain('12 Hidden Close');
  });

  it('not for cancelled parties, other days, or someone who bought a moment ago', async () => {
    const cancelled = await createChristmasParty({ startsAt: hoursFromNow(23), status: 'CANCELLED' });
    const nextWeek = await createChristmasParty({ startsAt: daysFromNow(7) });
    const tomorrow = await createChristmasParty({ startsAt: hoursFromNow(23) });
    const ada = await createContact();
    await giveTicket(ada, cancelled.event, cancelled.tiers.girls, boughtDaysAgo);
    await giveTicket(ada, nextWeek.event, nextWeek.tiers.girls, boughtDaysAgo);
    await giveTicket(ada, tomorrow.event, tomorrow.tiers.girls);
    expect(await sweepReminders()).toBe(0);
  });

  it('tries a failing number a few times, then gives up', async () => {
    const party = await createChristmasParty({ startsAt: hoursFromNow(23) });
    const ada = await createContact({ phone: '+2348031110001' });
    await giveTicket(ada, party.event, party.tiers.girls, boughtDaysAgo);
    messages.failFor.add('+2348031110001');
    for (let i = 0; i < 6; i++) await sweepReminders();
    expect(await prisma.messageLog.count({ where: { status: 'FAILED' } })).toBe(AUTOMATIONS.maxTries);
  });

  it('sends in small steps, so a big party is spread out', async () => {
    const party = await createChristmasParty({ startsAt: hoursFromNow(23) });
    for (let i = 0; i < 5; i++) {
      await giveTicket(await createContact(), party.event, party.tiers.girls, boughtDaysAgo);
    }
    expect(await sweepReminders(new Date(), 2)).toBe(2);
    expect(await sweepReminders(new Date(), 2)).toBe(2);
    expect(await sweepReminders(new Date(), 2)).toBe(1);
  });
});

describe('the thank-you', () => {
  it('goes to people who came, the day after, unless they told us to stop', async () => {
    const startsAt = hoursFromNow(-30);
    const party = await createChristmasParty({ startsAt, endsAt: new Date(startsAt.getTime() + 6 * HOUR) });
    const came = { status: 'CHECKED_IN' as const, checkedInAt: startsAt };
    const ada = await createContact({ phone: '+2348031110001', firstName: 'Ada' });
    const stopped = await createContact({ phone: '+2348031110002', no: ['WHATSAPP'] });
    const noShow = await createContact({ phone: '+2348031110003' });
    await giveTicket(ada, party.event, party.tiers.girls, came);
    await giveTicket(stopped, party.event, party.tiers.girls, came);
    await giveTicket(noShow, party.event, party.tiers.girls);

    expect(await sweepThankYous(new Date(startsAt.getTime() + 8 * HOUR))).toBe(0); // too soon
    expect(await sweepThankYous()).toBe(1);
    expect(await sweepThankYous()).toBe(0);
    expect(messages.sent.map((m) => m.to)).toEqual(['+2348031110001']);
    expect(messages.sent[0]!.text).toMatch(/Ada, thank you for coming/);
    // Their own feedback link, also in the WhatsApp template.
    expect(messages.sent[0]!.text).toMatch(/\/feedback\/[A-Za-z0-9_-]{46}/);
    expect(messages.sent[0]!.template!.params).toHaveLength(4);
    expect(await sweepThankYous(daysFromNow(10))).toBe(0);
  });
});

describe('early access for loyalty members', () => {
  it('is announced once, to members who may buy early AND said yes to WhatsApp marketing', async () => {
    const party = await createChristmasParty();
    const [sugar, keeper, inner] = await Promise.all(
      [0, 500, 1500].map((minPoints) =>
        prisma.loyaltyTier.create({ data: { name: `T${minPoints}`, slug: `t${minPoints}`, minPoints } }),
      ),
    );
    const setTier = (hours: number) =>
      prisma.ticketTier.update({
        where: { id: party.tiers.girls.id },
        data: { salesStartAt: hoursFromNow(hours), earlyAccessTierId: keeper!.id, earlyAccessHours: 24 },
      });
    const join = async (tierId: string, data: Parameters<typeof createContact>[0]) => {
      const contact = await createContact(data);
      await prisma.loyaltyAccount.create({ data: { contactId: contact.id, tierId } });
      return contact;
    };
    const yes = { yes: ['WHATSAPP' as const] };
    const ada = await join(keeper!.id, yes);
    const bisi = await join(inner!.id, yes);
    await join(inner!.id, {}); // never said yes
    await join(inner!.id, { ...yes, flaggedAt: new Date() });
    await join(sugar!.id, yes); // not high enough

    await setTier(30);
    expect(await sweepEarlyAccess()).toBe(0); // opens in 6 hours
    await setTier(20);
    expect(await sweepEarlyAccess(new Date(), 1)).toBe(1); // small steps
    expect(await sweepEarlyAccess()).toBe(1);
    expect(await sweepEarlyAccess()).toBe(0);
    expect(messages.sent.map((m) => m.to).sort()).toEqual([ada.phone, bisi.phone].sort());
    expect(messages.sent[0]!.text).toContain(`/e/${party.event.slug}`);
    expect(messages.sent[0]!.text).toContain('Reply STOP');
    await setTier(-1);
    expect(await sweepEarlyAccess()).toBe(0); // open for everyone now
  });
});

describe('"your photos are up"', () => {
  it('one message per person per album, a little after the last tag, only once published', async () => {
    const party = await createChristmasParty({ startsAt: hoursFromNow(-30), status: 'PAST' });
    const album = await prisma.galleryAlbum.create({
      data: {
        eventId: party.event.id,
        title: 'The night',
        photos: { create: [1, 2, 3].map((n) => ({ publicId: `p${n}`, url: `/brand/p${n}.jpg` })) },
      },
      include: { photos: true },
    });
    const ada = await createContact({ firstName: 'Ada' });
    const self = await createContact();
    const stopped = await createContact({ no: ['WHATSAPP'] });
    const tag = (contactId: string, i: number, source: 'ADMIN' | 'SELF' = 'ADMIN') =>
      prisma.photoTag.create({ data: { contactId, photoId: album.photos[i]!.id, source } });
    await tag(ada.id, 0);
    await tag(ada.id, 1);
    await tag(self.id, 0, 'SELF');
    await tag(stopped.id, 0);
    const later = hoursFromNow(1);
    expect(await sweepPhotoNotices(later)).toBe(0); // not published
    await prisma.galleryAlbum.update({ where: { id: album.id }, data: { isPublished: true } });
    expect(await sweepPhotoNotices()).toBe(0); // the host may still be tagging
    expect(await sweepPhotoNotices(later)).toBe(1);
    expect(messages.sent.map((m) => m.to)).toEqual([ada.phone]);
    expect(messages.sent[0]!.text).toContain('You are in 2 of them');
    expect(messages.sent[0]!.text).toContain(`/gallery/${party.event.slug}?mine=1`);
    await tag(ada.id, 2);
    expect(await sweepPhotoNotices(later)).toBe(0); // already told about this album
  });
});

describe('alerts and attendance', () => {
  it('tells the host once at 50% and 90%, and when a ticket type sells out', async () => {
    const party = await createChristmasParty();
    const { girls, regular, vip } = party.tiers; // 200 + 200 + 40 tickets
    const sell = async (id: string, quantitySold: number) => {
      await prisma.ticketTier.update({ where: { id }, data: { quantitySold } });
      await checkSalesMilestones(party.event.id);
    };
    const kinds = () => getRecordedJobs('host-alert').map((j) => j.data.kind);
    await sell(girls.id, 199);
    expect(kinds()).toEqual([]);
    await sell(girls.id, 200);
    expect(kinds()).toEqual(['TIER_SOLD_OUT']);
    await sell(regular.id, 30);
    await sell(regular.id, 31);
    expect(kinds()).toEqual(['TIER_SOLD_OUT', 'SALES_MILESTONE']);
    await sell(regular.id, 200);
    await sell(vip.id, 40);
    expect(kinds().filter((k) => k === 'SALES_MILESTONE')).toHaveLength(2);
    expect(kinds().filter((k) => k === 'TIER_SOLD_OUT')).toHaveLength(3);
  });

  it('remembers when someone last came', async () => {
    const party = await createChristmasParty({ startsAt: hoursFromNow(-2) });
    const ada = await createContact();
    const at = hoursFromNow(-1);
    const ticket = await giveTicket(ada, party.event, party.tiers.girls, {
      status: 'CHECKED_IN',
      checkedInAt: at,
    });
    await runJob('ticket-checked-in', { ticketId: ticket.id });
    expect((await prisma.contact.findUniqueOrThrow({ where: { id: ada.id } })).lastAttendedAt).toEqual(at);
  });
});
