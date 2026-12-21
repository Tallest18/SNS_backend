/**
 * Tickets (Section 3A.2): links and QRs that die on transfer, no IDOR on "My tickets", a /verify
 * page that leaks nothing, and a server-side QR check that trusts the database, not the QR.
 */
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getRecordedJobs } from '../../jobs/queue.js';
import { prisma } from '../../lib/prisma.js';
import { formatTicketCode, signTicketToken, ticketViewKey } from '../../lib/ticket-token.js';
import { buyTickets, createFakePaystack, type FakePaystack } from '../../test/fake-paystack.js';
import { createChristmasParty, hoursFromNow } from '../../test/fixtures.js';
import { bearer, createStaffUser, makeApp, signIn, type TestApp } from '../../test/helpers.js';
import { createSession } from '../auth/sessions.js';
import { signAccessToken } from '../auth/tokens.js';
import { checkTicketToken } from './tickets.service.js';

let app: TestApp;
let paystack: FakePaystack;
let party: Awaited<ReturnType<typeof createChristmasParty>>;

beforeEach(async () => {
  app = makeApp();
  paystack = createFakePaystack();
  paystack.install();
  party = await createChristmasParty();
});

afterEach(() => paystack.uninstall());

/** A signed-in attendee (as after the WhatsApp code login). */
async function contactToken(contactId: string): Promise<string> {
  const { session } = await createSession({
    subject: { kind: 'contact', contactId },
    ttlDays: 1,
    mfaVerified: false,
  });
  return (await signAccessToken({ sub: contactId, sid: session.id, kind: 'contact' })).token;
}

const buy = (
  options: { quantity?: number; phone?: string; guests?: { name: string; phone: string }[] } = {},
) => buyTickets(app, { eventSlug: party.event.slug, tierId: party.tiers.girls.id, ...options });

describe('ticket links (WhatsApp / email)', () => {
  it('opens with the right key, shows the QR and address, and is never cached', async () => {
    const order = await buy();
    const ticket = order.tickets[0]!;
    const res = await request(app)
      .get(`/api/v1/tickets/${ticket.id}`)
      .query({ k: ticketViewKey(ticket) });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.body.ticket).toMatchObject({
      status: 'VALID',
      holderName: 'Ada Obi',
      code: formatTicketCode(ticket.code),
    });
    expect(res.body.ticket.qrToken).toMatch(/^S1\./);
    expect(res.body.ticket.venue).toMatchObject({ revealed: true, address: '12 Hidden Close, GRA, Ikeja' });
    expect(JSON.stringify(res.body)).not.toMatch(/Gate code|holderPhone|2348031234567/);

    const png = await request(app)
      .get(`/api/v1/tickets/${ticket.id}/qr.png`)
      .query({ k: ticketViewKey(ticket) });
    expect(png.status).toBe(200);
    expect(png.headers['content-type']).toBe('image/png');
  });

  it('gives the same 404 for a wrong key, another ticket’s key or an unknown ticket', async () => {
    const order = await buy({ quantity: 2 });
    const [a, b] = order.tickets as [(typeof order.tickets)[0], (typeof order.tickets)[0]];
    const wrong = await request(app)
      .get(`/api/v1/tickets/${a.id}`)
      .query({ k: ticketViewKey(b) });
    const unknown = await request(app)
      .get(`/api/v1/tickets/${randomUUID()}`)
      .query({ k: ticketViewKey(a) });
    expect([wrong.status, unknown.status]).toEqual([404, 404]);
    expect(wrong.body).toEqual(unknown.body);
    expect((await request(app).get(`/api/v1/tickets/${a.id}`).query({ k: 'short' })).status).toBe(400);
    expect((await request(app).get(`/api/v1/tickets/${a.id}`)).status).toBe(400);
  });

  it('keeps the address hidden until the reveal time when the host chose that', async () => {
    await prisma.event.update({
      where: { id: party.event.id },
      data: { venueRevealMode: 'HOURS_BEFORE', venueRevealHoursBefore: 6 },
    });
    const order = await buy();
    const ticket = order.tickets[0]!;
    const res = await request(app)
      .get(`/api/v1/tickets/${ticket.id}`)
      .query({ k: ticketViewKey(ticket) });
    expect(res.body.ticket.venue).toMatchObject({ revealed: false, address: null, area: 'Ikeja' });
    expect(res.body.ticket.venue.revealNote).toContain('6 hours');
  });
});

