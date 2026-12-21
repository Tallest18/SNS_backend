/**
 * Staff authentication: password → (2FA enrollment | 2FA challenge) → session.
 *
 *   POST /auth/login            email + password
 *     ├─ DOOR_STAFF / PROMOTER  → session issued (status OK)
 *     ├─ OWNER / ADMIN, 2FA set → { status: MFA_REQUIRED, mfaToken }        → POST /auth/2fa/verify
 *     └─ OWNER / ADMIN, no 2FA  → { status: MFA_ENROLLMENT_REQUIRED, ... }  → POST /auth/2fa/enroll/*
 *
 * Failed passwords AND failed 2FA codes count towards the account lockout.
 */
import QRCode from 'qrcode';
import { LOGIN_LOCKOUT, SCANNER } from '../../config/constants.js';
import { env } from '../../config/env.js';
import { ROLE_PERMISSIONS, roleRequires2fa } from '../../config/roles.js';
import type { User } from '../../generated/prisma/client.js';
import { writeAudit } from '../../lib/audit.js';
import { decryptSecret, randomToken, sha256 } from '../../lib/crypto.js';
import { AppError, Errors } from '../../lib/errors.js';
import { alertHost } from '../../lib/host-alerts.js';
import { maskEmail } from '../../lib/phone.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import { recordSecurityEvent } from '../../lib/security-events.js';
import type { AuthContext } from '../../types/express.js';
import { eventEndsAt } from '../events/events-public.service.js';
import type { ChangePasswordInput, LoginInput, MfaVerifyInput } from './auth.schema.js';
import { getDummyHash, hashPassword, verifyPassword } from './password.js';
import { createSession, revokeAllSessions, rotateRefreshToken, type SessionSubject } from './sessions.js';
import { signAccessToken, signPurposeToken, verifyPurposeToken } from './tokens.js';
import {
  consumeRecoveryCode,
  consumeTotp,
  encryptTotpSecret,
  generateTotpSecret,
  matchTotpStep,
  regenerateRecoveryCodes,
  totpProvisioningUri,
} from './totp.js';

const MFA_TOKEN_TTL_SECONDS = 5 * 60;
const ENROLLMENT_TOKEN_TTL_SECONDS = 15 * 60;

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: User['role'];
  permissions: readonly string[];
  twoFactorEnabled: boolean;
}

export function toPublicUser(user: User): PublicUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    permissions: ROLE_PERMISSIONS[user.role],
    twoFactorEnabled: Boolean(user.totpEnabledAt),
  };
}

export interface IssuedSession {
  accessToken: string;
  accessTokenExpiresAt: Date;
  refreshToken: string;
  csrfToken: string;
  sessionExpiresAt: Date;
}

export type LoginResult =
  | ({ status: 'OK'; user: PublicUser } & IssuedSession)
  | { status: 'MFA_REQUIRED'; mfaToken: string }
  | { status: 'MFA_ENROLLMENT_REQUIRED'; enrollmentToken: string };

// ───────────────────────────── helpers ─────────────────────────────

function secondsUntil(date: Date): number {
  return Math.max(1, Math.ceil((date.getTime() - Date.now()) / 1000));
}

function assertUsable(user: User, meta: RequestMeta): void {
  if (user.lockedUntil && user.lockedUntil > new Date()) {
    void recordSecurityEvent('LOGIN_BLOCKED_LOCKED', 'INFO', { ip: meta.ip, userId: user.id });
    throw Errors.accountLocked(secondsUntil(user.lockedUntil));
  }
  if (user.status === 'DISABLED') throw Errors.accountDisabled();
  if (user.status !== 'ACTIVE' || !user.passwordHash) throw Errors.invalidCredentials();
}

