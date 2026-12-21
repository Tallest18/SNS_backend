import type { Request, Response } from 'express';
import { COOKIE_NAMES } from '../../config/constants.js';
import { randomToken } from '../../lib/crypto.js';
import { Errors } from '../../lib/errors.js';
import { parseInput, requestMeta } from '../../lib/request.js';
import { clearSessionCookies, setSessionCookies } from './cookies.js';
import { requestOtp, verifyOtp } from './otp.service.js';
import {
  acceptInviteSchema,
  changePasswordSchema,
  enrollConfirmSchema,
  enrollStartSchema,
  loginSchema,
  mfaVerifySchema,
  otpRequestSchema,
  otpVerifySchema,
  totpCodeBodySchema,
} from './auth.schema.js';
import * as auth from './auth.service.js';
import { revokeSessionByRefreshToken } from './sessions.js';

function readRefreshCookie(req: Request): string | undefined {
  const value: unknown = (req.cookies as Record<string, unknown> | undefined)?.[COOKIE_NAMES.refreshToken];
  return typeof value === 'string' ? value : undefined;
}

/** Sends tokens: refresh + CSRF in cookies, access token and CSRF token in the body. */
function sendSession(
  res: Response,
  status: number,
  session: auth.IssuedSession,
  extra: Record<string, unknown>,
) {
  setSessionCookies(res, session.refreshToken, session.csrfToken, session.sessionExpiresAt);
  res.status(status).json({
    ...extra,
    accessToken: session.accessToken,
    accessTokenExpiresAt: session.accessTokenExpiresAt.toISOString(),
    csrfToken: session.csrfToken,
  });
}

function requireUserAuth(req: Request) {
  if (req.auth?.kind !== 'user') throw Errors.forbidden();
  return req.auth;
}

export async function login(req: Request, res: Response) {
  const input = parseInput(loginSchema, req.body);
  const result = await auth.login(input, requestMeta(req));
  if (result.status === 'OK') {
    const { status, user, ...session } = result;
    sendSession(res, 200, session, { status, user });
    return;
  }
  res.status(200).json(result);
}

export async function verifyMfa(req: Request, res: Response) {
  const input = parseInput(mfaVerifySchema, req.body);
  const { user, ...session } = await auth.verifyMfa(input, requestMeta(req));
  sendSession(res, 200, session, { status: 'OK', user });
}

export async function enrollStart(req: Request, res: Response) {
  const { enrollmentToken } = parseInput(enrollStartSchema, req.body);
  res.status(200).json(await auth.startEnrollment(enrollmentToken, requestMeta(req)));
}

export async function enrollConfirm(req: Request, res: Response) {
  const { enrollmentToken, code } = parseInput(enrollConfirmSchema, req.body);
  const { user, recoveryCodes, ...session } = await auth.confirmEnrollment(
    enrollmentToken,
    code,
    requestMeta(req),
  );
  sendSession(res, 200, session, { status: 'OK', user, recoveryCodes });
}

export async function stepUp(req: Request, res: Response) {
  const { code } = parseInput(totpCodeBodySchema, req.body);
  const result = await auth.stepUp(requireUserAuth(req), code, requestMeta(req));
  res.status(200).json({
    accessToken: result.accessToken,
    accessTokenExpiresAt: result.accessTokenExpiresAt.toISOString(),
  });
}

export async function refresh(req: Request, res: Response) {
  try {
    const result = await auth.refresh(readRefreshCookie(req), requestMeta(req));
    const { subject, user, ...session } = result;
    sendSession(res, 200, session, { kind: subject.kind, ...(user ? { user } : {}) });
  } catch (error) {
    clearSessionCookies(res);
    throw error;
  }
}

export async function logout(req: Request, res: Response) {
  const token = readRefreshCookie(req);
  if (token) await revokeSessionByRefreshToken(token);
  clearSessionCookies(res);
  res.status(204).end();
}

export async function logoutAll(req: Request, res: Response) {
  if (!req.auth) throw Errors.unauthenticated();
  await auth.logoutAll(req.auth, requestMeta(req));
  clearSessionCookies(res);
  res.status(204).end();
}

export async function changePassword(req: Request, res: Response) {
  const input = parseInput(changePasswordSchema, req.body);
  await auth.changePassword(requireUserAuth(req), input, requestMeta(req));
  res.status(204).end();
}

export async function acceptInvite(req: Request, res: Response) {
  const { token, password } = parseInput(acceptInviteSchema, req.body);
  const result = await auth.acceptInvite(token, password, requestMeta(req));
  res.status(200).json({ status: 'OK', email: result.email });
}

export async function me(req: Request, res: Response) {
  if (!req.auth) throw Errors.unauthenticated();
  res.status(200).json(await auth.getMe(req.auth));
}

export async function otpRequest(req: Request, res: Response) {
  const input = parseInput(otpRequestSchema, req.body);
  await requestOtp(input, requestMeta(req));
  // Same answer whether or not the number/email belongs to anyone.
  res.status(202).json({
    status: 'SENT_IF_REGISTERED',
    message: 'If this number or email has SNS tickets, a 6-digit code is on its way.',
  });
}

export async function otpVerify(req: Request, res: Response) {
  const input = parseInput(otpVerifySchema, req.body);
  const result = await verifyOtp(input, requestMeta(req));
  sendSession(
    res,
    200,
    {
      accessToken: result.accessToken,
      accessTokenExpiresAt: result.accessTokenExpiresAt,
      refreshToken: result.refreshToken,
      csrfToken: randomToken(24),
      sessionExpiresAt: result.sessionExpiresAt,
    },
    { status: 'OK', contact: result.contact },
  );
}