describe('My tickets', () => {
  it('lists only my tickets, without a static QR', async () => {
    const mine = await buy({ quantity: 2, guests: [{ name: 'Bisi Ade', phone: '0803 000 0001' }] });
    await buy({ phone: '0803 999 0000' });
    const token = await contactToken(mine.contactId);
    const res = await request(app)
      .get('/api/v1/me/tickets')
      .set(...bearer(token));
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1); // the guest's ticket belongs to the guest
    expect(res.body.data[0].qrToken).toBeNull();
  });

  it('refuses another person’s ticket with 403 and logs it (no IDOR)', async () => {
    const mine = await buy();
    const theirs = await buy({ phone: '0803 999 0000' });
    const token = await contactToken(mine.contactId);
    const target = theirs.tickets[0]!.id;
    for (const [method, path] of [
      ['get', `/api/v1/me/tickets/${target}/qr`],
      ['post', `/api/v1/me/tickets/${target}/resend`],
    ] as const) {
      const res = await request(app)
        [method](path)
        .set(...bearer(token));
      expect(res.status).toBe(403);
    }
    const transfer = await request(app)
      .post(`/api/v1/me/tickets/${target}/transfer`)
      .set(...bearer(token))
      .send({ name: 'Thief', phone: '0803 555 5555' });
    expect(transfer.status).toBe(403);
    expect((await prisma.ticket.findUniqueOrThrow({ where: { id: target } })).holderName).toBe('Ada Obi');
    expect(await prisma.securityEvent.count({ where: { type: 'ACCESS_DENIED' } })).toBe(3);
    expect(
      (
        await request(app)
          .get(`/api/v1/me/tickets/${randomUUID()}/qr`)
          .set(...bearer(token))
      ).status,
    ).toBe(404);
  });

  it('needs an attendee sign-in (staff tokens and anonymous calls are refused)', async () => {
    expect((await request(app).get('/api/v1/me/tickets')).status).toBe(401);
    const admin = await createStaffUser({ role: 'ADMIN', totp: true });
    const { accessToken } = await signIn(app, admin);
    expect(
      (
        await request(app)
          .get('/api/v1/me/tickets')
          .set(...bearer(accessToken))
      ).status,
    ).toBe(403);
  });

  it('gives a rotating QR that the door check accepts', async () => {
    const order = await buy();
    const token = await contactToken(order.contactId);
    const res = await request(app)
      .get(`/api/v1/me/tickets/${order.tickets[0]!.id}/qr`)
      .set(...bearer(token));
    expect(res.status).toBe(200);
    expect(res.body.refreshSeconds).toBe(30);
    expect(await checkTicketToken(res.body.qrToken, party.event.id)).toMatchObject({ result: 'VALID' });
  });

  it('transfer: the new holder gets the ticket and the old QR and link stop working', async () => {
    const order = await buy();
    const ticket = order.tickets[0]!;
    const oldQr = signTicketToken(ticket);
    const oldKey = ticketViewKey(ticket);
    const token = await contactToken(order.contactId);

    const res = await request(app)
      .post(`/api/v1/me/tickets/${ticket.id}/transfer`)
      .set(...bearer(token))
      .send({ name: 'Chi Okafor', phone: '0803 777 7777' });
    expect(res.status).toBe(200);
    expect(res.body.ticket.holderName).toBe('Chi Okafor');

    const after = await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id } });
    expect(after.tokenVersion).toBe(ticket.tokenVersion + 1);
    expect(after.holderPhone).toBe('+2348037777777');
    expect(await checkTicketToken(oldQr, party.event.id)).toEqual({
      result: 'INVALID',
      reason: 'SUPERSEDED',
    });
    expect(await checkTicketToken(signTicketToken(after), party.event.id)).toMatchObject({ result: 'VALID' });
    expect((await request(app).get(`/api/v1/tickets/${ticket.id}`).query({ k: oldKey })).status).toBe(404);
    expect(
      (
        await request(app)
          .get(`/api/v1/tickets/${ticket.id}`)
          .query({ k: ticketViewKey(after) })
      ).status,
    ).toBe(200);

    expect(await prisma.ticketTransfer.count({ where: { ticketId: ticket.id } })).toBe(1);
    expect(await prisma.auditLog.count({ where: { action: 'ticket.transfer' } })).toBe(1);
    expect(getRecordedJobs('deliver-tickets').at(-1)).toMatchObject({
      data: { ticketIds: [ticket.id], reason: 'transfer' },
    });
    // The previous holder can't act on it any more.
    const again = await request(app)
      .post(`/api/v1/me/tickets/${ticket.id}/transfer`)
      .set(...bearer(token))
      .send({ name: 'Ada Again', phone: '0803 123 4567' });
    expect(again.status).toBe(403);
  });

  it('closes transfers before the party and refuses a transfer to the current holder', async () => {
    const order = await buy();
    const token = await contactToken(order.contactId);
    const id = order.tickets[0]!.id;
    const self = await request(app)
      .post(`/api/v1/me/tickets/${id}/transfer`)
      .set(...bearer(token))
      .send({ name: 'Ada Obi', phone: '0803 123 4567' });
    expect(self.status).toBe(400);
    await prisma.event.update({ where: { id: party.event.id }, data: { startsAt: hoursFromNow(5) } });
    const late = await request(app)
      .post(`/api/v1/me/tickets/${id}/transfer`)
      .set(...bearer(token))
      .send({ name: 'Chi Okafor', phone: '0803 777 7777' });
    expect(late.status).toBe(409);
  });
});

