import * as Sentry from '@sentry/node';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { AppError, Errors } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

export const notFoundHandler: RequestHandler = (_req, _res, next) => {
  next(Errors.notFound('Route not found'));
};

function hasStringProp<K extends string>(value: unknown, key: K): value is Record<K, string> {
  return (
    typeof value === 'object' && value !== null && typeof (value as Record<string, unknown>)[key] === 'string'
  );
}

/** Maps any thrown error to the standard `{ error: { code, message, details } }` shape. */
function toAppError(err: unknown): AppError | null {
  if (err instanceof AppError) return err;
  if (err instanceof ZodError) {
    return Errors.validation(err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })));
  }
  // body-parser errors (express.json)
  if (hasStringProp(err, 'type')) {
    if (err.type === 'entity.too.large')
      return new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request body is too large');
    if (err.type === 'entity.parse.failed') return Errors.badRequest('Malformed JSON body');
    if (err.type === 'encoding.unsupported' || err.type === 'charset.unsupported') {
      return Errors.badRequest('Unsupported body encoding');
    }
  }
  // Prisma unique-constraint violation
  if (
    hasStringProp(err, 'code') &&
    hasStringProp(err, 'name') &&
    err.name === 'PrismaClientKnownRequestError'
  ) {
    if (err.code === 'P2002') return Errors.conflict('That already exists');
    if (err.code === 'P2025') return Errors.notFound();
  }
  return null;
}

export const errorHandler: ErrorRequestHandler = (err: unknown, req, res, _next) => {
  if (res.headersSent) return;
  const appError = toAppError(err);

  if (!appError) {
    // Unexpected: log with the request id, report to Sentry, and return a generic message
    // (never a stack trace or internal detail).
    logger.error({ err, reqId: req.id }, 'unhandled error');
    Sentry.captureException(err);
    res
      .status(500)
      .json({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' } });
    return;
  }

  if (appError.headers) {
    for (const [name, value] of Object.entries(appError.headers)) res.setHeader(name, value);
  }
  res.status(appError.status).json({
    error: {
      code: appError.code,
      message: appError.message,
      ...(appError.details !== undefined ? { details: appError.details } : {}),
    },
  });
};
