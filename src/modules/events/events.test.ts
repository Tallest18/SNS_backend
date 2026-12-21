/**
 * Admin event management: RBAC, mass-assignment protection, status rules, the sales kill switch
 * (Section 3A.5) and flyer upload checks (Section 3A.4). Every change must be audit-logged.
 */
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Role } from '../../config/roles.js';
import { getRecordedJobs } from '../../jobs/queue.js';
import { setCloudinaryFetch } from '../../lib/cloudinary.js';
import { prisma } from '../../lib/prisma.js';
import {
  createChristmasParty,
  createEvent,
  createPaidOrder,
  createSeries,
  createVenue,
  daysFromNow,
} from '../../test/fixtures.js';
import { bearer, createStaffUser, makeApp, signIn, type TestApp, type TestUser } from '../../test/helpers.js';

let app: TestApp;
let admin: TestUser;
let token: string;

beforeEach(async () => {
  app = makeApp();
  admin = await createStaffUser({ role: 'ADMIN', totp: true });
  token = (await signIn(app, admin)).accessToken;
});

afterEach(() => {
  setCloudinaryFetch((input, init) => fetch(input, init));
});

const api = {
  get: (path: string, t = token) =>
    request(app)
      .get(`/api/v1/admin/events${path}`)
      .set(...bearer(t)),
  post: (path: string, body: object, t = token) =>
    request(app)
      .post(`/api/v1/admin/events${path}`)
      .set(...bearer(t))
      .send(body),
  patch: (path: string, body: object, t = token) =>
    request(app)
      .patch(`/api/v1/admin/events${path}`)
      .set(...bearer(t))
      .send(body),
  delete: (path: string, t = token) =>
    request(app)
      .delete(`/api/v1/admin/events${path}`)
      .set(...bearer(t)),
};

async function christmasInput() {
  const series = await createSeries();
  const venue = await createVenue();
  return {
    seriesId: series.id,
    venueId: venue.id,
    title: 'SNS Mainland Christmas House Party',
    editionLabel: '3.0',
    editionSort: 3,
    tagline: 'Come hungry. Come thirsty. Come ready to vibe.',
    startsAt: '2026-12-19T21:00:00+01:00',
    endsAt: '2026-12-20T04:00:00+01:00',
    venueRevealMode: 'AFTER_PURCHASE',
    minAge: 18,
  };
}

const auditCount = (action: string, entityId?: string) =>
  prisma.auditLog.count({ where: { action, ...(entityId ? { entityId } : {}) } });

describe('who can manage events', () => {
  it('refuses anonymous callers (401)', async () => {
    expect((await request(app).get('/api/v1/admin/events')).status).toBe(401);
    expect((await request(app).post('/api/v1/admin/events').send({})).status).toBe(401);
  });

  it.each<Role>(['DOOR_STAFF', 'PROMOTER'])('refuses %s (403) and records the attempt', async (role) => {
    const staff = await createStaffUser({ role });
    const staffToken = (await signIn(app, staff)).accessToken;
    const { event } = await createChristmasParty();
    expect((await api.get('', staffToken)).status).toBe(403);
    expect((await api.post('', await christmasInput(), staffToken)).status).toBe(403);
    expect((await api.post(`/${event.id}/pause-sales`, { reason: 'testing' }, staffToken)).status).toBe(403);
    expect((await api.patch(`/${event.id}`, { title: 'Hacked' }, staffToken)).status).toBe(403);
    expect((await prisma.event.findUniqueOrThrow({ where: { id: event.id } })).title).not.toBe('Hacked');
    expect(
      await prisma.securityEvent.count({ where: { type: 'ACCESS_DENIED', userId: staff.user.id } }),
    ).toBe(4);
  });

  it('lets the Owner manage events too', async () => {
    const owner = await createStaffUser({ role: 'OWNER', totp: true });
    const ownerToken = (await signIn(app, owner)).accessToken;
    expect((await api.post('', await christmasInput(), ownerToken)).status).toBe(201);
  });
});

