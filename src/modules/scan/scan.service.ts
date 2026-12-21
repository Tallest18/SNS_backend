/**
 * Door check-in (Section 3A.2, Phase 4).
 *
 * - The database is the source of truth. A QR admits someone only if its signature is ours, it is
 *   for THIS event, the ticket exists, its token version is current (not transferred) and it is
 *   VALID. A QR that "looks right" means nothing on its own.
 * - Check-in is ONE conditional UPDATE (`WHERE status = 'VALID'`), so two phones scanning the same
 *   screenshot at the same moment can never both admit it.
 * - Only staff with `checkin:scan` can scan; door staff only for parties they're assigned to, only
 *   inside the scanning window, and only from a phone registered as a scanner.
 * - Every scan, valid or not, is logged with staff, device and time (CheckIn, append-only).
 * - Offline: the phone downloads hashed ticket ids + statuses, checks signatures itself, and syncs
 *   later. A ticket that two phones both let in while offline is flagged and the host is alerted.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { SCANNER } from '../../config/constants.js';
import type { Role } from '../../config/roles.js';
import {
  Prisma,
  type CheckIn,
  type CheckInResult,
  type Event,
  type UserDevice,
} from '../../generated/prisma/client.js';
import { enqueue } from '../../jobs/queue.js';
import { writeAudit } from '../../lib/audit.js';
import { AppError, Errors } from '../../lib/errors.js';
import { alertHost } from '../../lib/host-alerts.js';
import { logger } from '../../lib/logger.js';
import { maskPhone, normalizePhone } from '../../lib/phone.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import { recordSecurityEvent } from '../../lib/security-events.js';
import {
  formatTicketCode,
  inspectTicketToken,
  normaliseTicketCode,
  ROTATING_STEP_SECONDS,
  ticketPublicKeyBase64,
} from '../../lib/ticket-token.js';
import { eventEndsAt } from '../events/events-public.service.js';
import type { CheckInInput, SyncInput } from './scan.schema.js';

const HOUR = 3_600_000;
const MINUTE = 60_000;
/** A phone that was offline until after the door closed can still hand in its scans for a day. */
const SYNC_GRACE_HOURS = 24;

export interface Scanner {
  userId: string;
  role: Role;
  sessionId: string;
  meta: RequestMeta;
}

export type InvalidReason = 'SIGNATURE' | 'STALE' | 'WRONG_EVENT' | 'NOT_FOUND' | 'SUPERSEDED' | 'VOID';

export interface ScannedTicket {
  id: string;
  holderName: string;
  tierName: string;
  code: string;
  /** Loyalty perk (Section 4.8): this guest may use the priority line. */
  priority: boolean;
}

export type ScanOutcome =
  | { result: 'VALID'; ticket: ScannedTicket; checkedInAt: string }
  | { result: 'ALREADY_USED'; ticket: ScannedTicket; checkedInAt: string; checkedInBy: string }
  | { result: 'INVALID'; reason: InvalidReason };

/** ALREADY_USED internally also knows which phone let the ticket in (never sent to the client). */
type InternalOutcome = ScanOutcome & { byDeviceId?: string | null };

const LOGGED_RESULT: Record<InvalidReason, CheckInResult> = {
  SIGNATURE: 'INVALID_SIGNATURE',
  STALE: 'STALE_TOKEN',
  WRONG_EVENT: 'WRONG_EVENT',
  NOT_FOUND: 'NOT_FOUND',
  SUPERSEDED: 'STALE_TOKEN',
  VOID: 'VOID',
};

const REASON_FOR_LOGGED: Partial<Record<CheckInResult, InvalidReason>> = {
  INVALID_SIGNATURE: 'SIGNATURE',
  STALE_TOKEN: 'STALE',
  WRONG_EVENT: 'WRONG_EVENT',
  NOT_FOUND: 'NOT_FOUND',
  VOID: 'VOID',
};

