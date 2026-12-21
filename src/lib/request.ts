import type { Request } from 'express';
import type { z } from 'zod';
import { Errors } from './errors.js';

/** Request metadata recorded on sessions, audit logs and security events. */
export interface RequestMeta {
  ip: string;
  userAgent?: string;
  /** SHA-256 of the device cookie (see middleware/device.ts). */
  deviceHash?: string;
}

/** Client IP. Correct behind proxies only when TRUST_PROXY is set to the number of proxy hops. */
export function clientIp(req: Request): string {
  return req.ip ?? req.socket.remoteAddress ?? 'unknown';
}

export function requestMeta(req: Request): RequestMeta {
  const userAgent = req.get('user-agent')?.slice(0, 512);
  return {
    ip: clientIp(req),
    ...(userAgent ? { userAgent } : {}),
    ...(req.deviceHash ? { deviceHash: req.deviceHash } : {}),
  };
}

/** The signed-in staff member (the routes have already checked their permission). */
export function staffId(req: Request): string {
  if (req.auth?.kind !== 'user') throw Errors.forbidden();
  return req.auth.userId;
}

/** The signed-in attendee (the routes have already run `requireContact`). */
export function contactId(req: Request): string {
  if (req.auth?.kind !== 'contact') throw Errors.forbidden();
  return req.auth.contactId;
}

/** Parses input with a Zod schema, throwing the standard 400 VALIDATION_ERROR on failure. */
export function parseInput<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw Errors.validation(
      result.error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    );
  }
  return result.data;
}