describe('creating events', () => {
  it('creates a draft with a slug from the title, and audits it', async () => {
    const res = await api.post('', await christmasInput());
    expect(res.status).toBe(201);
    expect(res.body.event).toMatchObject({
      slug: 'sns-mainland-christmas-house-party',
      status: 'DRAFT',
      startsAt: '2026-12-19T20:00:00.000Z', // 9 PM Lagos (UTC+1)
      salesPaused: false,
      publishedAt: null,
      stats: { ticketsSold: 0, ticketCapacity: 0, paidOrders: 0, grossKobo: 0, compTickets: 0, checkedIn: 0 },
    });
    expect(await auditCount('event.create', res.body.event.id)).toBe(1);

    // Same title again → a unique slug
    const again = await api.post('', await christmasInput());
    expect(again.body.event.slug).toBe('sns-mainland-christmas-house-party-2');
  });

  it('ignores server-owned fields sent by the client (mass assignment)', async () => {
    const res = await api.post('', {
      ...(await christmasInput()),
      status: 'PUBLISHED',
      publishedAt: '2026-01-01T00:00:00Z',
      salesPaused: true,
      id: '00000000-0000-4000-8000-000000000000',
    });
    expect(res.status).toBe(201);
    expect(res.body.event).toMatchObject({ status: 'DRAFT', publishedAt: null, salesPaused: false });
    expect(res.body.event.id).not.toBe('00000000-0000-4000-8000-000000000000');
  });

  it.each([
    ['an end before the start', { endsAt: '2026-12-19T20:00:00+01:00' }],
    ['doors opening after the start', { doorsOpenAt: '2026-12-19T22:00:00+01:00' }],
    ['a date without a timezone', { startsAt: '2026-12-19 21:00' }],
    ['"hours before" reveal without hours', { venueRevealMode: 'HOURS_BEFORE' }],
    ['an unknown series', { seriesId: '00000000-0000-4000-8000-000000000000' }],
    ['a bad slug', { slug: '../admin' }],
    ['a title that is not text', { title: 12345 }],
  ])('rejects %s (400)', async (_label, patch) => {
    const res = await api.post('', { ...(await christmasInput()), ...patch });
    expect(res.status).toBe(400);
    expect(await prisma.event.count()).toBe(0);
  });

  it('refuses a slug that is already taken (409)', async () => {
    const input = await christmasInput();
    await api.post('', { ...input, slug: 'christmas' });
    expect((await api.post('', { ...input, slug: 'christmas' })).status).toBe(409);
  });

  it('stores text as text (no HTML is interpreted by the API)', async () => {
    const res = await api.post('', { ...(await christmasInput()), title: '<img src=x onerror=alert(1)>' });
    expect(res.status).toBe(201);
    expect(res.body.event.title).toBe('<img src=x onerror=alert(1)>');
    expect(res.body.event.slug).toBe('img-src-x-onerror-alert-1');
  });
});