/** Counts a failed password/2FA attempt; locks the account after too many. */
async function registerFailure(
  user: User,
  meta: RequestMeta,
  reason: 'password' | 'totp' | 'recovery',
): Promise<void> {
  const updated = await prisma.user.update({
    where: { id: user.id },
    data: { failedLoginCount: { increment: 1 } },
    select: { failedLoginCount: true },
  });
  await recordSecurityEvent(reason === 'password' ? 'LOGIN_FAILED' : 'MFA_FAILED', 'INFO', {
    ip: meta.ip,
    userId: user.id,
    details: { reason, failedCount: updated.failedLoginCount },
  });

  if (updated.failedLoginCount >= LOGIN_LOCKOUT.maxFailedAttempts) {
    const lockedUntil = new Date(Date.now() + LOGIN_LOCKOUT.lockMinutes * 60 * 1000);
    await prisma.user.update({ where: { id: user.id }, data: { lockedUntil, failedLoginCount: 0 } });
    await recordSecurityEvent('ACCOUNT_LOCKED', 'WARN', { ip: meta.ip, userId: user.id });
    if (roleRequires2fa(user.role)) {
      await alertHost(
        'ACCOUNT_LOCKED',
        `${user.role} account ${maskEmail(user.email)} was locked for ${LOGIN_LOCKOUT.lockMinutes} min after repeated failed sign-in attempts.`,
      );
    }
  }
}

/**
 * Door staff sessions last until a few hours after the last party they're assigned to (or a few
 * hours if nothing is coming up), so a lost scanner phone stops working on its own.
 */
export async function doorStaffSessionEnd(userId: string, now = new Date()): Promise<Date> {
  const assignments = await prisma.eventStaff.findMany({
    where: { userId, event: { status: { not: 'CANCELLED' } } },
    select: { event: { select: { startsAt: true, endsAt: true } } },
  });
  const ends = assignments
    .map(({ event }) => eventEndsAt(event).getTime() + SCANNER.sessionGraceHours * 3_600_000)
    .filter((end) => end > now.getTime());
  return new Date(ends.length > 0 ? Math.max(...ends) : now.getTime() + SCANNER.idleSessionHours * 3_600_000);
}

/** Records the device; returns whether it's new for this user. */
async function trackDevice(user: User, meta: RequestMeta): Promise<{ deviceId?: string; isNew: boolean }> {
  if (!meta.deviceHash) return { isNew: false };
  const existing = await prisma.userDevice.findUnique({
    where: { userId_deviceHash: { userId: user.id, deviceHash: meta.deviceHash } },
  });
  if (existing) {
    await prisma.userDevice.update({
      where: { id: existing.id },
      data: { lastSeenAt: new Date(), lastIp: meta.ip, userAgent: meta.userAgent ?? existing.userAgent },
    });
    return { deviceId: existing.id, isNew: false };
  }
  const created = await prisma.userDevice.create({
    data: {
      userId: user.id,
      deviceHash: meta.deviceHash,
      userAgent: meta.userAgent ?? null,
      firstIp: meta.ip,
      lastIp: meta.ip,
    },
  });
  return { deviceId: created.id, isNew: true };
}

async function issueStaffSession(
  user: User,
  meta: RequestMeta,
  opts: { mfa: boolean },
): Promise<IssuedSession> {
  const device = await trackDevice(user, meta);
  // Alert on a new device for privileged accounts (not on the very first login ever).
  if (device.isNew && roleRequires2fa(user.role) && user.lastLoginAt) {
    await recordSecurityEvent('NEW_DEVICE_LOGIN', 'WARN', {
      ip: meta.ip,
      userId: user.id,
      details: { userAgent: meta.userAgent?.slice(0, 120) ?? null },
    });
    await alertHost(
      'NEW_DEVICE_LOGIN',
      `${user.role} ${maskEmail(user.email)} signed in from a new device (IP ${meta.ip}).`,
    );
  }

  const { session, refreshToken } = await createSession({
    subject: { kind: 'user', userId: user.id },
    ttlDays: env.STAFF_SESSION_TTL_DAYS,
    // Scanner sessions expire after the party (Section 3A.2).
    ...(user.role === 'DOOR_STAFF' ? { endsBy: await doorStaffSessionEnd(user.id) } : {}),
    ip: meta.ip,
    ...(meta.userAgent ? { userAgent: meta.userAgent } : {}),
    ...(device.deviceId ? { deviceId: device.deviceId } : {}),
    mfaVerified: opts.mfa,
  });
  await prisma.user.update({
    where: { id: user.id },
    data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: new Date() },
  });
  await writeAudit({
    actor: { type: 'USER', userId: user.id },
    action: 'auth.login',
    entityType: 'User',
    entityId: user.id,
    after: { mfa: opts.mfa, newDevice: device.isNew },
    meta,
    ...(device.deviceId ? { deviceId: device.deviceId } : {}),
  });

  const access = await signAccessToken({
    sub: user.id,
    sid: session.id,
    kind: 'user',
    role: user.role,
    // Completing 2FA counts as a fresh step-up confirmation.
    ...(opts.mfa ? { sua: Math.floor(Date.now() / 1000) } : {}),
  });
  return {
    accessToken: access.token,
    accessTokenExpiresAt: access.expiresAt,
    refreshToken,
    csrfToken: randomToken(24),
    sessionExpiresAt: session.expiresAt,
  };
}