/** The holder's loyalty tier, for the priority line. Flagged guests don't get the perk. */
const holderPerk = {
  select: { flaggedAt: true, loyaltyAccount: { select: { tier: { select: { priorityEntry: true } } } } },
} as const;
const hasPriority = (
  holder: {
    flaggedAt: Date | null;
    loyaltyAccount: { tier: { priorityEntry: boolean } | null } | null;
  } | null,
) => Boolean(holder && !holder.flaggedAt && holder.loyaltyAccount?.tier?.priorityEntry);

const ticketInclude = { tier: { select: { name: true } }, holderContact: holderPerk } as const;
type TicketRow = Prisma.TicketGetPayload<{ include: typeof ticketInclude }>;

function view(ticket: TicketRow): ScannedTicket {
  return {
    id: ticket.id,
    holderName: ticket.holderName,
    tierName: ticket.tier.name,
    code: formatTicketCode(ticket.code),
    priority: hasPriority(ticket.holderContact),
  };
}

function publicOutcome(outcome: InternalOutcome): ScanOutcome {
  const { byDeviceId: _drop, ...rest } = outcome;
  return rest as ScanOutcome;
}

// ── Scanning window and access ──

export function scanWindow(event: Pick<Event, 'startsAt' | 'endsAt'>) {
  return {
    opensAt: new Date(event.startsAt.getTime() - SCANNER.opensHoursBefore * HOUR),
    closesAt: new Date(eventEndsAt(event).getTime() + SCANNER.closesHoursAfter * HOUR),
  };
}

async function scannableEvent(
  scanner: Scanner,
  eventId: string,
  now: Date,
  opts: { forSync?: boolean } = {},
): Promise<Event> {
  const event = await prisma.event.findUnique({ where: { id: eventId } });
  if (!event || event.status === 'DRAFT') throw Errors.notFound('Event not found');
  if (scanner.role === 'DOOR_STAFF') {
    const assigned = await prisma.eventStaff.findUnique({
      where: { eventId_userId: { eventId, userId: scanner.userId } },
    });
    if (!assigned) {
      await recordSecurityEvent('ACCESS_DENIED', 'WARN', {
        ip: scanner.meta.ip,
        userId: scanner.userId,
        details: { resource: 'scan', eventId },
      });
      throw Errors.forbidden('You are not on the door team for this party');
    }
  }
  if (event.status === 'CANCELLED') throw new AppError(409, 'SCANNING_CLOSED', 'This party was cancelled');
  const { opensAt, closesAt } = scanWindow(event);
  if (now < opensAt) {
    throw new AppError(
      409,
      'SCANNING_CLOSED',
      `Scanning opens ${SCANNER.opensHoursBefore} hours before the party starts`,
    );
  }
  const closes = opts.forSync ? new Date(closesAt.getTime() + SYNC_GRACE_HOURS * HOUR) : closesAt;
  if (now > closes) throw new AppError(409, 'SCANNING_CLOSED', 'Scanning for this party has closed');
  return event;
}

/** Parties this person can scan now or soon (door staff: only the ones they're assigned to). */
export async function listScannableEvents(scanner: Scanner, now = new Date()) {
  const events = await prisma.event.findMany({
    where: {
      status: { in: ['PUBLISHED', 'SOLD_OUT', 'PAST'] },
      startsAt: { gt: new Date(now.getTime() - 3 * 24 * HOUR) },
      ...(scanner.role === 'DOOR_STAFF' ? { staff: { some: { userId: scanner.userId } } } : {}),
    },
    orderBy: { startsAt: 'asc' },
    take: 20,
  });
  return events
    .map((event) => ({ event, ...scanWindow(event) }))
    .filter(({ closesAt }) => closesAt > now)
    .map(({ event, opensAt, closesAt }) => ({
      id: event.id,
      title: event.title,
      slug: event.slug,
      startsAt: event.startsAt.toISOString(),
      endsAt: eventEndsAt(event).toISOString(),
      scanningOpensAt: opensAt.toISOString(),
      scanningClosesAt: closesAt.toISOString(),
      scanningOpen: now >= opensAt,
    }));
}

