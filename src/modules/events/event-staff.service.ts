/**
 * Door team per party (Phase 4). Door staff can only scan the parties they're assigned to, so this
 * list is also an access-control list: every change is audited.
 */
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { maskEmail } from '../../lib/phone.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';

async function requireEvent(eventId: string) {
  const event = await prisma.event.findUnique({ where: { id: eventId }, select: { id: true, title: true } });
  if (!event) throw Errors.notFound('Event not found');
  return event;
}

export async function listEventStaff(eventId: string) {
  await requireEvent(eventId);
  const [assigned, doorStaff] = await Promise.all([
    prisma.eventStaff.findMany({
      where: { eventId },
      include: { user: { select: { id: true, name: true, email: true, status: true } } },
      orderBy: { createdAt: 'asc' },
    }),
    prisma.user.findMany({
      where: { role: 'DOOR_STAFF', status: 'ACTIVE' },
      select: { id: true, name: true, email: true },
      orderBy: { name: 'asc' },
    }),
  ]);
  const assignedIds = new Set(assigned.map((a) => a.userId));
  const lastScans = await prisma.checkIn.groupBy({
    by: ['staffUserId'],
    where: { eventId, staffUserId: { in: [...assignedIds] } },
    _max: { createdAt: true },
    _count: { _all: true },
  });
  return {
    assigned: assigned.map((a) => {
      const scans = lastScans.find((s) => s.staffUserId === a.userId);
      return {
        userId: a.userId,
        name: a.user.name,
        email: maskEmail(a.user.email),
        active: a.user.status === 'ACTIVE',
        assignedAt: a.createdAt.toISOString(),
        scans: scans?._count._all ?? 0,
        lastScanAt: scans?._max.createdAt?.toISOString() ?? null,
      };
    }),
    available: doorStaff
      .filter((u) => !assignedIds.has(u.id))
      .map((u) => ({ userId: u.id, name: u.name, email: maskEmail(u.email) })),
  };
}

export async function assignStaff(eventId: string, userId: string, actorId: string, meta: RequestMeta) {
  const event = await requireEvent(eventId);
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { id: true, role: true, status: true },
  });
  if (!user || user.role !== 'DOOR_STAFF') {
    throw Errors.badRequest('Only door staff accounts can be added to the door team');
  }
  if (user.status !== 'ACTIVE') throw Errors.badRequest('That account is not active');
  const existing = await prisma.eventStaff.findUnique({ where: { eventId_userId: { eventId, userId } } });
  if (!existing) {
    await prisma.eventStaff.create({ data: { eventId, userId, assignedById: actorId } });
    await writeAudit({
      actor: { type: 'USER', userId: actorId },
      action: 'event.staff.assign',
      entityType: 'Event',
      entityId: eventId,
      after: { userId, event: event.title },
      meta,
    });
  }
  return listEventStaff(eventId);
}

export async function unassignStaff(eventId: string, userId: string, actorId: string, meta: RequestMeta) {
  const event = await requireEvent(eventId);
  const removed = await prisma.eventStaff.deleteMany({ where: { eventId, userId } });
  if (removed.count > 0) {
    await writeAudit({
      actor: { type: 'USER', userId: actorId },
      action: 'event.staff.unassign',
      entityType: 'Event',
      entityId: eventId,
      before: { userId, event: event.title },
      meta,
    });
  }
  return listEventStaff(eventId);
}
