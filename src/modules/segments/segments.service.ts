/**
 * Segments: filter the audience by what people did. A segment is a small, strictly validated rule
 * object; it is turned into ONE parameterised SQL query (Prisma.sql fragments, never string-built),
 * so it works the same for 50 contacts or 50,000 and can't be used for SQL injection.
 */
import { Prisma, type Segment } from '../../generated/prisma/client.js';
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import { MARKETING_CHANNELS, type MarketingChannel } from '../contacts/consent.service.js';
import {
  segmentRulesSchema,
  type SegmentCreateInput,
  type SegmentRules,
  type SegmentUpdateInput,
} from './segments.schema.js';

const DAY_MS = 86_400_000;

/** Ready-made segments. Fixed ids, so broadcasts can point at them and they're created only once. */
export const SYSTEM_SEGMENTS: { id: string; name: string; description: string; rules: SegmentRules }[] = [
  {
    id: '5e9a0000-0000-4000-8000-000000000001',
    name: 'Everyone',
    description: 'Your whole audience. Messages still only go to people who said yes.',
    rules: {},
  },
  {
    id: '5e9a0000-0000-4000-8000-000000000002',
    name: 'Attended 2+ editions',
    description: 'Checked in at two or more parties.',
    rules: { attendedMin: 2 },
  },
  {
    id: '5e9a0000-0000-4000-8000-000000000003',
    name: 'Bought VIP',
    description: 'Paid for a VIP ticket at any party.',
    rules: { boughtTierType: 'VIP' },
  },
  {
    id: '5e9a0000-0000-4000-8000-000000000004',
    name: "Hasn't attended in 3 months",
    description: 'Came before, but not in the last 90 days.',
    rules: { inactiveDays: 90 },
  },
];

export async function ensureSystemSegments(): Promise<void> {
  await prisma.segment.createMany({
    data: SYSTEM_SEGMENTS.map((segment) => ({ ...segment, isSystem: true })),
    skipDuplicates: true,
  });
}

// ── Rules → SQL ──

/** WHERE conditions for contact `c`. Deleted (anonymised) contacts never match anything. */
export function segmentConditions(rules: SegmentRules, now = new Date()): Prisma.Sql[] {
  const where: Prisma.Sql[] = [Prisma.sql`c."anonymisedAt" IS NULL`];
  const ticketFor = (eventId: string, statuses: string[]) => Prisma.sql`EXISTS (
    SELECT 1 FROM "Ticket" t
     WHERE t."holderContactId" = c."id" AND t."eventId" = ${eventId}
       AND t."status"::text IN (${Prisma.join(statuses)}))`;

  if (rules.attendedMin !== undefined) {
    where.push(Prisma.sql`(
      SELECT COUNT(DISTINCT t."eventId") FROM "Ticket" t
       WHERE t."holderContactId" = c."id" AND t."status" = 'CHECKED_IN') >= ${rules.attendedMin}`);
  }
  if (rules.inactiveDays !== undefined) {
    const before = new Date(now.getTime() - rules.inactiveDays * DAY_MS);
    where.push(Prisma.sql`c."lastAttendedAt" < ${before}`);
  }
  if (rules.boughtTierType !== undefined) {
    where.push(Prisma.sql`EXISTS (
      SELECT 1 FROM "Order" o
        JOIN "OrderItem" i ON i."orderId" = o."id"
        JOIN "TicketTier" tt ON tt."id" = i."tierId"
       WHERE o."contactId" = c."id" AND o."status" = 'PAID' AND tt."type"::text = ${rules.boughtTierType})`);
  }
  if (rules.hasTicketEventId) where.push(ticketFor(rules.hasTicketEventId, ['VALID', 'CHECKED_IN']));
  if (rules.noTicketEventId)
    where.push(Prisma.sql`NOT ${ticketFor(rules.noTicketEventId, ['VALID', 'CHECKED_IN'])}`);
  if (rules.attendedEventId) where.push(ticketFor(rules.attendedEventId, ['CHECKED_IN']));
  if (rules.waitlistEventId) {
    where.push(Prisma.sql`EXISTS (
      SELECT 1 FROM "WaitlistEntry" w
       WHERE w."contactId" = c."id" AND w."eventId" = ${rules.waitlistEventId}
         AND w."status" IN ('WAITING', 'NOTIFIED'))`);
  }
  if (rules.tagsAny) where.push(Prisma.sql`c."tags" && ARRAY[${Prisma.join(rules.tagsAny)}]::text[]`);
  if (rules.loyaltyTierId) {
    where.push(Prisma.sql`EXISTS (
      SELECT 1 FROM "LoyaltyAccount" l
       WHERE l."contactId" = c."id" AND l."tierId" = ${rules.loyaltyTierId})`);
  }
  if (rules.spentMinKobo !== undefined) {
    where.push(Prisma.sql`(
      SELECT COALESCE(SUM(o."totalKobo" - o."feeKobo"), 0) FROM "Order" o
       WHERE o."contactId" = c."id" AND o."status" = 'PAID') >= ${rules.spentMinKobo}`);
  }
  if (rules.source) where.push(Prisma.sql`c."source"::text = ${rules.source}`);
  return where;
}

