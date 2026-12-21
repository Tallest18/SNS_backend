/**
 * Attendee OTP login attacks (Section 3A.4): brute force, replay, expiry, enumeration,
 * SMS/WhatsApp cost-draining, bots.
 */
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { getRecordedJobs } from '../../jobs/queue.js';
import { pepperedHash, unsealJson } from '../../lib/crypto.js';
import { destinationHash } from '../../lib/messaging.js';
import { prisma } from '../../lib/prisma.js';
import { bearer, makeApp, type TestApp } from '../../test/helpers.js';
import type { OtpDelivery } from './otp.service.js';

const PHONE = '+2348031234567';
let app: TestApp;

beforeEach(async () => {
  app = makeApp();
  await prisma.contact.create({ data: { phone: PHONE, firstName: 'Tolu', source: 'CHECKOUT' } });
});

const requestCode = (phone = '0803 123 4567', a: TestApp = app) =>
  request(a).post('/api/v1/auth/otp/request').send({ channel: 'WHATSAPP', phone });
const verifyCode = (code: string, phone = PHONE) =>
  request(app).post('/api/v1/auth/otp/verify').send({ channel: 'WHATSAPP', phone, code });

function lastDelivery(): OtpDelivery {
  const job = getRecordedJobs('send-otp').at(-1);
  if (!job) throw new Error('no OTP was queued');
  return unsealJson<OtpDelivery>(job.data.sealed);
}

const wrongCode = (code: string) => (code === '000000' ? '111111' : '000000');

describe('requesting a code', () => {
  it('queues a WhatsApp code for a known contact, and answers identically for unknown numbers', async () => {
    const known = await requestCode();
    const unknown = await requestCode('0809 999 8888');
    expect(known.status).toBe(202);
    expect(unknown.status).toBe(202);
    expect(unknown.body).toEqual(known.body);

    // Only the real contact gets a message: no SMS/WhatsApp cost for random numbers.
    expect(getRecordedJobs('send-otp')).toHaveLength(1);
    const delivery = lastDelivery();
    expect(delivery.destination).toBe(PHONE);
    expect(delivery.channel).toBe('WHATSAPP');
    expect(delivery.code).toMatch(/^\d{6}$/);
  });

  it('never stores the code or the phone number in plain text', async () => {
    await requestCode();
    const { code } = lastDelivery();
    const [challenge] = await prisma.otpChallenge.findMany();
    expect(challenge!.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(challenge!.codeHash).not.toContain(code);
    expect(challenge!.destinationHash).not.toContain('8031234567');

    // The queued job payload is encrypted too.
    const sealed = getRecordedJobs('send-otp')[0]!.data.sealed;
    expect(sealed).not.toContain(code);
    expect(sealed).not.toContain('8031234567');
  });

  it('limits sends per number: 3 per 15 minutes', async () => {
    for (let i = 0; i < 3; i += 1) expect((await requestCode()).status).toBe(202);
    const blocked = await requestCode();
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('RATE_LIMITED');
    expect(await prisma.securityEvent.count({ where: { type: 'OTP_THROTTLED' } })).toBe(1);
  });

  it('limits OTP requests per IP across different numbers', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 11; i += 1) {
      statuses.push((await requestCode(`0803 555 ${String(1000 + i)}`)).status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 202)).toBe(true);
    expect(statuses[10]).toBe(429);
  });

  it('requires a valid Turnstile token when bot protection is enabled', async () => {
    const protectedApp = makeApp({
      turnstile: { enabled: true, verify: (token) => Promise.resolve(token === 'human-token') },
    });
    const send = (turnstileToken?: string) =>
      request(protectedApp)
        .post('/api/v1/auth/otp/request')
        .send({ channel: 'WHATSAPP', phone: PHONE, ...(turnstileToken ? { turnstileToken } : {}) });

    const missing = await send();
    expect(missing.status).toBe(403);
    expect(missing.body.error.code).toBe('TURNSTILE_FAILED');
    expect((await send('bot-token')).status).toBe(403);
    expect((await send('human-token')).status).toBe(202);
  });
});

describe('verifying a code', () => {
  it('signs the attendee in with the right code', async () => {
    await requestCode();
    const res = await verifyCode(lastDelivery().code);
    expect(res.status).toBe(200);
    expect(res.body.contact.firstName).toBe('Tolu');
    const me = await request(app)
      .get('/api/v1/auth/me')
      .set(...bearer(res.body.accessToken));
    expect(me.status).toBe(200);
    expect(me.body.kind).toBe('contact');
  });

  it('an attendee session can never reach staff endpoints', async () => {
    await requestCode();
    const { accessToken } = (await verifyCode(lastDelivery().code)).body as { accessToken: string };
    expect(
      (
        await request(app)
          .get('/api/v1/staff')
          .set(...bearer(accessToken))
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get('/api/v1/audit')
          .set(...bearer(accessToken))
      ).status,
    ).toBe(403);
  });

  it('a code works only once', async () => {
    await requestCode();
    const { code } = lastDelivery();
    expect((await verifyCode(code)).status).toBe(200);
    const again = await verifyCode(code);
    expect(again.status).toBe(400);
    expect(again.body.error.code).toBe('OTP_INVALID');
  });

  it('locks the code after 5 wrong guesses; even the right code then fails', async () => {
    await requestCode();
    const { code } = lastDelivery();
    for (let i = 1; i <= 4; i += 1) {
      const res = await verifyCode(wrongCode(code));
      expect(res.status).toBe(400);
      expect(res.body.error.details.remainingAttempts).toBe(5 - i);
    }
    const fifth = await verifyCode(wrongCode(code));
    expect(fifth.status).toBe(429);
    expect(fifth.body.error.code).toBe('OTP_LOCKED');
    expect((await verifyCode(code)).status).not.toBe(200);
    expect(await prisma.securityEvent.count({ where: { type: 'OTP_LOCKED' } })).toBe(1);
  });

  it('rejects expired codes', async () => {
    await requestCode();
    await prisma.otpChallenge.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
    const res = await verifyCode(lastDelivery().code);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('OTP_EXPIRED');
  });

  it('requesting a new code invalidates the previous one', async () => {
    await requestCode();
    const first = lastDelivery().code;
    await requestCode();
    const second = lastDelivery().code;
    if (first !== second) expect((await verifyCode(first)).status).toBe(400);
    expect((await verifyCode(second)).status).toBe(200);
  });

  it('a guessed code for a number that is not a contact never creates a session', async () => {
    const stranger = '+2348099998888';
    const id = randomUUID();
    await prisma.otpChallenge.create({
      data: {
        id,
        channel: 'WHATSAPP',
        destinationHash: destinationHash('WHATSAPP', stranger),
        codeHash: pepperedHash(`otp:${id}:123456`),
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const res = await verifyCode('123456', stranger);
    expect(res.status).toBe(400);
    expect(await prisma.session.count()).toBe(0);
  });
});
