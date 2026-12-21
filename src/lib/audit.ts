/**
 * Append-only audit log: who did what, when, from which IP/device, with before/after values.
 *
 * The app only ever INSERTs. A database trigger (migration `integrity_guards`) rejects UPDATE,
 * DELETE and TRUNCATE on the AuditLog table, so even a bug or a compromised app can't rewrite history.
 */
import type { Prisma } from '../generated/prisma/client.js';
import { logger } from './logger.js';
import { prisma, type Db } from './prisma.js';
import type { RequestMeta } from './request.js';

export type AuditActor =
  { type: 'USER'; userId: string } | { type: 'CONTACT'; contactId: string } | { type: 'SYSTEM' };

export interface AuditEntry {
  actor: AuditActor;
  /** Dotted action name, e.g. "staff.create". */
  action: string;
  entityType?: string;
  entityId?: string;
  before?: unknown;
  after?: unknown;
  reason?: string;
  meta?: RequestMeta;
  deviceId?: string;
}

/** Keys that must never be written to the audit log, at any depth. */
const SECRET_KEY_PATTERN = /password|secret|token|hash|totp|recovery/i;

/** Removes secrets from before/after snapshots. */
export function scrubForAudit(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(scrubForAudit);
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_PATTERN.test(key)) continue;
      out[key] = scrubForAudit(inner);
    }
    return out;
  }
  return value;
}

function toJson(value: unknown): Prisma.InputJsonValue | undefined {
  if (value === undefined) return undefined;
  return scrubForAudit(value) as Prisma.InputJsonValue;
}

/**
 * Writes an audit entry. Pass a transaction client to make the audit row part of the same
 * transaction as the change it records.
 */
export async function writeAudit(entry: AuditEntry, db: Db = prisma): Promise<void> {
  const before = toJson(entry.before);
  const after = toJson(entry.after);
  await db.auditLog.create({
    data: {
      actorType: entry.actor.type,
      actorUserId: entry.actor.type === 'USER' ? entry.actor.userId : null,
      actorContactId: entry.actor.type === 'CONTACT' ? entry.actor.contactId : null,
      action: entry.action,
      entityType: entry.entityType ?? null,
      entityId: entry.entityId ?? null,
      ...(before !== undefined ? { before } : {}),
      ...(after !== undefined ? { after } : {}),
      reason: entry.reason ?? null,
      ip: entry.meta?.ip ?? null,
      userAgent: entry.meta?.userAgent ?? null,
      deviceId: entry.deviceId ?? null,
    },
  });
  logger.info({ audit: entry.action, entityType: entry.entityType, entityId: entry.entityId }, 'audit');
}
