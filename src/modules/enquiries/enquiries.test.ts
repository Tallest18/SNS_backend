/** "Partner with SNS" / "Book us": a public form, so bots, spam and leaked details are the risks. */
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { getRecordedJobs } from '../../jobs/queue.js';
import { prisma } from '../../lib/prisma.js';
import { bearer, createStaffUser, makeApp, signIn, type TestApp } from '../../test/helpers.js';

let app: TestApp;
beforeEach(() => {
  app = makeApp();
});

const enquiry = {
  kind: 'BRAND_PARTNERSHIP',
  name: 'Tola Ade',
  company: 'Fizzy Drinks Ltd',
  phone: '0803 111 2222',
  email: '',
  message: 'We would love to sponsor the bar at your next party.',
  budget: '₦2m',
  preferredDate: '2027-02-14',
};
const send = (body: object) => request(app).post('/api/v1/public/enquiries').send(body);
const adminToken = async () =>
  (await signIn(app, await createStaffUser({ role: 'ADMIN', totp: true }))).accessToken;

describe('the enquiry form', () => {
  it('lands in the inbox and tells the host, without personal details in the alert', async () => {
    const res = await send(enquiry);
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ ok: true });
    const [alert] = getRecordedJobs('host-alert');
    expect(alert!.data.kind).toBe('PARTNER_ENQUIRY');
    expect(alert!.data.message).toContain('brand partnership');
    expect(alert!.data.message).not.toMatch(/Tola|Fizzy|803/);

    const token = await adminToken();
    const list = await request(app)
      .get('/api/v1/admin/enquiries')
      .set(...bearer(token));
    expect(list.body.newCount).toBe(1);
    expect(list.body.data[0]).toMatchObject({
      name: 'Tola Ade',
      phone: '+2348031112222',
      email: null,
      preferredDate: '2027-02-14',
      status: 'NEW',
    });
    const updated = await request(app)
      .patch(`/api/v1/admin/enquiries/${list.body.data[0].id}`)
      .set(...bearer(token))
      .send({ status: 'IN_PROGRESS', notes: 'Called back' });
    expect(updated.body.enquiry).toMatchObject({ status: 'IN_PROGRESS', notes: 'Called back' });
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'enquiry.update' } });
    expect(JSON.stringify(audit)).not.toContain('Called back');
  });

  it('refuses bad input', async () => {
    for (const bad of [
      { phone: '' }, // no way to answer
      { kind: 'JOB' },
      { message: 'x'.repeat(2001) },
      { status: 'CLOSED' }, // not theirs to set
    ]) {
      expect((await send({ ...enquiry, ...bad })).status).toBe(400);
    }
    expect((await send({ ...enquiry, preferredDate: '2027-02-31' })).status).toBe(400);
    expect(await prisma.partnerEnquiry.count()).toBe(0);
  });

  it('is protected against bots: Turnstile and a limit per address', async () => {
    app = makeApp({ turnstile: { enabled: true, verify: (token) => Promise.resolve(token === 'human') } });
    expect((await send(enquiry)).status).toBe(403);
    expect((await send({ ...enquiry, turnstileToken: 'human' })).status).toBe(201);
    app = makeApp();
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await send(enquiry)).status);
    expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
  });

  it('only Owner and Admin can read or delete enquiries', async () => {
    await send(enquiry);
    const { id } = await prisma.partnerEnquiry.findFirstOrThrow();
    const promoter = (await signIn(app, await createStaffUser({ role: 'PROMOTER' }))).accessToken;
    const remove = (token?: string) => {
      const req = request(app).delete(`/api/v1/admin/enquiries/${id}`);
      return token ? req.set(...bearer(token)) : req;
    };
    expect((await remove()).status).toBe(401);
    expect((await remove(promoter)).status).toBe(403);
    expect((await remove(await adminToken())).status).toBe(204);
    expect(await prisma.partnerEnquiry.count()).toBe(0);
  });
});
