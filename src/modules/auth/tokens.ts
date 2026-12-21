/**
 * Signed JWTs (HS256 via `jose`).
 *
 * - Access tokens (15 min) are sent as `Authorization: Bearer`, kept in memory by the web app.
 *   They carry the session id; `authenticate` checks the session on every request.
 * - Purpose tokens are short-lived, single-purpose tokens for the steps between password and
 *   2FA ("mfa") or 2FA enrollment ("mfa-enroll"). They are bound to the device that entered the
 *   password, and can never be used as access tokens (different `typ`).
 *
 * Verification pins the algorithm (HS256), issuer and audience, which defeats "alg: none" and
 * algorithm-confusion attacks.
 */
import { randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify, type JWTPayload } from 'jose';
import { ROLES, type Role } from '../../config/roles.js';
import { env } from '../../config/env.js';

const key = new TextEncoder().encode(env.JWT_ACCESS_SECRET);
const ISSUER = 'sns-api';
const AUDIENCE = 'sns';
const ALGORITHM = 'HS256';

export interface AccessClaims {
  sub: string;
  sid: string;
  kind: 'user' | 'contact';
  role?: Role;
  /** Step-up: epoch seconds of the most recent 2FA confirmation. */
  sua?: number;
}

export async function signAccessToken(claims: AccessClaims): Promise<{ token: string; expiresAt: Date }> {
  const expiresAt = new Date(Date.now() + env.ACCESS_TOKEN_TTL_SECONDS * 1000);
  const token = await new SignJWT({
    typ: 'access',
    sid: claims.sid,
    kind: claims.kind,
    ...(claims.role ? { role: claims.role } : {}),
    ...(claims.sua !== undefined ? { sua: claims.sua } : {}),
  })
    .setProtectedHeader({ alg: ALGORITHM })
    .setSubject(claims.sub)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
    .setJti(randomUUID())
    .sign(key);
  return { token, expiresAt };
}

async function verify(token: string): Promise<JWTPayload | null> {
  if (token.length > 4096) return null;
  try {
    const { payload } = await jwtVerify(token, key, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: [ALGORITHM],
    });
    return payload;
  } catch {
    return null;
  }
}

/** Returns the claims of a valid access token, or null. Never throws. */
export async function verifyAccessToken(token: string): Promise<AccessClaims | null> {
  const payload = await verify(token);
  if (
    !payload ||
    payload.typ !== 'access' ||
    typeof payload.sub !== 'string' ||
    typeof payload.sid !== 'string'
  ) {
    return null;
  }
  if (payload.kind !== 'user' && payload.kind !== 'contact') return null;
  const role =
    typeof payload.role === 'string' && (ROLES as readonly string[]).includes(payload.role)
      ? (payload.role as Role)
      : undefined;
  return {
    sub: payload.sub,
    sid: payload.sid,
    kind: payload.kind,
    ...(role ? { role } : {}),
    ...(typeof payload.sua === 'number' ? { sua: payload.sua } : {}),
  };
}

export type TokenPurpose = 'mfa' | 'mfa-enroll';

export async function signPurposeToken(
  purpose: TokenPurpose,
  userId: string,
  ttlSeconds: number,
  deviceHash: string | undefined,
): Promise<string> {
  return new SignJWT({ typ: purpose, did: deviceHash ?? null })
    .setProtectedHeader({ alg: ALGORITHM })
    .setSubject(userId)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .setJti(randomUUID())
    .sign(key);
}

/** Returns the user id if the token is a valid `purpose` token for this device, else null. */
export async function verifyPurposeToken(
  token: string,
  purpose: TokenPurpose,
  deviceHash: string | undefined,
): Promise<string | null> {
  const payload = await verify(token);
  if (!payload || payload.typ !== purpose || typeof payload.sub !== 'string') return null;
  if ((payload.did ?? null) !== (deviceHash ?? null)) return null;
  return payload.sub;
}