// ── Scanner devices ──

/** The phone this session signed in on (bound at login through the device cookie). */
async function sessionDevice(scanner: Scanner): Promise<UserDevice | null> {
  const session = await prisma.session.findUnique({
    where: { id: scanner.sessionId },
    select: { deviceId: true },
  });
  if (!session?.deviceId) return null;
  const device = await prisma.userDevice.findUnique({ where: { id: session.deviceId } });
  return device && device.userId === scanner.userId ? device : null;
}

async function registeredDevice(scanner: Scanner): Promise<UserDevice> {
  const device = await sessionDevice(scanner);
  if (!device?.scannerRegisteredAt) {
    throw new AppError(409, 'DEVICE_NOT_REGISTERED', 'Register this phone as a door scanner first');
  }
  return device;
}

export async function deviceStatus(scanner: Scanner) {
  const device = await sessionDevice(scanner);
  return {
    registered: Boolean(device?.scannerRegisteredAt),
    label: device?.scannerRegisteredAt ? device.label : null,
    canRegister: Boolean(device),
  };
}

export async function registerDevice(scanner: Scanner, label: string) {
  const device = await sessionDevice(scanner);
  if (!device) throw Errors.conflict('Sign out and sign in again on this phone, then register it');
  await prisma.userDevice.update({
    where: { id: device.id },
    data: { label, scannerRegisteredAt: device.scannerRegisteredAt ?? new Date() },
  });
  await writeAudit({
    actor: { type: 'USER', userId: scanner.userId },
    action: 'scanner.device.register',
    entityType: 'UserDevice',
    entityId: device.id,
    before: { label: device.label, registered: Boolean(device.scannerRegisteredAt) },
    after: { label, registered: true },
    meta: scanner.meta,
    deviceId: device.id,
  });
  return { registered: true, label, canRegister: true };
}

// ── Checking a ticket in ──

type Resolved = { ticket: TicketRow; version: number } | { invalid: InvalidReason; ticketId?: string };

async function resolveTicket(
  eventId: string,
  ref: { token?: string | undefined; ticketId?: string | undefined },
  at: Date,
): Promise<Resolved> {
  if (ref.token) {
    const inspection = inspectTicketToken(ref.token, at.getTime());
    if (!inspection.ok) return { invalid: inspection.reason };
    const { claims } = inspection;
    if (claims.eventId !== eventId) return { invalid: 'WRONG_EVENT' };
    const ticket = await prisma.ticket.findUnique({ where: { id: claims.ticketId }, include: ticketInclude });
    if (!ticket || ticket.eventId !== eventId) return { invalid: 'NOT_FOUND' };
    // An old QR after a transfer: the new holder has the current one.
    if (ticket.tokenVersion !== claims.tokenVersion) return { invalid: 'SUPERSEDED', ticketId: ticket.id };
    return { ticket, version: claims.tokenVersion };
  }
  const ticket = await prisma.ticket.findUnique({
    where: { id: ref.ticketId ?? '' },
    include: ticketInclude,
  });
  if (!ticket || ticket.eventId !== eventId) return { invalid: 'NOT_FOUND' };
  return { ticket, version: ticket.tokenVersion };
}

/** "Door 1", or the staff member's first name for check-ins made without a named phone. */
async function whoCheckedIn(ticket: TicketRow): Promise<string> {
  if (ticket.checkedInDevice) {
    const device = await prisma.userDevice.findUnique({
      where: { id: ticket.checkedInDevice },
      select: { label: true },
    });
    if (device?.label) return device.label;
  }
  if (ticket.checkedInById) {
    const user = await prisma.user.findUnique({
      where: { id: ticket.checkedInById },
      select: { name: true },
    });
    if (user) return user.name.split(/\s+/)[0] ?? user.name;
  }
  return 'another scanner';
}