// ───────────────────────────── login & 2FA ─────────────────────────────

export async function login(input: LoginInput, meta: RequestMeta): Promise<LoginResult> {
  const user = await prisma.user.findUnique({ where: { email: input.email } });
  if (!user?.passwordHash) {
    // Same work and same answer as a wrong password: no account enumeration.
    await verifyPassword(await getDummyHash(), input.password);
    await recordSecurityEvent('LOGIN_FAILED', 'INFO', {
      ip: meta.ip,
      details: { reason: 'unknown_account' },
    });
    throw Errors.invalidCredentials();
  }

  if (user.lockedUntil && user.lockedUntil > new Date()) {
    await recordSecurityEvent('LOGIN_BLOCKED_LOCKED', 'INFO', { ip: meta.ip, userId: user.id });
    throw Errors.accountLocked(secondsUntil(user.lockedUntil));
  }

  if (!(await verifyPassword(user.passwordHash, input.password))) {
    await registerFailure(user, meta, 'password');
    throw Errors.invalidCredentials();
  }
  assertUsable(user, meta);

  if (roleRequires2fa(user.role)) {
    if (!user.totpEnabledAt) {
      return {
        status: 'MFA_ENROLLMENT_REQUIRED',
        enrollmentToken: await signPurposeToken(
          'mfa-enroll',
          user.id,
          ENROLLMENT_TOKEN_TTL_SECONDS,
          meta.deviceHash,
        ),
      };
    }
    return {
      status: 'MFA_REQUIRED',
      mfaToken: await signPurposeToken('mfa', user.id, MFA_TOKEN_TTL_SECONDS, meta.deviceHash),
    };
  }

  const session = await issueStaffSession(user, meta, { mfa: false });
  return { status: 'OK', user: toPublicUser(user), ...session };
}

export async function verifyMfa(
  input: MfaVerifyInput,
  meta: RequestMeta,
): Promise<{ user: PublicUser } & IssuedSession> {
  const userId = await verifyPurposeToken(input.mfaToken, 'mfa', meta.deviceHash);
  if (!userId) throw Errors.mfaInvalid('Your sign-in attempt expired. Please start again.');
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw Errors.mfaInvalid();
  assertUsable(user, meta);

  if (input.code) {
    if (!(await consumeTotp(user, input.code))) {
      await registerFailure(user, meta, 'totp');
      throw Errors.mfaInvalid();
    }
  } else if (input.recoveryCode) {
    if (!(await consumeRecoveryCode(user.id, input.recoveryCode))) {
      await registerFailure(user, meta, 'recovery');
      throw Errors.mfaInvalid();
    }
    const remaining = await prisma.recoveryCode.count({ where: { userId: user.id, usedAt: null } });
    await recordSecurityEvent('RECOVERY_CODE_USED', 'WARN', {
      ip: meta.ip,
      userId: user.id,
      details: { remaining },
    });
    await alertHost(
      'RECOVERY_CODE_USED',
      `${maskEmail(user.email)} signed in with a 2FA recovery code (${remaining} left).`,
    );
  }

  const session = await issueStaffSession(user, meta, { mfa: true });
  return { user: toPublicUser(user), ...session };
}