describe('flyers', () => {
  const publicId = 'sns/flyers/AbCdEfGh12345678';

  it('accepts a flyer shipped with the site under /brand/', async () => {
    const res = await api.post('', {
      ...(await christmasInput()),
      flyer: {
        url: '/brand/sns-mainland-christmas-house-party-flyer.jpg',
        alt: 'SNS Mainland Christmas House Party flyer',
        width: 904,
        height: 1080,
      },
    });
    expect(res.status).toBe(201);
    expect(res.body.event.flyer).toMatchObject({
      url: '/brand/sns-mainland-christmas-house-party-flyer.jpg',
      width: 904,
    });
  });

  it.each([
    'https://evil.example/flyer.jpg',
    'javascript:alert(1)',
    'data:image/svg+xml;base64,PHN2Zz4=',
    '/brand/../../etc/passwd',
    'https://res.cloudinary.com/sns-test/image/upload/anything.jpg', // must go through publicId + verification
  ])('rejects flyer URL %s', async (url) => {
    const res = await api.post('', { ...(await christmasInput()), flyer: { url, alt: 'A party flyer' } });
    expect(res.status).toBe(400);
  });

  it('re-checks an uploaded flyer with Cloudinary and stores its real size', async () => {
    setCloudinaryFetch(() =>
      Promise.resolve(
        Response.json({ public_id: publicId, format: 'jpg', bytes: 300_000, width: 904, height: 1080 }),
      ),
    );
    const res = await api.post('', {
      ...(await christmasInput()),
      // Client-supplied dimensions are ignored for uploads: Cloudinary's answer wins.
      flyer: { publicId, alt: 'Christmas party flyer', width: 1, height: 1 },
    });
    expect(res.status).toBe(201);
    expect(res.body.event.flyer).toEqual({
      url: `https://res.cloudinary.com/sns-test/image/upload/f_auto,q_auto/${publicId}`,
      alt: 'Christmas party flyer',
      width: 904,
      height: 1080,
      publicId,
    });
  });

  it('refuses an upload Cloudinary does not have', async () => {
    setCloudinaryFetch(() => Promise.resolve(new Response('{}', { status: 404 })));
    const res = await api.post('', { ...(await christmasInput()), flyer: { publicId, alt: 'Party flyer' } });
    expect(res.status).toBe(400);
    expect(await prisma.event.count()).toBe(0);
  });

  it('hands out upload signatures only to admins', async () => {
    const res = await request(app)
      .post('/api/v1/admin/media/flyer-signature')
      .set(...bearer(token));
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.publicId).toMatch(/^sns\/flyers\//);
    expect(JSON.stringify(res.body)).not.toContain('test-only-cloudinary-secret');

    const door = await createStaffUser({ role: 'DOOR_STAFF' });
    const doorToken = (await signIn(app, door)).accessToken;
    expect(
      (
        await request(app)
          .post('/api/v1/admin/media/flyer-signature')
          .set(...bearer(doorToken))
      ).status,
    ).toBe(403);
    expect((await request(app).post('/api/v1/admin/media/flyer-signature')).status).toBe(401);
  });
});

describe('editing events', () => {
  it('updates fields and audits before/after', async () => {
    const created = (await api.post('', await christmasInput())).body.event;
    const res = await api.patch(`/${created.id}`, { theme: 'Christmas', minAge: 21, status: 'PUBLISHED' });
    expect(res.status).toBe(200);
    expect(res.body.event).toMatchObject({ theme: 'Christmas', minAge: 21, status: 'DRAFT' });
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'event.update', entityId: created.id },
    });
    expect(audit.before).toMatchObject({ minAge: 18 });
    expect(audit.after).toMatchObject({ minAge: 21 });
  });

  it('only lets the web address change while the event is a draft', async () => {
    const created = (await api.post('', await christmasInput())).body.event;
    expect((await api.patch(`/${created.id}`, { slug: 'xmas-party' })).body.event.slug).toBe('xmas-party');
    await api.post(`/${created.id}/status`, { status: 'PUBLISHED' });
    expect((await api.patch(`/${created.id}`, { slug: 'new-link' })).status).toBe(409);
  });

  it('rejects an empty update and unknown ids', async () => {
    const created = (await api.post('', await christmasInput())).body.event;
    expect((await api.patch(`/${created.id}`, {})).status).toBe(400);
    expect((await api.patch('/00000000-0000-4000-8000-000000000000', { title: 'Nope' })).status).toBe(404);
    expect((await api.get('/not-a-uuid')).status).toBe(400);
  });
});

