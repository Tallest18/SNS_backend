/**
 * Staff management (Owner only). Every change is audit-logged with before/after values, needs a
 * fresh 2FA step-up (enforced in routes), and privileged changes alert the host on WhatsApp.
 *
 * Rules:
 *  - OWNER accounts can't be created, edited or disabled through the API (prevents privilege
 *    escalation and accidental self-lockout). The Owner is created by the seed / ops runbook.
 *  - New staff get a single-use invite link (72h) to set their own password. Admins then enrol 2FA.
 *  - Disabling someone or changing their role signs them out everywhere immediately.
 */
import { env } from '../../config/env.js';
import type { User } from '../../generated/prisma/client.js';
import { writeAudit } from '../../lib/audit.js';
import { randomToken, sha256 } from '../../lib/crypto.js';
import { Errors } from '../../lib/errors.js';
import { alertHost } from '../../lib/host-alerts.js';
import { maskEmail, maskPhone } from '../../lib/phone.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import { recordSecurityEvent } from '../../lib/security-events.js';
import { revokeAllSessions } from '../auth/sessions.js';
import type { StaffCreateInput, StaffUpdateInput } from './staff.schema.js';

const INVITE_TTL_HOURS = 72;

export function toStaffView(user: User) {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    phone: user.phone ? maskPhone(user.phone) : null,
    role: user.role,
    status: user.status,
    twoFactorEnabled: Boolean(user.totpEnabledAt),
    lastLoginAt: user.lastLoginAt?.toISOString() ?? null,
    lockedUntil: user.lockedUntil?.toISOString() ?? null,
    createdAt: user.createdAt.toISOString(),
  };
}

/** Snapshot for the audit log (no secrets: scrubForAudit removes them too). */
function auditSnapshot(user: User) {
  return { email: user.email, name: user.name, role: user.role, status: user.status };
}

export async function listStaff() {
  const users = await prisma.user.findMany({ orderBy: [{ role: 'asc' }, { createdAt: 'asc' }] });
  return users.map(toStaffView);
}

export async function createStaff(actorId: string, input: StaffCreateInput, meta: RequestMeta) {
  const existing = await prisma.user.findUnique({ where: { email: input.email } });
  if (existing) throw Errors.conflict('A staff account with that email already exists');

  const inviteToken = randomToken(32);
  const user = await prisma.$transaction(async (tx) => {
    const created = await tx.user.create({
      data: {
        email: input.email,
        name: input.name,
        phone: input.phone ?? null,
        role: input.role,
        status: 'INVITED',
        inviteTokenHash: sha256(inviteToken),
        inviteExpiresAt: new Date(Date.now() + INVITE_TTL_HOURS * 60 * 60 * 1000),
      },
    });
    if (input.role === 'PROMOTER') {
      await tx.promoter.create({ data: { userId: created.id, displayName: input.name } });
    }
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: 'staff.create',
        entityType: 'User',
        entityId: created.id,
        after: auditSnapshot(created),
        meta,
      },
      tx,
    );
    return created;
  });

  if (input.role === 'ADMIN') {
    await recordSecurityEvent('STAFF_PRIVILEGE_CHANGE', 'WARN', {
      ip: meta.ip,
      userId: actorId,
      details: { targetUserId: user.id, newRole: 'ADMIN' },
    });
    await alertHost('STAFF_CHANGE', `New ADMIN account invited: ${maskEmail(user.email)}.`);
  }

  return {
    staff: toStaffView(user),
    // Shown once. The host shares it privately (e.g. WhatsApp DM) with the new staff member.
    inviteUrl: `${env.WEB_BASE_URL}/admin/invite/${inviteToken}`,
    inviteExpiresAt: user.inviteExpiresAt?.toISOString() ?? null,
  };
}

async function loadEditable(id: string): Promise<User> {
  const user = await prisma.user.findUnique({ where: { id } });
  if (!user) throw Errors.notFound('Staff member not found');
  if (user.role === 'OWNER') throw Errors.forbidden('The Owner account cannot be changed here');
  return user;
}

export async function updateStaff(actorId: string, id: string, input: StaffUpdateInput, meta: RequestMeta) {
  const before = await loadEditable(id);
  if (input.status === 'ACTIVE' && before.status === 'INVITED') {
    throw Errors.badRequest('This person has not accepted their invite yet');
  }

  const after = await prisma.$transaction(async (tx) => {
    const updated = await tx.user.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.phone !== undefined ? { phone: input.phone } : {}),
        ...(input.role !== undefined ? { role: input.role } : {}),
        ...(input.status !== undefined ? { status: input.status } : {}),
      },
    });
    if (updated.role === 'PROMOTER') {
      await tx.promoter.upsert({
        where: { userId: id },
        update: { isActive: updated.status !== 'DISABLED' },
        create: { userId: id, displayName: updated.name },
      });
    }
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: 'staff.update',
        entityType: 'User',
        entityId: id,
        before: auditSnapshot(before),
        after: auditSnapshot(updated),
        meta,
      },
      tx,
    );
    return updated;
  });

  const roleChanged = before.role !== after.role;
  const disabled = before.status !== 'DISABLED' && after.status === 'DISABLED';
  if (roleChanged || disabled) {
    await revokeAllSessions({ kind: 'user', userId: id }, disabled ? 'account_disabled' : 'role_changed');
  }
  if (roleChanged) {
    await recordSecurityEvent('STAFF_PRIVILEGE_CHANGE', 'WARN', {
      ip: meta.ip,
      userId: actorId,
      details: { targetUserId: id, from: before.role, to: after.role },
    });
    if (after.role === 'ADMIN' || before.role === 'ADMIN') {
      await alertHost(
        'STAFF_CHANGE',
        `${maskEmail(after.email)} role changed: ${before.role} → ${after.role}.`,
      );
    }
  }
  return toStaffView(after);
}

export async function revokeStaffSessions(actorId: string, id: string, meta: RequestMeta) {
  await loadEditable(id);
  const count = await revokeAllSessions({ kind: 'user', userId: id }, 'revoked_by_owner');
  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: 'staff.sessions_revoked',
    entityType: 'User',
    entityId: id,
    after: { sessionsRevoked: count },
    meta,
  });
  return { sessionsRevoked: count };
}