export async function startEnrollment(
  enrollmentToken: string,
  meta: RequestMeta,
): Promise<{ secret: string; otpauthUrl: string; qrCodeDataUrl: string }> {
  const userId = await verifyPurposeToken(enrollmentToken, 'mfa-enroll', meta.deviceHash);
  if (!userId) throw Errors.unauthenticated('Your sign-in attempt expired. Please start again.');
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw Errors.unauthenticated();
  assertUsable(user, meta);
  if (user.totpEnabledAt) throw Errors.conflict('Two-factor authentication is already set up');

  // Pending secret: only becomes active once a valid code confirms it.
  const secret = generateTotpSecret();
  await prisma.user.update({ where: { id: user.id }, data: { totpSecretEnc: encryptTotpSecret(secret) } });
  const otpauthUrl = totpProvisioningUri(secret, user.email);
  return { secret, otpauthUrl, qrCodeDataUrl: await QRCode.toDataURL(otpauthUrl, { margin: 1, width: 240 }) };
}

export async function confirmEnrollment(
  enrollmentToken: string,
  code: string,
  meta: RequestMeta,
): Promise<{ user: PublicUser; recoveryCodes: string[] } & IssuedSession> {
  const userId = await verifyPurposeToken(enrollmentToken, 'mfa-enroll', meta.deviceHash);
  if (!userId) throw Errors.unauthenticated('Your sign-in attempt expired. Please start again.');
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw Errors.unauthenticated();
  assertUsable(user, meta);
  if (user.totpEnabledAt) throw Errors.conflict('Two-factor authentication is already set up');
  if (!user.totpSecretEnc) throw Errors.badRequest('Start 2FA setup first');

  const step = matchTotpStep(decryptSecret(user.totpSecretEnc), code);
  if (step === null) {
    await registerFailure(user, meta, 'totp');
    throw Errors.mfaInvalid('That code is incorrect. Check the time on your phone and try again.');
  }
  const enabled = await prisma.user.update({
    where: { id: user.id },
    data: { totpEnabledAt: new Date(), totpLastUsedStep: step },
  });
  const recoveryCodes = await regenerateRecoveryCodes(user.id);
  await writeAudit({
    actor: { type: 'USER', userId: user.id },
    action: 'auth.2fa_enabled',
    entityType: 'User',
    entityId: user.id,
    meta,
  });
  const session = await issueStaffSession(enabled, meta, { mfa: true });
  return { user: toPublicUser(enabled), recoveryCodes, ...session };
}

/** Fresh 2FA confirmation for sensitive actions. Returns a new access token carrying the step-up. */
export async function stepUp(
  auth: Extract<AuthContext, { kind: 'user' }>,
  code: string,
  meta: RequestMeta,
): Promise<{ accessToken: string; accessTokenExpiresAt: Date }> {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: auth.userId } });
  if (!user.totpEnabledAt) {
    throw new AppError(403, 'MFA_ENROLLMENT_REQUIRED', 'Set up two-factor authentication first');
  }
  if (!(await consumeTotp(user, code))) {
    await registerFailure(user, meta, 'totp');
    throw Errors.mfaInvalid();
  }
  await writeAudit({ actor: { type: 'USER', userId: user.id }, action: 'auth.step_up', meta });
  const access = await signAccessToken({
    sub: user.id,
    sid: auth.sessionId,
    kind: 'user',
    role: user.role,
    sua: Math.floor(Date.now() / 1000),
  });
  return { accessToken: access.token, accessTokenExpiresAt: access.expiresAt };
}

// ───────────────────────────── sessions ─────────────────────────────

export type RefreshResult = IssuedSession & { subject: SessionSubject; user?: PublicUser };

