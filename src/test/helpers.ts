/** Shared helpers for API integration tests. */
import { randomUUID } from 'node:crypto';
import type { Response } from 'supertest';
import request from 'supertest';
import type { Role } from '../config/roles.js';
import { createApp } from '../app.js';
import type { User, UserStatus } from '../generated/prisma/client.js';
import { encryptSecret } from '../lib/crypto.js';
import { setMessagingProvider, type OutboundMessage } from '../lib/messaging.js';
import { prisma } from '../lib/prisma.js';
import type { TurnstileVerifier } from '../middleware/turnstile.js';
import { hashPassword } from '../modules/auth/password.js';
import { createSession } from '../modules/auth/sessions.js';
import { signAccessToken } from '../modules/auth/tokens.js';
import { generateTotpCode, generateTotpSecret } from '../modules/auth/totp.js';

export const TEST_PASSWORD = 'correct-horse-battery-staple';
export const WEB_ORIGIN = 'http://localhost:3000';

const turnstileOff: TurnstileVerifier = { enabled: false, verify: () => Promise.resolve(true) };

export function makeApp(options: { turnstile?: TurnstileVerifier } = {}) {
  return createApp({ turnstile: options.turnstile ?? turnstileOff });
}
export type TestApp = ReturnType<typeof makeApp>;

let cachedHash: Promise<string> | undefined;
function testPasswordHash(): Promise<string> {
  cachedHash ??= hashPassword(TEST_PASSWORD);
  return cachedHash;
}

export interface TestUser {
  user: User;
  totpSecret?: string;
}

export async function createStaffUser(options: {
  role: Role;
  email?: string;
  totp?: boolean;
  status?: UserStatus;
  lastLoginAt?: Date;
}): Promise<TestUser> {
  const totpSecret = options.totp ? generateTotpSecret() : undefined;
  const user = await prisma.user.create({
    data: {
      email: options.email ?? `${options.role.toLowerCase()}-${randomUUID().slice(0, 8)}@sns.test`,
      name: `Test ${options.role}`,
      role: options.role,
      status: options.status ?? 'ACTIVE',
      passwordHash: await testPasswordHash(),
      totpSecretEnc: totpSecret ? encryptSecret(totpSecret) : null,
      totpEnabledAt: totpSecret ? new Date() : null,
      lastLoginAt: options.lastLoginAt ?? null,
    },
  });
  return { user, ...(totpSecret ? { totpSecret } : {}) };
}

/** Lets a helper reuse TOTP codes across sign-ins within one 30s window (tests only). */
export async function resetTotpReplayGuard(userId: string): Promise<void> {
  await prisma.user.update({ where: { id: userId }, data: { totpLastUsedStep: null } });
}

/** A TOTP code for the NEXT 30-second step (still accepted, and never a replay of "now"). */
export function nextTotpCode(secret: string): string {
  return generateTotpCode(secret, Date.now() + 30_000);
}

export interface SignedIn {
  agent: ReturnType<typeof request.agent>;
  accessToken: string;
  csrfToken: string;
  response: Response;
}

/** Full staff sign-in (password + 2FA when the role needs it) using a cookie-keeping agent. */
export async function signIn(
  app: TestApp,
  testUser: TestUser,
  agent: ReturnType<typeof request.agent> = request.agent(app),
): Promise<SignedIn> {
  const login = await agent
    .post('/api/v1/auth/login')
    .send({ email: testUser.user.email, password: TEST_PASSWORD });
  if (login.status !== 200) throw new Error(`login failed: ${login.status} ${JSON.stringify(login.body)}`);

  if (login.body.status === 'OK') {
    return { agent, accessToken: login.body.accessToken, csrfToken: login.body.csrfToken, response: login };
  }
  if (login.body.status !== 'MFA_REQUIRED' || !testUser.totpSecret) {
    throw new Error(`unexpected login status ${login.body.status}`);
  }
  await resetTotpReplayGuard(testUser.user.id);
  const verify = await agent
    .post('/api/v1/auth/2fa/verify')
    .send({ mfaToken: login.body.mfaToken, code: generateTotpCode(testUser.totpSecret) });
  if (verify.status !== 200) throw new Error(`2FA failed: ${verify.status} ${JSON.stringify(verify.body)}`);
  return { agent, accessToken: verify.body.accessToken, csrfToken: verify.body.csrfToken, response: verify };
}

export function bearer(token: string): [string, string] {
  return ['Authorization', `Bearer ${token}`];
}

/** All Set-Cookie headers of a response. */
export function setCookies(res: Response): string[] {
  const header = res.headers['set-cookie'] as string[] | string | undefined;
  if (!header) return [];
  return Array.isArray(header) ? header : [header];
}

/** Value of one cookie from a response's Set-Cookie headers. */
export function cookieValue(res: Response, name: string): string | undefined {
  const cookie = setCookies(res).find((c) => c.startsWith(`${name}=`));
  return cookie ? decodeURIComponent(cookie.split(';')[0]!.slice(name.length + 1)) : undefined;
}

/** A token WITHOUT a recent 2FA confirmation (as after a silent refresh): step-up routes refuse it. */
export async function tokenWithoutStepUp(app: TestApp, user: TestUser): Promise<string> {
  const session = await signIn(app, user);
  const refreshed = await session.agent.post('/api/v1/auth/refresh').set('X-CSRF-Token', session.csrfToken);
  return refreshed.body.accessToken as string;
}

/** An access token for an attendee (the session is created directly, without the OTP round trip). */
export async function contactToken(contactId: string): Promise<string> {
  const { session } = await createSession({
    subject: { kind: 'contact', contactId },
    ttlDays: 1,
    mfaVerified: false,
  });
  return (await signAccessToken({ sub: contactId, sid: session.id, kind: 'contact' })).token;
}

/** Replaces the messaging provider; every message is kept in `sent`. */
export function recordMessages() {
  const sent: OutboundMessage[] = [];
  const control = { sent, failWith: null as Error | null, failFor: new Set<string>() };
  setMessagingProvider({
    name: 'test',
    send(message) {
      if (control.failWith) return Promise.reject(control.failWith);
      if (control.failFor.has(message.to)) return Promise.reject(new Error('WhatsApp said no'));
      sent.push(message);
      return Promise.resolve({ providerMessageId: `msg.${randomUUID()}` });
    },
  });
  return control;
}
