/**
 * WhatsApp and Resend webhooks: forged or replayed calls are refused, STOP always works, and
 * delivery receipts only ever move a message forward.
 */
import { createHmac } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { env } from '../../config/env.js';
import { destinationHash } from '../../lib/messaging.js';
import { prisma } from '../../lib/prisma.js';
import { createContact } from '../../test/fixtures.js';
import { makeApp, recordMessages, type TestApp } from '../../test/helpers.js';
import { replyIntent } from './messaging-webhooks.service.js';

let app: TestApp;
let messages: ReturnType<typeof recordMessages>;
beforeEach(() => {
  app = makeApp();
  messages = recordMessages();
});

const metaSignature = (raw: string, secret = env.WHATSAPP_APP_SECRET!) =>
  `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;

function whatsapp(value: object, signature?: string) {
  const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ changes: [{ value }] }] });
  return request(app)
    .post('/api/v1/webhooks/whatsapp')
    .set('Content-Type', 'application/json')
    .set('X-Hub-Signature-256', signature ?? metaSignature(raw))
    .send(raw);
}

let nextMessage = 1;
const reply = (body: string, from = '2348034524521', id = `wamid.in.${nextMessage++}`) =>
  whatsapp({ messages: [{ id, from, type: 'text', text: { body } }] });

function resend(payload: object, options: { secret?: string; at?: number } = {}) {
  const raw = JSON.stringify(payload);
  const at = String(Math.floor((options.at ?? Date.now()) / 1000));
  const key = Buffer.from((options.secret ?? env.RESEND_WEBHOOK_SECRET!).replace('whsec_', ''), 'base64');
  const signature = createHmac('sha256', key).update(`evt_1.${at}.${raw}`).digest('base64');
  return request(app)
    .post('/api/v1/webhooks/resend')
    .set('Content-Type', 'application/json')
    .set({ 'svix-id': 'evt_1', 'svix-timestamp': at, 'svix-signature': `v1,bad v1,${signature}` })
    .send(raw);
}

const logFor = (contactId: string, providerMessageId: string, to: string, channel: 'WHATSAPP' | 'EMAIL') =>
  prisma.messageLog.create({
    data: {
      contactId,
      channel,
      purpose: 'BROADCAST',
      toHash: destinationHash(channel, to),
      toMasked: '***',
      provider: 'test',
      providerMessageId,
      status: 'SENT',
      sentAt: new Date(),
    },
  });

describe('WhatsApp webhook: is it really Meta?', () => {
  it('refuses missing, wrong and foreign signatures, and records the attempt', async () => {
    const ada = await createContact({ phone: '+2348034524521', yes: ['WHATSAPP'] });
    const stop = { messages: [{ id: 'x', from: '2348034524521', text: { body: 'STOP' } }] };
    for (const signature of ['', 'sha256=00', metaSignature('{}'), metaSignature('{}', 'another-secret')]) {
      expect((await whatsapp(stop, signature)).status).toBe(401);
    }
    expect((await prisma.contact.findUniqueOrThrow({ where: { id: ada.id } })).marketingWhatsapp).toBe(true);
    expect(await prisma.securityEvent.count({ where: { type: 'WEBHOOK_SIGNATURE_INVALID' } })).toBe(4);
  });

  it('only echoes the setup challenge for the right verify token, and only digits', async () => {
    const verify = (query: Record<string, string>) =>
      request(app).get('/api/v1/webhooks/whatsapp').query(query);
    const good = { 'hub.mode': 'subscribe', 'hub.verify_token': env.WHATSAPP_VERIFY_TOKEN! };
    const ok = await verify({ ...good, 'hub.challenge': '1158201444' });
    expect([ok.status, ok.text]).toEqual([200, '1158201444']);
    expect(ok.headers['content-type']).toMatch(/text\/plain/);
    expect((await verify({ ...good, 'hub.challenge': '<script>' })).status).toBe(400);
    expect((await verify({ ...good, 'hub.verify_token': 'wrong', 'hub.challenge': '1' })).status).toBe(403);
  });
});

describe('STOP and START', () => {
  it('understands how people really write it, and leaves normal chats alone', () => {
    for (const text of [
      'STOP',
      ' stop. ',
      'Stop!',
      'Unsubscribe',
      'please stop',
      'opt-out',
      'Stop promotions',
    ]) {
      expect([text, replyIntent(text)]).toEqual([text, 'stop']);
    }
    expect(replyIntent('START')).toBe('start');
    for (const text of ["Don't stop the party!", 'When does it start?', 'Is there a bus stop?', '']) {
      expect([text, replyIntent(text)]).toEqual([text, null]);
    }
  });

  it('STOP ends WhatsApp and SMS news at once and is confirmed once, even if Meta repeats it', async () => {
    const ada = await createContact({ phone: '+2348034524521', yes: ['WHATSAPP', 'SMS', 'EMAIL'] });
    expect((await reply('Stop', '2348034524521', 'wamid.same')).status).toBe(200);
    expect((await reply('Stop', '2348034524521', 'wamid.same')).status).toBe(200);
    const after = await prisma.contact.findUniqueOrThrow({ where: { id: ada.id } });
    expect(after).toMatchObject({ marketingWhatsapp: false, marketingSms: false, marketingEmail: true });
    expect(messages.sent).toHaveLength(1);
    expect(messages.sent[0]!.text).toMatch(/won't get SNS party news/);

    // START comes from the number itself, so it is a real yes.
    await reply('start');
    expect((await prisma.contact.findUniqueOrThrow({ where: { id: ada.id } })).marketingWhatsapp).toBe(true);
    const records = await prisma.consentRecord.findMany({ orderBy: { createdAt: 'asc' } });
    expect(records.at(-1)).toMatchObject({ granted: true, source: 'whatsapp-start' });
  });

  it('STOP counts even when the confirmation cannot be sent, and for numbers we do not know yet', async () => {
    const ada = await createContact({ phone: '+2348034524521', yes: ['WHATSAPP'] });
    messages.failWith = new Error('WhatsApp is down');
    expect((await reply('STOP')).status).toBe(200);
    expect((await prisma.contact.findUniqueOrThrow({ where: { id: ada.id } })).marketingWhatsapp).toBe(false);

    await reply('STOP', '2348037778888');
    const hash = destinationHash('WHATSAPP', '+2348037778888');
    expect(await prisma.suppressedDestination.findUnique({ where: { hash } })).toMatchObject({
      reason: 'whatsapp-stop',
    });
    expect(await prisma.contact.count()).toBe(1); // a stranger isn't added to the audience
  });
});

describe('delivery receipts', () => {
  it('move a message forward and never back, whatever order they arrive in', async () => {
    const ada = await createContact();
    await logFor(ada.id, 'wamid.1', ada.phone!, 'WHATSAPP');
    const receipt = (status: string, extra: object = {}) =>
      whatsapp({ statuses: [{ id: 'wamid.1', status, timestamp: '1766000000', ...extra }] });
    const current = () => prisma.messageLog.findFirstOrThrow({ where: { providerMessageId: 'wamid.1' } });

    await receipt('read');
    expect(await current()).toMatchObject({ status: 'READ', readAt: new Date(1_766_000_000_000) });
    await receipt('delivered');
    await receipt('failed', { errors: [{ title: 'Late failure' }] });
    expect(await current()).toMatchObject({ status: 'READ', error: null });
    expect((await current()).deliveredAt).not.toBeNull();

    // An unknown message id, or rubbish inside a correctly signed body, is simply ignored.
    expect((await whatsapp({ statuses: [{ id: 'wamid.unknown', status: 'read' }, 'x', null] })).status).toBe(
      200,
    );
  });

  it('a failed message keeps the reason', async () => {
    const ada = await createContact();
    await logFor(ada.id, 'wamid.1', ada.phone!, 'WHATSAPP');
    await whatsapp({
      statuses: [
        { id: 'wamid.1', status: 'failed', errors: [{ code: 131026, title: 'Message undeliverable' }] },
      ],
    });
    expect(await prisma.messageLog.findFirstOrThrow()).toMatchObject({
      status: 'FAILED',
      error: 'Message undeliverable',
    });
  });
});

describe('Resend webhook', () => {
  const event = (type: string, data: object = {}) => ({ type, data: { email_id: 'em_1', ...data } });

  it('refuses wrong secrets and old (replayed) calls', async () => {
    const payload = event('email.complained');
    const other = `whsec_${Buffer.from('some other secret!').toString('base64')}`;
    expect((await resend(payload, { secret: other })).status).toBe(401);
    expect((await resend(payload, { at: Date.now() - 10 * 60_000 })).status).toBe(401);
    expect((await resend(payload)).status).toBe(200);
  });

  it('a hard bounce or a spam complaint stops marketing email for good; a full mailbox does not', async () => {
    const ada = await createContact({ email: 'ada@x.com', yes: ['EMAIL'] });
    await logFor(ada.id, 'em_1', 'ada@x.com', 'EMAIL');
    const emailOn = async () =>
      (await prisma.contact.findUniqueOrThrow({ where: { id: ada.id } })).marketingEmail;

    await resend(event('email.bounced', { bounce: { type: 'Transient', message: 'Mailbox full' } }));
    expect(await emailOn()).toBe(true);
    await resend(event('email.bounced', { bounce: { type: 'Permanent', message: 'No such user' } }));
    expect(await emailOn()).toBe(false);
    expect(await prisma.suppressedDestination.findFirstOrThrow()).toMatchObject({
      hash: destinationHash('EMAIL', 'ada@x.com'),
      reason: 'email-bounce',
    });
    const latest = await prisma.consentRecord.findFirstOrThrow({ orderBy: { createdAt: 'desc' } });
    expect(latest).toMatchObject({ granted: false, source: 'email-bounce' });
  });

  it('records deliveries and opens', async () => {
    const ada = await createContact({ email: 'ada@x.com' });
    await logFor(ada.id, 'em_1', 'ada@x.com', 'EMAIL');
    await resend(event('email.delivered'));
    await resend(event('email.opened'));
    expect(await prisma.messageLog.findFirstOrThrow()).toMatchObject({ status: 'READ' });
  });
});
