/**
 * Audience: masked numbers, audited reveals, exports behind a 2FA step-up, imports that can't invent
 * or revive consent, sign-up and unsubscribe links, and data deletion (NDPA 2023, Section 3A.4).
 */
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Role } from '../../config/roles.js';
import { getRecordedJobs } from '../../jobs/queue.js';
import { prisma } from '../../lib/prisma.js';
import type { TurnstileVerifier } from '../../middleware/turnstile.js';
import { createChristmasParty, createContact, daysFromNow, giveTicket } from '../../test/fixtures.js';
import {
  bearer,
  contactToken,
  createStaffUser,
  makeApp,
  recordMessages,
  signIn,
  tokenWithoutStepUp,
  type TestApp,
  type TestUser,
} from '../../test/helpers.js';
import { oneClickUnsubscribeUrl, unsubscribeToken } from './consent.service.js';

let app: TestApp;
let admin: TestUser;
let token: string;
let messages: ReturnType<typeof recordMessages>;

beforeEach(async () => {
  app = makeApp();
  messages = recordMessages();
  admin = await createStaffUser({ role: 'ADMIN', totp: true });
  token = (await signIn(app, admin)).accessToken;
});

const get = (path: string, auth = token) =>
  request(app)
    .get(`/api/v1/admin${path}`)
    .set(...bearer(auth));
const post = (path: string, body: object = {}, auth = token) =>
  request(app)
    .post(`/api/v1/admin${path}`)
    .set(...bearer(auth))
    .send(body);
const importCsv = (csv: string, query = '', auth = token) =>
  request(app)
    .post(`/api/v1/admin/contacts/import${query}`)
    .set(...bearer(auth))
    .set('Content-Type', 'text/csv')
    .send(csv);
const flags = async (phone: string) => {
  const c = await prisma.contact.findUniqueOrThrow({ where: { phone } });
  return { whatsapp: c.marketingWhatsapp, email: c.marketingEmail, sms: c.marketingSms };
};

describe('who can see the audience', () => {
  it('refuses anonymous callers, door staff and promoters on every audience route', async () => {
    const contact = await createContact();
    const routes = [
      () => request(app).get('/api/v1/admin/contacts'),
      () => request(app).get(`/api/v1/admin/contacts/${contact.id}`),
      () => request(app).post('/api/v1/admin/contacts/export').send({}),
      () => request(app).post(`/api/v1/admin/contacts/${contact.id}/reveal`),
      () => request(app).get('/api/v1/admin/segments'),
      () => request(app).get('/api/v1/admin/broadcasts'),
      () => request(app).get('/api/v1/admin/deletion-requests'),
    ];
    for (const route of routes) expect((await route()).status).toBe(401);
    for (const role of ['DOOR_STAFF', 'PROMOTER'] as Role[]) {
      const { accessToken } = await signIn(app, await createStaffUser({ role }));
      for (const route of routes) expect((await route().set(...bearer(accessToken))).status).toBe(403);
    }
  });

  it('masks numbers and emails in lists and profiles; a reveal is audited', async () => {
    const contact = await createContact({ phone: '+2348034524521', email: 'ada.obi@example.com' });
    const list = await get('/contacts');
    expect(list.body.contacts[0]).toMatchObject({ phone: '+234 803 *** 4521', email: 'ad***@example.com' });
    const profile = await get(`/contacts/${contact.id}`);
    for (const res of [list, profile]) {
      expect(JSON.stringify(res.body)).not.toMatch(/8034524521|ada\.obi/);
    }
    const reveal = await post(`/contacts/${contact.id}/reveal`);
    expect(reveal.body).toMatchObject({
      phone: '+2348034524521',
      whatsappLink: 'https://wa.me/2348034524521',
    });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'contact.reveal' } });
    expect(audit).toMatchObject({ entityId: contact.id, actorUserId: admin.user.id });
    expect(JSON.stringify(audit)).not.toMatch(/8034524521/);
  });

  it('finds people by name, exact number or exact email, and treats % and _ as plain characters', async () => {
    await createContact({ firstName: 'Tolu', lastName: 'Adeyemi', phone: '+2348031110001' });
    await createContact({ firstName: 'Zainab', email: 'zainab@example.com' });
    const names = async (q: string) =>
      (await get(`/contacts?q=${encodeURIComponent(q)}`)).body.contacts.map((c: { name: string }) => c.name);
    expect(await names('tolu ade')).toEqual(['Tolu Adeyemi']);
    expect(await names('0803 111 0001')).toEqual(['Tolu Adeyemi']);
    expect(await names('ZAINAB@example.com')).toEqual(['Zainab']);
    expect(await names('zainab@')).toEqual([]);
    expect(await names('%%')).toEqual([]);
    expect(await names('\'; DROP TABLE "Contact"; --')).toEqual([]);
    expect(await prisma.contact.count()).toBe(2);
  });
});

