/**
 * The public (no login) event API must never leak drafts, hidden tiers, the exact venue before its
 * reveal time, or internal fields (Section 3A: data minimisation, fake-link protection).
 */
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import {
  createChristmasParty,
  createEvent,
  createSeries,
  createTier,
  createVenue,
  daysFromNow,
  hoursFromNow,
} from '../../test/fixtures.js';
import { makeApp, type TestApp } from '../../test/helpers.js';

let app: TestApp;
beforeEach(() => {
  app = makeApp();
});

const getEvent = (slug: string) => request(app).get(`/api/v1/public/events/${slug}`);

describe('listing events', () => {
  it('lists published upcoming events and hides drafts and cancelled events', async () => {
    const series = await createSeries();
    const live = await createEvent({ seriesId: series.id, slug: 'live-party' });
    await createTier({ eventId: live.id });
    await createEvent({ seriesId: series.id, slug: 'secret-draft', status: 'DRAFT', publishedAt: null });
    await createEvent({ seriesId: series.id, slug: 'called-off', status: 'CANCELLED' });

    const res = await request(app).get('/api/v1/public/events');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toMatch(/^public, max-age=30/);
    expect(res.body.data.map((e: { slug: string }) => e.slug)).toEqual(['live-party']);
    expect(res.body.data[0]).toMatchObject({ status: 'ON_SALE', priceFromKobo: 1_000_000 });
  });

  it('splits upcoming and past (newest past first)', async () => {
    const series = await createSeries();
    await createEvent({ seriesId: series.id, slug: 'sns-one', startsAt: daysFromNow(-200), status: 'PAST' });
    await createEvent({ seriesId: series.id, slug: 'sns-two', startsAt: daysFromNow(-30) }); // ended, not yet marked
    await createEvent({ seriesId: series.id, slug: 'sns-three', startsAt: daysFromNow(11) });

    const slugs = async (scope: string) =>
      (await request(app).get(`/api/v1/public/events?scope=${scope}`)).body.data.map(
        (e: { slug: string }) => e.slug,
      );
    expect(await slugs('upcoming')).toEqual(['sns-three']);
    expect(await slugs('past')).toEqual(['sns-two', 'sns-one']);
    expect(await slugs('all')).toEqual(['sns-three', 'sns-two', 'sns-one']);
    expect((await request(app).get('/api/v1/public/events?scope=drafts')).status).toBe(400);
  });

  it('ignores hidden, code-unlock and inactive tiers for the "from" price', async () => {
    const { event } = await createChristmasParty();
    await createTier({ eventId: event.id, name: 'Staff', priceKobo: 0, visibility: 'HIDDEN' });
    await createTier({ eventId: event.id, name: 'Friends', priceKobo: 100_000, visibility: 'CODE_UNLOCK' });
    await createTier({ eventId: event.id, name: 'Old', priceKobo: 200_000, isActive: false });
    const res = await request(app).get('/api/v1/public/events');
    expect(res.body.data[0].priceFromKobo).toBe(500_000);
  });
});

describe('event page', () => {
  it('returns 404 for drafts and unknown events, 400 for malformed slugs', async () => {
    const series = await createSeries();
    await createEvent({ seriesId: series.id, slug: 'secret-draft', status: 'DRAFT', publishedAt: null });
    expect((await getEvent('secret-draft')).status).toBe(404);
    expect((await request(app).get('/api/v1/public/events/secret-draft/availability')).status).toBe(404);
    expect((await getEvent('no-such-party')).status).toBe(404);
    expect((await getEvent('..%2F..%2Fadmin')).status).toBe(400);
    expect((await getEvent('Bad%20Slug')).status).toBe(400);
  });

  it('shows only public, active tiers with the flyer perks and prices', async () => {
    const { event } = await createChristmasParty();
    await createTier({ eventId: event.id, name: 'Staff comp', visibility: 'HIDDEN' });
    await createTier({
      eventId: event.id,
      name: 'Secret table',
      visibility: 'CODE_UNLOCK',
      unlockCodeHash: 'x'.repeat(64),
    });
    await createTier({ eventId: event.id, name: 'Retired', isActive: false });

    const res = await getEvent(event.slug);
    expect(res.status).toBe(200);
    expect(
      res.body.event.tiers.map((t: { name: string; priceKobo: number }) => [t.name, t.priceKobo]),
    ).toEqual([
      ['Girls', 500_000],
      ['Regular', 1_000_000],
      ['VIP', 5_000_000],
    ]);
    expect(res.body.event.tiers.every((t: { state: string }) => t.state === 'ON_SALE')).toBe(true);
  });

  it('never exposes internal fields', async () => {
    const { event } = await createChristmasParty({
      salesPaused: true,
      salesPausedReason: 'Payment provider outage',
      compTicketLimit: 25,
    });
    await prisma.ticketTier.updateMany({
      where: { eventId: event.id },
      data: { quantitySold: 3, quantityHeld: 2 },
    });
    const body = JSON.stringify((await getEvent(event.slug)).body);
    for (const leak of [
      'unlockCodeHash',
      'quantitySold',
      'quantityHeld',
      'capacity',
      'compTicketLimit',
      'salesPausedReason',
      'Payment provider outage',
      'flyerPublicId',
      'publishedAt',
      'seriesId',
      'venueId',
      'Gate code', // venue notes are staff-only
      event.id,
    ]) {
      expect(body, `public event JSON leaks ${leak}`).not.toContain(leak);
    }
  });

  it('keeps the exact venue secret when it is only for ticket holders', async () => {
    const { event } = await createChristmasParty({ venueRevealMode: 'AFTER_PURCHASE' });
    const res = await getEvent(event.slug);
    expect(res.body.event.venue).toEqual({
      area: 'Ikeja',
      city: 'Lagos',
      revealed: false,
      name: null,
      address: null,
      mapUrl: null,
      revealNote: 'The exact address is sent to ticket holders on WhatsApp.',
    });
    expect(JSON.stringify(res.body)).not.toContain('Hidden Close');
  });

  it('reveals the venue a set number of hours before the party', async () => {
    const venue = await createVenue();
    const series = await createSeries();
    const later = await createEvent({
      seriesId: series.id,
      venueId: venue.id,
      startsAt: hoursFromNow(30),
      venueRevealMode: 'HOURS_BEFORE',
      venueRevealHoursBefore: 24,
    });
    const soon = await createEvent({
      seriesId: series.id,
      venueId: venue.id,
      startsAt: hoursFromNow(20),
      venueRevealMode: 'HOURS_BEFORE',
      venueRevealHoursBefore: 24,
    });
    const hidden = (await getEvent(later.slug)).body.event.venue;
    expect(hidden).toMatchObject({ revealed: false, address: null });
    expect(hidden.revealNote).toBe('The exact address is revealed 24 hours before the party.');
    expect((await getEvent(soon.slug)).body.event.venue).toMatchObject({
      revealed: true,
      name: 'The Secret Garden',
      address: '12 Hidden Close, GRA, Ikeja',
    });
  });

  it('shows the venue straight away when the host chose "public"', async () => {
    const { event } = await createChristmasParty({ venueRevealMode: 'PUBLIC' });
    const venue = (await getEvent(event.slug)).body.event.venue;
    expect(venue).toMatchObject({ revealed: true, mapUrl: 'https://maps.example.com/secret-garden' });
    expect(venue).not.toHaveProperty('notes');
  });

  it('only serves flyers from SNS-controlled locations', async () => {
    const { event } = await createChristmasParty({
      flyerUrl: '/brand/sns-mainland-christmas-house-party-flyer.jpg',
      flyerAlt: 'Christmas house party flyer',
      flyerWidth: 904,
      flyerHeight: 1080,
    });
    expect((await getEvent(event.slug)).body.event.flyer).toEqual({
      url: '/brand/sns-mainland-christmas-house-party-flyer.jpg',
      alt: 'Christmas house party flyer',
      width: 904,
      height: 1080,
    });
    // e.g. a value written straight into the database by a compromised tool
    await prisma.event.update({
      where: { id: event.id },
      data: { flyerUrl: 'https://evil.example/pixel.gif' },
    });
    expect((await getEvent(event.slug)).body.event.flyer).toBeNull();
  });
});

