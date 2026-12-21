/**
 * Audit log (Section 3A.5): readable by Owner/Admin only, impossible to edit or delete,
 * even directly in the database.
 */
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { scrubForAudit, writeAudit } from '../../lib/audit.js';
import { prisma } from '../../lib/prisma.js';
import { bearer, createStaffUser, makeApp, signIn, type TestApp } from '../../test/helpers.js';

let app: TestApp;
beforeEach(() => {
  app = makeApp();
});

describe('reading the audit log', () => {
  it('Admins can read it; door staff and promoters cannot', async () => {
    const admin = await createStaffUser({ role: 'ADMIN', totp: true });
    const door = await createStaffUser({ role: 'DOOR_STAFF' });
    const promoter = await createStaffUser({ role: 'PROMOTER' });

    const adminRes = await request(app)
      .get('/api/v1/audit')
      .set(...bearer((await signIn(app, admin)).accessToken));
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.data.map((e: { action: string }) => e.action)).toContain('auth.login');

    for (const user of [door, promoter]) {
      const res = await request(app)
        .get('/api/v1/audit')
        .set(...bearer((await signIn(app, user)).accessToken));
      expect(res.status).toBe(403);
    }
  });

  it('paginates newest first with a cursor', async () => {
    for (let i = 0; i < 5; i += 1) await writeAudit({ actor: { type: 'SYSTEM' }, action: `test.entry.${i}` });
    const admin = await createStaffUser({ role: 'ADMIN', totp: true });
    const token = (await signIn(app, admin)).accessToken;

    const page1 = await request(app)
      .get('/api/v1/audit?limit=3&action=test.entry.4')
      .set(...bearer(token));
    expect(page1.body.data).toHaveLength(1);

    const all = await request(app)
      .get('/api/v1/audit?limit=3')
      .set(...bearer(token));
    expect(all.body.data).toHaveLength(3);
    expect(all.body.nextCursor).toEqual(expect.any(String));
    const next = await request(app)
      .get(`/api/v1/audit?limit=3&cursor=${all.body.nextCursor}`)
      .set(...bearer(token));
    expect(next.status).toBe(200);
    const ids = new Set([...all.body.data, ...next.body.data].map((e: { id: string }) => e.id));
    expect(ids.size).toBe(all.body.data.length + next.body.data.length);
  });

  it('names who did it and filters by kind of action (the activity screen)', async () => {
    const admin = await createStaffUser({ role: 'ADMIN', totp: true });
    await writeAudit({ actor: { type: 'USER', userId: admin.user.id }, action: 'order.refund' });
    await writeAudit({ actor: { type: 'SYSTEM' }, action: 'order.paid' });
    await writeAudit({ actor: { type: 'SYSTEM' }, action: 'settings.brand' });
    const res = await request(app)
      .get('/api/v1/audit?actionPrefix=order.')
      .set(...bearer((await signIn(app, admin)).accessToken));
    expect(res.body.data.map((e: { action: string }) => e.action)).toEqual(['order.paid', 'order.refund']);
    expect(res.body.data[1].actor).toEqual({ name: 'Test ADMIN', role: 'ADMIN' });
    expect(res.body.data[0].actor).toBeNull();
    const bad = await request(app)
      .get('/api/v1/audit?actionPrefix=order')
      .set(...bearer((await signIn(app, admin)).accessToken));
    expect(bad.status).toBe(400);
  });

  it('lists security events for the host', async () => {
    await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'nobody@sns.test', password: 'wrong-password' });
    const owner = await createStaffUser({ role: 'OWNER', totp: true });
    const res = await request(app)
      .get('/api/v1/audit/security-events?type=LOGIN_FAILED')
      .set(...bearer((await signIn(app, owner)).accessToken));
    expect(res.status).toBe(200);
    expect(res.body.data.length).toBeGreaterThanOrEqual(1);
  });

  it('has no API for changing or deleting entries', async () => {
    await writeAudit({ actor: { type: 'SYSTEM' }, action: 'test.entry' });
    const row = await prisma.auditLog.findFirstOrThrow();
    const owner = await createStaffUser({ role: 'OWNER', totp: true });
    const token = (await signIn(app, owner)).accessToken;
    expect(
      (
        await request(app)
          .patch(`/api/v1/audit/${row.id}`)
          .set(...bearer(token))
          .send({})
      ).status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .delete(`/api/v1/audit/${row.id}`)
          .set(...bearer(token))
      ).status,
    ).toBe(404);
  });
});

describe('append-only at the database level', () => {
  it('rejects UPDATE, DELETE and TRUNCATE on AuditLog', async () => {
    await writeAudit({ actor: { type: 'SYSTEM' }, action: 'test.original' });
    const row = await prisma.auditLog.findFirstOrThrow();

    await expect(
      prisma.auditLog.update({ where: { id: row.id }, data: { action: 'test.tampered' } }),
    ).rejects.toThrow(/append-only/i);
    await expect(prisma.auditLog.delete({ where: { id: row.id } })).rejects.toThrow(/append-only/i);
    await expect(prisma.auditLog.deleteMany({})).rejects.toThrow(/append-only/i);
    await expect(prisma.$executeRaw`TRUNCATE TABLE "AuditLog"`).rejects.toThrow(/append-only/i);

    expect((await prisma.auditLog.findUniqueOrThrow({ where: { id: row.id } })).action).toBe('test.original');
  });
});

describe('scrubbing secrets from snapshots', () => {
  it('removes passwords, tokens, hashes and 2FA secrets at any depth', () => {
    const scrubbed = scrubForAudit({
      email: 'a@sns.test',
      passwordHash: 'x',
      nested: { inviteToken: 'y', totpSecretEnc: 'z', role: 'ADMIN' },
      list: [{ refreshToken: 'r', name: 'ok' }],
      when: new Date('2026-12-07T10:00:00Z'),
    });
    expect(scrubbed).toEqual({
      email: 'a@sns.test',
      nested: { role: 'ADMIN' },
      list: [{ name: 'ok' }],
      when: '2026-12-07T10:00:00.000Z',
    });
  });
});