/** Opted in on a channel AND reachable on it. Fixed fragments: no column name is ever put together from text. */
const REACHABLE: Record<MarketingChannel, Prisma.Sql> = {
  WHATSAPP: Prisma.sql`(c."marketingWhatsapp" AND c."phone" IS NOT NULL)`,
  EMAIL: Prisma.sql`(c."marketingEmail" AND c."email" IS NOT NULL)`,
  SMS: Prisma.sql`(c."marketingSms" AND c."phone" IS NOT NULL)`,
};
export const reachableOn = (channel: MarketingChannel): Prisma.Sql => REACHABLE[channel];

export interface Reach {
  total: number;
  whatsapp: number;
  email: number;
  sms: number;
}

/** How many people match, and how many of them SNS may message on each channel. */
export async function segmentReach(rules: SegmentRules, now = new Date()): Promise<Reach> {
  const [whatsapp, email, sms] = MARKETING_CHANNELS.map(reachableOn) as [Prisma.Sql, Prisma.Sql, Prisma.Sql];
  const rows = await prisma.$queryRaw<Record<keyof Reach, bigint>[]>`
    SELECT COUNT(*) AS "total",
           COUNT(*) FILTER (WHERE ${whatsapp}) AS "whatsapp",
           COUNT(*) FILTER (WHERE ${email}) AS "email",
           COUNT(*) FILTER (WHERE ${sms}) AS "sms"
      FROM "Contact" c
     WHERE ${Prisma.join(segmentConditions(rules, now), ' AND ')}`;
  const row = rows[0]!;
  return {
    total: Number(row.total),
    whatsapp: Number(row.whatsapp),
    email: Number(row.email),
    sms: Number(row.sms),
  };
}

// ── Saved segments ──

/** Saved rules are checked again when read: a rule this version doesn't know must not match everyone. */
export function rulesOf(segment: Pick<Segment, 'rules' | 'name'>): SegmentRules {
  const parsed = segmentRulesSchema.safeParse(segment.rules);
  if (!parsed.success) throw Errors.conflict(`The segment "${segment.name}" has rules that no longer work`);
  return parsed.data;
}

export async function segmentOrThrow(id: string): Promise<Segment> {
  await ensureSystemSegments();
  const segment = await prisma.segment.findUnique({ where: { id } });
  if (!segment) throw Errors.notFound('Segment not found');
  return segment;
}

async function view(segment: Segment, now: Date) {
  const parsed = segmentRulesSchema.safeParse(segment.rules);
  return {
    id: segment.id,
    name: segment.name,
    description: segment.description,
    isSystem: segment.isSystem,
    rules: parsed.success ? parsed.data : null,
    reach: parsed.success ? await segmentReach(parsed.data, now) : null,
  };
}

export async function listSegments(now = new Date()) {
  await ensureSystemSegments();
  const segments = await prisma.segment.findMany({ orderBy: [{ isSystem: 'desc' }, { createdAt: 'asc' }] });
  const views = [];
  for (const segment of segments) views.push(await view(segment, now));
  return views;
}

export async function createSegment(actorId: string, input: SegmentCreateInput, meta: RequestMeta) {
  const segment = await prisma.segment.create({
    data: {
      name: input.name,
      description: input.description ?? null,
      rules: input.rules,
      createdById: actorId,
    },
  });
  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: 'segment.create',
    entityType: 'Segment',
    entityId: segment.id,
    after: { name: segment.name, rules: input.rules },
    meta,
  });
  return view(segment, new Date());
}

async function editable(id: string): Promise<Segment> {
  const segment = await segmentOrThrow(id);
  if (segment.isSystem) throw Errors.conflict("Built-in segments can't be changed. Make a new one instead.");
  return segment;
}

export async function updateSegment(
  actorId: string,
  id: string,
  input: SegmentUpdateInput,
  meta: RequestMeta,
) {
  const before = await editable(id);
  const segment = await prisma.segment.update({
    where: { id },
    data: {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.rules !== undefined ? { rules: input.rules } : {}),
    },
  });
  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: 'segment.update',
    entityType: 'Segment',
    entityId: id,
    before: { name: before.name, rules: before.rules },
    after: { name: segment.name, rules: segment.rules },
    meta,
  });
  return view(segment, new Date());
}

export async function deleteSegment(actorId: string, id: string, meta: RequestMeta): Promise<void> {
  const segment = await editable(id);
  const inUse = await prisma.broadcast.count({
    where: { segmentId: id, status: { in: ['DRAFT', 'SCHEDULED', 'SENDING'] } },
  });
  if (inUse > 0) throw Errors.conflict('A broadcast that has not been sent yet uses this segment');
  await prisma.$transaction([
    // Sent broadcasts keep their numbers; they just no longer point at a segment.
    prisma.broadcast.updateMany({ where: { segmentId: id }, data: { segmentId: null } }),
    prisma.segment.delete({ where: { id } }),
  ]);
  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: 'segment.delete',
    entityType: 'Segment',
    entityId: id,
    before: { name: segment.name, rules: segment.rules },
    meta,
  });
}