describe('ticket availability', () => {
  it('shows exact stock only when it is low', async () => {
    const { event, tiers } = await createChristmasParty();
    await prisma.ticketTier.update({
      where: { id: tiers.girls.id },
      data: { quantitySold: 185, quantityHeld: 5 },
    });
    await prisma.ticketTier.update({ where: { id: tiers.regular.id }, data: { quantitySold: 20 } });

    const res = await request(app).get(`/api/v1/public/events/${event.slug}/availability`);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toMatch(/^public, max-age=10/);
    const byId = new Map(res.body.tiers.map((t: { id: string }) => [t.id, t]));
    expect(byId.get(tiers.girls.id)).toEqual({
      id: tiers.girls.id,
      state: 'ON_SALE',
      lowStock: true,
      remaining: 10,
    });
    expect(byId.get(tiers.regular.id)).toEqual({ id: tiers.regular.id, state: 'ON_SALE', lowStock: false });
  });

  it('marks sold-out tiers, and the event once every tier is gone', async () => {
    const { event, tiers } = await createChristmasParty();
    await prisma.ticketTier.update({ where: { id: tiers.vip.id }, data: { quantitySold: 40 } });
    let res = await getEvent(event.slug);
    expect(res.body.event.status).toBe('ON_SALE');
    expect(res.body.event.tiers.find((t: { name: string }) => t.name === 'VIP').state).toBe('SOLD_OUT');

    await prisma.ticketTier.updateMany({
      where: { eventId: event.id },
      data: { quantitySold: 40, capacity: 40 },
    });
    res = await getEvent(event.slug);
    expect(res.body.event.status).toBe('SOLD_OUT');
  });

  it('shows paused sales (kill switch) without the private reason', async () => {
    const { event } = await createChristmasParty({
      salesPaused: true,
      salesPausedReason: 'Suspicious orders',
    });
    const res = await request(app).get(`/api/v1/public/events/${event.slug}/availability`);
    expect(res.body.salesPaused).toBe(true);
    expect(res.body.tiers.every((t: { state: string }) => t.state === 'PAUSED')).toBe(true);
    expect(JSON.stringify(res.body)).not.toContain('Suspicious');
  });

  it('respects tier sales windows', async () => {
    const series = await createSeries();
    const event = await createEvent({ seriesId: series.id });
    await createTier({ eventId: event.id, name: 'Late', salesStartAt: daysFromNow(2) });
    await createTier({
      eventId: event.id,
      name: 'Early Bird',
      type: 'EARLY_BIRD',
      salesEndAt: daysFromNow(-1),
    });
    const res = await getEvent(event.slug);
    expect(res.body.event.tiers.map((t: { state: string }) => t.state)).toEqual(['NOT_STARTED', 'ENDED']);
    expect(res.body.event.status).toBe('COMING_SOON');
  });

  it('treats a published event whose night has passed as past, with sales ended', async () => {
    const series = await createSeries();
    const event = await createEvent({ seriesId: series.id, startsAt: hoursFromNow(-10) });
    await createTier({ eventId: event.id });
    const res = await getEvent(event.slug);
    expect(res.body.event.status).toBe('PAST');
    expect(res.body.event.tiers[0].state).toBe('ENDED');
  });
});
