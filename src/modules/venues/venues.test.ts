/** Venues and series (admin only). Map links must be https; addresses never reach public routes. */
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../lib/prisma.js';
import { bearer, createStaffUser, makeApp, signIn, type TestApp } from '../../test/helpers.js';

let app: TestApp;
let token: string;

beforeEach(async () => {
  app = makeApp();
  const admin = await createStaffUser({ role: 'ADMIN', totp: true });
  token = (await signIn(app, admin)).accessToken;
});

const post = (path: string, body: object, t = token) =>
  request(app)
    .post(`/api/v1/admin${path}`)
    .set(...bearer(t))
    .send(body);

describe('venues', () => {
  it('creates, lists and updates a venue with audit entries', async () => {
    const created = await post('/venues', {
      name: 'Secret Garden',
      address: '12 Hidden Close, GRA, Ikeja',
      area: 'Ikeja',
      mapUrl: 'https://maps.google.com/?q=Ikeja',
    });
    expect(created.status).toBe(201);
    expect(created.body.venue).toMatchObject({ city: 'Lagos', area: 'Ikeja' });

    const list = await request(app)
      .get('/api/v1/admin/venues')
      .set(...bearer(token));
    expect(list.body.data).toHaveLength(1);

    const updated = await request(app)
      .patch(`/api/v1/admin/venues/${created.body.venue.id}`)
      .set(...bearer(token))
      .send({ area: 'GRA Ikeja' });
    expect(updated.body.venue.area).toBe('GRA Ikeja');
    expect(await prisma.auditLog.count({ where: { entityType: 'Venue' } })).toBe(2);
  });

  it.each(['http://maps.example.com/x', 'javascript:alert(1)', 'not a url'])(
    'rejects map link %s',
    async (mapUrl) => {
      const res = await post('/venues', { name: 'Secret Garden', address: '12 Hidden Close, Ikeja', mapUrl });
      expect(res.status).toBe(400);
    },
  );

  it('is refused for promoters', async () => {
    const promoter = await createStaffUser({ role: 'PROMOTER' });
    const promoterToken = (await signIn(app, promoter)).accessToken;
    expect(
      (
        await request(app)
          .get('/api/v1/admin/venues')
          .set(...bearer(promoterToken))
      ).status,
    ).toBe(403);
  });
});

describe('series', () => {
  it('creates a series and refuses a duplicate web address', async () => {
    const res = await post('/series', { slug: 'sns', name: 'Sugar & Secrets' });
    expect(res.status).toBe(201);
    expect(res.body.series).toMatchObject({ slug: 'sns', editions: 0 });
    expect((await post('/series', { slug: 'sns', name: 'Copy' })).status).toBe(409);
    expect((await post('/series', { slug: 'Not Valid!', name: 'Bad' })).status).toBe(400);
  });
});
