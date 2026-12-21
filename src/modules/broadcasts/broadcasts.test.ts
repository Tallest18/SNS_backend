/**
 * Segments and broadcasts: only people who said yes, once each, with a way out in every message,
 * links only to our own site, a 2FA step-up to send, and a Cancel that works half-way through.
 */
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { BROADCASTS } from '../../config/constants.js';
import { getRecordedJobs } from '../../jobs/queue.js';
import { ProviderError } from '../../lib/messaging.js';
import { prisma } from '../../lib/prisma.js';
import { createChristmasParty, createContact, daysFromNow, giveTicket } from '../../test/fixtures.js';
import {
  bearer,
  createStaffUser,
  makeApp,
  recordMessages,
  signIn,
  tokenWithoutStepUp,
  type TestApp,
  type TestUser,
} from '../../test/helpers.js';
import { optOut } from '../contacts/consent.service.js';
import { SYSTEM_SEGMENTS } from '../segments/segments.service.js';
import { runBroadcastBatch, smsParts, sweepBroadcasts } from './broadcasts.service.js';
import { extractVariables, foreignLinks, metaVersion, renderTemplate, whatsappParams } from './render.js';

let app: TestApp;
let admin: TestUser;
let token: string;
let party: Awaited<ReturnType<typeof createChristmasParty>>;
let messages: ReturnType<typeof recordMessages>;

const EVERYONE = SYSTEM_SEGMENTS[0]!.id;
const BODY = 'Hey {{first_name}}! {{event}} is on {{date}}. Get your ticket here: {{link}} before they go.';

beforeEach(async () => {
  app = makeApp();
  messages = recordMessages();
  party = await createChristmasParty();
  admin = await createStaffUser({ role: 'ADMIN', totp: true });
  token = (await signIn(app, admin)).accessToken;
});

const call = (
  method: 'get' | 'post' | 'put' | 'patch' | 'delete',
  path: string,
  body?: object,
  auth = token,
) =>
  request(app)
    [method](`/api/v1/admin${path}`)
    .set(...bearer(auth))
    .send(body);

const newTemplate = (extra: object = {}) =>
  call('post', '/message-templates', { name: 'New party', subject: 'SNS news', body: BODY, ...extra });

