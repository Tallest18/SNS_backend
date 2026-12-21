/**
 * The one error shape every API endpoint returns: `{ error: { code, message, details } }`.
 * Anything that isn't an AppError becomes a generic 500 (see middleware/error-handler.ts).
 */

export const ERROR_CODES = [
  'VALIDATION_ERROR',
  'BAD_REQUEST',
  'UNAUTHENTICATED',
  'INVALID_CREDENTIALS',
  'ACCOUNT_LOCKED',
  'ACCOUNT_DISABLED',
  'MFA_INVALID',
  'MFA_ENROLLMENT_REQUIRED',
  'STEP_UP_REQUIRED',
  'FORBIDDEN',
  'CSRF_FAILED',
  'NOT_FOUND',
  'CONFLICT',
  'OTP_INVALID',
  'OTP_EXPIRED',
  'OTP_LOCKED',
  'TURNSTILE_FAILED',
  'RATE_LIMITED',
  'PAYLOAD_TOO_LARGE',
  'SERVICE_UNAVAILABLE',
  'INTERNAL_ERROR',
  'DEVICE_NOT_REGISTERED',
  'SCANNING_CLOSED',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: unknown,
    public readonly headers?: Record<string, string>,
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const Errors = {
  validation: (details: unknown) =>
    new AppError(400, 'VALIDATION_ERROR', 'Some of the information sent is invalid', details),
  badRequest: (message = 'Bad request') => new AppError(400, 'BAD_REQUEST', message),
  unauthenticated: (message = 'Please sign in to continue') => new AppError(401, 'UNAUTHENTICATED', message),
  invalidCredentials: () => new AppError(401, 'INVALID_CREDENTIALS', 'Email or password is incorrect'),
  accountLocked: (retryAfterSeconds: number) =>
    new AppError(
      423,
      'ACCOUNT_LOCKED',
      'Too many failed attempts. This account is temporarily locked.',
      { retryAfterSeconds },
      { 'Retry-After': String(retryAfterSeconds) },
    ),
  accountDisabled: () => new AppError(403, 'ACCOUNT_DISABLED', 'This account has been disabled'),
  mfaInvalid: (message = 'That code is incorrect or has already been used') =>
    new AppError(401, 'MFA_INVALID', message),
  stepUpRequired: () => new AppError(403, 'STEP_UP_REQUIRED', 'Confirm with your 2FA code to continue'),
  forbidden: (message = 'You do not have permission to do this') => new AppError(403, 'FORBIDDEN', message),
  csrf: () => new AppError(403, 'CSRF_FAILED', 'Request blocked: missing or invalid security token'),
  notFound: (message = 'Not found') => new AppError(404, 'NOT_FOUND', message),
  conflict: (message: string) => new AppError(409, 'CONFLICT', message),
  rateLimited: (retryAfterSeconds?: number) =>
    new AppError(
      429,
      'RATE_LIMITED',
      'Too many requests. Please wait a moment and try again.',
      retryAfterSeconds ? { retryAfterSeconds } : undefined,
      retryAfterSeconds ? { 'Retry-After': String(retryAfterSeconds) } : undefined,
    ),
  unavailable: (message: string) => new AppError(503, 'SERVICE_UNAVAILABLE', message),
  turnstile: () =>
    new AppError(403, 'TURNSTILE_FAILED', 'Bot check failed. Please refresh the page and try again.'),
};
