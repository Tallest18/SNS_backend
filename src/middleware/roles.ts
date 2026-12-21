/**
 * Role-based access control (RBAC). These guards run on the server, so hiding a button in the UI
 * is never the only protection. The role → permission map lives in config/roles.ts.
 */
import type { RequestHandler } from 'express';
import { STEP_UP_WINDOW_SECONDS } from '../config/constants.js';
import { hasPermission, type Permission } from '../config/roles.js';
import { Errors } from '../lib/errors.js';
import { clientIp } from '../lib/request.js';
import { recordSecurityEvent } from '../lib/security-events.js';

/** Staff member whose role grants `permission`. Attendees and anonymous callers are refused. */
export function requirePermission(permission: Permission): RequestHandler {
  return async (req, _res, next) => {
    if (!req.auth) throw Errors.unauthenticated();
    if (req.auth.kind !== 'user' || !hasPermission(req.auth.role, permission)) {
      await recordSecurityEvent('ACCESS_DENIED', 'INFO', {
        ip: clientIp(req),
        ...(req.auth.kind === 'user' ? { userId: req.auth.userId } : { contactId: req.auth.contactId }),
        details: { permission, method: req.method, path: req.baseUrl + req.path },
      });
      throw Errors.forbidden();
    }
    next();
  };
}

/**
 * Sensitive actions (adding staff, changing roles, manual payment overrides...) need a 2FA
 * confirmation within the last few minutes, so a stolen access token alone isn't enough.
 */
export const requireStepUp: RequestHandler = (req, _res, next) => {
  if (!req.auth) throw Errors.unauthenticated();
  if (req.auth.kind !== 'user' || req.auth.stepUpAt === undefined) throw Errors.stepUpRequired();
  const ageSeconds = Math.floor(Date.now() / 1000) - req.auth.stepUpAt;
  if (ageSeconds < 0 || ageSeconds > STEP_UP_WINDOW_SECONDS) throw Errors.stepUpRequired();
  next();
};