async function alreadyUsed(ticket: TicketRow): Promise<InternalOutcome> {
  return {
    result: 'ALREADY_USED',
    ticket: view(ticket),
    checkedInAt: (ticket.checkedInAt ?? new Date()).toISOString(),
    checkedInBy: await whoCheckedIn(ticket),
    byDeviceId: ticket.checkedInDevice,
  };
}

async function admit(
  resolved: { ticket: TicketRow; version: number },
  scanner: Scanner,
  device: UserDevice,
  at: Date,
): Promise<InternalOutcome> {
  let { ticket } = resolved;
  if (ticket.status === 'VALID') {
    // The single-use guarantee: only one UPDATE can move this ticket from VALID to CHECKED_IN.
    const updated = await prisma.ticket.updateMany({
      where: { id: ticket.id, status: 'VALID', tokenVersion: resolved.version },
      data: {
        status: 'CHECKED_IN',
        checkedInAt: at,
        checkedInById: scanner.userId,
        checkedInDevice: device.id,
      },
    });
    if (updated.count === 1) return { result: 'VALID', ticket: view(ticket), checkedInAt: at.toISOString() };
    // Someone else got there first (or it was transferred a moment ago): look again.
    ticket = await prisma.ticket.findUniqueOrThrow({ where: { id: ticket.id }, include: ticketInclude });
    if (ticket.tokenVersion !== resolved.version) return { result: 'INVALID', reason: 'SUPERSEDED' };
  }
  if (ticket.status === 'CHECKED_IN') return alreadyUsed(ticket);
  return { result: 'INVALID', reason: 'VOID' };
}

interface ScanContext {
  event: Event;
  scanner: Scanner;
  device: UserDevice;
  at: Date;
  offline: boolean;
  clientScanId?: string;
}

async function processScan(
  ctx: ScanContext,
  ref: { token?: string | undefined; ticketId?: string | undefined },
): Promise<InternalOutcome> {
  const resolved = await resolveTicket(ctx.event.id, ref, ctx.at);
  const outcome: InternalOutcome =
    'invalid' in resolved
      ? { result: 'INVALID', reason: resolved.invalid }
      : await admit(resolved, ctx.scanner, ctx.device, ctx.at);
  const ticketId =
    outcome.result === 'INVALID'
      ? 'invalid' in resolved
        ? (resolved.ticketId ?? null)
        : resolved.ticket.id
      : outcome.ticket.id;

  await prisma.checkIn.create({
    data: {
      eventId: ctx.event.id,
      ticketId,
      staffUserId: ctx.scanner.userId,
      deviceId: ctx.device.id,
      result: outcome.result === 'INVALID' ? LOGGED_RESULT[outcome.reason] : outcome.result,
      offline: ctx.offline,
      scannedAt: ctx.at,
      clientScanId: ctx.clientScanId ?? null,
    },
  });

  if (outcome.result === 'VALID' && !('invalid' in resolved)) {
    // A referred guest got in: their referral now counts (Phase 5). Never slows or breaks the door.
    try {
      await enqueue('referral-checkin', { orderId: resolved.ticket.orderId });
      await enqueue('ticket-checked-in', { ticketId: resolved.ticket.id });
    } catch (error) {
      logger.error({ err: error, eventId: ctx.event.id }, 'could not queue the check-in follow-ups');
    }
  }

  if (outcome.result === 'INVALID') {
    await recordSecurityEvent('TICKET_TOKEN_INVALID', 'INFO', {
      ip: ctx.scanner.meta.ip,
      userId: ctx.scanner.userId,
      details: {
        eventId: ctx.event.id,
        reason: outcome.reason,
        deviceId: ctx.device.id,
        offline: ctx.offline,
      },
    });
  }
  if (outcome.result !== 'VALID') {
    try {
      await watchForFraud(ctx, outcome);
    } catch (error) {
      logger.error({ err: error, eventId: ctx.event.id }, 'scan fraud check failed');
    }
  }
  return outcome;
}

