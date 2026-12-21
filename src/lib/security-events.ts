/**
 * Structured security events (Section 3A.5). Each one is logged, stored in SecurityEvent, and sent
 * to Sentry when critical. Recording an event never breaks the request that triggered it.
 */
import * as Sentry from '@sentry/node';
import type { Prisma } from '../generated/prisma/client.js';
import { logger } from './logger.js';
import { prisma } from './prisma.js';

export type SecurityEventType =
  | 'LOGIN_FAILED'
  | 'LOGIN_BLOCKED_LOCKED'
  | 'ACCOUNT_LOCKED'
  | 'MFA_FAILED'
  | 'RECOVERY_CODE_USED'
  | 'REFRESH_TOKEN_REUSE'
  | 'NEW_DEVICE_LOGIN'
  | 'INVALID_ACCESS_TOKEN'
  | 'ACCESS_DENIED'
  | 'CSRF_FAILED'
  | 'RATE_LIMITED'
  | 'TURNSTILE_FAILED'
  | 'OTP_THROTTLED'
  | 'OTP_LOCKED'
  | 'INVITE_TOKEN_INVALID'
  | 'STAFF_PRIVILEGE_CHANGE'
  | 'WEBHOOK_SIGNATURE_INVALID'
  | 'WEBHOOK_IP_BLOCKED'
  | 'PAYMENT_MISMATCH'
  | 'PAYMENT_UNKNOWN_REFERENCE'
  | 'PAYMENT_OVERRIDE'
  | 'CHARGEBACK'
  | 'TICKET_TOKEN_INVALID'
  | 'SCAN_FRAUD_SUSPECTED'
  | 'SCAN_DUPLICATE_DEVICES'
  | 'PROMO_CODE_REJECTED'
  | 'PROMO_BRUTE_FORCE'
  | 'REFERRAL_FLAGGED';

export type SecuritySeverity = 'INFO' | 'WARN' | 'CRITICAL';

export interface SecurityEventContext {
  ip?: string;
  userId?: string;
  contactId?: string;
  /** Must not contain PII or secrets: ids, reasons and masked values only. */
  details?: Record<string, unknown>;
}

export async function recordSecurityEvent(
  type: SecurityEventType,
  severity: SecuritySeverity,
  context: SecurityEventContext = {},
): Promise<void> {
  const logPayload = { securityEvent: type, severity, ...context };
  if (severity === 'INFO') logger.info(logPayload, `security: ${type}`);
  else logger.warn(logPayload, `security: ${type}`);

  if (severity === 'CRITICAL') {
    Sentry.captureMessage(`security:${type}`, { level: 'warning', extra: { ...context.details } });
  }

  try {
    await prisma.securityEvent.create({
      data: {
        type,
        severity,
        ip: context.ip ?? null,
        userId: context.userId ?? null,
        contactId: context.contactId ?? null,
        details: (context.details ?? {}) as Prisma.InputJsonValue,
      },
    });
  } catch (error) {
    logger.error({ err: error, securityEvent: type }, 'failed to store security event');
  }
}
