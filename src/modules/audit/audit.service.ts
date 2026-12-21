/** Read-only access to the audit log and security events (there is no write/edit/delete API). */
import type { z } from 'zod';
import { prisma } from '../../lib/prisma.js';
import type { auditQuerySchema, securityEventQuerySchema } from './audit.schema.js';

export async function listAuditLog(query: z.output<typeof auditQuerySchema>) {
  const rows = await prisma.auditLog.findMany({
    where: {
      ...(query.action ? { action: query.action } : {}),
      ...(query.actionPrefix && !query.action ? { action: { startsWith: query.actionPrefix } } : {}),
      ...(query.entityType ? { entityType: query.entityType } : {}),
      ...(query.entityId ? { entityId: query.entityId } : {}),
      ...(query.actorUserId ? { actorUserId: query.actorUserId } : {}),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: query.limit + 1,
    ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
  });
  const hasMore = rows.length > query.limit;
  const page = hasMore ? rows.slice(0, query.limit) : rows;
  // Who did it, by name (the activity screen). Staff accounts are never deleted, only disabled.
  const actorIds = [...new Set(page.flatMap((r) => r.actorUserId ?? []))];
  const actors = await prisma.user.findMany({
    where: { id: { in: actorIds } },
    select: { id: true, name: true, role: true },
  });
  const data = page.map((row) => {
    const actor = actors.find((a) => a.id === row.actorUserId);
    return { ...row, actor: actor ? { name: actor.name, role: actor.role } : null };
  });
  return { data, nextCursor: hasMore ? (data.at(-1)?.id ?? null) : null };
}

export async function listSecurityEvents(query: z.output<typeof securityEventQuerySchema>) {
  const rows = await prisma.securityEvent.findMany({
    where: {
      ...(query.type ? { type: query.type } : {}),
      ...(query.severity ? { severity: query.severity } : {}),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: query.limit + 1,
    ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
  });
  const hasMore = rows.length > query.limit;
  const data = hasMore ? rows.slice(0, query.limit) : rows;
  return { data, nextCursor: hasMore ? (data.at(-1)?.id ?? null) : null };
}
