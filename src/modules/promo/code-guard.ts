/**
 * Promo and access-code guessing (Section 3A.1: "repeated failures trigger Turnstile and then a
 * temporary block").
 *
 * Every wrong promo or access code is stored as a `PROMO_CODE_REJECTED` security event, with the
 * caller's IP and, at checkout, a peppered hash of their WhatsApp number. Before any code is
 * checked, the wrong codes from that IP and that number in the last 30 minutes are counted:
 *  - 3 or more → a valid Turnstile token is needed for every further code;
 *  - 10 or more → no code is checked at all (429) until enough of them are older than 30 minutes,
 *    and one `PROMO_BRUTE_FORCE` event is recorded for the host's security log.
 *
 * The counts live in the database, so they hold across every API server and restart. The broad
 * per-IP rate limits on the routes still apply on top.
 */
import { CODE_GUESSING } from '../../config/constants.js';
import { pepperedHash } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import { recordSecurityEvent } from '../../lib/security-events.js';
import type { TurnstileVerifier } from '../../middleware/turnstile.js';

const WINDOW_MS = CODE_GUESSING.windowMinutes * 60_000;

/** Who is trying a code, and how they can prove they're human. */
export interface CodeCheckContext {
  ip: string;
  /** E.164 WhatsApp number (known at checkout, not when pricing). */
  phone?: string;
  turnstile: TurnstileVerifier;
  turnstileToken?: string;
  /** The route already verified a Turnstile token for this request (checkout). */
  turnstileVerified?: boolean;
}

export type CodeKind = 'promo' | 'unlock';

function phoneKey(phone: string): string {
  return pepperedHash(`code-guess:${phone}`);
}

/** The newest wrong codes (at most `blockAfter`) for an IP or a number, inside the window. */
async function recentFailures(where: { ip: string } | { phoneKey: string }, now: Date): Promise<Date[]> {
  const rows = await prisma.securityEvent.findMany({
    where: {
      type: 'PROMO_CODE_REJECTED',
      createdAt: { gte: new Date(now.getTime() - WINDOW_MS) },
      ...('ip' in where ? { ip: where.ip } : { details: { path: ['phoneKey'], equals: where.phoneKey } }),
    },
    select: { createdAt: true },
    orderBy: { createdAt: 'desc' },
    take: CODE_GUESSING.blockAfter,
  });
  return rows.map((r) => r.createdAt);
}

export function tooManyCodes(retryAfterSeconds: number): AppError {
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  return new AppError(
    429,
    'RATE_LIMITED',
    `Too many wrong codes. Please wait ${minutes} minute${minutes === 1 ? '' : 's'} and try again.`,
    { retryAfterSeconds, reason: 'CODE_GUESSING' },
    { 'Retry-After': String(retryAfterSeconds) },
  );
}

export function codeTurnstileNeeded(): AppError {
  return new AppError(
    403,
    'TURNSTILE_FAILED',
    'Too many wrong codes. Complete the bot check, then try the code again.',
    { reason: 'CODE_GUESSING' },
  );
}

/**
 * Throws if this caller may not try a code right now (blocked, or a bot check is needed).
 * Call it BEFORE looking the code up, so a blocked caller learns nothing about any code.
 */
export async function assertCodeCheckAllowed(ctx: CodeCheckContext, now = new Date()): Promise<void> {
  const lists = await Promise.all([
    recentFailures({ ip: ctx.ip }, now),
    ctx.phone ? recentFailures({ phoneKey: phoneKey(ctx.phone) }, now) : Promise.resolve([]),
  ]);
  const worst = lists.reduce((a, b) => (b.length > a.length ? b : a));

  if (worst.length >= CODE_GUESSING.blockAfter) {
    // Lifted when the oldest of the newest `blockAfter` wrong codes leaves the window.
    const liftsAt = worst[CODE_GUESSING.blockAfter - 1]!.getTime() + WINDOW_MS;
    throw tooManyCodes(Math.max(1, Math.ceil((liftsAt - now.getTime()) / 1000)));
  }
  if (worst.length >= CODE_GUESSING.turnstileAfter && ctx.turnstile.enabled && !ctx.turnstileVerified) {
    const token = ctx.turnstileToken;
    const ok =
      typeof token === 'string' &&
      token.length > 0 &&
      token.length <= 4096 &&
      (await ctx.turnstile.verify(token, ctx.ip));
    if (!ok) {
      await recordSecurityEvent('TURNSTILE_FAILED', 'INFO', {
        ip: ctx.ip,
        details: { path: 'code-check' },
      });
      throw codeTurnstileNeeded();
    }
  }
}

/** Records one wrong code, and the brute-force event the moment a caller reaches the block. */
export async function recordWrongCode(
  ctx: CodeCheckContext,
  kind: CodeKind,
  eventId: string | null,
  now = new Date(),
): Promise<void> {
  const key = ctx.phone ? phoneKey(ctx.phone) : undefined;
  await recordSecurityEvent('PROMO_CODE_REJECTED', 'INFO', {
    ip: ctx.ip,
    details: { kind, eventId, ...(key ? { phoneKey: key } : {}) },
  });
  const [byIp, byPhone] = await Promise.all([
    recentFailures({ ip: ctx.ip }, now),
    key ? recentFailures({ phoneKey: key }, now) : Promise.resolve([]),
  ]);
  if (byIp.length === CODE_GUESSING.blockAfter || byPhone.length === CODE_GUESSING.blockAfter) {
    await recordSecurityEvent('PROMO_BRUTE_FORCE', 'WARN', {
      ip: ctx.ip,
      details: { kind, eventId, windowMinutes: CODE_GUESSING.windowMinutes },
    });
  }
}
