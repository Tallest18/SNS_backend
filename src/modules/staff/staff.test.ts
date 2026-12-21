/**
 * Staff management (Owner only): RBAC, 2FA step-up for sensitive actions, privilege escalation,
 * immediate sign-out on disable/role change, audit trail.
 */
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Role } from '../../config/roles.js';
import { getRecordedJobs } from '../../jobs/queue.js';
import { sha256 } from '../../lib/crypto.js';
import { prisma } from '../../lib/prisma.js';
import { createFirstOwner } from './first-owner.js';
import {
  TEST_PASSWORD,
  bearer,
  cookieValue,
  createStaffUser,
  makeApp,
  nextTotpCode,
  signIn,
  type TestApp,
  type TestUser,
} from '../../test/helpers.js';

let app: TestApp;
let owner: TestUser;

beforeEach(async () => {
  app = makeApp();
  owner = await createStaffUser({ role: 'OWNER', totp: true });
});

afterEach(() => {
  vi.useRealTimers();
});

/** Owner signs in; completing 2FA counts as a fresh step-up. */
async function ownerToken(): Promise<string> {
  return (await signIn(app, owner)).accessToken;
}

const invite = (token: string, body: Record<string, unknown>) =>
  request(app)
    .post('/api/v1/staff')
    .set(...bearer(token))
    .send(body);

describe('who can manage staff', () => {
  it('refuses anonymous callers (401)', async () => {
    expect((await request(app).get('/api/v1/staff')).status).toBe(401);
  });

  it.each<Role>(['ADMIN', 'DOOR_STAFF', 'PROMOTER'])('refuses %s (403)', async (role) => {
    const staff = await createStaffUser({ role, totp: role === 'ADMIN' });
    const { accessToken } = await signIn(app, staff);
    const list = await request(app)
      .get('/api/v1/staff')
      .set(...bearer(accessToken));
    expect(list.status).toBe(403);
    const create = await invite(accessToken, { email: 'x@sns.test', name: 'Sneaky', role: 'ADMIN' });
    expect(create.status).toBe(403);
    expect(await prisma.user.count({ where: { email: 'x@sns.test' } })).toBe(0);
    expect(
      await prisma.securityEvent.count({ where: { type: 'ACCESS_DENIED', userId: staff.user.id } }),
    ).toBe(2);
  });

  it('lets the Owner list staff, with phone numbers masked', async () => {
    await prisma.user.update({ where: { id: owner.user.id }, data: { phone: '+2348034524521' } });
    const res = await request(app)
      .get('/api/v1/staff')
      .set(...bearer(await ownerToken()));
    expect(res.status).toBe(200);
    expect(res.body.data[0].phone).toBe('+234 803 *** 4521');
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|totpSecret|inviteToken/);
  });
});

