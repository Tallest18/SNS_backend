/** Loyalty programme: the host's rules and tiers, manual corrections, and the guest's own page. */
import { LOYALTY } from '../../config/constants.js';
import { type Prisma, type LoyaltyTier } from '../../generated/prisma/client.js';
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { maskPhone } from '../../lib/phone.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import { randomToken } from '../../lib/crypto.js';
import { slugify, uniqueSlug } from '../../lib/slug.js';
import { contactOrThrow } from '../contacts/contacts.service.js';
import { toPublicTier } from '../events/events-public.service.js';
import type { LoyaltyRules, LoyaltyTierCreate, LoyaltyTierUpdate, PointsAdjust } from './loyalty.schema.js';
import { hasEarlyAccess, memberFor } from './member.service.js';
import { awardTx, loyaltyRules, recalculateTiersTx } from './points.service.js';

const user = (userId: string) => ({ type: 'USER', userId }) as const;

function toTier(tier: LoyaltyTier) {
  return {
    id: tier.id,
    name: tier.name,
    minPoints: tier.minPoints,
    perks: tier.perks,
    discountBps: tier.discountBps,
    earlyAccessHours: tier.earlyAccessHours,
    priorityEntry: tier.priorityEntry,
  };
}

// ── Admin ──

export async function getProgramme() {
  const [rules, tiers, members, withoutTier] = await Promise.all([
    loyaltyRules(),
    prisma.loyaltyTier.findMany({
      orderBy: [{ minPoints: 'asc' }, { name: 'asc' }],
      include: { _count: { select: { accounts: true } } },
    }),
    prisma.loyaltyAccount.count(),
    prisma.loyaltyAccount.count({ where: { tierId: null } }),
  ]);
  return {
    rules,
    members,
    membersWithoutTier: withoutTier,
    maxTiers: LOYALTY.maxTiers,
    tiers: tiers.map((t) => ({ ...toTier(t), members: t._count.accounts })),
  };
}

export async function updateRules(actorId: string, input: LoyaltyRules, meta: RequestMeta) {
  const before = await loyaltyRules();
  const value = input as Prisma.InputJsonValue;
  await prisma.$transaction(async (tx) => {
    await tx.setting.upsert({
      where: { key: 'loyalty' },
      create: { key: 'loyalty', value, updatedById: actorId },
      update: { value, updatedById: actorId },
    });
    await writeAudit(
      {
        actor: user(actorId),
        action: 'settings.loyalty',
        entityType: 'Setting',
        entityId: 'loyalty',
        before,
        after: input,
        meta,
      },
      tx,
    );
  });
  return getProgramme();
}

async function thresholdFree(tx: Prisma.TransactionClient, minPoints: number, exceptId?: string) {
  const clash = await tx.loyaltyTier.findFirst({
    where: { minPoints, ...(exceptId ? { id: { not: exceptId } } : {}) },
  });
  if (clash) throw Errors.conflict(`${clash.name} already starts at ${minPoints} points`);
}

export async function createTier(actorId: string, input: LoyaltyTierCreate, meta: RequestMeta) {
  const slug = await uniqueSlug(slugify(input.name) || `tier-${randomToken(4).toLowerCase()}`, async (s) =>
    Boolean(await prisma.loyaltyTier.findUnique({ where: { slug: s } })),
  );
  await prisma.$transaction(async (tx) => {
    if ((await tx.loyaltyTier.count()) >= LOYALTY.maxTiers) {
      throw Errors.conflict(`You can have up to ${LOYALTY.maxTiers} tiers`);
    }
    await thresholdFree(tx, input.minPoints);
    const tier = await tx.loyaltyTier.create({ data: { ...input, slug, sortOrder: input.minPoints } });
    await recalculateTiersTx(tx);
    await writeAudit(
      {
        actor: user(actorId),
        action: 'loyalty.tier.create',
        entityType: 'LoyaltyTier',
        entityId: tier.id,
        after: toTier(tier),
        meta,
      },
      tx,
    );
  });
  return getProgramme();
}

async function tierOrThrow(id: string): Promise<LoyaltyTier> {
  const tier = await prisma.loyaltyTier.findUnique({ where: { id } });
  if (!tier) throw Errors.notFound('Loyalty tier not found');
  return tier;
}

export async function updateTier(actorId: string, id: string, input: LoyaltyTierUpdate, meta: RequestMeta) {
  const before = await tierOrThrow(id);
  await prisma.$transaction(async (tx) => {
    if (input.minPoints !== undefined) await thresholdFree(tx, input.minPoints, id);
    const after = await tx.loyaltyTier.update({
      where: { id },
      data: { ...input, ...(input.minPoints !== undefined ? { sortOrder: input.minPoints } : {}) },
    });
    if (after.minPoints !== before.minPoints) await recalculateTiersTx(tx);
    await writeAudit(
      {
        actor: user(actorId),
        action: 'loyalty.tier.update',
        entityType: 'LoyaltyTier',
        entityId: id,
        before: toTier(before),
        after: toTier(after),
        meta,
      },
      tx,
    );
  });
  return getProgramme();
}

