/**
 * Broadcasts (Section 4.6): one message to a segment, on WhatsApp first, email and SMS.
 *
 * Who gets it (NDPA 2023):
 *  - Only people who said yes to that channel, checked when the list is made AND again for each
 *    person just before their message goes out, so a STOP during a long send still counts.
 *  - One message per person: on the first of the chosen channels they agreed to.
 *
 * Sending:
 *  - Needs `broadcasts:send` + a fresh 2FA check, is audited, and the host gets a WhatsApp alert.
 *  - The worker writes one MessageLog per person first (unique per broadcast), then claims each row
 *    before handing it to the provider. A crash or a retried job can skip someone at worst; it can
 *    never message anyone twice.
 *  - It sends in small batches with a pause in between (provider rate limits) and looks at the
 *    broadcast's status before every batch, so "Cancel" works half-way through.
 */
import { BROADCASTS } from '../../config/constants.js';
import { env } from '../../config/env.js';
import { Prisma, type Broadcast, type MessageTemplate } from '../../generated/prisma/client.js';
import { enqueue } from '../../jobs/queue.js';
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { alertHost } from '../../lib/host-alerts.js';
import { logger } from '../../lib/logger.js';
import {
  channelReady,
  deliverLogged,
  logDestination,
  ProviderError,
  sendMessage,
  type OutboundMessage,
} from '../../lib/messaging.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import { parseShortId } from '../../lib/short-id.js';
import { slugify } from '../../lib/slug.js';
import { CONSENT_FLAG, oneClickUnsubscribeUrl, type MarketingChannel } from '../contacts/consent.service.js';
import { reachableOn, rulesOf, segmentConditions, segmentOrThrow } from '../segments/segments.service.js';
import { getBrandSettings } from '../settings/settings.service.js';
import type {
  BroadcastInput,
  BroadcastUpdateInput,
  TemplateInput,
  TestSendInput,
} from './broadcasts.schema.js';
import {
  extractVariables,
  foreignLinks,
  metaVersion,
  optOutFooter,
  pathFor,
  renderTemplate,
  trackedLink,
  valuesFor,
  whatsappParams,
  type BroadcastContext,
} from './render.js';

const CHANNEL_NAME: Record<MarketingChannel, string> = { WHATSAPP: 'WhatsApp', EMAIL: 'Email', SMS: 'SMS' };
/** A test message has no real recipient, so its unsubscribe link belongs to nobody. */
const NOBODY = '00000000-0000-0000-0000-000000000000';

// ── Templates ──

function templateView(template: MessageTemplate & { _count?: { broadcasts: number } }) {
  return {
    id: template.id,
    name: template.name,
    channel: template.channel,
    subject: template.subject,
    body: template.body,
    variables: extractVariables(template.body),
    waTemplateName: template.waTemplateName,
    waLanguage: template.waLanguage ?? 'en',
    waApproved: template.waApproved,
    meta: metaVersion(template.body),
    usedBy: template._count?.broadcasts ?? 0,
    updatedAt: template.updatedAt.toISOString(),
  };
}

export async function listTemplates() {
  const templates = await prisma.messageTemplate.findMany({
    where: { category: 'MARKETING' },
    include: { _count: { select: { broadcasts: true } } },
    orderBy: { updatedAt: 'desc' },
  });
  return templates.map(templateView);
}

async function assertOwnLinksOnly(...texts: (string | null | undefined)[]): Promise<void> {
  const brand = await getBrandSettings();
  const foreign = texts.flatMap((text) => (text ? foreignLinks(text, brand.domain) : []));
  if (foreign.length > 0) {
    throw Errors.badRequest(
      `Messages can only link to the SNS site. Remove ${foreign[0]!.slice(0, 80)}, or use {{link}}.`,
    );
  }
}

const isUniqueViolation = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