describe('2FA step-up for sensitive actions', () => {
  it('a token without a fresh 2FA confirmation cannot invite staff', async () => {
    const session = await signIn(app, owner);
    // A refreshed access token carries no step-up.
    const refreshed = await session.agent.post('/api/v1/auth/refresh').set('X-CSRF-Token', session.csrfToken);
    expect(refreshed.status).toBe(200);
    const blocked = await invite(refreshed.body.accessToken, {
      email: 'door2@sns.test',
      name: 'Door Two',
      role: 'DOOR_STAFF',
    });
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe('STEP_UP_REQUIRED');

    const stepUp = await request(app)
      .post('/api/v1/auth/step-up')
      .set(...bearer(refreshed.body.accessToken))
      .send({ code: nextTotpCode(owner.totpSecret!) });
    expect(stepUp.status).toBe(200);
    const allowed = await invite(stepUp.body.accessToken, {
      email: 'door2@sns.test',
      name: 'Door Two',
      role: 'DOOR_STAFF',
    });
    expect(allowed.status).toBe(201);
  });

  it('a step-up expires after 5 minutes', async () => {
    const token = await ownerToken();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 6 * 60 * 1000);
    const res = await invite(token, { email: 'late@sns.test', name: 'Too Late', role: 'DOOR_STAFF' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('STEP_UP_REQUIRED');
  });
});

describe('inviting staff', () => {
  it('creates an invited account with a one-time link and an audit entry without secrets', async () => {
    const res = await invite(await ownerToken(), { email: 'Ada@SNS.test', name: 'Ada Admin', role: 'ADMIN' });
    expect(res.status).toBe(201);
    expect(res.body.staff).toMatchObject({ email: 'ada@sns.test', role: 'ADMIN', status: 'INVITED' });
    const token = /\/admin\/invite\/([A-Za-z0-9_-]{43})$/.exec(res.body.inviteUrl as string)?.[1];
    expect(token).toBeDefined();

    const stored = await prisma.user.findUniqueOrThrow({ where: { email: 'ada@sns.test' } });
    expect(stored.inviteTokenHash).toBe(sha256(token!));
    expect(stored.passwordHash).toBeNull();

    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'staff.create' } });
    expect(audit.actorUserId).toBe(owner.user.id);
    expect(audit.after).toMatchObject({ email: 'ada@sns.test', role: 'ADMIN' });
    expect(JSON.stringify(audit)).not.toContain(token!);
    expect(getRecordedJobs('host-alert').map((j) => j.data.kind)).toContain('STAFF_CHANGE');

    // The new Admin sets a password, then must enrol 2FA before getting a session.
    const accept = await request(app)
      .post('/api/v1/auth/invite/accept')
      .send({ token, password: 'ada-strong-password-1' });
    expect(accept.status).toBe(200);
    const login = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'ada@sns.test', password: 'ada-strong-password-1' });
    expect(login.body.status).toBe('MFA_ENROLLMENT_REQUIRED');
    expect(cookieValue(login, 'sns_rt')).toBeUndefined();
  });

  it('can never create another Owner', async () => {
    const res = await invite(await ownerToken(), {
      email: 'boss2@sns.test',
      name: 'Second Boss',
      role: 'OWNER',
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects duplicate emails', async () => {
    const token = await ownerToken();
    expect((await invite(token, { email: 'dup@sns.test', name: 'Dup One', role: 'DOOR_STAFF' })).status).toBe(
      201,
    );
    expect((await invite(token, { email: 'dup@sns.test', name: 'Dup Two', role: 'DOOR_STAFF' })).status).toBe(
      409,
    );
  });

  it('creating a promoter also creates their promoter profile', async () => {
    const res = await invite(await ownerToken(), {
      email: 'promo@sns.test',
      name: 'Promo Queen',
      role: 'PROMOTER',
    });
    expect(res.status).toBe(201);
    const promoter = await prisma.promoter.findFirst({ where: { user: { email: 'promo@sns.test' } } });
    expect(promoter?.displayName).toBe('Promo Queen');
  });
});