describe('editing a contact', () => {
  it('updates tags and notes; staff can switch marketing off but never on', async () => {
    const contact = await createContact({ yes: ['WHATSAPP'] });
    const patch = (body: object) =>
      request(app)
        .patch(`/api/v1/admin/contacts/${contact.id}`)
        .set(...bearer(token))
        .send(body);
    const ok = await patch({ tags: ['VIP', 'vip', 'Lekki crew'], notes: 'Loves the pool' });
    expect(ok.body.contact).toMatchObject({ tags: ['vip', 'lekki crew'], notes: 'Loves the pool' });
    for (const body of [{ marketingWhatsapp: true }, { phone: '08031234567' }, { tags: ['<script>'] }, {}]) {
      expect((await patch(body)).status).toBe(400);
    }
    const off = await post(`/contacts/${contact.id}/opt-out`, { channels: ['WHATSAPP'] });
    expect(off.body.contact.consent.whatsapp).toBe(false);
    expect(off.body.contact.consentHistory[0]).toMatchObject({ granted: false, source: 'staff' });
  });
});

describe('CSV import', () => {
  const csv = [
    'Name,WhatsApp number,Email,Consent,Tags,Shoe size',
    'Tolu Ade,0803 222 0001,tolu@example.com,yes,"vip, lekki",42',
    'Bisi Cole,08032220002,,no,,',
    'Chidi,not a number,,yes,,',
    'Tolu Again,+234 803 222 0001,,yes,,',
  ].join('\r\n');

  it('a dry run reports what would happen and changes nothing', async () => {
    const res = await importCsv(csv);
    expect(res.status).toBe(200);
    expect(res.body.result).toMatchObject({
      dryRun: true,
      rows: 4,
      added: 2,
      skipped: 2,
      consent: { whatsapp: 0 },
      consentNeedsConfirmation: true,
      ignoredColumns: ['Shoe size'],
    });
    expect(res.body.result.problems.map((p: { line: number }) => p.line)).toEqual([4, 5]);
    expect(await prisma.contact.count()).toBe(0);
  });

  it('only takes consent from a clear yes AND when the host confirms it', async () => {
    await importCsv(csv, '?dryRun=false');
    expect(await flags('+2348032220001')).toMatchObject({ whatsapp: false });

    const res = await importCsv(csv, '?dryRun=false&consentConfirmed=true&tag=whatsapp%20list');
    expect(res.body.result).toMatchObject({ added: 0, consent: { whatsapp: 1 } });
    expect(await flags('+2348032220001')).toEqual({ whatsapp: true, email: false, sms: false });
    expect(await flags('+2348032220002')).toMatchObject({ whatsapp: false });
    const record = await prisma.consentRecord.findFirstOrThrow();
    expect(record).toMatchObject({ source: 'csv-import', granted: true });
    expect(record.wording).toMatch(/confirmed that this person agreed/);
    const tolu = await prisma.contact.findUniqueOrThrow({ where: { phone: '+2348032220001' } });
    expect(tolu).toMatchObject({ firstName: 'Tolu', lastName: 'Ade', source: 'IMPORT' });
    expect(tolu.tags.sort()).toEqual(['lekki', 'vip', 'whatsapp list']);
  });

  it('never brings back someone who said STOP, and never overwrites what they told us', async () => {
    await createContact({
      phone: '+2348032220001',
      firstName: 'Tolulope',
      yes: ['WHATSAPP'],
      no: ['WHATSAPP'],
    });
    const res = await importCsv(csv, '?dryRun=false&consentConfirmed=true');
    expect(res.body.result).toMatchObject({ keptOptedOut: 1, consent: { whatsapp: 0 } });
    expect(await flags('+2348032220001')).toMatchObject({ whatsapp: false });
    const contact = await prisma.contact.findUniqueOrThrow({ where: { phone: '+2348032220001' } });
    expect(contact.firstName).toBe('Tolulope');
    expect(contact.email).toBe('tolu@example.com'); // a blank filled in
  });

  it('refuses files without a phone or email column, other content types and door staff', async () => {
    expect((await importCsv('Name\nAda')).status).toBe(400);
    expect((await importCsv('')).status).toBe(400);
    expect((await post('/contacts/import', { csv })).status).toBe(400);
    const door = (await signIn(app, await createStaffUser({ role: 'DOOR_STAFF' }))).accessToken;
    expect((await importCsv(csv, '?dryRun=false', door)).status).toBe(403);
    expect(await prisma.contact.count()).toBe(0);
  });
});