describe('door QR check (server side)', () => {
  it('rejects forged, wrong-event, used and void tickets', async () => {
    const order = await buy({ quantity: 3 });
    const [valid, used, voided] = order.tickets as [
      (typeof order.tickets)[0],
      (typeof order.tickets)[0],
      (typeof order.tickets)[0],
    ];
    await prisma.ticket.update({
      where: { id: used.id },
      data: { status: 'CHECKED_IN', checkedInAt: new Date() },
    });
    await prisma.ticket.update({ where: { id: voided.id }, data: { status: 'VOID' } });
    const other = await createChristmasParty();

    expect(await checkTicketToken(signTicketToken(valid), party.event.id)).toMatchObject({ result: 'VALID' });
    expect(await checkTicketToken(signTicketToken(valid), other.event.id)).toEqual({
      result: 'INVALID',
      reason: 'WRONG_EVENT',
    });
    expect(await checkTicketToken(signTicketToken(used), party.event.id)).toMatchObject({
      result: 'ALREADY_USED',
    });
    expect(await checkTicketToken(signTicketToken(voided), party.event.id)).toEqual({
      result: 'INVALID',
      reason: 'VOID',
    });
    expect(await checkTicketToken('S1.forged.token', party.event.id)).toEqual({
      result: 'INVALID',
      reason: 'SIGNATURE',
    });
    // A well-signed token for a ticket that doesn't exist.
    const ghost = signTicketToken({ id: randomUUID(), eventId: party.event.id, tokenVersion: 0 });
    expect(await checkTicketToken(ghost, party.event.id)).toEqual({ result: 'INVALID', reason: 'NOT_FOUND' });
  });
});

describe('public /verify', () => {
  it('shows only valid / used / invalid and the event, never who holds it', async () => {
    const order = await buy();
    const ticket = order.tickets[0]!;
    const check = (code: string) => request(app).get('/api/v1/public/verify').query({ code });
    const valid = await check(formatTicketCode(ticket.code).toLowerCase());
    expect(valid.status).toBe(200);
    expect(valid.body.verification).toEqual({
      result: 'VALID',
      event: { title: party.event.title, startsAt: party.event.startsAt.toISOString() },
    });
    expect(JSON.stringify(valid.body)).not.toMatch(/Ada|0803|234803|ada@/);
    expect((await check('ZZZZZ-ZZZZZ')).body.verification).toEqual({ result: 'INVALID', event: null });
    await prisma.ticket.update({
      where: { id: ticket.id },
      data: { status: 'CHECKED_IN', checkedInAt: new Date() },
    });
    expect((await check(ticket.code)).body.verification.result).toBe('USED');
  });

  it('is rate limited against code guessing', async () => {
    let last = 0;
    for (let i = 0; i < 21; i++) {
      last = (
        await request(app)
          .get('/api/v1/public/verify')
          .query({ code: `AAAAA-${String(i).padStart(5, 'B')}` })
      ).status;
    }
    expect(last).toBe(429);
  });
});
