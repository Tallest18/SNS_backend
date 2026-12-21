/**
 * Loyalty points (Section 4.8): how they are earned, taken back, and turned into a tier.
 *
 * - Points are only ever written by the server, for things it has checked itself: a PAID order, a
 *   ticket scanned at the door, a referral that counts, feedback from someone who came. There is no
 *   request that says "give me points".
 * - Every change is a PointsTransaction with a unique key (`order:<id>`, `checkin:<party>:<person>`…),
 *   so a repeated job, scan or webhook can never pay twice.
 * - A refund or chargeback takes back everything that order earned, for the buyer, for guests who
 *   came on it and for whoever referred it.
 * - The tier always follows the points: both change in the same UPDATE.
 */
import { LOYALTY } from '../../config/constants.js';
import type { PointsReason, Prisma } from '../../generated/prisma/client.js';
import { logger } from '../../lib/logger.js';
import { prisma, type Db } from '../../lib/prisma.js';
import { loyaltyRulesSchema, type LoyaltyRules } from './loyalty.schema.js';

type Tx = Prisma.TransactionClient;

export async function loyaltyRules(db: Db = prisma): Promise<LoyaltyRules> {
  const row = await db.setting.findUnique({ where: { key: 'loyalty' } });
  const stored = { ...LOYALTY.defaultRules, ...((row?.value ?? {}) as object) };
  const parsed = loyaltyRulesSchema.safeParse(stored);
  return parsed.success ? parsed.data : LOYALTY.defaultRules;
}

/** Adds (or takes away) points and moves the person to the tier that fits, in one statement. */
async function changeBalanceTx(tx: Tx, accountId: string, points: number): Promise<void> {
  await tx.$executeRaw`
    UPDATE "LoyaltyAccount"
       SET "pointsBalance"  = GREATEST(0, "pointsBalance" + ${points}),
           "lifetimePoints" = GREATEST(0, "lifetimePoints" + ${points}),
           "tierId" = (SELECT t."id" FROM "LoyaltyTier" t
                        WHERE t."minPoints" <= GREATEST(0, "LoyaltyAccount"."lifetimePoints" + ${points})
                        ORDER BY t."minPoints" DESC, t."id" LIMIT 1),
           "updatedAt" = (now() AT TIME ZONE 'UTC')
     WHERE "id" = ${accountId}`;
}

/** After the host changes a threshold, adds or removes a tier: put everyone where they belong. */
export async function recalculateTiersTx(tx: Tx): Promise<void> {
  await tx.$executeRaw`
    UPDATE "LoyaltyAccount" a
       SET "tierId" = (SELECT t."id" FROM "LoyaltyTier" t WHERE t."minPoints" <= a."lifetimePoints"
                        ORDER BY t."minPoints" DESC, t."id" LIMIT 1)`;
}

export interface Award {
  contactId: string;
  points: number;
  reason: PointsReason;
  /** Once per key, for ever. */
  key: string;
  orderId?: string;
  ticketId?: string;
  note?: string;
}

/** Returns false when there was nothing to do: no points, already given, or a deleted person. */
export async function awardTx(tx: Tx, award: Award): Promise<boolean> {
  if (award.points === 0) return false;
  const contact = await tx.contact.findUnique({
    where: { id: award.contactId },
    select: { anonymisedAt: true },
  });
  if (!contact || contact.anonymisedAt) return false;
  const account = await tx.loyaltyAccount.upsert({
    where: { contactId: award.contactId },
    create: { contactId: award.contactId },
    update: {},
    select: { id: true },
  });
  const { count } = await tx.pointsTransaction.createMany({
    data: [
      {
        accountId: account.id,
        points: award.points,
        reason: award.reason,
        idempotencyKey: award.key,
        orderId: award.orderId ?? null,
        ticketId: award.ticketId ?? null,
        note: award.note ?? null,
      },
    ],
    skipDuplicates: true,
  });
  if (count !== 1) return false;
  await changeBalanceTx(tx, account.id, award.points);
  return true;
}

/**
 * The order, locked until this transaction ends. A refund changes the order first, so either it
 * waits for us and then takes the points back, or we wait for it and see that it is refunded.
 */
async function paidOrderTx(tx: Tx, orderId: string) {
  const [order] = await tx.$queryRaw<
    { status: string; contactId: string; isComp: boolean; ticketMoney: number }[]
  >`SELECT "status"::text AS "status", "contactId", "isComp", "totalKobo" - "feeKobo" AS "ticketMoney"
      FROM "Order" WHERE "id" = ${orderId} FOR SHARE`;
  return order?.status === 'PAID' ? order : null;
}

