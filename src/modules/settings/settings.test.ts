/** Brand settings: public read (no placeholders), Owner/Admin edit with validation and audit. */
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { contrast } from '../../lib/colour.js';
import { prisma } from '../../lib/prisma.js';
import { createFakeCloudinary } from '../../test/fake-cloudinary.js';
import { feeRuleFor } from '../checkout/checkout.service.js';
import { bearer, createStaffUser, makeApp, signIn, type TestApp } from '../../test/helpers.js';

let app: TestApp;
beforeEach(() => {
  app = makeApp();
});

async function adminToken() {
  const admin = await createStaffUser({ role: 'ADMIN', totp: true });
  return (await signIn(app, admin)).accessToken;
}

const patchBrand = (token: string, body: object) =>
  request(app)
    .patch('/api/v1/admin/settings/brand')
    .set(...bearer(token))
    .send(body);

describe('GET /api/v1/public/site', () => {
  it('shows the host WhatsApp number and hides unconfirmed placeholders', async () => {
    const res = await request(app).get('/api/v1/public/site');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toMatch(/^public/);
    expect(res.body.site).toMatchObject({
      name: 'Sugar & Secrets',
      shortName: 'SNS',
      whatsappNumber: '+2349030669440',
      whatsappLink: 'https://wa.me/2349030669440',
      tagline: null,
      instagramHandle: null,
      instagramUrl: null,
      domain: null,
    });
    // No unconfirmed placeholder like "[confirm with host]" reaches the site.
    expect(JSON.stringify(res.body)).not.toMatch(/"\[/);
  });
});

describe('PATCH /api/v1/admin/settings/brand', () => {
  it('normalises the WhatsApp number and Instagram handle, then audits', async () => {
    const token = await adminToken();
    const res = await patchBrand(token, {
      whatsappNumber: '0903 066 9440',
      instagramHandle: '@sugarandsecrets.ng',
      tagline: 'Come hungry. Come thirsty. Come ready to vibe.',
      domain: 'SNS.ng',
    });
    expect(res.status).toBe(200);
    expect(res.body.brand).toMatchObject({
      whatsappNumber: '+2349030669440',
      instagramHandle: 'sugarandsecrets.ng',
      domain: 'sns.ng',
    });
    const site = (await request(app).get('/api/v1/public/site')).body.site;
    expect(site.instagramUrl).toBe('https://instagram.com/sugarandsecrets.ng');
    expect(await prisma.auditLog.count({ where: { action: 'settings.brand' } })).toBe(1);
  });

  it('lets the admin clear a value', async () => {
    const token = await adminToken();
    await patchBrand(token, { whatsappNumber: null });
    expect((await request(app).get('/api/v1/public/site')).body.site.whatsappLink).toBeNull();
  });

  it.each([
    ['a landline-length number', { whatsappNumber: '0123' }],
    ['a domain with https://', { domain: 'https://sns.ng' }],
    ['a handle with a link', { instagramHandle: 'instagram.com/evil?x=<script>' }],
    ['nothing at all', {}],
  ])('rejects %s', async (_label, body) => {
    expect((await patchBrand(await adminToken(), body)).status).toBe(400);
  });

  it('is refused for door staff and anonymous callers', async () => {
    const door = await createStaffUser({ role: 'DOOR_STAFF' });
    const doorToken = (await signIn(app, door)).accessToken;
    expect((await patchBrand(doorToken, { tagline: 'Hacked' })).status).toBe(403);
    expect((await request(app).patch('/api/v1/admin/settings/brand').send({ tagline: 'x' })).status).toBe(
      401,
    );
    expect(await prisma.setting.count()).toBe(0);
  });
});

describe('Look: colours, headline font and logo (Phase 8)', () => {
  let cloudinary: ReturnType<typeof createFakeCloudinary>;
  beforeEach(() => {
    cloudinary = createFakeCloudinary();
    cloudinary.install();
  });
  afterEach(() => cloudinary.uninstall());

  it('keeps picked colours readable, shows them on the public site and audits the change', async () => {
    const token = await adminToken();
    const res = await request(app)
      .put('/api/v1/admin/settings/look')
      .set(...bearer(token))
      .send({ mainColour: '#ffd400', secondColour: '#00C2A8', headlineFont: 'bangers' });
    expect(res.status).toBe(200);
    expect(res.body.look).toMatchObject({ mainColour: '#FFD400', headlineFont: 'bangers', logo: null });
    expect(contrast('#FFFFFF', res.body.palette.pinkDeep)).toBeGreaterThanOrEqual(4.5);

    const site = (await request(app).get('/api/v1/public/site')).body.site;
    expect(site.theme).toMatchObject({ pink: '#FFD400', headlineFont: 'bangers', isDefault: false });
    expect(await prisma.auditLog.count({ where: { action: 'settings.look' } })).toBe(1);

    const dark = await request(app)
      .put('/api/v1/admin/settings/look')
      .set(...bearer(token))
      .send({ mainColour: '#1A1A2E' });
    expect(dark.status).toBe(400);
    for (const bad of [{ mainColour: 'red' }, { headlineFont: 'comic-sans' }, { css: 'body{}' }]) {
      const refused = await request(app)
        .put('/api/v1/admin/settings/look')
        .set(...bearer(token))
        .send(bad);
      expect(refused.status, JSON.stringify(bad)).toBe(400);
    }
  });

  it('only accepts a logo that was uploaded to our folder and checked with Cloudinary', async () => {
    const token = await adminToken();
    const signature = await request(app)
      .post('/api/v1/admin/media/brand-signature')
      .set(...bearer(token));
    expect(signature.body.publicId).toMatch(/^sns\/brand\//);
    cloudinary.put(signature.body.publicId, { format: 'png', width: 600, height: 200, bytes: 40_000 });

    const saved = await request(app)
      .put('/api/v1/admin/settings/look')
      .set(...bearer(token))
      .send({ logoPublicId: signature.body.publicId });
    expect(saved.status).toBe(200);
    const site = (await request(app).get('/api/v1/public/site')).body.site;
    expect(site.theme.logo).toEqual({
      url: `https://res.cloudinary.com/sns-test/image/upload/f_auto,q_auto/${signature.body.publicId}`,
      width: 600,
      height: 200,
    });

    for (const logoPublicId of ['sns/flyers/abcdefghijkl', 'sns/brand/notuploaded1']) {
      const res = await request(app)
        .put('/api/v1/admin/settings/look')
        .set(...bearer(token))
        .send({ logoPublicId });
      expect(res.status, logoPublicId).toBe(400);
    }
  });

  it('lists sponsors on the public site, with https links only', async () => {
    const token = await adminToken();
    cloudinary.put('sns/brand/sponsorlogo01', { format: 'png', width: 400, height: 200 });
    const http = await request(app)
      .put('/api/v1/admin/settings/sponsors')
      .set(...bearer(token))
      .send({
        sponsors: [{ name: 'Fizzy', url: 'http://fizzy.ng', logoPublicId: 'sns/brand/sponsorlogo01' }],
      });
    expect(http.status).toBe(400);
    const res = await request(app)
      .put('/api/v1/admin/settings/sponsors')
      .set(...bearer(token))
      .send({
        sponsors: [{ name: 'Fizzy', url: 'https://fizzy.ng', logoPublicId: 'sns/brand/sponsorlogo01' }],
      });
    expect(res.status).toBe(200);
    const site = (await request(app).get('/api/v1/public/site')).body.site;
    expect(site.sponsors).toEqual([
      expect.objectContaining({ name: 'Fizzy', url: 'https://fizzy.ng', width: 400, height: 200 }),
    ]);
  });

  it('is refused for door staff', async () => {
    const door = await createStaffUser({ role: 'DOOR_STAFF' });
    const token = (await signIn(app, door)).accessToken;
    for (const [method, path] of [
      ['put', '/api/v1/admin/settings/look'],
      ['put', '/api/v1/admin/settings/sponsors'],
      ['post', '/api/v1/admin/media/brand-signature'],
    ] as const) {
      const res = await request(app)
        [method](path)
        .set(...bearer(token))
        .send({});
      expect(res.status, path).toBe(403);
    }
  });
});

describe('Fees and connected services (Phase 8)', () => {
  it('lets only the Owner change who pays the card fee, and new orders follow it', async () => {
    const admin = await adminToken();
    expect(
      (
        await request(app)
          .put('/api/v1/admin/settings/fees')
          .set(...bearer(admin))
          .send({ feeBearer: 'HOST' })
      ).status,
    ).toBe(403);
    const owner = (await signIn(app, await createStaffUser({ role: 'OWNER', totp: true }))).accessToken;
    const res = await request(app)
      .put('/api/v1/admin/settings/fees')
      .set(...bearer(owner))
      .send({ feeBearer: 'HOST' });
    expect(res.body.fees).toEqual({ feeBearer: 'HOST' });
    expect(await feeRuleFor({ feeBearer: null })).toMatchObject({ bearer: 'HOST' });
    expect(await prisma.auditLog.count({ where: { action: 'settings.fees' } })).toBe(1);
  });

  it('says what is connected without ever showing a key', async () => {
    const res = await request(app)
      .get('/api/v1/admin/settings/integrations')
      .set(...bearer(await adminToken()));
    expect(res.status).toBe(200);
    expect(res.body.integrations.payments).toEqual({
      paystack: true,
      mode: 'test',
      webhookIpAllowlist: false,
    });
    expect(res.body.integrations.security.hostAlertsTo).toBe('+234 803 *** 0999');
    const text = JSON.stringify(res.body);
    for (const secret of [
      'sk_test_testonlysecretkey',
      'pk_test_testonlypublickey',
      'test-only-cloudinary-secret',
      'test-only-whatsapp-app-secret',
      'test-only-verify-token',
      'whsec_',
      '8030000999',
    ]) {
      expect(text).not.toContain(secret);
    }
  });
});