function templateData(input: TemplateInput) {
  return {
    name: input.name,
    channel: input.channel,
    category: 'MARKETING' as const,
    subject: input.subject ?? null,
    body: input.body,
    variables: extractVariables(input.body),
    waTemplateName: input.waTemplateName ?? null,
    waLanguage: input.waLanguage,
    waApproved: input.waApproved,
  };
}

export async function createTemplate(actorId: string, input: TemplateInput, meta: RequestMeta) {
  await assertOwnLinksOnly(input.body, input.subject);
  try {
    const template = await prisma.messageTemplate.create({ data: templateData(input) });
    await writeAudit({
      actor: { type: 'USER', userId: actorId },
      action: 'template.create',
      entityType: 'MessageTemplate',
      entityId: template.id,
      after: templateData(input),
      meta,
    });
    return templateView(template);
  } catch (error) {
    if (isUniqueViolation(error)) throw Errors.conflict('There is already a message with that name');
    throw error;
  }
}

export async function updateTemplate(actorId: string, id: string, input: TemplateInput, meta: RequestMeta) {
  const before = await prisma.messageTemplate.findUnique({ where: { id } });
  if (!before || before.category !== 'MARKETING') throw Errors.notFound('Message not found');
  await assertOwnLinksOnly(input.body, input.subject);
  const waiting = await prisma.broadcast.count({
    where: { templateId: id, status: { in: ['SCHEDULED', 'SENDING'] } },
  });
  if (waiting > 0) {
    throw Errors.conflict('A scheduled broadcast uses this message. Cancel it first, then change the text.');
  }
  const data = templateData(input);
  // Meta approved the old words, not these. The host ticks "approved" again once Meta has the new text.
  if (before.waApproved && before.body !== data.body && before.waTemplateName === data.waTemplateName) {
    data.waApproved = false;
  }
  try {
    const template = await prisma.messageTemplate.update({ where: { id }, data });
    await writeAudit({
      actor: { type: 'USER', userId: actorId },
      action: 'template.update',
      entityType: 'MessageTemplate',
      entityId: id,
      before: { name: before.name, body: before.body, waApproved: before.waApproved },
      after: data,
      meta,
    });
    return templateView(template);
  } catch (error) {
    if (isUniqueViolation(error)) throw Errors.conflict('There is already a message with that name');
    throw error;
  }
}

export async function deleteTemplate(actorId: string, id: string, meta: RequestMeta): Promise<void> {
  const template = await prisma.messageTemplate.findUnique({
    where: { id },
    include: { _count: { select: { broadcasts: true } } },
  });
  if (!template || template.category !== 'MARKETING') throw Errors.notFound('Message not found');
  if (template._count.broadcasts > 0) throw Errors.conflict('A broadcast uses this message, so it is kept');
  await prisma.messageTemplate.delete({ where: { id } });
  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: 'template.delete',
    entityType: 'MessageTemplate',
    entityId: id,
    before: { name: template.name },
    meta,
  });
}

// ── Audience of a broadcast ──

/** The channel each contact would get it on: the first chosen one they agreed to (NULL = none). */
function channelCase(channels: MarketingChannel[]): Prisma.Sql {
  const whens = channels.map((channel) => Prisma.sql`WHEN ${reachableOn(channel)} THEN ${channel}`);
  return Prisma.sql`CASE ${Prisma.join(whens, ' ')} END`;
}

async function audienceOf(segmentId: string | null, channels: MarketingChannel[], now: Date) {
  if (!segmentId) return { total: 0, whatsapp: 0, email: 0, sms: 0, notReachable: 0 };
  const rules = rulesOf(await segmentOrThrow(segmentId));
  const rows = await prisma.$queryRaw<{ channel: MarketingChannel | null; people: bigint }[]>`
    SELECT x."channel", COUNT(*) AS "people" FROM (
      SELECT ${channelCase(channels)} AS "channel" FROM "Contact" c
       WHERE ${Prisma.join(segmentConditions(rules, now), ' AND ')}) x
     GROUP BY x."channel"`;
  const count = (channel: MarketingChannel | null) =>
    Number(rows.find((r) => r.channel === channel)?.people ?? 0);
  const [whatsapp, email, sms] = [count('WHATSAPP'), count('EMAIL'), count('SMS')];
  return { total: whatsapp + email + sms, whatsapp, email, sms, notReachable: count(null) };
}