/** Points for buying: the ticket money actually paid (after discounts, without the fee). */
export async function awardOrder(orderId: string): Promise<boolean> {
  const rules = await loyaltyRules();
  if (!rules.enabled) return false;
  return prisma.$transaction(async (tx) => {
    const order = await paidOrderTx(tx, orderId);
    if (!order || order.isComp) return false;
    return awardTx(tx, {
      contactId: order.contactId,
      points: Math.floor(order.ticketMoney / rules.koboPerPoint),
      reason: 'TICKET_PURCHASE',
      key: `order:${orderId}`,
      orderId,
    });
  });
}

/** Points for coming: once per person per party, however many tickets they hold. */
export async function awardCheckIn(ticketId: string): Promise<boolean> {
  const rules = await loyaltyRules();
  if (!rules.enabled) return false;
  const ticket = await prisma.ticket.findUnique({
    where: { id: ticketId },
    select: { status: true, holderContactId: true, eventId: true, orderId: true },
  });
  if (!ticket?.holderContactId || ticket.status !== 'CHECKED_IN') return false;
  const { holderContactId, eventId, orderId } = ticket;
  return prisma.$transaction(async (tx) => {
    if (!(await paidOrderTx(tx, orderId))) return false;
    return awardTx(tx, {
      contactId: holderContactId,
      points: rules.checkInPoints,
      reason: 'CHECK_IN',
      key: `checkin:${eventId}:${holderContactId}`,
      orderId,
      ticketId,
    });
  });
}

/** Points for a friend who bought with your link and came. Flagged referrals earn nothing. */
export async function awardReferral(orderId: string): Promise<boolean> {
  const rules = await loyaltyRules();
  if (!rules.enabled) return false;
  return prisma.$transaction(async (tx) => {
    if (!(await paidOrderTx(tx, orderId))) return false;
    const attribution = await tx.referralAttribution.findUnique({
      where: { orderId },
      select: { status: true, referralCode: { select: { ownerType: true, contactId: true } } },
    });
    const referrer = attribution?.referralCode;
    if (attribution?.status !== 'CONFIRMED' || referrer?.ownerType !== 'CONTACT' || !referrer.contactId) {
      return false;
    }
    return awardTx(tx, {
      contactId: referrer.contactId,
      points: rules.referralPoints,
      reason: 'REFERRAL',
      key: `referral:${orderId}`,
      orderId,
    });
  });
}

/** Inside the refund / chargeback transaction: everything this order earned goes back. */
export async function reverseOrderPointsTx(tx: Tx, orderId: string): Promise<void> {
  const earned = await tx.pointsTransaction.findMany({
    where: { orderId, points: { gt: 0 }, reason: { not: 'REVERSAL' } },
    select: { id: true, accountId: true, points: true, reason: true },
  });
  for (const entry of earned) {
    const { count } = await tx.pointsTransaction.createMany({
      data: [
        {
          accountId: entry.accountId,
          points: -entry.points,
          reason: 'REVERSAL',
          idempotencyKey: `reversal:${entry.id}`,
          orderId,
          note: 'The order was refunded or cancelled',
        },
      ],
      skipDuplicates: true,
    });
    if (count === 1) await changeBalanceTx(tx, entry.accountId, -entry.points);
  }
}

/** Safety net (hourly): paid orders whose points job was lost, e.g. while Redis was down. */
export async function sweepLoyalty(now = new Date()): Promise<number> {
  const rules = await loyaltyRules();
  if (!rules.enabled) return 0;
  const since = new Date(now.getTime() - LOYALTY.catchUpDays * 24 * 3_600_000);
  const missed = await prisma.$queryRaw<{ id: string }[]>`
    SELECT o."id" FROM "Order" o
     WHERE o."status" = 'PAID' AND NOT o."isComp" AND o."paidAt" >= ${since}
       AND o."totalKobo" - o."feeKobo" >= ${rules.koboPerPoint}
       AND NOT EXISTS (SELECT 1 FROM "PointsTransaction" p WHERE p."idempotencyKey" = 'order:' || o."id")
     ORDER BY o."paidAt" LIMIT 500`;
  let awarded = 0;
  for (const { id } of missed) {
    try {
      if (await awardOrder(id)) awarded++;
    } catch (error) {
      logger.error({ err: error, orderId: id }, 'could not award loyalty points');
    }
  }
  return awarded;
}
