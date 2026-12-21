/**
 * Authentication.
 *
 * `authenticate` runs on every /api/v1 request: if a Bearer token is present it must be valid,
 * its session must not be revoked, and (for staff) the account must be active. The user's role is
 * read from the database on every request, so role changes and disabling take effect immediately.
 *
 * `requireUser` / `requireContact` gate routes by who is signed in. Role checks live in roles.ts.
 */
import type { RequestHandler } from 'express';
import { roleRequires2fa } from '../config/roles.js';
import { Errors } from '../lib/errors.js';
import { prisma } from '../lib/prisma.js';
import { clientIp } from '../lib/request.js';
import { recordSecurityEvent } from '../lib/security-events.js';
import { verifyAccessToken } from '../modules/auth/tokens.js';

export const authenticate: RequestHandler = async (req, _res, next) => {
  const header = req.get('authorization');
  if (!header) return next();
  if (!header.startsWith('Bearer ')) throw Errors.unauthenticated('Unsupported authorization scheme');

  const claims = await verifyAccessToken(header.slice('Bearer '.length).trim());
  if (!claims) {
    await recordSecurityEvent('INVALID_ACCESS_TOKEN', 'INFO', {
      ip: clientIp(req),
      details: { path: req.path },
    });
    throw Errors.unauthenticated('Your session has expired. Please sign in again.');
  }

  const session = await prisma.session.findUnique({
    where: { id: claims.sid },
    select: {
      id: true,
      userId: true,
      contactId: true,
      revokedAt: true,
      expiresAt: true,
      mfaVerifiedAt: true,
    },
  });
  if (!session || session.revokedAt || session.expiresAt <= new Date()) {
    throw Errors.unauthenticated('Your session has ended. Please sign in again.');
  }

  if (claims.kind === 'user') {
    const user = await prisma.user.findUnique({
      where: { id: claims.sub },
      select: { id: true, role: true, status: true },
    });
    if (!user || session.userId !== user.id || user.status !== 'ACTIVE') {
      throw Errors.unauthenticated('Your session has ended. Please sign in again.');
    }
    // Safety net: an Owner/Admin session must have completed 2FA (e.g. after a promotion to Admin).
    if (roleRequires2fa(user.role) && !session.mfaVerifiedAt) {
      throw Errors.unauthenticated('Two-factor authentication is required. Please sign in again.');
    }
    req.auth = {
      kind: 'user',
      userId: user.id,
      role: user.role,
      sessionId: session.id,
      ...(claims.sua !== undefined ? { stepUpAt: claims.sua } : {}),
    };
  } else {
    if (session.contactId !== claims.sub) throw Errors.unauthenticated();
    req.auth = { kind: 'contact', contactId: claims.sub, sessionId: session.id };
  }
  next();
};

/** Any signed-in staff member. */
export const requireUser: RequestHandler = (req, _res, next) => {
  if (!req.auth) throw Errors.unauthenticated();
  if (req.auth.kind !== 'user') throw Errors.forbidden();
  next();
};

/** A signed-in attendee. */
export const requireContact: RequestHandler = (req, _res, next) => {
  if (!req.auth) throw Errors.unauthenticated();
  if (req.auth.kind !== 'contact') throw Errors.forbidden();
  next();
};