// ── Broadcasts: view ──

const include = { template: true, event: true, segment: { select: { id: true, name: true } } } as const;
type FullBroadcast = Prisma.BroadcastGetPayload<{ include: typeof include }>;

async function broadcastOrThrow(id: string): Promise<FullBroadcast> {
  const broadcast = await prisma.broadcast.findUnique({ where: { id }, include });
  if (!broadcast) throw Errors.notFound('Broadcast not found');
  return broadcast;
}

const contextOf = (broadcast: FullBroadcast): BroadcastContext => ({
  event: broadcast.event,
  linkPath: broadcast.linkPath,
});

/** Queued / sent / delivered / read / clicked / failed, for a list of broadcasts. */
async function statsFor(ids: string[]) {
  if (ids.length === 0) return new Map<string, BroadcastStats>();
  const rows = await prisma.$queryRaw<({ id: string } & Record<keyof BroadcastStats, bigint>)[]>`
    SELECT "broadcastId" AS "id",
           COUNT(*) AS "people",
           COUNT(*) FILTER (WHERE "status" = 'QUEUED') AS "queued",
           COUNT(*) FILTER (WHERE "sentAt" IS NOT NULL) AS "sent",
           COUNT(*) FILTER (WHERE "deliveredAt" IS NOT NULL OR "readAt" IS NOT NULL) AS "delivered",
           COUNT(*) FILTER (WHERE "readAt" IS NOT NULL) AS "read",
           COUNT(*) FILTER (WHERE "clickedAt" IS NOT NULL) AS "clicked",
           COUNT(*) FILTER (WHERE "status" = 'FAILED') AS "failed"
      FROM "MessageLog" WHERE "broadcastId" IN (${Prisma.join(ids)}) GROUP BY "broadcastId"`;
  return new Map(
    rows.map(({ id, ...counts }) => [
      id,
      Object.fromEntries(
        Object.entries(counts).map(([key, n]) => [key, Number(n)]),
      ) as unknown as BroadcastStats,
    ]),
  );
}

export interface BroadcastStats {
  people: number;
  queued: number;
  sent: number;
  delivered: number;
  read: number;
  clicked: number;
  failed: number;
}
const NO_STATS: BroadcastStats = {
  people: 0,
  queued: 0,
  sent: 0,
  delivered: 0,
  read: 0,
  clicked: 0,
  failed: 0,
};

function summary(broadcast: FullBroadcast, stats: BroadcastStats | undefined) {
  return {
    id: broadcast.id,
    name: broadcast.name,
    status: broadcast.status,
    channels: broadcast.channels,
    segment: broadcast.segment,
    template: { id: broadcast.template.id, name: broadcast.template.name },
    event: broadcast.event ? { id: broadcast.event.id, title: broadcast.event.title } : null,
    linkPath: broadcast.linkPath,
    scheduledAt: broadcast.scheduledAt?.toISOString() ?? null,
    startedAt: broadcast.startedAt?.toISOString() ?? null,
    completedAt: broadcast.completedAt?.toISOString() ?? null,
    createdAt: broadcast.createdAt.toISOString(),
    stats: stats ?? NO_STATS,
  };
}

export async function listBroadcasts() {
  const broadcasts = await prisma.broadcast.findMany({ include, orderBy: { createdAt: 'desc' }, take: 50 });
  const stats = await statsFor(broadcasts.map((b) => b.id));
  return broadcasts.map((b) => summary(b, stats.get(b.id)));
}

