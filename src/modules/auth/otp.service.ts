/**
 * Attendee login with a one-time password sent by WhatsApp, SMS or email (Section 3A.4).
 *
 * - 6 random digits, stored only as HMAC(pepper, challengeId:code).
 * - Expires in 5 minutes; max 5 attempts, then the challenge is burned.
 * - Requesting a new code invalidates the previous one.
 * - Per-destination limits (3 per 15 min, 10 per day) are enforced here, in the database; per-IP
 *   limits and Turnstile are enforced in front of the route.
 * - SMS/WhatsApp cost-draining defence: codes are only SENT to numbers/emails that already belong
 *   to an SNS contact. The response is identical either way (no account enumeration), and the
 *   send happens in a background job so response timing doesn't reveal it either.
 */
import { randomUUID } from 'node:crypto';
import { OTP_RULES } from '../../config/constants.js';
import { env } from '../../config/env.js';
import { enqueue } from '../../jobs/queue.js';
import { writeAudit } from '../../lib/audit.js';
import { pepperedHash, randomDigits, safeEqual, sealJson } from '../../lib/crypto.js';
import { AppError, Errors } from '../../lib/errors.js';
import { destinationHash } from '../../lib/messaging.js';
import { maskEmail, maskPhone } from '../../lib/phone.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import { recordSecurityEvent } from '../../lib/security-events.js';
import type { OtpRequestInput, OtpVerifyInput } from './auth.schema.js';
import { createSession } from './sessions.js';
import { signAccessToken } from './tokens.js';

export interface OtpDelivery {
  channel: 'WHATSAPP' | 'SMS' | 'EMAIL';
  destination: string;
  code: string;
  contactId?: string;
}

export function otpMessageText(code: string): string {
  return `Your SNS login code is ${code}. It expires in 5 minutes.\nNever share this code: SNS staff will never ask for it.`;
}

function destinationOf(input: OtpRequestInput | OtpVerifyInput): string {
  return input.channel === 'EMAIL' ? input.email : input.phone;
}

function codeHash(challengeId: string, code: string): string {
  return pepperedHash(`otp:${challengeId}:${code}`);
}

async function findContact(input: OtpRequestInput | OtpVerifyInput) {
  return input.channel === 'EMAIL'
    ? prisma.contact.findUnique({ where: { email: input.email }, select: { id: true, anonymisedAt: true } })
    : prisma.contact.findUnique({ where: { phone: input.phone }, select: { id: true, anonymisedAt: true } });
}

export async function requestOtp(input: OtpRequestInput, meta: RequestMeta): Promise<void> {
  const destination = destinationOf(input);
  const destHash = destinationHash(input.channel, destination);
  const now = Date.now();

  const [recent, daily] = await Promise.all([
    prisma.otpChallenge.count({
      where: {
        destinationHash: destHash,
        createdAt: { gte: new Date(now - OTP_RULES.shortWindowSeconds * 1000) },
      },
    }),
    prisma.otpChallenge.count({
      where: { destinationHash: destHash, createdAt: { gte: new Date(now - 24 * 60 * 60 * 1000) } },
    }),
  ]);
  if (recent >= OTP_RULES.maxSendsPerDestinationShort || daily >= OTP_RULES.maxSendsPerDestinationDaily) {
    await recordSecurityEvent('OTP_THROTTLED', 'WARN', {
      ip: meta.ip,
      details: {
        channel: input.channel,
        to: input.channel === 'EMAIL' ? maskEmail(destination) : maskPhone(destination),
        recent,
        daily,
      },
    });
    throw Errors.rateLimited(OTP_RULES.shortWindowSeconds);
  }

  // Only the newest code for a destination is valid.
  await prisma.otpChallenge.updateMany({
    where: { destinationHash: destHash, consumedAt: null, lockedAt: null },
    data: { lockedAt: new Date() },
  });

  const id = randomUUID();
  const code = randomDigits(OTP_RULES.length);
  await prisma.otpChallenge.create({
    data: {
      id,
      channel: input.channel,
      destinationHash: destHash,
      codeHash: codeHash(id, code),
      maxAttempts: OTP_RULES.maxAttempts,
      expiresAt: new Date(now + OTP_RULES.ttlSeconds * 1000),
      ip: meta.ip,
    },
  });

  const contact = await findContact(input);
  if (contact && !contact.anonymisedAt) {
    const delivery: OtpDelivery = { channel: input.channel, destination, code, contactId: contact.id };
    await enqueue('send-otp', { sealed: sealJson(delivery) });
  }
}

