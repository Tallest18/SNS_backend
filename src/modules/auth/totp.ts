/**
 * TOTP two-factor authentication (RFC 6238, works with Google Authenticator, Authy, 1Password...).
 *
 * - Secrets are stored AES-256-GCM encrypted.
 * - A code is accepted for its 30-second step ±1 step (clock drift), and each step can only be
 *   used ONCE per user (replay protection, enforced atomically in the database).
 * - Recovery codes are single-use and stored hashed.
 */
import { Secret, TOTP } from 'otpauth';
import {
  HUMAN_CODE_ALPHABET,
  decryptSecret,
  encryptSecret,
  randomFromAlphabet,
  sha256,
} from '../../lib/crypto.js';
import { prisma } from '../../lib/prisma.js';

const ISSUER = 'SNS (Sugar & Secrets)';
const PERIOD_SECONDS = 30;
const RECOVERY_CODE_COUNT = 10;

function buildTotp(secretBase32: string, label = 'staff'): TOTP {
  return new TOTP({
    issuer: ISSUER,
    label,
    algorithm: 'SHA1',
    digits: 6,
    period: PERIOD_SECONDS,
    secret: Secret.fromBase32(secretBase32),
  });
}

export function generateTotpSecret(): string {
  return new Secret({ size: 20 }).base32;
}

export function totpProvisioningUri(secretBase32: string, accountEmail: string): string {
  return buildTotp(secretBase32, accountEmail).toString();
}

export function encryptTotpSecret(secretBase32: string): string {
  return encryptSecret(secretBase32);
}

/** Returns the time-step the code belongs to, or null if the code is wrong. */
export function matchTotpStep(secretBase32: string, code: string, now = Date.now()): number | null {
  const delta = buildTotp(secretBase32).validate({ token: code, timestamp: now, window: 1 });
  if (delta === null) return null;
  return Math.floor(now / 1000 / PERIOD_SECONDS) + delta;
}

/** Test helper / enrollment helper: the code for a given time. */
export function generateTotpCode(secretBase32: string, timestamp = Date.now()): string {
  return buildTotp(secretBase32).generate({ timestamp });
}

/**
 * Verifies a TOTP code for a user and atomically records its step so it can never be reused.
 * Returns true only if the code is valid AND unused.
 */
export async function consumeTotp(
  user: { id: string; totpSecretEnc: string | null },
  code: string,
): Promise<boolean> {
  if (!user.totpSecretEnc) return false;
  const step = matchTotpStep(decryptSecret(user.totpSecretEnc), code);
  if (step === null) return false;
  const updated = await prisma.user.updateMany({
    where: {
      id: user.id,
      OR: [{ totpLastUsedStep: null }, { totpLastUsedStep: { lt: step } }],
    },
    data: { totpLastUsedStep: step },
  });
  return updated.count === 1;
}

/** Normalises "k7m4q-2xd9p" → "K7M4Q2XD9P" before hashing. */
function normaliseRecoveryCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]/g, '');
}

/** Creates a fresh set of recovery codes (replacing any old ones). Returns them ONCE for display. */
export async function regenerateRecoveryCodes(userId: string): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => {
    const raw = randomFromAlphabet(10, HUMAN_CODE_ALPHABET);
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  });
  await prisma.$transaction([
    prisma.recoveryCode.deleteMany({ where: { userId } }),
    prisma.recoveryCode.createMany({
      data: codes.map((code) => ({ userId, codeHash: sha256(normaliseRecoveryCode(code)) })),
    }),
  ]);
  return codes;
}

/** Uses a recovery code (single use, atomic). */
export async function consumeRecoveryCode(userId: string, code: string): Promise<boolean> {
  const updated = await prisma.recoveryCode.updateMany({
    where: { userId, codeHash: sha256(normaliseRecoveryCode(code)), usedAt: null },
    data: { usedAt: new Date() },
  });
  return updated.count === 1;
}