/** GSM-7 texts fit 160 characters per SMS (153 when split); anything else (emoji) only 70 / 67. */
export function smsParts(text: string): number {
  const plain = /^[\x20-\x7E\n\r£¥èéùìòÇØøÅåÆæßÉÄÖÑÜ§¿äöñüà¡]*$/.test(text) && !/[`^{}\\[~\]|]/.test(text);
  const [single, multi] = plain ? [160, 153] : [70, 67];
  return text.length <= single ? 1 : Math.ceil(text.length / multi);
}

/** Why this broadcast can't go out yet. Empty = ready. */
async function problemsWith(broadcast: FullBroadcast, reachable: number): Promise<string[]> {
  const { template, event } = broadcast;
  const problems: string[] = [];
  for (const channel of broadcast.channels) {
    if (!channelReady(channel)) problems.push(`${CHANNEL_NAME[channel]} is not set up on the server yet`);
  }
  if (
    broadcast.channels.includes('WHATSAPP') &&
    env.MESSAGING_PROVIDER === 'live' &&
    !(template.waApproved && template.waTemplateName)
  ) {
    problems.push('WhatsApp only delivers news that Meta has approved. Get this message approved first.');
  }
  if (broadcast.channels.includes('EMAIL') && !template.subject) problems.push('Emails need a subject');
  const variables = extractVariables(template.body);
  if (!event && (variables.includes('event') || variables.includes('date'))) {
    problems.push('The message names a party, so choose which one');
  }
  if (event?.status === 'DRAFT') problems.push('That party is still a draft, so its link would not work');
  if (event?.status === 'CANCELLED') problems.push('That party was cancelled');
  const brand = await getBrandSettings();
  if (foreignLinks(`${template.subject ?? ''}\n${template.body}`, brand.domain).length > 0) {
    problems.push('The message links to another website');
  }
  if (!broadcast.segment) problems.push('Choose who gets it');
  else if (reachable === 0) problems.push('Nobody in this segment has agreed to messages on these channels');
  return problems;
}

/** What each chosen channel will look like, for a guest called Ada. */
function previewsFor(broadcast: FullBroadcast) {
  const context = contextOf(broadcast);
  const link = trackedLink(pathFor(context), NOBODY);
  const values = valuesFor(context, 'Ada', link);
  return broadcast.channels.map((channel) => {
    const text = renderTemplate(broadcast.template.body, values) + optOutFooter(channel, NOBODY);
    return {
      channel,
      subject: channel === 'EMAIL' ? renderTemplate(broadcast.template.subject ?? '', values) : null,
      text,
      smsParts: channel === 'SMS' ? smsParts(text) : null,
    };
  });
}

export async function getBroadcast(id: string, now = new Date()) {
  const broadcast = await broadcastOrThrow(id);
  const stats = await statsFor([id]);
  const audience = await audienceOf(broadcast.segmentId, broadcast.channels, now);
  const editable = broadcast.status === 'DRAFT';
  const failures = await prisma.messageLog.groupBy({
    by: ['error'],
    where: { broadcastId: id, status: 'FAILED' },
    _count: { _all: true },
    orderBy: { _count: { error: 'desc' } },
    take: 5,
  });
  return {
    ...summary(broadcast, stats.get(id)),
    audience,
    problems: editable ? await problemsWith(broadcast, audience.total) : [],
    previews: previewsFor(broadcast),
    failures: failures.map((f) => ({ reason: f.error ?? 'Unknown', people: f._count._all })),
  };
}
export type BroadcastDetail = Awaited<ReturnType<typeof getBroadcast>>;

// ── Broadcasts: edit ──

async function assertReferences(input: BroadcastUpdateInput): Promise<void> {
  if (input.segmentId) await segmentOrThrow(input.segmentId);
  if (input.templateId) {
    const template = await prisma.messageTemplate.findUnique({ where: { id: input.templateId } });
    if (!template || template.category !== 'MARKETING') throw Errors.badRequest('Choose a message');
  }
  if (input.eventId) {
    const event = await prisma.event.findUnique({ where: { id: input.eventId }, select: { id: true } });
    if (!event) throw Errors.badRequest('Choose a party from the list');
  }
}

export async function createBroadcast(actorId: string, input: BroadcastInput, meta: RequestMeta) {
  await assertReferences(input);
  const broadcast = await prisma.broadcast.create({
    data: {
      name: input.name,
      segmentId: input.segmentId,
      templateId: input.templateId,
      channels: input.channels,
      eventId: input.eventId ?? null,
      linkPath: input.linkPath ?? null,
      createdById: actorId,
    },
  });
  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: 'broadcast.create',
    entityType: 'Broadcast',
    entityId: broadcast.id,
    after: input,
    meta,
  });
  return getBroadcast(broadcast.id);
}

export async function updateBroadcast(
  actorId: string,
  id: string,
  input: BroadcastUpdateInput,
  meta: RequestMeta,
) {
  await assertReferences(input);
  const moved = await prisma.broadcast.updateMany({
    where: { id, status: 'DRAFT' },
    data: {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.segmentId !== undefined ? { segmentId: input.segmentId } : {}),
      ...(input.templateId !== undefined ? { templateId: input.templateId } : {}),
      ...(input.channels !== undefined ? { channels: input.channels } : {}),
      ...(input.eventId !== undefined ? { eventId: input.eventId } : {}),
      ...(input.linkPath !== undefined ? { linkPath: input.linkPath } : {}),
    },
  });
  if (moved.count !== 1) {
    await broadcastOrThrow(id);
    throw Errors.conflict('Only drafts can be changed. Cancel it first.');
  }
  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: 'broadcast.update',
    entityType: 'Broadcast',
    entityId: id,
    after: input,
    meta,
  });
  return getBroadcast(id);
}

export async function deleteBroadcast(actorId: string, id: string, meta: RequestMeta): Promise<void> {
  const broadcast = await broadcastOrThrow(id);
  const sent = await prisma.messageLog.count({ where: { broadcastId: id } });
  const deletable = ['DRAFT', 'CANCELLED'].includes(broadcast.status) && sent === 0;
  if (!deletable) throw Errors.conflict('Messages went out with this broadcast, so it stays in the history');
  await prisma.broadcast.delete({ where: { id } });
  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: 'broadcast.delete',
    entityType: 'Broadcast',
    entityId: id,
    before: { name: broadcast.name },
    meta,
  });
}

// ── Test, send, cancel ──

function outboundFor(
  broadcast: FullBroadcast,
  channel: MarketingChannel,
  person: { contactId: string; firstName: string | null; to: string },
  link: string,
): OutboundMessage {
  const { template } = broadcast;
  const values = valuesFor(contextOf(broadcast), person.firstName, link);
  return {
    channel,
    to: person.to,
    purpose: 'BROADCAST',
    text: renderTemplate(template.body, values) + optOutFooter(channel, person.contactId),
    ...(channel === 'EMAIL'
      ? {
          subject: renderTemplate(template.subject ?? template.name, values),
          unsubscribeUrl: oneClickUnsubscribeUrl(person.contactId),
        }
      : {}),
    ...(channel === 'WHATSAPP' && template.waApproved && template.waTemplateName
      ? {
          template: {
            kind: 'broadcast' as const,
            name: template.waTemplateName,
            language: template.waLanguage ?? 'en',
            params: whatsappParams(template.body, values),
          },
        }
      : {}),
  };
}

/** Sends the real message to one number or address the host types in, to see it on a phone. */
export async function sendTest(actorId: string, id: string, input: TestSendInput, meta: RequestMeta) {
  const broadcast = await broadcastOrThrow(id);
  if (!channelReady(input.channel)) {
    throw Errors.conflict(`${CHANNEL_NAME[input.channel]} is not set up on the server yet`);
  }
  if (input.channel === 'EMAIL' && !broadcast.template.subject)
    throw Errors.conflict('Emails need a subject');
  await assertOwnLinksOnly(broadcast.template.body, broadcast.template.subject);
  const link = new URL(pathFor(contextOf(broadcast)), env.WEB_BASE_URL).toString();
  const message = outboundFor(
    broadcast,
    input.channel,
    { contactId: NOBODY, firstName: 'Ada', to: input.to },
    link,
  );
  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: 'broadcast.test',
    entityType: 'Broadcast',
    entityId: id,
    after: { channel: input.channel, to: logDestination(input.channel, input.to).toMasked },
    meta,
  });
  try {
    await sendMessage({
      ...message,
      ...(message.subject ? { subject: `[Test] ${message.subject}` } : {}),
    });
  } catch (error) {
    throw Errors.unavailable(
      `The test was not delivered: ${error instanceof Error ? error.message.slice(0, 200) : 'unknown error'}`,
    );
  }
  return { sent: true };
}

export async function sendBroadcast(
  actorId: string,
  id: string,
  scheduledAt: Date | null,
  meta: RequestMeta,
  now = new Date(),
) {
  const broadcast = await broadcastOrThrow(id);
  if (broadcast.status !== 'DRAFT') throw Errors.conflict('This broadcast was already sent or scheduled');
  if (scheduledAt) {
    if (scheduledAt <= now) throw Errors.badRequest('Choose a time in the future');
    if (scheduledAt.getTime() - now.getTime() > BROADCASTS.maxScheduleDays * 86_400_000) {
      throw Errors.badRequest(`Choose a time in the next ${BROADCASTS.maxScheduleDays} days`);
    }
  }
  const audience = await audienceOf(broadcast.segmentId, broadcast.channels, now);
  const problems = await problemsWith(broadcast, audience.total);
  if (problems.length > 0) throw Errors.conflict(problems[0]!);

  const moved = await prisma.broadcast.updateMany({
    where: { id, status: 'DRAFT' },
    data: scheduledAt ? { status: 'SCHEDULED', scheduledAt } : { status: 'SENDING', scheduledAt: null },
  });
  if (moved.count !== 1) throw Errors.conflict('This broadcast was already sent or scheduled');
  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: scheduledAt ? 'broadcast.schedule' : 'broadcast.send',
    entityType: 'Broadcast',
    entityId: id,
    after: { people: audience.total, channels: broadcast.channels, scheduledAt },
    meta,
  });
  // If it wasn't the host who pressed Send, there is still time to cancel.
  await alertHost(
    'BROADCAST',
    `"${broadcast.name}" is ${scheduledAt ? 'scheduled for' : 'going out now to'} ${audience.total} people. ` +
      'You can cancel it in Admin → Broadcasts.',
  );
  if (!scheduledAt) await enqueue('send-broadcast', { broadcastId: id });
  return getBroadcast(id, now);
}

/** Stops a scheduled broadcast, or the rest of one that is going out. */
export async function cancelBroadcast(actorId: string, id: string, meta: RequestMeta) {
  const before = await broadcastOrThrow(id);
  const moved = await prisma.broadcast.updateMany({
    where: { id, status: { in: ['SCHEDULED', 'SENDING'] } },
    data: { status: 'CANCELLED', completedAt: new Date() },
  });
  if (moved.count !== 1) throw Errors.conflict('This broadcast is not waiting or going out');
  // Nobody who hasn't got it yet will get it.
  await prisma.messageLog.deleteMany({ where: { broadcastId: id, status: 'QUEUED', claimedAt: null } });
  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: 'broadcast.cancel',
    entityType: 'Broadcast',
    entityId: id,
    before: { status: before.status },
    meta,
  });
  return getBroadcast(id);
}

// ── Sending (worker) ──

/** One MessageLog per person, before anything is sent. Safe to run again after a crash. */
async function prepareAudience(broadcast: FullBroadcast, now: Date): Promise<void> {
  const rules = rulesOf(await segmentOrThrow(broadcast.segmentId!));
  const where = Prisma.join(segmentConditions(rules, now), ' AND ');
  const reachable = Prisma.join(broadcast.channels.map(reachableOn), ' OR ');
  let after = '';
  for (;;) {
    const people = await prisma.$queryRaw<
      { id: string; phone: string | null; email: string | null; channel: MarketingChannel }[]
    >`
      SELECT c."id", c."phone", c."email", ${channelCase(broadcast.channels)} AS "channel"
        FROM "Contact" c
       WHERE ${where} AND (${reachable}) AND c."id" > ${after}
       ORDER BY c."id" LIMIT 500`;
    if (people.length === 0) return;
    await prisma.messageLog.createMany({
      data: people.map((person) => ({
        broadcastId: broadcast.id,
        templateId: broadcast.templateId,
        contactId: person.id,
        channel: person.channel,
        purpose: 'BROADCAST' as const,
        ...logDestination(person.channel, (person.channel === 'EMAIL' ? person.email : person.phone)!),
        provider: 'pending',
      })),
      skipDuplicates: true,
    });
    after = people.at(-1)!.id;
  }
}

async function stopBecause(broadcast: Broadcast, reason: string): Promise<void> {
  const moved = await prisma.broadcast.updateMany({
    where: { id: broadcast.id, status: { in: ['SCHEDULED', 'SENDING'] } },
    data: { status: 'FAILED', completedAt: new Date() },
  });
  if (moved.count === 1) await alertHost('BROADCAST', `"${broadcast.name}" was NOT sent: ${reason}.`);
}

export interface BatchResult {
  more: boolean;
  /** How long to wait before the next batch. */
  waitMs: number;
}
const DONE: BatchResult = { more: false, waitMs: 0 };

/** Sends the next batch of a broadcast. The job handler calls it again until `more` is false. */
export async function runBroadcastBatch(id: string, now = new Date()): Promise<BatchResult> {
  let broadcast = await prisma.broadcast.findUnique({ where: { id }, include });
  if (!broadcast) return DONE;

  if (broadcast.status === 'SCHEDULED') {
    if (!broadcast.scheduledAt || broadcast.scheduledAt > now) return DONE;
    const started = await prisma.broadcast.updateMany({
      where: { id, status: 'SCHEDULED' },
      data: { status: 'SENDING' },
    });
    if (started.count !== 1) return DONE;
    broadcast = { ...broadcast, status: 'SENDING' };
  }
  if (broadcast.status !== 'SENDING') return DONE;

  if (!broadcast.startedAt) {
    // Things can change between scheduling and sending: a cancelled party, an edited setting.
    const audience = await audienceOf(broadcast.segmentId, broadcast.channels, now);
    const problems = await problemsWith(broadcast, audience.total);
    if (problems.length > 0) {
      await stopBecause(broadcast, problems[0]!);
      return DONE;
    }
    await prepareAudience(broadcast, now);
    await prisma.broadcast.update({ where: { id }, data: { startedAt: now } });
  }

  const queued = await prisma.messageLog.findMany({
    where: { broadcastId: id, status: 'QUEUED', claimedAt: null },
    select: { id: true, channel: true, contactId: true },
    orderBy: { id: 'asc' },
    take: BROADCASTS.batchSize,
  });
  if (queued.length === 0) {
    await finish(broadcast);
    return DONE;
  }
  for (const row of queued) {
    const outcome = await sendOne(broadcast, row);
    if (outcome === 'slow-down') return { more: true, waitMs: BROADCASTS.backoffMs };
  }
  // Shows the sweep that a worker is still on it.
  await prisma.broadcast.update({ where: { id }, data: { updatedAt: new Date() } });
  return { more: true, waitMs: BROADCASTS.batchEveryMs };
}

async function sendOne(
  broadcast: FullBroadcast,
  row: { id: string; channel: MarketingChannel; contactId: string | null },
): Promise<'sent' | 'skipped' | 'failed' | 'slow-down'> {
  const claimed = await prisma.messageLog.updateMany({
    where: { id: row.id, status: 'QUEUED', claimedAt: null },
    data: { claimedAt: new Date() },
  });
  if (claimed.count !== 1) return 'skipped';

  const contact = row.contactId ? await prisma.contact.findUnique({ where: { id: row.contactId } }) : null;
  const to = row.channel === 'EMAIL' ? contact?.email : contact?.phone;
  if (!contact || !to || contact.anonymisedAt || !contact[CONSENT_FLAG[row.channel]]) {
    // They said STOP (or were deleted) after the list was made.
    await prisma.messageLog.update({
      where: { id: row.id },
      data: { status: 'FAILED', error: 'Opted out before it was sent' },
    });
    return 'skipped';
  }
  const link = trackedLink(pathFor(contextOf(broadcast)), row.id);
  try {
    await deliverLogged(
      row.id,
      outboundFor(broadcast, row.channel, { contactId: contact.id, firstName: contact.firstName, to }, link),
    );
    return 'sent';
  } catch (error) {
    if (error instanceof ProviderError && error.status === 429) {
      // Too fast for the provider, and it was NOT sent: give the claim back and try again shortly.
      await prisma.messageLog.update({
        where: { id: row.id },
        data: { status: 'QUEUED', claimedAt: null, error: null },
      });
      return 'slow-down';
    }
    return 'failed'; // deliverLogged has recorded why
  }
}

async function finish(broadcast: Broadcast): Promise<void> {
  const stats = (await statsFor([broadcast.id])).get(broadcast.id) ?? NO_STATS;
  // Someone claimed but not finished: another worker is still on it, or it crashed (see the sweep).
  if (stats.queued > 0) return;
  const moved = await prisma.broadcast.updateMany({
    where: { id: broadcast.id, status: 'SENDING' },
    data: { status: 'SENT', completedAt: new Date(), stats: { ...stats } },
  });
  if (moved.count === 1) {
    logger.info({ broadcastId: broadcast.id, sent: stats.sent, failed: stats.failed }, 'broadcast sent');
  }
}

/**
 * Every minute: start scheduled broadcasts that are due, and pick up ones whose worker died. A
 * message claimed long ago may or may not have gone out, so it is marked failed, never re-sent.
 */
export async function sweepBroadcasts(now = new Date()): Promise<string[]> {
  const stale = new Date(now.getTime() - BROADCASTS.staleMinutes * 60_000);
  await prisma.messageLog.updateMany({
    where: { broadcastId: { not: null }, status: 'QUEUED', claimedAt: { lt: stale } },
    data: { status: 'FAILED', error: 'The server stopped while sending this one' },
  });
  const due = await prisma.broadcast.findMany({
    where: {
      OR: [
        { status: 'SCHEDULED', scheduledAt: { lte: now } },
        { status: 'SENDING', updatedAt: { lt: stale } },
      ],
    },
    select: { id: true },
  });
  for (const { id } of due) {
    // Touch it, so the next sweep doesn't queue the same broadcast again while it is working.
    await prisma.broadcast.update({ where: { id }, data: { updatedAt: now } });
    await enqueue('send-broadcast', { broadcastId: id });
  }
  return due.map((b) => b.id);
}

// ── Clicks ──

/**
 * A guest opened the link in their message. The page itself reports it (no redirect), and gets back
 * where the visit came from, so a ticket bought now is credited to this broadcast.
 */
export async function recordClick(token: string, now = new Date()) {
  const id = parseShortId(token);
  const log = id
    ? await prisma.messageLog.findUnique({
        where: { id },
        select: {
          id: true,
          status: true,
          channel: true,
          clickedAt: true,
          broadcast: { select: { name: true } },
        },
      })
    : null;
  if (!log?.broadcast) throw Errors.notFound();
  if (!log.clickedAt) {
    await prisma.messageLog.updateMany({
      where: { id: log.id, clickedAt: null },
      data: { clickedAt: now, status: 'CLICKED' },
    });
  }
  return {
    utm: {
      source: log.channel.toLowerCase(),
      medium: 'broadcast',
      campaign: slugify(log.broadcast.name).slice(0, 80),
    },
  };
}