export interface OtpLoginResult {
  accessToken: string;
  accessTokenExpiresAt: Date;
  refreshToken: string;
  sessionExpiresAt: Date;
  contact: { id: string; firstName: string | null };
}

const invalidCode = (remainingAttempts?: number) =>
  new AppError(
    400,
    'OTP_INVALID',
    'That code is incorrect or has expired',
    remainingAttempts !== undefined ? { remainingAttempts } : undefined,
  );

export async function verifyOtp(input: OtpVerifyInput, meta: RequestMeta): Promise<OtpLoginResult> {
  const destHash = destinationHash(input.channel, destinationOf(input));
  const challenge = await prisma.otpChallenge.findFirst({
    where: { destinationHash: destHash, consumedAt: null, lockedAt: null },
    orderBy: { createdAt: 'desc' },
  });
  if (!challenge) throw invalidCode();
  if (challenge.expiresAt <= new Date()) {
    throw new AppError(400, 'OTP_EXPIRED', 'That code has expired. Request a new one.');
  }

  // Count the attempt atomically BEFORE checking the code (no race past the attempt limit).
  const counted = await prisma.otpChallenge.updateMany({
    where: { id: challenge.id, consumedAt: null, lockedAt: null, attempts: { lt: challenge.maxAttempts } },
    data: { attempts: { increment: 1 } },
  });
  if (counted.count !== 1) {
    throw new AppError(429, 'OTP_LOCKED', 'Too many wrong codes. Request a new code.');
  }
  const attemptsUsed = challenge.attempts + 1;

  if (!safeEqual(challenge.codeHash, codeHash(challenge.id, input.code))) {
    if (attemptsUsed >= challenge.maxAttempts) {
      await prisma.otpChallenge.update({ where: { id: challenge.id }, data: { lockedAt: new Date() } });
      await recordSecurityEvent('OTP_LOCKED', 'WARN', { ip: meta.ip, details: { channel: input.channel } });
      throw new AppError(429, 'OTP_LOCKED', 'Too many wrong codes. Request a new code.');
    }
    throw invalidCode(challenge.maxAttempts - attemptsUsed);
  }

  const consumed = await prisma.otpChallenge.updateMany({
    where: { id: challenge.id, consumedAt: null, lockedAt: null },
    data: { consumedAt: new Date() },
  });
  if (consumed.count !== 1) throw invalidCode();

  // Codes are only sent to existing contacts, so a correct code for an unknown contact can only
  // come from guessing. Refuse it.
  const contact = await findContact(input);
  if (!contact || contact.anonymisedAt) throw invalidCode();

  const { session, refreshToken } = await createSession({
    subject: { kind: 'contact', contactId: contact.id },
    ttlDays: env.ATTENDEE_SESSION_TTL_DAYS,
    ip: meta.ip,
    ...(meta.userAgent ? { userAgent: meta.userAgent } : {}),
    mfaVerified: false,
  });
  const access = await signAccessToken({ sub: contact.id, sid: session.id, kind: 'contact' });
  await writeAudit({
    actor: { type: 'CONTACT', contactId: contact.id },
    action: 'auth.otp_login',
    entityType: 'Contact',
    entityId: contact.id,
    after: { channel: input.channel },
    meta,
  });
  const profile = await prisma.contact.findUniqueOrThrow({
    where: { id: contact.id },
    select: { id: true, firstName: true },
  });
  return {
    accessToken: access.token,
    accessTokenExpiresAt: access.expiresAt,
    refreshToken,
    sessionExpiresAt: session.expiresAt,
    contact: profile,
  };
}