describe('publishing and status', () => {
  it('publishes a draft, stamps publishedAt and makes it public', async () => {
    const created = (await api.post('', await christmasInput())).body.event;
    expect((await request(app).get(`/api/v1/public/events/${created.slug}`)).status).toBe(404);
    const res = await api.post(`/${created.id}/status`, { status: 'PUBLISHED' });
    expect(res.status).toBe(200);
    expect(res.body.event.publishedAt).not.toBeNull();
    expect((await request(app).get(`/api/v1/public/events/${created.slug}`)).status).toBe(200);
    expect(await auditCount('event.status', created.id)).toBe(1);
  });

  it('blocks impossible transitions (409)', async () => {
    const series = await createSeries();
    const cancelled = await createEvent({ seriesId: series.id, status: 'CANCELLED' });
    expect((await api.post(`/${cancelled.id}/status`, { status: 'PUBLISHED' })).status).toBe(409);
    const draft = await createEvent({ seriesId: series.id, status: 'DRAFT' });
    expect((await api.post(`/${draft.id}/status`, { status: 'PAST' })).status).toBe(409);
  });

  it('will not unpublish or cancel an event that has sold tickets', async () => {
    const { event } = await createChristmasParty();
    await createPaidOrder(event.id);
    expect((await api.post(`/${event.id}/status`, { status: 'DRAFT' })).status).toBe(409);
    expect((await api.post(`/${event.id}/status`, { status: 'CANCELLED' })).status).toBe(409);
    expect((await api.post(`/${event.id}/status`, { status: 'SOLD_OUT' })).status).toBe(200);
  });

  it('shows sales figures to admins, with free (comp) orders counted separately', async () => {
    const { event, tiers } = await createChristmasParty();
    await prisma.ticketTier.update({ where: { id: tiers.girls.id }, data: { quantitySold: 3 } });
    await createPaidOrder(event.id);
    const comp = await createPaidOrder(event.id, tiers.vip.id);
    await prisma.order.update({
      where: { id: comp.id },
      data: { isComp: true, subtotalKobo: 0, totalKobo: 0 },
    });
    const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId: comp.id } });
    await prisma.ticket.create({
      data: {
        code: 'COMPTEST01',
        orderId: comp.id,
        orderItemId: item.id,
        eventId: event.id,
        tierId: tiers.vip.id,
        holderName: 'DJ Spinz',
        isComp: true,
      },
    });
    const res = await api.get(`/${event.id}`);
    expect(res.body.event.stats).toEqual({
      ticketsSold: 3,
      ticketCapacity: 440,
      paidOrders: 1,
      grossKobo: 1_000_000,
      compTickets: 1,
      checkedIn: 0,
    });
    expect(JSON.stringify(res.body)).not.toContain('unlockCodeHash');
  });
});

describe('sales kill switch', () => {
  it('pauses sales instantly, audits the reason and alerts the host on WhatsApp', async () => {
    const { event } = await createChristmasParty();
    const res = await api.post(`/${event.id}/pause-sales`, { reason: 'Payment provider outage' });
    expect(res.status).toBe(200);
    expect(res.body.event).toMatchObject({ salesPaused: true, salesPausedReason: 'Payment provider outage' });

    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'event.sales_paused', entityId: event.id },
    });
    expect(audit).toMatchObject({ actorUserId: admin.user.id, reason: 'Payment provider outage' });
    const alerts = getRecordedJobs('host-alert');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.data).toMatchObject({ kind: 'SALES_PAUSED' });
    expect(alerts[0]!.data.message).toContain(event.title);

    const availability = await request(app).get(`/api/v1/public/events/${event.slug}/availability`);
    expect(availability.body.salesPaused).toBe(true);

    // Pausing again changes nothing and sends no second alert.
    await api.post(`/${event.id}/pause-sales`, { reason: 'Again' });
    expect(getRecordedJobs('host-alert')).toHaveLength(1);
    expect(await auditCount('event.sales_paused', event.id)).toBe(1);
  });

  it('needs a reason', async () => {
    const { event } = await createChristmasParty();
    expect((await api.post(`/${event.id}/pause-sales`, {})).status).toBe(400);
    expect((await api.post(`/${event.id}/pause-sales`, { reason: '' })).status).toBe(400);
  });

  it('resumes sales with an audit entry and an alert', async () => {
    const { event } = await createChristmasParty({ salesPaused: true, salesPausedReason: 'test' });
    const res = await api.post(`/${event.id}/resume-sales`, {});
    expect(res.status).toBe(200);
    expect(res.body.event).toMatchObject({ salesPaused: false, salesPausedReason: null });
    expect(await auditCount('event.sales_resumed', event.id)).toBe(1);
    expect(getRecordedJobs('host-alert')[0]!.data.kind).toBe('SALES_RESUMED');
  });
});

describe('deleting events', () => {
  it('deletes a draft without orders (with an audit entry)', async () => {
    const created = (await api.post('', await christmasInput())).body.event;
    expect((await api.delete(`/${created.id}`)).status).toBe(204);
    expect(await prisma.event.count()).toBe(0);
    expect(await auditCount('event.delete', created.id)).toBe(1);
  });

  it('keeps published events (409)', async () => {
    const { event } = await createChristmasParty({ startsAt: daysFromNow(3) });
    expect((await api.delete(`/${event.id}`)).status).toBe(409);
    expect(await prisma.event.count()).toBe(1);
  });
});