describe('changing staff', () => {
  it('the Owner account cannot be edited or disabled through the API', async () => {
    const token = await ownerToken();
    const res = await request(app)
      .patch(`/api/v1/staff/${owner.user.id}`)
      .set(...bearer(token))
      .send({ status: 'DISABLED' });
    expect(res.status).toBe(403);
  });

  it('disabling a staff member signs them out immediately, with before/after in the audit log', async () => {
    const door = await createStaffUser({ role: 'DOOR_STAFF' });
    const doorSession = await signIn(app, door);
    expect(
      (
        await request(app)
          .get('/api/v1/auth/me')
          .set(...bearer(doorSession.accessToken))
      ).status,
    ).toBe(200);

    const res = await request(app)
      .patch(`/api/v1/staff/${door.user.id}`)
      .set(...bearer(await ownerToken()))
      .send({ status: 'DISABLED' });
    expect(res.status).toBe(200);
    expect(
      (
        await request(app)
          .get('/api/v1/auth/me')
          .set(...bearer(doorSession.accessToken))
      ).status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .post('/api/v1/auth/login')
          .send({ email: door.user.email, password: TEST_PASSWORD })
      ).status,
    ).toBe(403);

    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'staff.update', entityId: door.user.id },
    });
    expect(audit.before).toMatchObject({ status: 'ACTIVE' });
    expect(audit.after).toMatchObject({ status: 'DISABLED' });
  });

  it('a role change signs the person out, and a promotion to Admin forces 2FA enrolment', async () => {
    const promoter = await createStaffUser({ role: 'PROMOTER' });
    const old = await signIn(app, promoter);

    const res = await request(app)
      .patch(`/api/v1/staff/${promoter.user.id}`)
      .set(...bearer(await ownerToken()))
      .send({ role: 'ADMIN' });
    expect(res.status).toBe(200);
    expect(
      (
        await request(app)
          .get('/api/v1/auth/me')
          .set(...bearer(old.accessToken))
      ).status,
    ).toBe(401);

    const login = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: promoter.user.email, password: TEST_PASSWORD });
    expect(login.body.status).toBe('MFA_ENROLLMENT_REQUIRED');
    expect(await prisma.securityEvent.count({ where: { type: 'STAFF_PRIVILEGE_CHANGE' } })).toBe(1);
  });

  it('can sign a staff member out of every device', async () => {
    const door = await createStaffUser({ role: 'DOOR_STAFF' });
    const a = await signIn(app, door);
    const b = await signIn(app, door);
    const res = await request(app)
      .post(`/api/v1/staff/${door.user.id}/revoke-sessions`)
      .set(...bearer(await ownerToken()));
    expect(res.status).toBe(200);
    expect(res.body.sessionsRevoked).toBe(2);
    for (const s of [a, b]) {
      expect(
        (
          await request(app)
            .get('/api/v1/auth/me')
            .set(...bearer(s.accessToken))
        ).status,
      ).toBe(401);
    }
  });

  it('validates ids: malformed → 400, unknown → 404', async () => {
    const token = await ownerToken();
    expect(
      (
        await request(app)
          .patch('/api/v1/staff/not-a-uuid')
          .set(...bearer(token))
          .send({ name: 'X Y' })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .patch('/api/v1/staff/0b8f6a0e-4a8e-4f8e-9d3a-3c7b2f9a1e11')
          .set(...bearer(token))
          .send({ name: 'X Y' })
      ).status,
    ).toBe(404);
  });
});

describe('the first Owner on a new database (npm run owner:create)', () => {
  it('creates only the Owner, audited, and never a second one', async () => {
    await prisma.user.deleteMany({ where: { id: owner.user.id } });
    const created = await createFirstOwner({
      email: 'Host@Example.com',
      name: 'SNS Host',
      password: 'a long passphrase 2027',
    });
    const user = await prisma.user.findUniqueOrThrow({ where: { id: created.id } });
    expect(user).toMatchObject({ email: 'host@example.com', role: 'OWNER', status: 'ACTIVE' });
    expect(user.passwordHash).not.toContain('passphrase');
    expect(await prisma.event.count()).toBe(0);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'staff.owner_created' } });
    expect(JSON.stringify(audit)).not.toContain('passphrase');

    await expect(
      createFirstOwner({ email: 'second@example.com', name: 'Someone', password: 'another long passphrase' }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await prisma.user.count({ where: { role: 'OWNER' } })).toBe(1);
  });

  it('refuses a short or repetitive password and a bad email', async () => {
    await prisma.user.deleteMany({ where: { id: owner.user.id } });
    await expect(
      createFirstOwner({ email: 'host@example.com', name: 'Host', password: 'short' }),
    ).rejects.toThrow();
    await expect(
      createFirstOwner({ email: 'host@example.com', name: 'Host', password: 'aaaaaaaaaaaaaaaa' }),
    ).rejects.toThrow();
    await expect(
      createFirstOwner({ email: 'not-an-email', name: 'Host', password: 'a long passphrase 2027' }),
    ).rejects.toThrow();
    expect(await prisma.user.count()).toBe(0);
  });
});