export async function checkIn(scanner: Scanner, eventId: string, input: CheckInInput, now = new Date()) {
  const event = await scannableEvent(scanner, eventId, now);
  const device = await registeredDevice(scanner);
  const outcome = await processScan({ event, scanner, device, at: now, offline: false }, input);
  return publicOutcome(outcome);
}

// ── Fraud alerts (Section 3A.2) ──

/** One WhatsApp alert per key (event or ticket) per alert window, even with several API servers. */
async function alertOnce(ctx: ScanContext, key: string, message: string, details: Record<string, unknown>) {
  const since = new Date(Date.now() - SCANNER.fraud.alertEveryMinutes * MINUTE);
  const recent = await prisma.securityEvent.findFirst({
    where: {
      type: 'SCAN_FRAUD_SUSPECTED',
      createdAt: { gte: since },
      details: { path: ['key'], equals: key },
    },
    select: { id: true },
  });
  if (recent) return;
  await recordSecurityEvent('SCAN_FRAUD_SUSPECTED', 'WARN', {
    ip: ctx.scanner.meta.ip,
    userId: ctx.scanner.userId,
    details: { key, eventId: ctx.event.id, deviceId: ctx.device.id, ...details },
  });
  await alertHost('SCAN_FRAUD', message);
}

async function watchForFraud(ctx: ScanContext, outcome: InternalOutcome): Promise<void> {
  const { fraud } = SCANNER;
  if (outcome.result === 'INVALID') {
    const invalid = await prisma.checkIn.count({
      where: {
        eventId: ctx.event.id,
        result: { notIn: ['VALID', 'ALREADY_USED'] },
        createdAt: { gte: new Date(Date.now() - fraud.invalidWindowMinutes * MINUTE) },
      },
    });
    if (invalid >= fraud.invalidBurst) {
      await alertOnce(
        ctx,
        `invalid:${ctx.event.id}`,
        `${invalid} invalid QR codes were scanned at ${ctx.event.title} in the last ${fraud.invalidWindowMinutes} minutes. Someone may be selling fake tickets.`,
        { invalidScans: invalid },
      );
    }
  } else if (outcome.result === 'ALREADY_USED') {
    const repeats = await prisma.checkIn.count({
      where: {
        ticketId: outcome.ticket.id,
        result: 'ALREADY_USED',
        createdAt: { gte: new Date(Date.now() - fraud.repeatWindowMinutes * MINUTE) },
      },
    });
    if (repeats >= fraud.repeatAttempts) {
      await alertOnce(
        ctx,
        `repeat:${outcome.ticket.id}`,
        `Ticket ${outcome.ticket.code} at ${ctx.event.title} was shown ${repeats} more times after it was used. The QR may have been shared or sold twice.`,
        { ticketCode: outcome.ticket.code, attempts: repeats },
      );
    }
  }
}

// ── Manual search, live counts ──

export async function searchTickets(scanner: Scanner, eventId: string, query: string, now = new Date()) {
  await scannableEvent(scanner, eventId, now);
  const q = query.trim();
  const or: Prisma.TicketWhereInput[] = [{ holderName: { contains: q, mode: 'insensitive' } }];
  if (/^SNS-/i.test(q)) or.push({ order: { reference: q.toUpperCase() } });
  const code = normaliseTicketCode(q);
  if (code.length === 10) or.push({ code });
  if (q.replace(/\D/g, '').length >= 7) {
    const phone = normalizePhone(q);
    if (phone) or.push({ holderPhone: phone }, { order: { buyerPhone: phone } });
  }
  const tickets = await prisma.ticket.findMany({
    where: { eventId, OR: or },
    include: ticketInclude,
    orderBy: [{ holderName: 'asc' }, { createdAt: 'asc' }],
    take: 20,
  });
  return tickets.map((t) => ({
    ...view(t),
    status: t.status,
    checkedInAt: t.checkedInAt?.toISOString() ?? null,
    // Door staff see only a masked number, enough to tell two people with the same name apart.
    phone: t.holderPhone ? maskPhone(t.holderPhone) : null,
  }));
}

