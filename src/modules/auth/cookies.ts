import type { Response } from 'express';
import { COOKIE_NAMES } from '../../config/constants.js';
import { config, env } from '../../config/env.js';

/** The refresh cookie is only ever sent to the auth endpoints. */
export const REFRESH_COOKIE_PATH = '/api/v1/auth';

const domain = env.COOKIE_DOMAIN ? { domain: env.COOKIE_DOMAIN } : {};

/**
 * Sets the refresh token (httpOnly: JavaScript can't read it) and the CSRF token (readable by the
 * web app, which echoes it in the X-CSRF-Token header). Both are Secure + SameSite=Strict.
 */
export function setSessionCookies(
  res: Response,
  refreshToken: string,
  csrfToken: string,
  expiresAt: Date,
): void {
  const maxAge = Math.max(0, expiresAt.getTime() - Date.now());
  res.cookie(COOKIE_NAMES.refreshToken, refreshToken, {
    httpOnly: true,
    secure: config.cookieSecure,
    sameSite: 'strict',
    path: REFRESH_COOKIE_PATH,
    maxAge,
    ...domain,
  });
  res.cookie(COOKIE_NAMES.csrf, csrfToken, {
    httpOnly: false,
    secure: config.cookieSecure,
    sameSite: 'strict',
    path: '/',
    maxAge,
    ...domain,
  });
}

export function clearSessionCookies(res: Response): void {
  res.clearCookie(COOKIE_NAMES.refreshToken, { path: REFRESH_COOKIE_PATH, ...domain });
  res.clearCookie(COOKIE_NAMES.csrf, { path: '/', ...domain });
}