/** Members move to the next tier down; ticket types lose the early access they had for this tier. */
export async function deleteTier(actorId: string, id: string, meta: RequestMeta) {
  const before = await tierOrThrow(id);
  await prisma.$transaction(async (tx) => {
    await tx.ticketTier.updateMany({
      where: { earlyAccessTierId: id },
      data: { earlyAccessTierId: null, earlyAccessHours: null },
    });
    await tx.loyaltyTier.delete({ where: { id } });
    await recalculateTiersTx(tx);
    await writeAudit(
      {
        actor: user(actorId),
        action: 'loyalty.tier.delete',
        entityType: 'LoyaltyTier',
        entityId: id,
        before: toTier(before),
        meta,
      },
      tx,
    );
  });
  return getProgramme();
}

async function accountView(contactId: string) {
  const account = await prisma.loyaltyAccount.findUnique({
    where: { contactId },
    include: { tier: true, transactions: { orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], take: 50 } },
  });
  return {
    points: account?.pointsBalance ?? 0,
    tier: account?.tier ? toTier(account.tier) : null,
    history: (account?.transactions ?? []).map((t) => ({
      id: t.id,
      points: t.points,
      reason: t.reason,
      note: t.note,
      createdAt: t.createdAt.toISOString(),
    })),
  };
}

/** Points and history of one member, for staff. */
export async function getMember(contactId: string) {
  await contactOrThrow(contactId);
  return accountView(contactId);
}

/** A correction by the host ("birthday gift", "points for the old list"). Always has a reason. */
export async function adjustPoints(
  actorId: string,
  contactId: string,
  input: PointsAdjust,
  meta: RequestMeta,
) {
  await contactOrThrow(contactId);
  await prisma.$transaction(async (tx) => {
    const account = await tx.loyaltyAccount.upsert({
      where: { contactId },
      create: { contactId },
      update: {},
    });
    if (account.pointsBalance + input.points < 0) {
      throw Errors.badRequest(`This person only has ${account.pointsBalance} points`);
    }
    await awardTx(tx, {
      contactId,
      points: input.points,
      reason: 'ADJUSTMENT',
      key: `adjust:${randomToken(16)}`,
      note: input.note,
    });
    await writeAudit(
      {
        actor: user(actorId),
        action: 'loyalty.points.adjust',
        entityType: 'Contact',
        entityId: contactId,
        after: { points: input.points },
        reason: input.note,
        meta,
      },
      tx,
    );
  });
  return accountView(contactId);
}

// ── The guest's own page ──

const REASON_TEXT = {
  TICKET_PURCHASE: 'Bought tickets',
  CHECK_IN: 'Came to a party',
  REFERRAL: 'Brought a friend',
  FEEDBACK: 'Told us what you thought',
  ADJUSTMENT: 'A gift or correction from SNS',
  REVERSAL: 'Order refunded',
} as const;

export async function myLoyalty(contactId: string) {
  const [rules, tiers, account] = await Promise.all([
    loyaltyRules(),
    prisma.loyaltyTier.findMany({ orderBy: { minPoints: 'asc' } }),
    accountView(contactId),
  ]);
  const next = tiers.find((t) => t.minPoints > account.points) ?? null;
  return {
    enabled: rules.enabled,
    points: account.points,
    tier: account.tier,
    nextTier: next ? { ...toTier(next), pointsToGo: next.minPoints - account.points } : null,
    tiers: tiers.map(toTier),
    earn: {
      nairaPerPoint: rules.koboPerPoint / 100,
      checkInPoints: rules.checkInPoints,
      referralPoints: rules.referralPoints,
      feedbackPoints: rules.feedbackPoints,
    },
    // Staff notes stay with staff: the guest sees a plain reason.
    history: account.history.map(({ note: _staffNote, ...entry }) => ({
      ...entry,
      text: REASON_TEXT[entry.reason],
    })),
  };
}

/** For the checkout page: what this member may do at one party that other people can't (yet). */
export async function myEventPerks(contactId: string, slug: string, now = new Date()) {
  const [event, member] = await Promise.all([
    prisma.event.findUnique({
      where: { slug },
      include: {
        tiers: {
          where: { isActive: true, visibility: 'PUBLIC' },
          include: { earlyAccessTier: { select: { name: true, minPoints: true } } },
          orderBy: { sortOrder: 'asc' },
        },
      },
    }),
    memberFor(contactId),
  ]);
  if (!event || event.status === 'DRAFT') throw Errors.notFound('Event not found');
  return {
    member: member
      ? {
          tierName: member.tier.name,
          discountBps: member.tier.discountBps ?? 0,
          /** Perks only work for an order on this number. */
          phone: member.phone ? maskPhone(member.phone) : null,
        }
      : null,
    /** Ticket types that are open for this member before everyone else. */
    earlyTiers:
      event.status === 'PUBLISHED'
        ? event.tiers
            .filter((tier) => hasEarlyAccess(tier, member, now))
            .map((tier) => toPublicTier(tier, event, now, member))
        : [],
  };
}