export async function scanStats(scanner: Scanner, eventId: string, now = new Date()) {
  await scannableEvent(scanner, eventId, now, { forSync: true });
  const [tiers, counts] = await Promise.all([
    prisma.ticketTier.findMany({
      where: { eventId },
      select: { id: true, name: true },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    }),
    prisma.ticket.groupBy({
      by: ['tierId', 'status'],
      where: { eventId, status: { in: ['VALID', 'CHECKED_IN'] } },
      _count: { _all: true },
    }),
  ]);
  const perTier = tiers.map((tier) => {
    const rows = counts.filter((c) => c.tierId === tier.id);
    const checkedIn = rows.find((r) => r.status === 'CHECKED_IN')?._count._all ?? 0;
    const total = rows.reduce((sum, r) => sum + r._count._all, 0);
    return { tierId: tier.id, name: tier.name, checkedIn, total };
  });
  return {
    checkedIn: perTier.reduce((sum, t) => sum + t.checkedIn, 0),
    total: perTier.reduce((sum, t) => sum + t.total, 0),
    tiers: perTier.filter((t) => t.total > 0),
    updatedAt: now.toISOString(),
  };
}

// ── Offline mode ──

/** Ticket ids are stored on the phone only as HMAC(salt, id), with a fresh salt per download. */
export function manifestHash(salt: string, ticketId: string): string {
  return createHmac('sha256', salt).update(ticketId).digest('base64url').slice(0, 22);
}

/** "Adaeze Okafor" → "Adaeze O.": enough to match against ID, without a full name list on the phone. */
export function offlineName(holderName: string): string {
  const parts = holderName.trim().split(/\s+/);
  const first = parts[0] ?? '';
  const last = parts.length > 1 ? `${(parts[parts.length - 1] ?? '').charAt(0).toUpperCase()}.` : '';
  return `${first} ${last}`.trim();
}

export async function offlineManifest(scanner: Scanner, eventId: string, now = new Date()) {
  const event = await scannableEvent(scanner, eventId, now);
  const device = await registeredDevice(scanner);
  const [tiers, tickets] = await Promise.all([
    prisma.ticketTier.findMany({
      where: { eventId },
      select: { id: true, name: true },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    }),
    prisma.ticket.findMany({
      where: { eventId, status: { in: ['VALID', 'CHECKED_IN'] } },
      select: {
        id: true,
        tokenVersion: true,
        status: true,
        tierId: true,
        holderName: true,
        holderContact: holderPerk,
      },
    }),
  ]);
  const tierIndex = new Map(tiers.map((t, i) => [t.id, i]));
  const { closesAt } = scanWindow(event);
  const salt = randomBytes(16).toString('base64url');
  await writeAudit({
    actor: { type: 'USER', userId: scanner.userId },
    action: 'scanner.manifest.download',
    entityType: 'Event',
    entityId: eventId,
    after: { tickets: tickets.length },
    meta: scanner.meta,
    deviceId: device.id,
  });
  return {
    eventId,
    eventTitle: event.title,
    generatedAt: now.toISOString(),
    /** The phone stops letting people in offline after this... */
    scanningClosesAt: closesAt.toISOString(),
    /** ...and deletes the list after this (offline scans can still be synced until then). */
    validUntil: new Date(closesAt.getTime() + SYNC_GRACE_HOURS * HOUR).toISOString(),
    publicKey: ticketPublicKeyBase64,
    rotatingStepSeconds: ROTATING_STEP_SECONDS,
    salt,
    tiers: tiers.map((t) => t.name),
    tickets: tickets.map((t) => ({
      h: manifestHash(salt, t.id),
      v: t.tokenVersion,
      s: t.status === 'CHECKED_IN' ? ('U' as const) : ('V' as const),
      t: tierIndex.get(t.tierId) ?? 0,
      n: offlineName(t.holderName),
      ...(hasPriority(t.holderContact) ? { p: 1 as const } : {}),
    })),
  };
}

