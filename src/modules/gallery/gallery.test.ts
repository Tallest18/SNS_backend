/**
 * Party photos (Sections 3A.4 and 4.7): signed admin-only uploads with the watermark baked in and no
 * metadata, who may see and tag what, and photo privacy ("please take this down").
 */
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getRecordedJobs } from '../../jobs/queue.js';
import { runJob } from '../../jobs/handlers.js';
import { signCloudinaryParams } from '../../lib/cloudinary.js';
import { prisma } from '../../lib/prisma.js';
import { createFakeCloudinary } from '../../test/fake-cloudinary.js';
import { createChristmasParty, createContact, giveTicket, hoursFromNow } from '../../test/fixtures.js';
import { bearer, contactToken, createStaffUser, makeApp, signIn, type TestApp } from '../../test/helpers.js';
import { albumFolder, resetWatermark } from './gallery-images.js';

let app: TestApp;
let cloudinary: ReturnType<typeof createFakeCloudinary>;
let party: Awaited<ReturnType<typeof createChristmasParty>>;

beforeEach(async () => {
  app = makeApp();
  resetWatermark();
  cloudinary = createFakeCloudinary();
  cloudinary.install();
  party = await createChristmasParty({ startsAt: hoursFromNow(-30), status: 'PAST' });
});
afterEach(() => cloudinary.uninstall());

const adminToken = async () =>
  (await signIn(app, await createStaffUser({ role: 'ADMIN', totp: true }))).accessToken;
const albumUrl = () => `/api/v1/admin/gallery/${party.event.id}`;

/** An album with `count` photos, straight in the database. */
async function album(count: number, isPublished = true) {
  return prisma.galleryAlbum.create({
    data: {
      eventId: party.event.id,
      title: 'The night',
      isPublished,
      photos: {
        create: Array.from({ length: count }, (_, i) => ({
          publicId: `sns/gallery/AAAAAAAAAAAAAAAAAAAAAA/photo-00000000${String(i).padStart(2, '0')}`,
          url: 'https://res.cloudinary.com/sns-test/image/upload/f_auto,q_auto/x',
          width: 1600,
          height: 1067,
          sortOrder: i,
        })),
      },
    },
    include: { photos: { orderBy: { sortOrder: 'asc' } } },
  });
}