describe('CSV export', () => {
  it('needs a fresh 2FA check, is audited, alerts the host and is safe to open in Excel', async () => {
    await createContact({
      phone: '+2348034524521',
      firstName: '=HYPERLINK("http://evil.com")',
      yes: ['WHATSAPP'],
    });
    const stale = await tokenWithoutStepUp(app, admin);
    expect((await post('/contacts/export', {}, stale)).body.error.code).toBe('STEP_UP_REQUIRED');
    expect(await prisma.auditLog.count({ where: { action: 'audience.export' } })).toBe(0);

    token = (await signIn(app, admin)).accessToken;
    const res = await post('/contacts/export');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    expect(res.headers['content-disposition']).toMatch(/attachment; filename="sns-audience-/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).toContain('+234 803 452 4521');
    expect(res.text).toContain(`"'=HYPERLINK(""http://evil.com"")"`);
    expect(await prisma.auditLog.count({ where: { action: 'audience.export' } })).toBe(1);
    expect(getRecordedJobs('host-alert').map((j) => j.data.kind)).toContain('AUDIENCE_EXPORT');

    // What we export can be imported again without changing anyone.
    const again = await importCsv(res.text, '?dryRun=true&consentConfirmed=true');
    expect(again.body.result).toMatchObject({ added: 0, updated: 0, unchanged: 1, skipped: 0 });
  });
});

describe('"Get first access on WhatsApp" sign-up', () => {
  const subscribe = (body: object, target = app) =>
    request(target).post('/api/v1/public/subscribe').send(body);
  const person = { name: 'Tolu Ade', phone: '0803 222 0009', consent: true };

  it('needs the ticked box, stores the wording, and answers the same for new and known numbers', async () => {
    expect((await subscribe({ ...person, consent: false })).status).toBe(400);
    expect((await subscribe({ name: person.name, phone: person.phone })).status).toBe(400);
    expect(await prisma.contact.count()).toBe(0);

    const first = await subscribe(person);
    const again = await subscribe(person);
    expect([first.status, again.status]).toEqual([201, 201]);
    expect(again.body).toEqual(first.body);
    const record = await prisma.consentRecord.findFirstOrThrow();
    expect(record).toMatchObject({ channel: 'WHATSAPP', granted: true, source: 'home-page' });
    expect(record.wording).toMatch(/reply STOP/);
    expect(await prisma.consentRecord.count()).toBe(1);
  });

  it("can't re-subscribe someone who said STOP (anyone can type anyone's number)", async () => {
    await createContact({ phone: '+2348032220009', no: ['WHATSAPP'] });
    const res = await subscribe(person);
    expect(res.status).toBe(201);
    expect(await flags('+2348032220009')).toMatchObject({ whatsapp: false });
  });

  it('is protected by Turnstile and a per-IP limit', async () => {
    const human: TurnstileVerifier = { enabled: true, verify: (t) => Promise.resolve(t === 'human') };
    const guarded = makeApp({ turnstile: human });
    expect((await subscribe(person, guarded)).status).toBe(403);
    expect((await subscribe({ ...person, turnstileToken: 'human' }, guarded)).status).toBe(201);
    let last = 0;
    for (let i = 0; i < 11; i++) last = (await subscribe(person)).status;
    expect(last).toBe(429);
  });
});

describe('unsubscribe links', () => {
  it('stop one channel without a login, and only work for the person they were made for', async () => {
    const ada = await createContact({ email: 'ada@example.com', yes: ['EMAIL', 'WHATSAPP'] });
    const bisi = await createContact({ yes: ['EMAIL'] });
    const send = (body: object) => request(app).post('/api/v1/public/unsubscribe').send(body);
    const good = unsubscribeToken(ada.id);
    const forged = unsubscribeToken(bisi.id).slice(0, 22) + good.slice(22);
    expect((await send({ token: forged })).status).toBe(404);
    expect((await send({ token: 'x'.repeat(46) })).status).toBe(404);
    expect((await send({ token: 'nope' })).status).toBe(400);

    expect((await send({ token: good, channel: 'EMAIL' })).status).toBe(200);
    expect((await send({ token: good, channel: 'EMAIL' })).status).toBe(200);
    expect(await flags(ada.phone!)).toEqual({ whatsapp: true, email: false, sms: false });
    expect(await flags(bisi.phone!)).toMatchObject({ email: true });
    expect(await prisma.consentRecord.count({ where: { granted: false } })).toBe(1);
  });

  it('supports one-click unsubscribe from the mail app (RFC 8058)', async () => {
    const ada = await createContact({ yes: ['EMAIL'] });
    const url = new URL(oneClickUnsubscribeUrl(ada.id));
    const res = await request(app)
      .post(url.pathname + url.search)
      .type('form')
      .send('List-Unsubscribe=One-Click');
    expect(res.status).toBe(200);
    expect(await flags(ada.phone!)).toMatchObject({ email: false });
    // A link-scanner that only opens the URL must not unsubscribe anyone.
    expect((await request(app).get(url.pathname + url.search)).status).toBe(404);
  });
});

describe('my privacy', () => {
  it('lets a signed-in guest change their own choices and nobody else', async () => {
    const ada = await createContact({ yes: ['WHATSAPP'] });
    const auth = await contactToken(ada.id);
    const put = (body: object, bearerToken = auth) =>
      request(app)
        .put('/api/v1/me/privacy/consents')
        .set(...bearer(bearerToken))
        .send(body);
    expect((await put({ whatsapp: false })).body.privacy.consent.whatsapp).toBe(false);
    expect((await put({ whatsapp: true })).body.privacy.consent.whatsapp).toBe(true);
    expect((await put({ email: true })).status).toBe(400); // no email on file
    expect((await put({ contactId: 'someone-else', whatsapp: true })).status).toBe(400);
    expect((await put({ whatsapp: true }, token)).status).toBe(403); // staff token
    expect((await request(app).get('/api/v1/me/privacy')).status).toBe(401);
  });

  it('asking for deletion is recorded once and the host is told (without naming anyone)', async () => {
    const ada = await createContact({ phone: '+2348034524521' });
    const auth = await contactToken(ada.id);
    const ask = () =>
      request(app)
        .post('/api/v1/me/privacy/deletion-request')
        .set(...bearer(auth))
        .send({ reason: 'Moving abroad' });
    expect((await ask()).status).toBe(201);
    expect((await ask()).body.privacy.deletionRequest).toMatchObject({ status: 'PENDING' });
    expect(await prisma.dataDeletionRequest.count()).toBe(1);
    const alerts = getRecordedJobs('host-alert').filter((j) => j.data.kind === 'DATA_DELETION');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.data.message).not.toMatch(/4521|Ada/);
  });
});

