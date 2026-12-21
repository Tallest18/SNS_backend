/**
 * Staff authentication attacks (Section 3A.4): credential guessing, lockout, account enumeration,
 * 2FA bypass / replay, token forgery, refresh-token theft, CSRF on cookie endpoints.
 */
import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { sha256 } from '../../lib/crypto.js';
import { getRecordedJobs } from '../../jobs/queue.js';
import { prisma } from '../../lib/prisma.js';
import {
  TEST_PASSWORD,
  bearer,
  cookieValue,
  createStaffUser,
  makeApp,
  nextTotpCode,
  resetTotpReplayGuard,
  setCookies,
  signIn,
  type TestApp,
} from '../../test/helpers.js';
import { generateTotpCode, regenerateRecoveryCodes } from './totp.js';

let app: TestApp;
beforeEach(() => {
  app = makeApp();
});

const login = (email: string, password: string, agent = request(app)) =>
  agent.post('/api/v1/auth/login').send({ email, password });

describe('staff login', () => {
  it('door staff (no 2FA role) gets an access token, an httpOnly SameSite=Strict refresh cookie and a CSRF cookie', async () => {
    const { user } = await createStaffUser({ role: 'DOOR_STAFF' });
    const res = await login(user.email, TEST_PASSWORD);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('OK');
    expect(res.body.accessToken).toEqual(expect.any(String));
    expect(res.body.user).toMatchObject({ role: 'DOOR_STAFF', permissions: ['checkin:scan'] });
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|totpSecret/);

    const cookies = setCookies(res);
    const refresh = cookies.find((c) => c.startsWith('sns_rt='));
    expect(refresh).toMatch(/HttpOnly/i);
    expect(refresh).toMatch(/SameSite=Strict/i);
    expect(refresh).toMatch(/Path=\/api\/v1\/auth/);
    const csrf = cookies.find((c) => c.startsWith('sns_csrf='));
    expect(csrf).toBeDefined();
    expect(csrf).not.toMatch(/HttpOnly/i);
    expect(cookieValue(res, 'sns_csrf')).toBe(res.body.csrfToken);
  });

  it('stores only a hash of the refresh token', async () => {
    const { user } = await createStaffUser({ role: 'DOOR_STAFF' });
    const res = await login(user.email, TEST_PASSWORD);
    const token = cookieValue(res, 'sns_rt')!;
    const stored = await prisma.refreshToken.findMany();
    expect(stored).toHaveLength(1);
    expect(stored[0]!.tokenHash).toBe(sha256(token));
    expect(stored[0]!.tokenHash).not.toBe(token);
  });

  it('gives the same answer for a wrong password and an unknown email (no account enumeration)', async () => {
    const { user } = await createStaffUser({ role: 'ADMIN', totp: true });
    const wrongPassword = await login(user.email, 'not-the-password');
    const unknownEmail = await login('nobody@sns.test', 'not-the-password');
    expect(wrongPassword.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    expect(wrongPassword.body).toEqual(unknownEmail.body);
    expect(wrongPassword.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('locks the account after 5 failures; even the correct password is refused while locked', async () => {
    const { user } = await createStaffUser({ role: 'ADMIN', totp: true });
    for (let i = 0; i < 5; i += 1) {
      expect((await login(user.email, `wrong-${i}`)).status).toBe(401);
    }
    const locked = await login(user.email, TEST_PASSWORD);
    expect(locked.status).toBe(423);
    expect(locked.body.error.code).toBe('ACCOUNT_LOCKED');
    expect(Number(locked.headers['retry-after'])).toBeGreaterThan(0);

    expect(await prisma.securityEvent.count({ where: { type: 'ACCOUNT_LOCKED', userId: user.id } })).toBe(1);
    expect(getRecordedJobs('host-alert').map((j) => j.data.kind)).toContain('ACCOUNT_LOCKED');
  });

  it('unlocks after the lock period', async () => {
    const { user } = await createStaffUser({ role: 'DOOR_STAFF' });
    await prisma.user.update({ where: { id: user.id }, data: { lockedUntil: new Date(Date.now() - 1000) } });
    expect((await login(user.email, TEST_PASSWORD)).status).toBe(200);
  });

  it('refuses disabled and not-yet-activated (invited) accounts', async () => {
    const disabled = await createStaffUser({ role: 'DOOR_STAFF', status: 'DISABLED' });
    expect((await login(disabled.user.email, TEST_PASSWORD)).body.error.code).toBe('ACCOUNT_DISABLED');

    const invited = await prisma.user.create({
      data: { email: 'invited@sns.test', name: 'Invited', role: 'DOOR_STAFF', status: 'INVITED' },
    });
    expect((await login(invited.email, TEST_PASSWORD)).status).toBe(401);
  });

  it('rate-limits login attempts per IP', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 21; i += 1) {
      statuses.push((await login(`nobody-${i}@sns.test`, 'wrong-password')).status);
    }
    expect(statuses.slice(0, 20).every((s) => s === 401)).toBe(true);
    expect(statuses[20]).toBe(429);
  });
});

describe('two-factor authentication (Owner / Admin)', () => {
  it('a correct password alone gives NO tokens to an Owner', async () => {
    const { user } = await createStaffUser({ role: 'OWNER', totp: true });
    const res = await login(user.email, TEST_PASSWORD);
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('MFA_REQUIRED');
    expect(res.body.accessToken).toBeUndefined();
    expect(cookieValue(res, 'sns_rt')).toBeUndefined();
  });

  it('a wrong code is rejected and counts towards the lockout', async () => {
    const { user } = await createStaffUser({ role: 'OWNER', totp: true });
    const agent = request.agent(app);
    const step1 = await login(user.email, TEST_PASSWORD, agent);
    const res = await agent
      .post('/api/v1/auth/2fa/verify')
      .send({ mfaToken: step1.body.mfaToken, code: '000000' });
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('MFA_INVALID');
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).failedLoginCount).toBe(1);
  });

  it('the right code signs in, and the same code can never be used again (replay)', async () => {
    const { user, totpSecret } = await createStaffUser({ role: 'OWNER', totp: true });
    const agent = request.agent(app);
    const code = generateTotpCode(totpSecret!);

    const first = await login(user.email, TEST_PASSWORD, agent);
    const ok = await agent.post('/api/v1/auth/2fa/verify').send({ mfaToken: first.body.mfaToken, code });
    expect(ok.status).toBe(200);
    expect(ok.body.accessToken).toEqual(expect.any(String));

    const second = await login(user.email, TEST_PASSWORD, agent);
    const replay = await agent.post('/api/v1/auth/2fa/verify').send({ mfaToken: second.body.mfaToken, code });
    expect(replay.status).toBe(401);
  });

  it('the 2FA challenge only works on the device that entered the password', async () => {
    const { user, totpSecret } = await createStaffUser({ role: 'OWNER', totp: true });
    const deviceA = request.agent(app);
    const deviceB = request.agent(app);
    const step1 = await login(user.email, TEST_PASSWORD, deviceA);
    await deviceB.get('/api/v1/auth/me'); // gets its own device cookie
    const res = await deviceB
      .post('/api/v1/auth/2fa/verify')
      .send({ mfaToken: step1.body.mfaToken, code: generateTotpCode(totpSecret!) });
    expect(res.status).toBe(401);
  });

  it('2FA challenge tokens can never be used as access tokens', async () => {
    const { user } = await createStaffUser({ role: 'OWNER', totp: true });
    const step1 = await login(user.email, TEST_PASSWORD);
    const res = await request(app)
      .get('/api/v1/auth/me')
      .set(...bearer(step1.body.mfaToken));
    expect(res.status).toBe(401);
  });

  it('recovery codes work exactly once, and using one alerts the host', async () => {
    const { user } = await createStaffUser({ role: 'OWNER', totp: true });
    const [recoveryCode] = await regenerateRecoveryCodes(user.id);
    const agent = request.agent(app);

    const first = await login(user.email, TEST_PASSWORD, agent);
    const ok = await agent
      .post('/api/v1/auth/2fa/verify')
      .send({ mfaToken: first.body.mfaToken, recoveryCode });
    expect(ok.status).toBe(200);

    const second = await login(user.email, TEST_PASSWORD, agent);
    const reused = await agent
      .post('/api/v1/auth/2fa/verify')
      .send({ mfaToken: second.body.mfaToken, recoveryCode });
    expect(reused.status).toBe(401);

    expect(await prisma.securityEvent.count({ where: { type: 'RECOVERY_CODE_USED' } })).toBe(1);
    expect(getRecordedJobs('host-alert').map((j) => j.data.kind)).toContain('RECOVERY_CODE_USED');
  });

  it('an Admin without 2FA must enrol before getting any session', async () => {
    const { user } = await createStaffUser({ role: 'ADMIN' });
    const agent = request.agent(app);

    const step1 = await login(user.email, TEST_PASSWORD, agent);
    expect(step1.body.status).toBe('MFA_ENROLLMENT_REQUIRED');
    expect(step1.body.accessToken).toBeUndefined();
    expect(cookieValue(step1, 'sns_rt')).toBeUndefined();
    const enrollmentToken = step1.body.enrollmentToken as string;

    // The enrollment token is not an access token.
    expect((await agent.get('/api/v1/auth/me').set(...bearer(enrollmentToken))).status).toBe(401);

    const start = await agent.post('/api/v1/auth/2fa/enroll/start').send({ enrollmentToken });
    expect(start.status).toBe(200);
    expect(start.body.otpauthUrl).toMatch(/^otpauth:\/\/totp\//);
    expect(start.body.qrCodeDataUrl).toMatch(/^data:image\/png;base64,/);
    const pending = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(pending.totpEnabledAt).toBeNull();
    expect(pending.totpSecretEnc).not.toContain(start.body.secret);

    const wrong = await agent
      .post('/api/v1/auth/2fa/enroll/confirm')
      .send({ enrollmentToken, code: '000000' });
    expect(wrong.status).toBe(401);

    const confirm = await agent
      .post('/api/v1/auth/2fa/enroll/confirm')
      .send({ enrollmentToken, code: generateTotpCode(start.body.secret) });
    expect(confirm.status).toBe(200);
    expect(confirm.body.recoveryCodes).toHaveLength(10);
    const storedCodes = await prisma.recoveryCode.findMany({ where: { userId: user.id } });
    expect(storedCodes).toHaveLength(10);
    expect(storedCodes.map((c) => c.codeHash)).not.toContain(confirm.body.recoveryCodes[0]);

    const me = await agent.get('/api/v1/auth/me').set(...bearer(confirm.body.accessToken));
    expect(me.status).toBe(200);
    expect(me.body.user.twoFactorEnabled).toBe(true);
  });

  it('step-up needs a valid fresh code', async () => {
    const owner = await createStaffUser({ role: 'OWNER', totp: true });
    const { accessToken } = await signIn(app, owner);
    const wrong = await request(app)
      .post('/api/v1/auth/step-up')
      .set(...bearer(accessToken))
      .send({ code: '000000' });
    expect(wrong.status).toBe(401);
    const ok = await request(app)
      .post('/api/v1/auth/step-up')
      .set(...bearer(accessToken))
      .send({ code: nextTotpCode(owner.totpSecret!) });
    expect(ok.status).toBe(200);
    expect(ok.body.accessToken).toEqual(expect.any(String));
  });
});

