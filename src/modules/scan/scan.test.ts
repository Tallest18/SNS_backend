/**
 * Door check-in security (Section 3A.2): forged, reused, transferred, cross-event and refunded QR
 * codes, scanner access, single use under a race, offline sync and fraud alerts.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SCANNER } from '../../config/constants.js';
import { getRecordedJobs } from '../../jobs/queue.js';
import { prisma } from '../../lib/prisma.js';
import { signTicketToken, ticketPublicKeyBase64 } from '../../lib/ticket-token.js';
import { buyTickets, createFakePaystack, type FakePaystack } from '../../test/fake-paystack.js';
import { createChristmasParty, hoursFromNow } from '../../test/fixtures.js';
import {
  bearer,
  createStaffUser,
  makeApp,
  signIn,
  type SignedIn,
  type TestApp,
  type TestUser,
} from '../../test/helpers.js';
import { eventEndsAt } from '../events/events-public.service.js';
import { manifestHash } from './scan.service.js';

let app: TestApp;
let paystack: FakePaystack;
let party: Awaited<ReturnType<typeof createChristmasParty>>;
let door: TestUser;

beforeEach(async () => {
  app = makeApp();
  paystack = createFakePaystack();
  paystack.install();
  // Doors open in two hours: inside the scanning window, and tickets are still on sale.
  party = await createChristmasParty({ startsAt: hoursFromNow(2) });
  door = await createStaffUser({ role: 'DOOR_STAFF' });
  await prisma.eventStaff.create({ data: { eventId: party.event.id, userId: door.user.id } });
});

afterEach(() => paystack.uninstall());

const buy = (quantity = 1, eventSlug = party.event.slug, tierId = party.tiers.girls.id) =>
  buyTickets(app, { eventSlug, tierId, quantity });

/** Requests from one signed-in phone (each sign-in with its own agent is a different device). */
function phone(signed: SignedIn) {
  return {
    get: (path: string) => signed.agent.get(`/api/v1/scan${path}`).set(...bearer(signed.accessToken)),
    post: (path: string, body: object = {}) =>
      signed.agent
        .post(`/api/v1/scan${path}`)
        .set(...bearer(signed.accessToken))
        .send(body),
  };
}

async function registeredPhone(user: TestUser = door, label = 'Door 1') {
  const scanner = phone(await signIn(app, user));
  expect((await scanner.post('/device', { label })).status).toBe(200);
  return scanner;
}

const checkIn = (scanner: ReturnType<typeof phone>, body: object, eventId = party.event.id) =>
  scanner.post(`/events/${eventId}/check-in`, body);

/** A token with a real payload but a signature from someone else's key. */
function forge(token: string): string {
  const [, payload] = token.split('.');
  return `S1.${payload}.${randomBytes(64).toString('base64url')}`;
}

const alerts = () => getRecordedJobs('host-alert').map((j) => j.data);