describe('uploading', () => {
  it('signs each file for this album only, with the watermark and a fresh JPG forced', async () => {
    const token = await adminToken();
    const res = await request(app)
      .post(`${albumUrl()}/signatures`)
      .set(...bearer(token))
      .send({ count: 2 });
    expect(res.status).toBe(200);
    const { params, uploads } = res.body;
    expect(params.format).toBe('jpg');
    expect(params.allowed_formats).toBe('jpg,png,webp');
    // Resized, then the SNS logo: Cloudinary stores the result, so no EXIF or GPS is ever kept.
    expect(params.transformation).toMatch(/^c_limit,h_2400,w_2400\/l_sns:brand:watermark\//);
    const { id } = await prisma.galleryAlbum.findFirstOrThrow();
    expect(uploads).toHaveLength(2);
    expect(new Set(uploads.map((u: { publicId: string }) => u.publicId)).size).toBe(2);
    for (const upload of uploads) {
      expect(upload.publicId.startsWith(`${albumFolder(id)}/`)).toBe(true);
      expect(upload.signature).toBe(
        signCloudinaryParams({ ...params, public_id: upload.publicId }, 'test-only-cloudinary-secret'),
      );
    }
    expect(JSON.stringify(res.body)).not.toContain('test-only-cloudinary-secret');
    // The logo was put in Cloudinary once, by the API itself.
    const uploaded = cloudinary.calls.filter((c) => c.path === 'image/upload');
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]!.params.public_id).toBe('sns/brand/watermark');
    expect(uploaded[0]!.params.file).toMatch(/^data:image\/png;base64,iVBOR/);
  });

  it('is for Owner and Admin only', async () => {
    const door = (await signIn(app, await createStaffUser({ role: 'DOOR_STAFF' }))).accessToken;
    const promoter = (await signIn(app, await createStaffUser({ role: 'PROMOTER' }))).accessToken;
    const guest = await contactToken((await createContact()).id);
    for (const token of [door, promoter, guest]) {
      const res = await request(app)
        .post(`${albumUrl()}/signatures`)
        .set(...bearer(token))
        .send({ count: 1 });
      expect(res.status).toBe(403);
    }
    expect((await request(app).post(`${albumUrl()}/signatures`).send({ count: 1 })).status).toBe(401);
    expect((await request(app).get('/api/v1/admin/gallery')).status).toBe(401);
    expect(cloudinary.calls).toHaveLength(0);
  });

  it('saves photos only after asking Cloudinary what was really uploaded', async () => {
    const token = await adminToken();
    const signed = await request(app)
      .post(`${albumUrl()}/signatures`)
      .set(...bearer(token))
      .send({ count: 3 });
    const save = (publicIds: string[]) =>
      request(app)
        .post(`${albumUrl()}/photos`)
        .set(...bearer(token))
        .send({ photos: publicIds.map((publicId) => ({ publicId })) });
    const [good, missing, odd] = (signed.body.uploads as { publicId: string }[]).map((u) => u.publicId) as [
      string,
      string,
      string,
    ];
    cloudinary.put(good);
    cloudinary.put(odd, { format: 'gif' });

    expect((await save([missing])).status).toBe(400);
    expect((await save([odd])).status).toBe(400);
    // A flyer, or a photo from another album's folder.
    cloudinary.put('sns/flyers/AbCdEfGh12345678');
    cloudinary.put('sns/gallery/BBBBBBBBBBBBBBBBBBBBBB/abcdefgh12345678');
    expect((await save(['sns/flyers/AbCdEfGh12345678'])).status).toBe(400);
    expect((await save(['sns/gallery/BBBBBBBBBBBBBBBBBBBBBB/abcdefgh12345678'])).status).toBe(400);
    expect(await prisma.photo.count()).toBe(0);

    const saved = await save([good]);
    expect(saved.status).toBe(201);
    expect(saved.body.photos).toHaveLength(1);
    expect((await save([good])).status).toBe(201); // a double tap
    expect(await prisma.photo.count()).toBe(1);
  });

  it('refuses a URL or anything else it did not ask for', async () => {
    const token = await adminToken();
    const res = await request(app)
      .post(`${albumUrl()}/photos`)
      .set(...bearer(token))
      .send({ photos: [{ publicId: 'x', url: 'https://evil.example/track.gif' }] });
    expect(res.status).toBe(400);
  });
});

describe('the public gallery', () => {
  it('shows published albums without hidden photos, and never says who is in a photo', async () => {
    const { photos } = await album(3);
    const ada = await createContact({ firstName: 'Adaeze' });
    await prisma.photoTag.create({ data: { photoId: photos[0]!.id, contactId: ada.id, source: 'ADMIN' } });
    await prisma.photo.update({ where: { id: photos[1]!.id }, data: { isHidden: true } });

    const list = await request(app).get('/api/v1/public/gallery');
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({ slug: party.event.slug, photoCount: 2 });
    const res = await request(app).get(`/api/v1/public/gallery/${party.event.slug}`);
    expect(res.status).toBe(200);
    expect(res.body.album.photos.map((p: { id: string }) => p.id)).toEqual([photos[0]!.id, photos[2]!.id]);
    expect(res.body.album.photos[0].downloadUrl).toContain(`/fl_attachment:${party.event.slug}-1/`);
    const everything = JSON.stringify([list.body, res.body]);
    expect(everything).not.toContain('Adaeze');
    expect(everything).not.toContain(ada.id);
    expect(everything).not.toContain(photos[1]!.id);
  });

  it('pages through a big album', async () => {
    await album(5);
    const url = `/api/v1/public/gallery/${party.event.slug}?limit=3`;
    const first = await request(app).get(url);
    const second = await request(app).get(`${url}&cursor=${first.body.album.nextCursor}`);
    expect(first.body.album.photos).toHaveLength(3);
    expect(second.body.album.photos).toHaveLength(2);
    expect(second.body.album.nextCursor).toBeNull();
  });

  it('an unpublished album, or one for a cancelled party, does not exist', async () => {
    const { id, photos } = await album(1, false);
    expect((await request(app).get('/api/v1/public/gallery')).body.data).toEqual([]);
    expect((await request(app).get(`/api/v1/public/gallery/${party.event.slug}`)).status).toBe(404);
    const ask = await request(app).post(`/api/v1/public/gallery/photos/${photos[0]!.id}/removal`).send({});
    expect(ask.status).toBe(404);
    await prisma.galleryAlbum.update({ where: { id }, data: { isPublished: true } });
    await prisma.event.update({ where: { id: party.event.id }, data: { status: 'CANCELLED' } });
    expect((await request(app).get(`/api/v1/public/gallery/${party.event.slug}`)).status).toBe(404);
  });

  it('an empty album cannot be published', async () => {
    const token = await adminToken();
    const publish = () =>
      request(app)
        .patch(albumUrl())
        .set(...bearer(token))
        .send({ isPublished: true });
    expect((await publish()).status).toBe(409);
    await prisma.galleryAlbum.deleteMany();
    await album(1, false);
    expect((await publish()).body.album).toMatchObject({ isPublished: true });
  });
});

