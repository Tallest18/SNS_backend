/**
 * Sessions and rotating refresh tokens.
 *
 * - The refresh token is an opaque 256-bit random string, stored only as a SHA-256 hash, sent in an
 *   httpOnly + Secure + SameSite=Strict cookie scoped to /api/v1/auth.
 * - Every refresh ROTATES the token: the old one is marked used and a new one is issued.
 * - REUSE DETECTION: if a token that was already rotated is presented again, someone has a stolen
 *   copy. We revoke every session of that user/contact and raise a critical security event.
 */
import { randomToken, sha256 } from '../../lib/crypto.js';
import { prisma } from '../../lib/prisma.js';

export type SessionSubject = { kind: 'user'; userId: string } | { kind: 'contact'; contactId: string };

export interface CreateSessionInput {
  subject: SessionSubject;
  ttlDays: number;
  /** Ends the session earlier than `ttlDays` (door staff: after their party). */
  endsBy?: Date;
  ip?: string;
  userAgent?: string;
  deviceId?: string;
  mfaVerified: boolean;
}

export async function createSession(input: CreateSessionInput) {
  const refreshToken = randomToken(32);
  const byTtl = new Date(Date.now() + input.ttlDays * 24 * 60 * 60 * 1000);
  const expiresAt = input.endsBy && input.endsBy < byTtl ? input.endsBy : byTtl;
  const session = await prisma.session.create({
    data: {
      subjectType: input.subject.kind === 'user' ? 'USER' : 'CONTACT',
      userId: input.subject.kind === 'user' ? input.subject.userId : null,
      contactId: input.subject.kind === 'contact' ? input.subject.contactId : null,
      deviceId: input.deviceId ?? null,
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
      mfaVerifiedAt: input.mfaVerified ? new Date() : null,
      expiresAt,
      refreshTokens: { create: { tokenHash: sha256(refreshToken), expiresAt } },
    },
  });
  return { session, refreshToken };
}

export type RotateResult =
  | { ok: true; session: Awaited<ReturnType<typeof createSession>>['session']; refreshToken: string }
  | { ok: false; reason: 'unknown' | 'expired' | 'revoked' }
  | { ok: false; reason: 'reused'; subject: SessionSubject };

function subjectOf(session: { userId: string | null; contactId: string | null }): SessionSubject {
  return session.userId
    ? { kind: 'user', userId: session.userId }
    : { kind: 'contact', contactId: session.contactId ?? '' };
}

export async function rotateRefreshToken(presented: string, ip?: string): Promise<RotateResult> {
  if (presented.length < 32 || presented.length > 128) return { ok: false, reason: 'unknown' };
  const record = await prisma.refreshToken.findUnique({
    where: { tokenHash: sha256(presented) },
    include: { session: true },
  });
  if (!record) return { ok: false, reason: 'unknown' };

  const { session } = record;
  if (record.usedAt) {
    await revokeAllSessions(subjectOf(session), 'refresh_token_reuse');
    return { ok: false, reason: 'reused', subject: subjectOf(session) };
  }
  const now = new Date();
  if (session.revokedAt) return { ok: false, reason: 'revoked' };
  if (record.expiresAt <= now || session.expiresAt <= now) return { ok: false, reason: 'expired' };

  const newToken = randomToken(32);
  const rotated = await prisma.$transaction(async (tx) => {
    // Atomic "mark used": if two requests race with the same token only one wins;
    // the loser is treated as reuse below.
    const marked = await tx.refreshToken.updateMany({
      where: { id: record.id, usedAt: null },
      data: { usedAt: now },
    });
    if (marked.count !== 1) return null;
    await tx.refreshToken.create({
      data: { sessionId: session.id, tokenHash: sha256(newToken), expiresAt: session.expiresAt },
    });
    return tx.session.update({
      where: { id: session.id },
      data: { lastUsedAt: now, ...(ip ? { ip } : {}) },
    });
  });

  if (!rotated) {
    await revokeAllSessions(subjectOf(session), 'refresh_token_reuse');
    return { ok: false, reason: 'reused', subject: subjectOf(session) };
  }
  return { ok: true, session: rotated, refreshToken: newToken };
}

/** Revokes the session that owns this refresh token (logout on this device). */
export async function revokeSessionByRefreshToken(presented: string): Promise<void> {
  if (presented.length < 32 || presented.length > 128) return;
  const record = await prisma.refreshToken.findUnique({ where: { tokenHash: sha256(presented) } });
  if (!record) return;
  await prisma.session.updateMany({
    where: { id: record.sessionId, revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: 'logout' },
  });
}

/** "Log out all devices", password changes, account disabling, token theft. */
export async function revokeAllSessions(
  subject: SessionSubject,
  reason: string,
  options: { exceptSessionId?: string } = {},
): Promise<number> {
  const result = await prisma.session.updateMany({
    where: {
      ...(subject.kind === 'user' ? { userId: subject.userId } : { contactId: subject.contactId }),
      revokedAt: null,
      ...(options.exceptSessionId ? { id: { not: options.exceptSessionId } } : {}),
    },
    data: { revokedAt: new Date(), revokedReason: reason },
  });
  return result.count;
}