describe('who can scan', () => {
  it('refuses anonymous callers and promoters', async () => {
    expect((await request(app).get('/api/v1/scan/events')).status).toBe(401);
    const promoter = phone(await signIn(app, await createStaffUser({ role: 'PROMOTER' })));
    expect((await promoter.get('/events')).status).toBe(403);
  });

  it('door staff only see and scan the parties they are assigned to, and refusals are logged', async () => {
    const other = await createChristmasParty({ startsAt: hoursFromNow(3) });
    const scanner = await registeredPhone();
    const listed = await scanner.get('/events');
    expect(listed.body.events.map((e: { id: string }) => e.id)).toEqual([party.event.id]);
    expect(listed.body.events[0]).toMatchObject({ scanningOpen: true });

    const order = await buy(1, other.event.slug, other.tiers.girls.id);
    const res = await checkIn(scanner, { token: signTicketToken(order.tickets[0]!) }, other.event.id);
    expect(res.status).toBe(403);
    expect((await scanner.get(`/events/${other.event.id}/search?q=Ada`)).status).toBe(403);
    const denied = await prisma.securityEvent.findMany({
      where: { type: 'ACCESS_DENIED', userId: door.user.id },
    });
    expect(denied.length).toBe(2);
    expect(await prisma.ticket.count({ where: { status: 'CHECKED_IN' } })).toBe(0);
  });

  it('an Admin can scan any party', async () => {
    const admin = await registeredPhone(await createStaffUser({ role: 'ADMIN', totp: true }), 'Owner phone');
    const order = await buy();
    const res = await checkIn(admin, { token: signTicketToken(order.tickets[0]!) });
    expect(res.body.scan.result).toBe('VALID');
  });

  it('a phone must be registered as a scanner first, and registering it is audited', async () => {
    const order = await buy();
    const scanner = phone(await signIn(app, door));
    expect((await scanner.get('/device')).body.device).toEqual({
      registered: false,
      label: null,
      canRegister: true,
    });
    const refused = await checkIn(scanner, { token: signTicketToken(order.tickets[0]!) });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('DEVICE_NOT_REGISTERED');
    expect((await scanner.get(`/events/${party.event.id}/manifest`)).status).toBe(409);

    expect((await scanner.post('/device', { label: '<script>' })).status).toBe(400);
    expect((await scanner.post('/device', { label: 'Door 1' })).body.device).toMatchObject({
      registered: true,
    });
    expect(await prisma.auditLog.count({ where: { action: 'scanner.device.register' } })).toBe(1);
    expect((await checkIn(scanner, { token: signTicketToken(order.tickets[0]!) })).body.scan.result).toBe(
      'VALID',
    );
  });

  it('scanning opens 12 hours before the party and closes 3 hours after it', async () => {
    const later = await createChristmasParty({ startsAt: hoursFromNow(SCANNER.opensHoursBefore + 2) });
    const over = await createChristmasParty({ startsAt: hoursFromNow(-12), endsAt: hoursFromNow(-4) });
    await prisma.eventStaff.createMany({
      data: [
        { eventId: later.event.id, userId: door.user.id },
        { eventId: over.event.id, userId: door.user.id },
      ],
    });
    const scanner = await registeredPhone();
    for (const event of [later.event, over.event]) {
      const res = await scanner.post(`/events/${event.id}/check-in`, { ticketId: randomUUID() });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('SCANNING_CLOSED');
    }
    // The party that's over isn't offered any more; the later one is listed but not open yet.
    const listed = (await scanner.get('/events')).body.events as { id: string; scanningOpen: boolean }[];
    expect(listed.map((e) => e.id)).not.toContain(over.event.id);
    expect(listed.find((e) => e.id === later.event.id)?.scanningOpen).toBe(false);
  });

  it('door staff sessions end a few hours after their party (a lost scanner phone stops working)', async () => {
    const signed = await signIn(app, door);
    const session = await prisma.session.findFirstOrThrow({ where: { userId: door.user.id } });
    const expected = eventEndsAt(party.event).getTime() + SCANNER.sessionGraceHours * 3_600_000;
    expect(Math.abs(session.expiresAt.getTime() - expected)).toBeLessThan(5_000);
    expect(signed.accessToken).toBeTruthy();

    const unassigned = await createStaffUser({ role: 'DOOR_STAFF' });
    await signIn(app, unassigned);
    const idle = await prisma.session.findFirstOrThrow({ where: { userId: unassigned.user.id } });
    expect(idle.expiresAt.getTime() - Date.now()).toBeLessThanOrEqual(
      SCANNER.idleSessionHours * 3_600_000 + 5_000,
    );
  });
});