describe('access token forgery', () => {
  async function validToken() {
    const { user } = await createStaffUser({ role: 'DOOR_STAFF' });
    return { user, token: (await login(user.email, TEST_PASSWORD)).body.accessToken as string };
  }

  it('accepts a genuine token', async () => {
    const { token } = await validToken();
    expect(
      (
        await request(app)
          .get('/api/v1/auth/me')
          .set(...bearer(token))
      ).status,
    ).toBe(200);
  });

  it('rejects garbage, edited payloads, "alg: none", wrong keys and expired tokens', async () => {
    const { user, token } = await validToken();
    const [header, payload] = token.split('.') as [string, string, string];
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as Record<string, unknown>;

    const edited = `${header}.${Buffer.from(JSON.stringify({ ...claims, role: 'OWNER' })).toString('base64url')}.${token.split('.')[2]}`;
    const algNone = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${payload}.`;
    const wrongKey = await new SignJWT(claims)
      .setProtectedHeader({ alg: 'HS256' })
      .sign(new TextEncoder().encode('a-completely-different-secret-key-for-signing'));
    const expired = await new SignJWT({ ...claims, exp: Math.floor(Date.now() / 1000) - 60 })
      .setProtectedHeader({ alg: 'HS256' })
      .sign(new TextEncoder().encode(process.env.JWT_ACCESS_SECRET!));

    for (const forged of ['not.a.jwt', edited, algNone, wrongKey, expired]) {
      const res = await request(app)
        .get('/api/v1/auth/me')
        .set(...bearer(forged));
      expect(res.status).toBe(401);
    }
    expect(user.id).toBeDefined();
  });

  it('rejects a valid token whose session was revoked (logout-all), before it expires', async () => {
    const { token } = await validToken();
    expect(
      (
        await request(app)
          .post('/api/v1/auth/logout-all')
          .set(...bearer(token))
      ).status,
    ).toBe(204);
    expect(
      (
        await request(app)
          .get('/api/v1/auth/me')
          .set(...bearer(token))
      ).status,
    ).toBe(401);
  });
});

describe('refresh token rotation and theft detection', () => {
  const refresh = (refreshToken: string, csrf: string | undefined, header: string | undefined = csrf) => {
    const req = request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', [`sns_rt=${refreshToken}`, ...(csrf ? [`sns_csrf=${csrf}`] : [])]);
    return header ? req.set('X-CSRF-Token', header) : req;
  };

  it('rotates the refresh token on every use', async () => {
    const { user } = await createStaffUser({ role: 'DOOR_STAFF' });
    const res = await login(user.email, TEST_PASSWORD);
    const rotated = await refresh(cookieValue(res, 'sns_rt')!, res.body.csrfToken);
    expect(rotated.status).toBe(200);
    expect(rotated.body.accessToken).toEqual(expect.any(String));
    expect(cookieValue(rotated, 'sns_rt')).toBeDefined();
    expect(cookieValue(rotated, 'sns_rt')).not.toBe(cookieValue(res, 'sns_rt'));
  });

  it('reusing an old refresh token signs the user out everywhere and raises a critical event', async () => {
    const { user } = await createStaffUser({ role: 'DOOR_STAFF' });
    const res = await login(user.email, TEST_PASSWORD);
    const stolen = cookieValue(res, 'sns_rt')!;

    const legit = await refresh(stolen, res.body.csrfToken);
    expect(legit.status).toBe(200);

    const attacker = await refresh(stolen, res.body.csrfToken);
    expect(attacker.status).toBe(401);

    // The legitimate user's newer token and access token are dead too.
    expect((await refresh(cookieValue(legit, 'sns_rt')!, legit.body.csrfToken)).status).toBe(401);
    expect(
      (
        await request(app)
          .get('/api/v1/auth/me')
          .set(...bearer(legit.body.accessToken))
      ).status,
    ).toBe(401);

    const event = await prisma.securityEvent.findFirst({ where: { type: 'REFRESH_TOKEN_REUSE' } });
    expect(event?.severity).toBe('CRITICAL');
    expect(getRecordedJobs('host-alert').map((j) => j.data.kind)).toContain('TOKEN_THEFT');
  });

  it('requires the CSRF header to match the CSRF cookie', async () => {
    const { user } = await createStaffUser({ role: 'DOOR_STAFF' });
    const res = await login(user.email, TEST_PASSWORD);
    const token = cookieValue(res, 'sns_rt')!;
    const missing = await refresh(token, res.body.csrfToken, '');
    expect(missing.status).toBe(403);
    expect(missing.body.error.code).toBe('CSRF_FAILED');
    const mismatched = await refresh(token, res.body.csrfToken, 'x'.repeat(32));
    expect(mismatched.status).toBe(403);
    expect(await prisma.securityEvent.count({ where: { type: 'CSRF_FAILED' } })).toBe(2);
  });

  it('refuses a signed-out visitor quietly (no cookies: nothing to forge, no security event)', async () => {
    // The web app sends an empty token header when it has no cookie.
    const res = await request(app).post('/api/v1/auth/refresh').set('X-CSRF-Token', '');
    expect(res.status).toBe(403);
    expect(await prisma.securityEvent.count({ where: { type: 'CSRF_FAILED' } })).toBe(0);
  });

  it('rejects unknown refresh tokens', async () => {
    const res = await refresh('a'.repeat(43), 'c'.repeat(32));
    expect(res.status).toBe(401);
  });

  it('logout revokes this session; logout-all revokes every session', async () => {
    const staff = await createStaffUser({ role: 'DOOR_STAFF' });
    const phone = await signIn(app, staff);
    const laptop = await signIn(app, staff);

    const out = await phone.agent.post('/api/v1/auth/logout').set('X-CSRF-Token', phone.csrfToken);
    expect(out.status).toBe(204);
    expect(
      (
        await request(app)
          .get('/api/v1/auth/me')
          .set(...bearer(phone.accessToken))
      ).status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .get('/api/v1/auth/me')
          .set(...bearer(laptop.accessToken))
      ).status,
    ).toBe(200);

    const third = await signIn(app, staff);
    await request(app)
      .post('/api/v1/auth/logout-all')
      .set(...bearer(third.accessToken));
    expect(
      (
        await request(app)
          .get('/api/v1/auth/me')
          .set(...bearer(laptop.accessToken))
      ).status,
    ).toBe(401);
  });
});

describe('new-device alerts', () => {
  it('alerts the host when an Owner signs in from a device never seen before', async () => {
    const owner = await createStaffUser({ role: 'OWNER', totp: true });
    const deviceA = request.agent(app);

    await signIn(app, owner, deviceA); // very first login: no alert
    expect(getRecordedJobs('host-alert')).toHaveLength(0);

    await signIn(app, owner, request.agent(app)); // new device
    expect(getRecordedJobs('host-alert').map((j) => j.data.kind)).toEqual(['NEW_DEVICE_LOGIN']);
    expect(await prisma.securityEvent.count({ where: { type: 'NEW_DEVICE_LOGIN' } })).toBe(1);

    await resetTotpReplayGuard(owner.user.id);
    await signIn(app, owner, deviceA); // known device: no new alert
    expect(getRecordedJobs('host-alert')).toHaveLength(1);
  });
});

describe('password change and staff invites', () => {
  it('changing the password signs out every other device', async () => {
    const staff = await createStaffUser({ role: 'PROMOTER' });
    const current = await signIn(app, staff);
    const other = await signIn(app, staff);

    const res = await request(app)
      .post('/api/v1/auth/password')
      .set(...bearer(current.accessToken))
      .send({ currentPassword: TEST_PASSWORD, newPassword: 'a-brand-new-long-password' });
    expect(res.status).toBe(204);
    expect(
      (
        await request(app)
          .get('/api/v1/auth/me')
          .set(...bearer(other.accessToken))
      ).status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .get('/api/v1/auth/me')
          .set(...bearer(current.accessToken))
      ).status,
    ).toBe(200);
    expect((await login(staff.user.email, 'a-brand-new-long-password')).status).toBe(200);
  });

  it('an invite link sets the password exactly once and expires', async () => {
    const token = 'invite-token-' + randomUUID();
    await prisma.user.create({
      data: {
        email: 'newdoor@sns.test',
        name: 'New Door',
        role: 'DOOR_STAFF',
        status: 'INVITED',
        inviteTokenHash: sha256(token),
        inviteExpiresAt: new Date(Date.now() + 60_000),
      },
    });
    const accept = await request(app)
      .post('/api/v1/auth/invite/accept')
      .send({ token, password: 'my-own-door-password' });
    expect(accept.status).toBe(200);
    const again = await request(app)
      .post('/api/v1/auth/invite/accept')
      .send({ token, password: 'attacker-password-123' });
    expect(again.status).toBe(400);
    expect((await login('newdoor@sns.test', 'my-own-door-password')).status).toBe(200);

    const expiredToken = 'expired-token-' + randomUUID();
    await prisma.user.create({
      data: {
        email: 'late@sns.test',
        name: 'Late',
        role: 'DOOR_STAFF',
        status: 'INVITED',
        inviteTokenHash: sha256(expiredToken),
        inviteExpiresAt: new Date(Date.now() - 1000),
      },
    });
    const expired = await request(app)
      .post('/api/v1/auth/invite/accept')
      .send({ token: expiredToken, password: 'my-own-door-password' });
    expect(expired.status).toBe(400);
  });
});
