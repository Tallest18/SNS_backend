/**
 * Waitlist ("Notify me"): joining leaks nothing about who is on the list, marketing consent stays
 * a separate unticked choice, bots are stopped, and the host's "tickets are on sale" message only
 * goes out when tickets really are on sale, once per person, never twice on a retry.
 */
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getRecordedJobs } from '../../jobs/queue.js';
import { setMessagingProvider, type MessagingProvider, type OutboundMessage } from '../../lib/messaging.js';
import { prisma } from '../../lib/prisma.js';
import type { TurnstileVerifier } from '../../middleware/turnstile.js';
import { buyTickets, createFakePaystack, type FakePaystack } from '../../test/fake-paystack.js';
import { createChristmasParty, daysFromNow } from '../../test/fixtures.js';
import { bearer, createStaffUser, makeApp, signIn, type TestApp } from '../../test/helpers.js';
import { sendWaitlistMessages } from './waitlist.service.js';

let app: TestApp;
let paystack: FakePaystack;
let party: Awaited<ReturnType<typeof createChristmasParty>>;
let sent: OutboundMessage[];
let failFor: Set<string>;

const recorder: MessagingProvider = {
  name: 'test',
  send(message) {
    if (failFor.has(message.to)) return Promise.reject(new Error('WhatsApp said no'));
    sent.push(message);
    return Promise.resolve({ providerMessageId: `wamid.${sent.length}` });
  },
};

beforeEach(async () => {
  app = makeApp();
  paystack = createFakePaystack();
  paystack.install();
  party = await createChristmasParty();
  sent = [];
  failFor = new Set();
  setMessagingProvider(recorder);
});

afterEach(() => paystack.uninstall());

const join = (body: object, target: TestApp = app, slug = party.event.slug) =>
  request(target).post(`/api/v1/public/waitlist/${slug}`).send(body);

const person = (phone: string, extra: object = {}) => ({ name: 'Tolu Ade', phone, ...extra });

async function adminToken() {
  return (await signIn(app, await createStaffUser({ role: 'OWNER', totp: true }))).accessToken;
}

describe('joining the waitlist', () => {
  it('gives the same answer for new and existing numbers, and never ticks marketing for you', async () => {
    const first = await join(person('0803 222 0001', { tierId: party.tiers.vip.id }));
    const again = await join(person('0803 222 0001'));
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.body).toEqual(first.body);
    expect(await prisma.waitlistEntry.count()).toBe(1);
    const contact = await prisma.contact.findUniqueOrThrow({ where: { phone: '+2348032220001' } });
    expect(contact.source).toBe('WAITLIST');
    expect(await prisma.consentRecord.count()).toBe(0);

    await join(person('0803 222 0002', { consent: { whatsapp: true } }));
    const consent = await prisma.consentRecord.findFirstOrThrow();
    expect(consent).toMatchObject({ channel: 'WHATSAPP', granted: true, source: 'waitlist' });
    expect(consent.wording).toMatch(/reply STOP/);
  });

  it('refuses drafts, past and cancelled parties, closed waitlists and bad input', async () => {
    const draft = await createChristmasParty({ status: 'DRAFT' });
    const past = await createChristmasParty({ startsAt: daysFromNow(-3) });
    const closed = await createChristmasParty({ waitlistEnabled: false });
    expect((await join(person('0803 222 0003'), app, draft.event.slug)).status).toBe(404);
    expect((await join(person('0803 222 0003'), app, past.event.slug)).status).toBe(409);
    expect((await join(person('0803 222 0003'), app, closed.event.slug)).status).toBe(409);
    expect((await join(person('not a phone'))).status).toBe(400);
    expect((await join({ ...person('0803 222 0003'), status: 'NOTIFIED' })).status).toBe(400);
    expect(await prisma.waitlistEntry.count()).toBe(0);
  });

  it('needs Turnstile when bot protection is on, and is rate-limited per IP', async () => {
    const human: TurnstileVerifier = { enabled: true, verify: (token) => Promise.resolve(token === 'human') };
    const guarded = makeApp({ turnstile: human });
    expect((await join(person('0803 222 0004'), guarded)).status).toBe(403);
    expect((await join(person('0803 222 0004', { turnstileToken: 'human' }), guarded)).status).toBe(201);

    let last = 0;
    for (let i = 0; i < 11; i++)
      last = (await join(person(`0803 222 01${String(i).padStart(2, '0')}`))).status;
    expect(last).toBe(429);
  });
});