describe('deleting a person’s data', () => {
  async function setup() {
    const party = await createChristmasParty({ startsAt: daysFromNow(-3) });
    const ada = await createContact({
      phone: '+2348034524521',
      email: 'ada.obi@example.com',
      firstName: 'Ada',
      lastName: 'Obi',
      notes: 'Allergic to nuts',
      yes: ['WHATSAPP', 'EMAIL'],
    });
    const ticket = await giveTicket(ada, party.event, party.tiers.girls, {
      status: 'CHECKED_IN',
      checkedInAt: daysFromNow(-3),
    });
    // A friend bought Ada a ticket too: her details sit in the friend's order.
    const bisi = await createContact({ firstName: 'Bisi' });
    const friendTicket = await giveTicket(bisi, party.event, party.tiers.girls);
    await prisma.order.update({
      where: { id: friendTicket.orderId },
      data: {
        guests: [
          { name: 'Ada Obi', phone: '+2348034524521' },
          { name: 'Chi', phone: '+2348030000001' },
        ],
      },
    });
    const auth = await contactToken(ada.id);
    await prisma.messageLog.create({
      data: {
        contactId: ada.id,
        channel: 'WHATSAPP',
        purpose: 'TICKET',
        toHash: 'h',
        toMasked: '+234 803 *** 4521',
        provider: 'test',
      },
    });
    // Phase 7: an enquiry she sent, a photo request, her feedback and her points.
    await prisma.partnerEnquiry.create({
      data: { kind: 'OTHER', name: 'Ada Obi', phone: '+2348034524521', message: 'Hello' },
    });
    const album = await prisma.galleryAlbum.create({
      data: {
        eventId: party.event.id,
        title: 'Photos',
        photos: { create: { publicId: 'p', url: '/brand/p.jpg' } },
      },
      include: { photos: true },
    });
    await prisma.photoRemovalRequest.create({
      data: { photoId: album.photos[0]!.id, contactId: ada.id, reason: 'Ada Obi here, that is me' },
    });
    await prisma.testimonial.create({
      data: { eventId: party.event.id, contactId: ada.id, rating: 5, comment: 'Love, Ada Obi' },
    });
    await prisma.loyaltyAccount.create({ data: { contactId: ada.id, pointsBalance: 10 } });
    const request_ = await prisma.dataDeletionRequest.create({
      data: { contactId: ada.id, channel: 'WHATSAPP', reason: 'I am Ada Obi, please delete me' },
    });
    return { party, ada, ticket, friendTicket, auth, requestId: request_.id };
  }

  it('wipes every personal detail, signs them out, and keeps the accounts', async () => {
    const { ada, ticket, friendTicket, auth, requestId } = await setup();
    const stale = await tokenWithoutStepUp(app, admin);
    expect(
      (await post(`/deletion-requests/${requestId}`, { decision: 'COMPLETE' }, stale)).body.error.code,
    ).toBe('STEP_UP_REQUIRED');
    token = (await signIn(app, admin)).accessToken;
    const done = await post(`/deletion-requests/${requestId}`, { decision: 'COMPLETE' });
    expect(done.status).toBe(204);

    // Nothing in any table still names Ada or holds her number.
    const everything = JSON.stringify([
      await prisma.contact.findMany(),
      await prisma.order.findMany(),
      await prisma.ticket.findMany(),
      await prisma.messageLog.findMany(),
      await prisma.dataDeletionRequest.findMany(),
      await prisma.auditLog.findMany(),
      await prisma.partnerEnquiry.findMany(),
      await prisma.photoRemovalRequest.findMany(),
      await prisma.testimonial.findMany(),
    ]);
    expect(await prisma.loyaltyAccount.count()).toBe(0);
    // ("* 4521" is the end of a masked number; the digits alone can also turn up in a random id.)
    expect(everything).not.toMatch(/8034524521|ada\.obi|Obi|\* ?4521|Allergic/);
    const order = await prisma.order.findUniqueOrThrow({ where: { id: ticket.orderId } });
    expect(order).toMatchObject({ status: 'PAID', totalKobo: 500_000, buyerName: 'Deleted guest' });
    const friend = await prisma.order.findUniqueOrThrow({ where: { id: friendTicket.orderId } });
    expect(friend.guests).toEqual([{ name: 'Chi', phone: '+2348030000001' }]);

    // Their sign-in stopped working, they left the audience, and got one last message.
    expect(
      (
        await request(app)
          .get('/api/v1/me/privacy')
          .set(...bearer(auth))
      ).status,
    ).toBe(401);
    expect((await get(`/contacts/${ada.id}`)).status).toBe(404);
    expect(messages.sent.at(-1)).toMatchObject({ to: '+2348034524521' });
    // The decision is final.
    expect((await post(`/deletion-requests/${requestId}`, { decision: 'COMPLETE' })).status).toBe(409);

    // An old list imported later can't bring the marketing back.
    await importCsv('name,phone,consent\nAda Obi,08034524521,yes', '?dryRun=false&consentConfirmed=true');
    expect(await flags('+2348034524521')).toMatchObject({ whatsapp: false });
  });

  it('waits while the person still holds a ticket for an upcoming party; a refusal needs a reason', async () => {
    const { ada, requestId } = await setup();
    const next = await createChristmasParty();
    await giveTicket(ada, next.event, next.tiers.vip);
    const blocked = await post(`/deletion-requests/${requestId}`, { decision: 'COMPLETE' });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.message).toMatch(/upcoming party/);
    expect((await post(`/deletion-requests/${requestId}`, { decision: 'REJECT' })).status).toBe(400);
    const refused = await post(`/deletion-requests/${requestId}`, {
      decision: 'REJECT',
      note: 'You have a ticket for next week. Ask again after the party.',
    });
    expect(refused.status).toBe(204);
    expect(messages.sent.at(-1)!.text).toMatch(/Ask again after the party/);
    expect((await prisma.contact.findUniqueOrThrow({ where: { id: ada.id } })).phone).toBe('+2348034524521');
  });
});