async function newBroadcast(extra: object = {}) {
  const template = await newTemplate();
  const res = await call('post', '/broadcasts', {
    name: 'Christmas launch',
    segmentId: EVERYONE,
    templateId: template.body.template.id,
    channels: ['WHATSAPP', 'EMAIL'],
    eventId: party.event.id,
    ...extra,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.broadcast as { id: string; audience: object; problems: string[] };
}

async function runToEnd(id: string): Promise<number> {
  let batches = 0;
  while ((await runBroadcastBatch(id)).more) {
    if (++batches > 50) throw new Error('the broadcast never ends');
  }
  return batches;
}

const statusOf = async (id: string) => (await prisma.broadcast.findUniqueOrThrow({ where: { id } })).status;

describe('segments', () => {
  const names = async (rules: object) => {
    const res = await call('post', '/segments', { name: 'Test segment', rules });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const list = await call('get', `/contacts?segmentId=${res.body.segment.id}`);
    expect(list.body.total).toBe(res.body.segment.reach.total);
    return list.body.contacts.map((c: { name: string }) => c.name).sort();
  };

  it('finds people by what they did', async () => {
    const old = await createChristmasParty({ startsAt: daysFromNow(-200), status: 'PAST' });
    const recent = await createChristmasParty({ startsAt: daysFromNow(-20), status: 'PAST' });
    const regular = await createContact({
      firstName: 'Regular',
      tags: ['lekki'],
      lastAttendedAt: daysFromNow(-20),
    });
    const lapsed = await createContact({ firstName: 'Lapsed', lastAttendedAt: daysFromNow(-200) });
    const vip = await createContact({ firstName: 'Vip' });
    const waiting = await createContact({ firstName: 'Waiting', source: 'WAITLIST' });
    const came = (days: number) => ({ status: 'CHECKED_IN' as const, checkedInAt: daysFromNow(days) });
    await giveTicket(regular, old.event, old.tiers.girls, came(-200));
    await giveTicket(regular, recent.event, recent.tiers.girls, came(-20));
    await giveTicket(lapsed, old.event, old.tiers.girls, came(-200));
    // Two tickets to the same party count as one edition.
    await giveTicket(lapsed, old.event, old.tiers.girls, came(-200));
    await giveTicket(vip, party.event, party.tiers.vip);
    await prisma.waitlistEntry.create({ data: { eventId: party.event.id, contactId: waiting.id } });

    expect(await names({ attendedMin: 2 })).toEqual(['Regular']);
    expect(await names({ inactiveDays: 90 })).toEqual(['Lapsed']);
    expect(await names({ boughtTierType: 'VIP' })).toEqual(['Vip']);
    expect(await names({ hasTicketEventId: party.event.id })).toEqual(['Vip']);
    expect(await names({ attendedMin: 1, noTicketEventId: party.event.id })).toEqual(['Lapsed', 'Regular']);
    expect(await names({ attendedEventId: recent.event.id })).toEqual(['Regular']);
    expect(await names({ waitlistEventId: party.event.id })).toEqual(['Waiting']);
    expect(await names({ tagsAny: ['lekki', 'ikeja'] })).toEqual(['Regular']);
    expect(await names({ spentMinKobo: 5_000_000 })).toEqual(['Vip']);
    expect(await names({ source: 'WAITLIST' })).toEqual(['Waiting']);
  });

  it('refuses unknown rules, empty ones and anything that looks like SQL; built-ins are fixed', async () => {
    for (const rules of [
      {},
      { sql: '1=1' },
      { attendedMin: '2; DROP TABLE "Contact"' },
      { tagsAny: ['x\'); DELETE FROM "Contact"; --'] },
      { source: 'HACKED' },
    ]) {
      expect((await call('post', '/segments', { name: 'Bad', rules })).status).toBe(400);
    }
    expect((await call('get', '/segments')).body.segments).toHaveLength(SYSTEM_SEGMENTS.length);
    expect((await call('patch', `/segments/${EVERYONE}`, { name: 'Mine' })).status).toBe(409);
    expect((await call('delete', `/segments/${EVERYONE}`)).status).toBe(409);
  });
});

describe('messages', () => {
  it('only allow our four placeholders and links to our own site', async () => {
    const bad = [
      'Hey {{frist_name}}, tickets are out now!',
      'Hey {{first_name}}, get tickets at https://sns-tickets.evil.com now',
      'Hey {{first_name}}, get tickets at sns-tickets.shop now',
      'Hey {{first_name}}, get tickets at http://localhost:3000@evil.com now',
      '{{first_name}} starts with a placeholder',
    ];
    for (const body of bad) {
      const res = await newTemplate({ body });
      expect([res.status, body]).toEqual([400, body]);
    }
    const ok = await newTemplate({ body: 'Hi {{first_name}}! See http://localhost:3000/events tonight.' });
    expect(ok.status).toBe(201);
    expect((await newTemplate()).status).toBe(409); // same name
    expect((await newTemplate({ name: 'No subject', channel: 'EMAIL', subject: '' })).status).toBe(400);
  });

  it('a WhatsApp approval is for the exact words: changing the text takes it away', async () => {
    const approved = await newTemplate({ waTemplateName: 'sns_new_party', waApproved: true });
    const { id, waApproved } = approved.body.template;
    expect(waApproved).toBe(true);
    const put = (extra: object) =>
      call('put', `/message-templates/${id}`, {
        name: 'New party',
        subject: 'SNS news',
        body: BODY,
        waTemplateName: 'sns_new_party',
        waApproved: true,
        ...extra,
      });
    expect((await put({})).body.template.waApproved).toBe(true);
    expect((await put({ body: `${BODY} Hurry!` })).body.template.waApproved).toBe(false);
    expect((await put({ waTemplateName: '', waApproved: true })).status).toBe(400);
  });

  it('renders text, WhatsApp parameters and the version to send to Meta', () => {
    const values = { first_name: 'Ada', event: 'SNS\n  Christmas', date: 'Sat', link: 'http://x/e' };
    expect(renderTemplate('Hi {{ first_name }}, {{event}}!', values)).toBe('Hi Ada, SNS\n  Christmas!');
    expect(whatsappParams(BODY, values)).toEqual(['Ada', 'SNS Christmas', 'Sat', 'http://x/e']);
    expect(extractVariables('{{link}} {{first_name}} {{link}}')).toEqual(['link', 'first_name']);
    const meta = metaVersion('Hi {{first_name}}, {{link}} and {{first_name}}.');
    expect(meta.text).toBe('Hi {{1}}, {{2}} and {{1}}.\n\nReply STOP to stop these messages.');
    expect(foreignLinks('See www.sns.ng/e and sns.ng, not bit.ly/x', 'sns.ng')).toEqual(['bit.ly/x']);
    expect(foreignLinks('Doors 9pm.Come early. N5,000.00 each', null)).toEqual([]);
    expect(smsParts('a'.repeat(160))).toBe(1);
    expect(smsParts('a'.repeat(161))).toBe(2);
    expect(smsParts(`🎉${'a'.repeat(70)}`)).toBe(2);
  });
});

describe('sending a broadcast', () => {
  it('goes once to each person who agreed, on the first channel they agreed to, with a way out', async () => {
    await createContact({
      firstName: 'Both',
      phone: '+2348031110001',
      email: 'both@x.com',
      yes: ['WHATSAPP', 'EMAIL'],
    });
    await createContact({ firstName: 'Mail', phone: '+2348031110002', email: 'mail@x.com', yes: ['EMAIL'] });
    await createContact({ firstName: 'Never', phone: '+2348031110003', email: 'never@x.com' });
    await createContact({
      firstName: 'Stopped',
      phone: '+2348031110004',
      yes: ['WHATSAPP'],
      no: ['WHATSAPP'],
    });
    await createContact({ firstName: 'Texts', phone: '+2348031110005', yes: ['SMS'] });

    const broadcast = await newBroadcast();
    expect(broadcast.problems).toEqual([]);
    expect(broadcast.audience).toEqual({ total: 2, whatsapp: 1, email: 1, sms: 0, notReachable: 3 });
    expect((await call('post', `/broadcasts/${broadcast.id}/send`)).status).toBe(202);
    expect(getRecordedJobs('send-broadcast').map((j) => j.data)).toEqual([{ broadcastId: broadcast.id }]);
    expect(getRecordedJobs('host-alert').map((j) => j.data.kind)).toContain('BROADCAST');
    await runToEnd(broadcast.id);

    expect(messages.sent.map((m) => [m.channel, m.to]).sort()).toEqual([
      ['EMAIL', 'mail@x.com'],
      ['WHATSAPP', '+2348031110001'],
    ]);
    const whatsapp = messages.sent.find((m) => m.channel === 'WHATSAPP')!;
    expect(whatsapp.text).toMatch(/^Hey Both! SNS Mainland Christmas House Party is on /);
    expect(whatsapp.text).toMatch(/Reply STOP to stop these messages\.$/);
    expect(whatsapp.text).toMatch(new RegExp(`http://localhost:3000/e/${party.event.slug}\\?m=[\\w-]{22} `));
    const email = messages.sent.find((m) => m.channel === 'EMAIL')!;
    expect(email.text).toMatch(/Unsubscribe: http:\/\/localhost:3000\/u\/[\w-]{46}\?c=e$/);
    expect(email.unsubscribeUrl).toMatch(/\/api\/v1\/public\/unsubscribe\/one-click\?t=[\w-]{46}$/);

    expect(await statusOf(broadcast.id)).toBe('SENT');
    const detail = (await call('get', `/broadcasts/${broadcast.id}`)).body.broadcast;
    expect(detail.stats).toMatchObject({ people: 2, sent: 2, failed: 0, queued: 0 });
    // Numbers are never stored in the log.
    expect(JSON.stringify(await prisma.messageLog.findMany())).not.toMatch(/8031110001|mail@x/);

    // The job runs again (a retry, a second worker): nobody is messaged twice.
    await runToEnd(broadcast.id);
    await prisma.broadcast.update({
      where: { id: broadcast.id },
      data: { status: 'SENDING', startedAt: null },
    });
    await runToEnd(broadcast.id);
    expect(messages.sent).toHaveLength(2);
  });

  it('needs a fresh 2FA check, and can only be sent once', async () => {
    await createContact({ yes: ['WHATSAPP'] });
    const { id } = await newBroadcast();
    const stale = await tokenWithoutStepUp(app, admin);
    const refused = await call('post', `/broadcasts/${id}/send`, {}, stale);
    expect(refused.body.error.code).toBe('STEP_UP_REQUIRED');
    expect(await statusOf(id)).toBe('DRAFT');
    token = (await signIn(app, admin)).accessToken;
    expect((await call('post', `/broadcasts/${id}/send`)).status).toBe(202);
    expect((await call('post', `/broadcasts/${id}/send`)).status).toBe(409);
    expect((await call('patch', `/broadcasts/${id}`, { name: 'Changed' })).status).toBe(409);
  });

  it('checks consent again for each person: a STOP during the send still counts', async () => {
    const people = [];
    for (let i = 0; i < 3; i++) people.push(await createContact({ yes: ['WHATSAPP'] }));
    const { id } = await newBroadcast({ channels: ['WHATSAPP'] });
    await call('post', `/broadcasts/${id}/send`);
    // The list is made (the provider says "slow down"), then one person says STOP before their turn.
    messages.failWith = new ProviderError(429, 'too many requests');
    await runBroadcastBatch(id);
    expect(await prisma.messageLog.count({ where: { broadcastId: id } })).toBe(3);
    messages.failWith = null;
    const last = people.at(-1)!;
    await optOut(prisma, last.id, ['WHATSAPP'], 'whatsapp-stop');
    await runToEnd(id);
    expect(messages.sent.map((m) => m.to)).not.toContain(last.phone);
    expect(messages.sent).toHaveLength(2);
  });

  it('Cancel stops the rest; a provider "slow down" waits without losing or repeating anyone', async () => {
    const total = BROADCASTS.batchSize + 5;
    for (let i = 0; i < total; i++) await createContact({ yes: ['WHATSAPP'] });
    const { id } = await newBroadcast({ channels: ['WHATSAPP'] });
    await call('post', `/broadcasts/${id}/send`);

    messages.failWith = new ProviderError(429, 'too many requests');
    expect(await runBroadcastBatch(id)).toEqual({ more: true, waitMs: BROADCASTS.backoffMs });
    expect(await prisma.messageLog.count({ where: { status: 'FAILED' } })).toBe(0);

    messages.failWith = null;
    expect((await runBroadcastBatch(id)).more).toBe(true);
    expect(messages.sent).toHaveLength(BROADCASTS.batchSize);
    expect((await call('post', `/broadcasts/${id}/cancel`)).body.broadcast.status).toBe('CANCELLED');
    expect(await runBroadcastBatch(id)).toEqual({ more: false, waitMs: 0 });
    expect(messages.sent).toHaveLength(BROADCASTS.batchSize);
    expect(new Set(messages.sent.map((m) => m.to)).size).toBe(BROADCASTS.batchSize);
  });

  it('a message claimed by a worker that died is marked failed, never sent again', async () => {
    await createContact({ yes: ['WHATSAPP'] });
    const { id } = await newBroadcast({ channels: ['WHATSAPP'] });
    await call('post', `/broadcasts/${id}/send`);
    messages.failWith = new ProviderError(429, 'x');
    await runBroadcastBatch(id); // makes the list
    messages.failWith = null;
    const longAgo = new Date(Date.now() - 30 * 60_000);
    await prisma.messageLog.updateMany({ where: { broadcastId: id }, data: { claimedAt: longAgo } });
    await prisma.broadcast.update({ where: { id }, data: { updatedAt: longAgo } });
    expect(await sweepBroadcasts()).toEqual([id]);
    await runToEnd(id);
    expect(messages.sent).toHaveLength(0);
    expect(await statusOf(id)).toBe('SENT');
    expect((await call('get', `/broadcasts/${id}`)).body.broadcast.stats).toMatchObject({ failed: 1 });
  });

  it('a scheduled one waits for its time and is stopped if the party is cancelled meanwhile', async () => {
    await createContact({ yes: ['WHATSAPP'] });
    const { id } = await newBroadcast({ channels: ['WHATSAPP'] });
    const at = daysFromNow(1);
    expect((await call('post', `/broadcasts/${id}/send`, { scheduledAt: daysFromNow(-1) })).status).toBe(400);
    expect((await call('post', `/broadcasts/${id}/send`, { scheduledAt: at })).status).toBe(202);
    expect(await statusOf(id)).toBe('SCHEDULED');
    expect(await sweepBroadcasts()).toEqual([]);
    await runToEnd(id);
    expect(messages.sent).toHaveLength(0);

    await prisma.event.update({ where: { id: party.event.id }, data: { status: 'CANCELLED' } });
    const later = daysFromNow(1.01);
    expect(await sweepBroadcasts(later)).toEqual([id]);
    expect(await runBroadcastBatch(id, later)).toEqual({ more: false, waitMs: 0 });
    expect(await statusOf(id)).toBe('FAILED');
    expect(messages.sent).toHaveLength(0);
  });

  it('refuses links off our site, drafts of parties, and an audience of nobody', async () => {
    const template = (await newTemplate()).body.template.id as string;
    const make = (extra: object) =>
      call('post', '/broadcasts', {
        name: 'Launch',
        segmentId: EVERYONE,
        templateId: template,
        channels: ['WHATSAPP'],
        ...extra,
      });
    for (const linkPath of ['//evil.com', 'https://evil.com', '/\\evil.com', 'events', '/e/x y']) {
      expect((await make({ linkPath })).status).toBe(400);
    }
    const noParty = (await make({})).body.broadcast;
    expect(noParty.problems).toEqual([
      'The message names a party, so choose which one',
      'Nobody in this segment has agreed to messages on these channels',
    ]);
    expect((await call('post', `/broadcasts/${noParty.id}/send`)).status).toBe(409);
    const draft = await createChristmasParty({ status: 'DRAFT' });
    const draftBroadcast = (await make({ eventId: draft.event.id })).body.broadcast;
    expect(draftBroadcast.problems[0]).toMatch(/still a draft/);
  });

  it('a test goes to the one number typed in, with a label, and is limited', async () => {
    const { id } = await newBroadcast();
    const res = await call('post', `/broadcasts/${id}/test`, { channel: 'EMAIL', to: 'host@sns.ng' });
    expect(res.status).toBe(200);
    expect(messages.sent).toHaveLength(1);
    expect(messages.sent[0]).toMatchObject({ to: 'host@sns.ng', subject: '[Test] SNS news' });
    expect((await call('post', `/broadcasts/${id}/test`, { channel: 'EMAIL', to: '0803' })).status).toBe(400);
    const audit = await prisma.auditLog.findFirstOrThrow({ where: { action: 'broadcast.test' } });
    expect(JSON.stringify(audit.after)).not.toContain('host@sns.ng');
  });
});

describe('clicks', () => {
  it('count once per person and say where the visit came from; a made-up id gives nothing away', async () => {
    await createContact({ yes: ['WHATSAPP'] });
    const { id } = await newBroadcast({ channels: ['WHATSAPP'] });
    await call('post', `/broadcasts/${id}/send`);
    await runToEnd(id);
    const clickId = /m=([\w-]{22})/.exec(messages.sent[0]!.text)![1]!;
    const click = (value: string) => request(app).post(`/api/v1/public/clicks/${value}`);
    const res = await click(clickId);
    expect(res.body).toEqual({
      utm: { source: 'whatsapp', medium: 'broadcast', campaign: 'christmas-launch' },
    });
    await click(clickId);
    expect((await call('get', `/broadcasts/${id}`)).body.broadcast.stats).toMatchObject({ clicked: 1 });
    expect((await click('A'.repeat(22))).status).toBe(404);
    expect((await click('short')).status).toBe(400);
  });
});