describe('messaging the waitlist', () => {
  it('only when tickets are on sale, at most every 10 minutes, and only for Owner/Admin', async () => {
    await join(person('0803 222 0005'));
    const token = await adminToken();
    const notify = (auth: string) =>
      request(app)
        .post(`/api/v1/admin/waitlist/${party.event.id}/notify`)
        .set(...bearer(auth))
        .send({ message: 'ON_SALE' });

    await prisma.event.update({ where: { id: party.event.id }, data: { salesPaused: true } });
    expect((await notify(token)).status).toBe(409);
    await prisma.event.update({ where: { id: party.event.id }, data: { salesPaused: false } });

    const ok = await notify(token);
    expect(ok.status).toBe(202);
    expect(ok.body).toEqual({ queued: 1 });
    expect(getRecordedJobs('notify-waitlist').map((j) => j.data)).toEqual([
      { eventId: party.event.id, message: 'ON_SALE' },
    ]);
    expect((await notify(token)).status).toBe(409); // too soon
    expect(await prisma.auditLog.count({ where: { action: 'waitlist.notify' } })).toBe(1);

    for (const role of ['DOOR_STAFF', 'PROMOTER'] as const) {
      const other = (await signIn(app, await createStaffUser({ role }))).accessToken;
      expect((await notify(other)).status).toBe(403);
      const list = await request(app)
        .get(`/api/v1/admin/waitlist/${party.event.id}`)
        .set(...bearer(other));
      expect(list.status).toBe(403);
    }
  });

  it('messages each waiting person once; a failed send is retried next time, never a sent one', async () => {
    await join(person('0803 222 0006'));
    await join(person('0803 222 0007'));
    await join(person('0803 222 0008'));
    failFor.add('+2348032220007');

    expect(await sendWaitlistMessages(party.event.id, 'ON_SALE')).toEqual({ sent: 2, failed: 1 });
    expect(sent.map((m) => m.to).sort()).toEqual(['+2348032220006', '+2348032220008']);
    expect(sent[0]).toMatchObject({ channel: 'WHATSAPP', template: { kind: 'waitlist' } });
    expect(sent[0]!.text).toContain(`http://localhost:3000/e/${party.event.slug}?utm_source=whatsapp`);

    // The job runs again (a retry): only the one that failed is tried.
    failFor.clear();
    expect(await sendWaitlistMessages(party.event.id, 'ON_SALE')).toEqual({ sent: 1, failed: 0 });
    expect(sent).toHaveLength(3);
    expect(await prisma.waitlistEntry.count({ where: { status: 'NOTIFIED' } })).toBe(3);

    const token = await adminToken();
    const list = await request(app)
      .get(`/api/v1/admin/waitlist/${party.event.id}`)
      .set(...bearer(token));
    expect(list.body.waitlist.counts).toMatchObject({ waiting: 0, notified: 3 });
    expect(JSON.stringify(list.body)).not.toMatch(/2348032220006/); // masked
  });

  it('marks people who then buy as converted, and the host can remove someone', async () => {
    await join(person('0803 123 4567'));
    await join(person('0803 222 0009'));
    await buyTickets(app, { eventSlug: party.event.slug, tierId: party.tiers.girls.id });
    const entries = await prisma.waitlistEntry.findMany({
      include: { contact: true },
      orderBy: { createdAt: 'asc' },
    });
    expect(entries.map((e) => e.status)).toEqual(['CONVERTED', 'WAITING']);

    const token = await adminToken();
    const removed = await request(app)
      .delete(`/api/v1/admin/waitlist/${party.event.id}/entries/${entries[1]!.id}`)
      .set(...bearer(token));
    expect(removed.status).toBe(204);
    expect(await sendWaitlistMessages(party.event.id, 'SPOTS_OPEN')).toEqual({ sent: 0, failed: 0 });
  });
});