describe('hiding and deleting', () => {
  it('one tap hides a photo on the site, then locks the file so copied links stop working', async () => {
    const token = await adminToken();
    const { photos } = await album(1);
    const photo = photos[0]!;
    cloudinary.put(photo.publicId);
    const setHidden = (isHidden: boolean) =>
      request(app)
        .patch(`/api/v1/admin/gallery/photos/${photo.id}`)
        .set(...bearer(token))
        .send({ isHidden });
    const typeOfFile = () => cloudinary.images.get(photo.publicId)!.type;

    const hidden = await setHidden(true);
    expect(hidden.status).toBe(200);
    // Staff still see it, through a signed link.
    expect(hidden.body.photo.thumbUrl).toMatch(/\/image\/authenticated\/s--[A-Za-z0-9_-]{8}--\//);
    const site = await request(app).get(`/api/v1/public/gallery/${party.event.slug}`);
    expect(site.body.album.photos).toEqual([]);
    expect(getRecordedJobs('photo-privacy')).toHaveLength(1);
    await runJob('photo-privacy', { photoId: photo.id });
    expect(typeOfFile()).toBe('authenticated');
    await runJob('photo-privacy', { photoId: photo.id }); // a retried job changes nothing
    expect(typeOfFile()).toBe('authenticated');

    await setHidden(false);
    await runJob('photo-privacy', { photoId: photo.id });
    expect(typeOfFile()).toBe('upload');
    expect(await prisma.auditLog.count({ where: { action: { startsWith: 'gallery.photo.' } } })).toBe(2);
  });

  it('deleting removes the file itself, and nothing is lost when Cloudinary is down', async () => {
    const token = await adminToken();
    const { photos } = await album(1);
    cloudinary.put(photos[0]!.publicId, { type: 'authenticated' });
    const remove = () =>
      request(app)
        .delete(`/api/v1/admin/gallery/photos/${photos[0]!.id}`)
        .set(...bearer(token));
    cloudinary.down = true;
    expect((await remove()).status).toBe(503);
    expect(await prisma.photo.count()).toBe(1);
    cloudinary.down = false;
    expect((await remove()).status).toBe(204);
    expect(cloudinary.images.size).toBe(0);
    expect(await prisma.photo.count()).toBe(0);
  });
});

describe('tagging', () => {
  it('guests tag themselves only in photos of a party they had a ticket for', async () => {
    const { photos } = await album(2);
    const guest = await createContact();
    const stranger = await createContact();
    await giveTicket(guest, party.event, party.tiers.girls);
    const tag = async (contactId: string, photoId: string) =>
      request(app)
        .put(`/api/v1/me/photos/${photoId}/tag`)
        .set(...bearer(await contactToken(contactId)));
    expect((await tag(stranger.id, photos[0]!.id)).status).toBe(403);
    expect((await tag(guest.id, photos[0]!.id)).status).toBe(204);
    expect((await tag(guest.id, photos[0]!.id)).status).toBe(204); // twice is fine
    await prisma.photo.update({ where: { id: photos[1]!.id }, data: { isHidden: true } });
    expect((await tag(guest.id, photos[1]!.id)).status).toBe(404);

    const mine = async (contactId: string) => {
      const token = await contactToken(contactId);
      return (
        await request(app)
          .get('/api/v1/me/photos')
          .set(...bearer(token))
      ).body;
    };
    expect((await mine(guest.id)).photos.map((p: { id: string }) => p.id)).toEqual([photos[0]!.id]);
    expect((await mine(guest.id)).parties).toEqual([{ slug: party.event.slug, title: party.event.title }]);
    expect(await mine(stranger.id)).toEqual({ photos: [], parties: [] });
    expect((await request(app).get('/api/v1/me/photos')).status).toBe(401);

    const res = await request(app)
      .delete(`/api/v1/me/photos/${photos[0]!.id}/tag`)
      .set(...bearer(await contactToken(guest.id)));
    expect(res.status).toBe(204);
    expect(await prisma.photoTag.count()).toBe(0);
  });

  it('the host can tag guests of that party, found by name, with numbers masked', async () => {
    const token = await adminToken();
    const { photos } = await album(1);
    const guest = await createContact({ firstName: 'Bisi', phone: '+2348039994521' });
    const outsider = await createContact({ firstName: 'Bisola' });
    await giveTicket(guest, party.event, party.tiers.vip);
    const found = await request(app)
      .get(`${albumUrl()}/guests?q=bis`)
      .set(...bearer(token));
    expect(found.body.data.map((g: { id: string }) => g.id)).toEqual([guest.id]);
    expect(JSON.stringify(found.body)).not.toContain('8039994521');

    const tag = (contactId: string) =>
      request(app)
        .post(`/api/v1/admin/gallery/photos/${photos[0]!.id}/tags`)
        .set(...bearer(token))
        .send({ contactId });
    expect((await tag(outsider.id)).status).toBe(400);
    expect((await tag(guest.id)).body.photo.tags).toMatchObject([{ name: 'Bisi', source: 'ADMIN' }]);
    const untag = await request(app)
      .delete(`/api/v1/admin/gallery/photos/${photos[0]!.id}/tags/${guest.id}`)
      .set(...bearer(token));
    expect(untag.body.photo.tags).toEqual([]);
  });
});

describe('"please take this photo down"', () => {
  const ask = (photoId: string, token?: string) => {
    const req = request(app).post(`/api/v1/public/gallery/photos/${photoId}/removal`);
    return (token ? req.set(...bearer(token)) : req).send({ reason: 'That is me' });
  };

  it('someone the host tagged: hidden at once', async () => {
    const { photos } = await album(1);
    const ada = await createContact();
    await prisma.photoTag.create({ data: { photoId: photos[0]!.id, contactId: ada.id, source: 'ADMIN' } });
    expect((await ask(photos[0]!.id, await contactToken(ada.id))).status).toBe(202);
    expect((await prisma.photo.findUniqueOrThrow({ where: { id: photos[0]!.id } })).isHidden).toBe(true);
    expect(getRecordedJobs('photo-privacy')).toHaveLength(1);
    expect(getRecordedJobs('host-alert')[0]!.data.kind).toBe('PHOTO_REMOVAL');
  });

  it('anyone else (a self-tag proves nothing): the host decides, and gets one alert each', async () => {
    const { photos } = await album(2);
    const guest = await createContact();
    await giveTicket(guest, party.event, party.tiers.girls);
    await prisma.photoTag.create({ data: { photoId: photos[0]!.id, contactId: guest.id, source: 'SELF' } });
    const asGuest = await ask(photos[0]!.id, await contactToken(guest.id));
    const anonymous = await ask(photos[1]!.id);
    expect(asGuest.body).toEqual(anonymous.body); // the answer gives nothing away
    expect((await ask(photos[1]!.id)).status).toBe(202); // asked twice: still one request
    expect(await prisma.photo.count({ where: { isHidden: true } })).toBe(0);
    expect(getRecordedJobs('host-alert')).toHaveLength(2);

    const token = await adminToken();
    const list = await request(app)
      .get('/api/v1/admin/gallery/removal-requests')
      .set(...bearer(token));
    expect(list.body.data).toHaveLength(2);
    const decide = (id: string, decision: string) =>
      request(app)
        .post(`/api/v1/admin/gallery/removal-requests/${id}`)
        .set(...bearer(token))
        .send({ decision });
    expect((await decide(list.body.data[0].id, 'HIDE')).status).toBe(204);
    expect((await decide(list.body.data[0].id, 'KEEP')).status).toBe(409);
    expect((await decide(list.body.data[1].id, 'KEEP')).status).toBe(204);
    const after = await prisma.photo.findMany({ orderBy: { sortOrder: 'asc' } });
    expect(after.map((p) => p.isHidden)).toEqual([true, false]);
  });

  it('needs a Turnstile check when that is switched on', async () => {
    const { photos } = await album(1);
    app = makeApp({ turnstile: { enabled: true, verify: (token) => Promise.resolve(token === 'human') } });
    expect((await ask(photos[0]!.id)).status).toBe(403);
    expect(await prisma.photoRemovalRequest.count()).toBe(0);
  });
});
