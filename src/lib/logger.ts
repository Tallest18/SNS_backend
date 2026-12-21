/**
 * Structured logging with pino. Rule: no PII in logs. Sensitive fields are redacted here as a
 * safety net, but code should log ids and masked values (maskPhone / maskEmail), not raw PII.
 */
import { pino } from 'pino';
import { config, env } from '../config/env.js';

const SENSITIVE_KEYS = [
  'password',
  'currentPassword',
  'newPassword',
  'passwordHash',
  'code',
  'recoveryCode',
  'token',
  'accessToken',
  'refreshToken',
  'mfaToken',
  'enrollmentToken',
  'csrfToken',
  'secret',
  'phone',
  'email',
  'authorization',
  'cookie',
];

/** Redacted at the top level and one level deep (exported for the logger test). */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  ...SENSITIVE_KEYS,
  ...SENSITIVE_KEYS.map((key) => `*.${key}`),
];

export const logger = pino({
  level: config.isTest ? 'silent' : env.LOG_LEVEL,
  base: { service: 'sns-api' },
  redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
  ...(config.isDevelopment
    ? { transport: { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:HH:MM:ss' } } }
    : {}),
});