describe('checking in', () => {
  it('lets one person in, with name and tier; the next scan says ALREADY USED, when and by which door', async () => {
    const order = await buy();
    const token = signTicketToken(order.tickets[0]!);
    const scanner = await registeredPhone();

    const first = await checkIn(scanner, { token });
    expect(first.status).toBe(200);
    expect(first.headers['cache-control']).toBe('no-store');
    expect(first.body.scan).toMatchObject({
      result: 'VALID',
      ticket: { holderName: 'Ada Obi', tierName: 'Girls' },
    });

    const second = await checkIn(scanner, { token });
    expect(second.body.scan).toMatchObject({
      result: 'ALREADY_USED',
      checkedInBy: 'Door 1',
      checkedInAt: first.body.scan.checkedInAt,
      ticket: { holderName: 'Ada Obi' },
    });
    const ticket = await prisma.ticket.findUniqueOrThrow({ where: { id: order.tickets[0]!.id } });
    expect(ticket).toMatchObject({ status: 'CHECKED_IN', checkedInById: door.user.id });
  });

  it('shows the priority line for loyalty members with that perk, online and offline', async () => {
    const order = await buy();
    const { holderContactId } = order.tickets[0]!;
    const tier = await prisma.loyaltyTier.create({
      data: { name: 'Inner', slug: 'inner', minPoints: 0, priorityEntry: true },
    });
    await prisma.loyaltyAccount.create({ data: { contactId: holderContactId!, tierId: tier.id } });
    const scanner = await registeredPhone();
    const { manifest } = (await scanner.get(`/events/${party.event.id}/manifest`)).body;
    expect(manifest.tickets[0]).toMatchObject({ p: 1 });
    // A flagged guest loses the perk, but their ticket still works.
    await prisma.contact.update({ where: { id: holderContactId! }, data: { flaggedAt: new Date() } });
    const res = await checkIn(scanner, { token: signTicketToken(order.tickets[0]!) });
    expect(res.body.scan).toMatchObject({ result: 'VALID', ticket: { priority: false } });
    await prisma.contact.update({ where: { id: holderContactId! }, data: { flaggedAt: null } });
    const again = await checkIn(scanner, { token: signTicketToken(order.tickets[0]!) });
    expect(again.body.scan).toMatchObject({ result: 'ALREADY_USED', ticket: { priority: true } });
  });

  it('the same QR on two phones at the same moment gets exactly one person in', async () => {
    const order = await buy();
    const token = signTicketToken(order.tickets[0]!);
    const door2 = await createStaffUser({ role: 'DOOR_STAFF' });
    await prisma.eventStaff.create({ data: { eventId: party.event.id, userId: door2.user.id } });
    const [a, b] = [await registeredPhone(door, 'Door 1'), await registeredPhone(door2, 'Door 2')];

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => checkIn(i % 2 ? a : b, { token })),
    );
    const outcomes = results.map((r) => r.body.scan.result as string);
    expect(outcomes.filter((r) => r === 'VALID')).toHaveLength(1);
    expect(outcomes.filter((r) => r === 'ALREADY_USED')).toHaveLength(9);
    expect(await prisma.checkIn.count({ where: { ticketId: order.tickets[0]!.id } })).toBe(10);
  });

  it('rejects fake, cross-event, transferred, refunded and expired QR codes, without names, and logs every scan', async () => {
    const order = await buy(4);
    const [forged, transferred, refunded, rotating] = order.tickets as [
      (typeof order.tickets)[0],
      (typeof order.tickets)[0],
      (typeof order.tickets)[0],
      (typeof order.tickets)[0],
    ];
    const other = await createChristmasParty({ startsAt: hoursFromNow(2) });
    const elsewhere = (await buy(1, other.event.slug, other.tiers.girls.id)).tickets[0]!;
    const oldQr = signTicketToken(transferred);
    // A transfer bumps the version, so the old QR is dead.
    await prisma.ticket.update({ where: { id: transferred.id }, data: { tokenVersion: { increment: 1 } } });
    await prisma.ticket.update({ where: { id: refunded.id }, data: { status: 'REFUNDED' } });

    const scanner = await registeredPhone();
    const cases: [string, string][] = [
      [forge(signTicketToken(forged)), 'SIGNATURE'],
      ['not even a QR', 'SIGNATURE'],
      [signTicketToken(elsewhere), 'WRONG_EVENT'],
      [oldQr, 'SUPERSEDED'],
      [signTicketToken(refunded), 'VOID'],
      [signTicketToken(rotating, 'rotating', Date.now() - 5 * 60_000), 'STALE'],
    ];
    for (const [token, reason] of cases) {
      const res = await checkIn(scanner, { token });
      expect(res.body.scan, reason).toEqual({ result: 'INVALID', reason });
    }
    // The current rotating QR from My tickets works.
    expect((await checkIn(scanner, { token: signTicketToken(rotating, 'rotating') })).body.scan.result).toBe(
      'VALID',
    );

    const logged = await prisma.checkIn.findMany({
      where: { eventId: party.event.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(logged).toHaveLength(cases.length + 1);
    expect(logged.map((l) => l.result)).toEqual([
      'INVALID_SIGNATURE',
      'INVALID_SIGNATURE',
      'WRONG_EVENT',
      'STALE_TOKEN',
      'VOID',
      'STALE_TOKEN',
      'VALID',
    ]);
    expect(logged.every((l) => l.staffUserId === door.user.id && l.deviceId && !l.offline)).toBe(true);
    expect(await prisma.securityEvent.count({ where: { type: 'TICKET_TOKEN_INVALID' } })).toBe(cases.length);
    expect(await prisma.ticket.count({ where: { status: 'CHECKED_IN' } })).toBe(1);
  });

  it('manual search by name, phone, order reference or ticket code, with masked phones', async () => {
    const order = await buy(2);
    const scanner = await registeredPhone();
    const search = async (q: string) =>
      (await scanner.get(`/events/${party.event.id}/search?q=${encodeURIComponent(q)}`)).body.tickets as {
        id: string;
        phone: string | null;
        status: string;
      }[];

    expect(await search('ada')).toHaveLength(2);
    expect(await search('0803 123 4567')).toHaveLength(2);
    expect(await search(order.reference)).toHaveLength(2);
    const ticket = await prisma.ticket.findUniqueOrThrow({ where: { id: order.tickets[0]!.id } });
    const byCode = await search(ticket.code.toLowerCase());
    expect(byCode.map((t) => t.id)).toEqual([ticket.id]);
    expect(byCode[0]!.phone).toBe('+234 803 *** 4567');
    expect(JSON.stringify(await search('ada'))).not.toContain('8031234567');
    expect(await search('nobody here')).toEqual([]);

    // Checking in someone found by search.
    const res = await checkIn(scanner, { ticketId: ticket.id });
    expect(res.body.scan.result).toBe('VALID');
    expect((await checkIn(scanner, { ticketId: ticket.id, token: 'x' })).status).toBe(400);
  });

  it('shows live counts per tier, and the admin sees the check-in count', async () => {
    const order = await buy(3);
    await buy(1, party.event.slug, party.tiers.vip.id);
    const scanner = await registeredPhone();
    await checkIn(scanner, { token: signTicketToken(order.tickets[0]!) });

    const stats = (await scanner.get(`/events/${party.event.id}/stats`)).body.stats;
    expect(stats).toMatchObject({
      checkedIn: 1,
      total: 4,
      tiers: [
        { name: 'Girls', checkedIn: 1, total: 3 },
        { name: 'VIP', checkedIn: 0, total: 1 },
      ],
    });
    const owner = await signIn(app, await createStaffUser({ role: 'OWNER', totp: true }));
    const admin = await request(app)
      .get(`/api/v1/admin/events/${party.event.id}`)
      .set(...bearer(owner.accessToken));
    expect(admin.body.event.stats.checkedIn).toBe(1);
  });
});

describe('offline mode', () => {
  it('the offline list has hashed ids, statuses, versions and short names, no phone numbers, and is audited', async () => {
    const order = await buy(2);
    const voided = order.tickets[1]!;
    await prisma.ticket.update({ where: { id: voided.id }, data: { status: 'VOID' } });
    const scanner = await registeredPhone();

    const res = await scanner.get(`/events/${party.event.id}/manifest`);
    expect(res.headers['cache-control']).toBe('no-store');
    const { manifest } = res.body;
    expect(manifest.publicKey).toBe(ticketPublicKeyBase64);
    expect(Date.parse(manifest.validUntil) - Date.parse(manifest.scanningClosesAt)).toBe(24 * 3_600_000);
    expect(manifest.tiers).toEqual(['Girls', 'Regular', 'VIP']);
    expect(manifest.tickets).toEqual([
      { h: manifestHash(manifest.salt, order.tickets[0]!.id), v: 1, s: 'V', t: 0, n: 'Ada O.' },
    ]);
    const raw = JSON.stringify(res.body);
    for (const secret of [order.tickets[0]!.id, voided.id, 'Ada Obi', '8031234567', order.reference]) {
      expect(raw).not.toContain(secret);
    }
    // A fresh salt every download.
    const again = (await scanner.get(`/events/${party.event.id}/manifest`)).body.manifest;
    expect(again.salt).not.toBe(manifest.salt);
    expect(await prisma.auditLog.count({ where: { action: 'scanner.manifest.download' } })).toBe(2);
  });

  it('offline scans are applied once with the phone’s scan time; a retried sync changes nothing', async () => {
    const order = await buy();
    const scanner = await registeredPhone();
    const scannedAt = new Date(Date.now() - 60_000).toISOString();
    const body = {
      scans: [
        { clientScanId: 'scan-0001', token: signTicketToken(order.tickets[0]!), scannedAt },
        { clientScanId: 'scan-0002', token: forge(signTicketToken(order.tickets[0]!)), scannedAt },
      ],
    };
    const first = await scanner.post(`/events/${party.event.id}/sync`, body);
    expect(first.status).toBe(200);
    expect(first.body.results.map((r: { result: string }) => r.result)).toEqual(['VALID', 'INVALID']);
    expect(first.body.summary).toEqual({ admitted: 1, alreadyUsed: 0, invalid: 1, conflicts: 0 });
    const ticket = await prisma.ticket.findUniqueOrThrow({ where: { id: order.tickets[0]!.id } });
    expect(ticket.checkedInAt?.toISOString()).toBe(scannedAt);

    const retry = await scanner.post(`/events/${party.event.id}/sync`, body);
    expect(retry.body.results.map((r: { result: string }) => r.result)).toEqual(['VALID', 'INVALID']);
    expect(retry.body.summary.conflicts).toBe(0);
    expect(await prisma.checkIn.count()).toBe(2);
    expect((await prisma.checkIn.findMany()).every((c) => c.offline)).toBe(true);
  });

  it('a ticket let in on two phones while offline is flagged and the host is alerted', async () => {
    const order = await buy();
    const token = signTicketToken(order.tickets[0]!);
    const door2 = await createStaffUser({ role: 'DOOR_STAFF' });
    await prisma.eventStaff.create({ data: { eventId: party.event.id, userId: door2.user.id } });
    const [a, b] = [await registeredPhone(door, 'Door 1'), await registeredPhone(door2, 'Door 2')];

    expect((await checkIn(a, { token })).body.scan.result).toBe('VALID');
    const synced = await b.post(`/events/${party.event.id}/sync`, {
      scans: [{ clientScanId: 'offline-0001', token, scannedAt: new Date().toISOString() }],
    });
    expect(synced.body.results[0]).toMatchObject({
      result: 'ALREADY_USED',
      conflict: true,
      checkedInBy: 'Door 1',
    });
    expect(synced.body.summary.conflicts).toBe(1);
    expect(await prisma.securityEvent.count({ where: { type: 'SCAN_DUPLICATE_DEVICES' } })).toBe(1);
    expect(alerts().filter((a) => a.kind === 'SCAN_FRAUD')).toHaveLength(1);
  });

  it('refuses oversized or malformed sync batches', async () => {
    const scanner = await registeredPhone();
    const scan = { clientScanId: 'scan-0001', ticketId: randomUUID(), scannedAt: new Date().toISOString() };
    const tooMany = Array.from({ length: SCANNER.syncBatch + 1 }, (_, i) => ({
      ...scan,
      clientScanId: `scan-${i}-xx`,
    }));
    expect((await scanner.post(`/events/${party.event.id}/sync`, { scans: tooMany })).status).toBe(400);
    expect(
      (await scanner.post(`/events/${party.event.id}/sync`, { scans: [{ ...scan, clientScanId: '../x' }] }))
        .status,
    ).toBe(400);
  });
});

describe('fraud alerts', () => {
  it('a burst of invalid scans alerts the host once', async () => {
    const order = await buy();
    const scanner = await registeredPhone();
    for (let i = 0; i < SCANNER.fraud.invalidBurst + 2; i++) {
      await checkIn(scanner, { token: forge(signTicketToken(order.tickets[0]!)) });
    }
    expect(alerts().filter((a) => a.kind === 'SCAN_FRAUD')).toHaveLength(1);
    expect(await prisma.securityEvent.count({ where: { type: 'SCAN_FRAUD_SUSPECTED' } })).toBe(1);
  });

  it('the same used ticket shown again and again alerts the host once', async () => {
    const order = await buy();
    const token = signTicketToken(order.tickets[0]!);
    const scanner = await registeredPhone();
    await checkIn(scanner, { token });
    for (let i = 0; i < SCANNER.fraud.repeatAttempts + 1; i++) await checkIn(scanner, { token });
    const fraud = alerts().filter((a) => a.kind === 'SCAN_FRAUD');
    expect(fraud).toHaveLength(1);
    expect(fraud[0]!.message).toContain('shown');
  });
});

describe('door team (admin)', () => {
  it('admins add and remove door staff (door staff accounts only), and every change is audited', async () => {
    const admin = await signIn(app, await createStaffUser({ role: 'ADMIN', totp: true }));
    const newDoor = await createStaffUser({ role: 'DOOR_STAFF' });
    const promoter = await createStaffUser({ role: 'PROMOTER' });
    const api = (method: 'get' | 'post' | 'delete', path = '', body?: object) =>
      request(app)
        [method](`/api/v1/admin/events/${party.event.id}/staff${path}`)
        .set(...bearer(admin.accessToken))
        .send(body);

    const list = await api('get');
    expect(list.body.staff.assigned.map((s: { userId: string }) => s.userId)).toEqual([door.user.id]);
    expect(list.body.staff.available.map((s: { userId: string }) => s.userId)).toContain(newDoor.user.id);
    expect(JSON.stringify(list.body)).not.toContain(door.user.email);

    expect((await api('post', '', { userId: promoter.user.id })).status).toBe(400);
    const added = await api('post', '', { userId: newDoor.user.id });
    expect(added.body.staff.assigned).toHaveLength(2);
    const removed = await api('delete', `/${door.user.id}`);
    expect(removed.body.staff.assigned.map((s: { userId: string }) => s.userId)).toEqual([newDoor.user.id]);
    expect(
      await prisma.auditLog.count({
        where: { action: { in: ['event.staff.assign', 'event.staff.unassign'] } },
      }),
    ).toBe(2);

    // Removed from the door team: scanning stops at once.
    const scanner = await registeredPhone();
    expect((await scanner.get(`/events/${party.event.id}/stats`)).status).toBe(403);
    // Door staff can't change the door team themselves.
    const doorSigned = await signIn(app, door);
    const self = await request(app)
      .post(`/api/v1/admin/events/${party.event.id}/staff`)
      .set(...bearer(doorSigned.accessToken))
      .send({ userId: door.user.id });
    expect(self.status).toBe(403);
  });
});