export async function refresh(presentedToken: string | undefined, meta: RequestMeta): Promise<RefreshResult> {
  if (!presentedToken) throw Errors.unauthenticated();
  const result = await rotateRefreshToken(presentedToken, meta.ip);

  if (!result.ok) {
    if (result.reason === 'reused') {
      const subject = result.subject;
      await recordSecurityEvent('REFRESH_TOKEN_REUSE', 'CRITICAL', {
        ip: meta.ip,
        ...(subject.kind === 'user' ? { userId: subject.userId } : { contactId: subject.contactId }),
      });
      if (subject.kind === 'user') {
        await alertHost(
          'TOKEN_THEFT',
          'A staff sign-in token was reused, which can mean it was stolen. All of that account’s sessions were signed out.',
        );
      }
    }
    throw Errors.unauthenticated('Your session has ended. Please sign in again.');
  }

  const { session, refreshToken } = result;
  const csrfToken = randomToken(24);

  if (session.userId) {
    const user = await prisma.user.findUnique({ where: { id: session.userId } });
    if (!user || user.status !== 'ACTIVE' || (roleRequires2fa(user.role) && !session.mfaVerifiedAt)) {
      await revokeAllSessions({ kind: 'user', userId: session.userId }, 'refresh_denied');
      throw Errors.unauthenticated('Please sign in again.');
    }
    const access = await signAccessToken({ sub: user.id, sid: session.id, kind: 'user', role: user.role });
    return {
      subject: { kind: 'user', userId: user.id },
      user: toPublicUser(user),
      accessToken: access.token,
      accessTokenExpiresAt: access.expiresAt,
      refreshToken,
      csrfToken,
      sessionExpiresAt: session.expiresAt,
    };
  }

  const contactId = session.contactId ?? '';
  const access = await signAccessToken({ sub: contactId, sid: session.id, kind: 'contact' });
  return {
    subject: { kind: 'contact', contactId },
    accessToken: access.token,
    accessTokenExpiresAt: access.expiresAt,
    refreshToken,
    csrfToken,
    sessionExpiresAt: session.expiresAt,
  };
}

export async function logoutAll(auth: AuthContext, meta: RequestMeta): Promise<void> {
  const subject: SessionSubject =
    auth.kind === 'user'
      ? { kind: 'user', userId: auth.userId }
      : { kind: 'contact', contactId: auth.contactId };
  const count = await revokeAllSessions(subject, 'logout_all');
  await writeAudit({
    actor:
      auth.kind === 'user'
        ? { type: 'USER', userId: auth.userId }
        : { type: 'CONTACT', contactId: auth.contactId },
    action: 'auth.logout_all',
    after: { sessionsRevoked: count },
    meta,
  });
}

export async function changePassword(
  auth: Extract<AuthContext, { kind: 'user' }>,
  input: ChangePasswordInput,
  meta: RequestMeta,
): Promise<void> {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: auth.userId } });
  if (!user.passwordHash || !(await verifyPassword(user.passwordHash, input.currentPassword))) {
    await registerFailure(user, meta, 'password');
    throw Errors.invalidCredentials();
  }
  await prisma.user.update({
    where: { id: user.id },
    data: { passwordHash: await hashPassword(input.newPassword), passwordChangedAt: new Date() },
  });
  // Keep this device signed in; sign out everywhere else.
  await revokeAllSessions({ kind: 'user', userId: user.id }, 'password_changed', {
    exceptSessionId: auth.sessionId,
  });
  await writeAudit({ actor: { type: 'USER', userId: user.id }, action: 'auth.password_changed', meta });
}

/** A new staff member sets their password from the single-use invite link. */
export async function acceptInvite(
  token: string,
  password: string,
  meta: RequestMeta,
): Promise<{ email: string }> {
  const user = await prisma.user.findUnique({ where: { inviteTokenHash: sha256(token) } });
  if (!user || user.status !== 'INVITED' || !user.inviteExpiresAt || user.inviteExpiresAt <= new Date()) {
    await recordSecurityEvent('INVITE_TOKEN_INVALID', 'INFO', { ip: meta.ip });
    throw Errors.badRequest('This invite link is invalid or has expired. Ask the host for a new one.');
  }
  const updated = await prisma.user.updateMany({
    where: { id: user.id, inviteTokenHash: user.inviteTokenHash, status: 'INVITED' },
    data: {
      passwordHash: await hashPassword(password),
      passwordChangedAt: new Date(),
      status: 'ACTIVE',
      inviteTokenHash: null,
      inviteExpiresAt: null,
    },
  });
  if (updated.count !== 1) throw Errors.badRequest('This invite link has already been used.');
  await writeAudit({
    actor: { type: 'USER', userId: user.id },
    action: 'staff.invite_accepted',
    entityType: 'User',
    entityId: user.id,
    meta,
  });
  return { email: user.email };
}

export async function getMe(auth: AuthContext) {
  if (auth.kind === 'user') {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: auth.userId } });
    return { kind: 'user' as const, user: toPublicUser(user) };
  }
  const contact = await prisma.contact.findUniqueOrThrow({
    where: { id: auth.contactId },
    select: { id: true, firstName: true, lastName: true, phone: true, email: true },
  });
  return { kind: 'contact' as const, contact };
}