async function replay(row: CheckIn): Promise<ScanOutcome> {
  if ((row.result === 'VALID' || row.result === 'ALREADY_USED') && row.ticketId) {
    const ticket = await prisma.ticket.findUnique({ where: { id: row.ticketId }, include: ticketInclude });
    if (ticket) {
      return row.result === 'VALID'
        ? {
            result: 'VALID',
            ticket: view(ticket),
            checkedInAt: (ticket.checkedInAt ?? row.scannedAt).toISOString(),
          }
        : publicOutcome(await alreadyUsed(ticket));
    }
  }
  return { result: 'INVALID', reason: REASON_FOR_LOGGED[row.result] ?? 'NOT_FOUND' };
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

export async function syncOfflineScans(
  scanner: Scanner,
  eventId: string,
  input: SyncInput,
  now = new Date(),
) {
  const event = await scannableEvent(scanner, eventId, now, { forSync: true });
  const device = await registeredDevice(scanner);
  const { opensAt } = scanWindow(event);
  const scans = [...input.scans].sort((a, b) => Date.parse(a.scannedAt) - Date.parse(b.scannedAt));

  const results: (ScanOutcome & { clientScanId: string; conflict: boolean })[] = [];
  const conflicts: string[] = [];
  for (const scan of scans) {
    const existing = await prisma.checkIn.findUnique({
      where: { deviceId_clientScanId: { deviceId: device.id, clientScanId: scan.clientScanId } },
    });
    if (existing) {
      // A retried sync: answer the same way, change nothing.
      results.push({ clientScanId: scan.clientScanId, conflict: false, ...(await replay(existing)) });
      continue;
    }
    // Trust the phone's clock only within reason.
    const scannedAt = new Date(scan.scannedAt);
    const at = scannedAt > now ? now : scannedAt < opensAt ? opensAt : scannedAt;
    let outcome: InternalOutcome;
    try {
      outcome = await processScan(
        { event, scanner, device, at, offline: true, clientScanId: scan.clientScanId },
        scan,
      );
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const row = await prisma.checkIn.findUniqueOrThrow({
        where: { deviceId_clientScanId: { deviceId: device.id, clientScanId: scan.clientScanId } },
      });
      results.push({ clientScanId: scan.clientScanId, conflict: false, ...(await replay(row)) });
      continue;
    }
    // Let in offline here, but another phone had already let the same ticket in: two people may be inside.
    const conflict = outcome.result === 'ALREADY_USED' && outcome.byDeviceId !== device.id;
    if (conflict && outcome.result === 'ALREADY_USED') conflicts.push(outcome.ticket.code);
    results.push({ clientScanId: scan.clientScanId, conflict, ...publicOutcome(outcome) });
  }

  if (conflicts.length > 0) {
    await recordSecurityEvent('SCAN_DUPLICATE_DEVICES', 'WARN', {
      ip: scanner.meta.ip,
      userId: scanner.userId,
      details: { eventId, deviceId: device.id, tickets: conflicts },
    });
    await alertHost(
      'SCAN_FRAUD',
      `${conflicts.length} ticket(s) at ${event.title} were let in on two door phones while offline (${conflicts.slice(0, 5).join(', ')}${conflicts.length > 5 ? '…' : ''}). The same QR may have been used twice.`,
    );
  }
  return {
    results,
    summary: {
      admitted: results.filter((r) => r.result === 'VALID').length,
      alreadyUsed: results.filter((r) => r.result === 'ALREADY_USED').length,
      invalid: results.filter((r) => r.result === 'INVALID').length,
      conflicts: conflicts.length,
    },
  };
}
