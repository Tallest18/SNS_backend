/**
 * Promo codes (admin, `promo:manage`). Checkout applies them (checkout.service.ts); this module
 * creates, edits and reports on them.
 *
 * - Generated codes are long and random: "SNS-" + 10 characters ≈ 8 × 10^14 possibilities.
 * - Custom codes (easy to say on WhatsApp, like WETWILD10) need at least 6 characters. Guessing is
 *   stopped by the code guard (code-guard.ts), usage limits and expiry dates.
 * - The code, party and discount are fixed once created, so reports always match what buyers got.
 * - A code that has been used can't be deleted (orders point at it): switch it off instead.
 * - Every change is in the audit log.
 */
import { Prisma, type PromoCode } from '../../generated/prisma/client.js';
import { writeAudit } from '../../lib/audit.js';
import { HUMAN_CODE_ALPHABET, randomFromAlphabet } from '../../lib/crypto.js';
import { Errors } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import type { PromoCreateInput, PromoUpdateInput } from './promo.schema.js';

export function generatePromoCode(): string {
  return `SNS-${randomFromAlphabet(10, HUMAN_CODE_ALPHABET)}`;
}

type PromoWithRelations = PromoCode & {
  tiers: { id: string; name: string }[];
  event: { id: string; slug: string; title: string } | null;
  promoter: { id: string; displayName: string } | null;
};

const include = {
  tiers: { select: { id: true, name: true } },
  event: { select: { id: true, slug: true, title: true } },
  promoter: { select: { id: true, displayName: true } },
} as const;

interface PromoStats {
  paidOrders: number;
  revenueKobo: number;
  discountKobo: number;
}

async function statsFor(ids: string[]): Promise<Map<string, PromoStats>> {
  const rows = ids.length
    ? await prisma.order.groupBy({
        by: ['promoCodeId'],
        where: { promoCodeId: { in: ids }, status: 'PAID' },
        _count: { _all: true },
        _sum: { totalKobo: true, discountKobo: true },
      })
    : [];
  return new Map(
    rows.map((r) => [
      r.promoCodeId!,
      {
        paidOrders: r._count._all,
        revenueKobo: r._sum.totalKobo ?? 0,
        discountKobo: r._sum.discountKobo ?? 0,
      },
    ]),
  );
}

function view(promo: PromoWithRelations, stats: PromoStats | undefined, now = new Date()) {
  const expired = promo.expiresAt !== null && promo.expiresAt <= now;
  const usedUp = promo.maxUses !== null && promo.usedCount >= promo.maxUses;
  const notStarted = promo.startsAt !== null && promo.startsAt > now;
  return {
    id: promo.id,
    code: promo.code,
    description: promo.description,
    event: promo.event,
    discountType: promo.discountType,
    percentOff: promo.percentOff,
    amountOffKobo: promo.amountOffKobo,
    tiers: promo.tiers,
    maxUses: promo.maxUses,
    maxUsesPerBuyer: promo.maxUsesPerBuyer,
    usedCount: promo.usedCount,
    startsAt: promo.startsAt?.toISOString() ?? null,
    expiresAt: promo.expiresAt?.toISOString() ?? null,
    promoter: promo.promoter,
    isActive: promo.isActive,
    state: !promo.isActive
      ? ('OFF' as const)
      : expired
        ? ('EXPIRED' as const)
        : usedUp
          ? ('USED_UP' as const)
          : notStarted
            ? ('SCHEDULED' as const)
            : ('LIVE' as const),
    stats: stats ?? { paidOrders: 0, revenueKobo: 0, discountKobo: 0 },
    createdAt: promo.createdAt.toISOString(),
  };
}

export async function listPromoCodes(filter: { eventId?: string | undefined; q?: string | undefined }) {
  const promos = await prisma.promoCode.findMany({
    where: {
      ...(filter.eventId ? { eventId: filter.eventId } : {}),
      ...(filter.q ? { code: { contains: filter.q } } : {}),
    },
    include,
    orderBy: { createdAt: 'desc' },
    take: 200,
  });
  const stats = await statsFor(promos.map((p) => p.id));
  return promos.map((p) => view(p, stats.get(p.id)));
}

async function load(id: string): Promise<PromoWithRelations> {
  const promo = await prisma.promoCode.findUnique({ where: { id }, include });
  if (!promo) throw Errors.notFound('Promo code not found');
  return promo;
}

export async function getPromoCode(id: string) {
  const promo = await load(id);
  return view(promo, (await statsFor([id])).get(id));
}

/** Tiers must belong to the code's party; a promoter must exist. */
async function checkLinks(
  eventId: string | null,
  tierIds: string[] | undefined,
  promoterId: string | null | undefined,
) {
  if (eventId) {
    const event = await prisma.event.findUnique({ where: { id: eventId }, select: { id: true } });
    if (!event) throw Errors.badRequest('That party does not exist');
  }
  if (tierIds?.length) {
    const count = await prisma.ticketTier.count({ where: { id: { in: tierIds }, eventId: eventId ?? '' } });
    if (count !== new Set(tierIds).size) throw Errors.badRequest('Those tiers are not all for this party');
  }
  if (promoterId) {
    const promoter = await prisma.promoter.findUnique({ where: { id: promoterId }, select: { id: true } });
    if (!promoter) throw Errors.badRequest('That promoter does not exist');
  }
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

export async function createPromoCode(actorId: string, input: PromoCreateInput, meta: RequestMeta) {
  await checkLinks(input.eventId, input.tierIds, input.promoterId);
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = input.code ?? generatePromoCode();
    try {
      const promo = await prisma.$transaction(async (tx) => {
        const created = await tx.promoCode.create({
          data: {
            code,
            description: input.description ?? null,
            eventId: input.eventId,
            discountType: input.discountType,
            percentOff: input.discountType === 'PERCENT' ? (input.percentOff ?? null) : null,
            amountOffKobo: input.discountType === 'FIXED' ? (input.amountOffKobo ?? null) : null,
            maxUses: input.maxUses ?? null,
            maxUsesPerBuyer: input.maxUsesPerBuyer === undefined ? 1 : input.maxUsesPerBuyer,
            startsAt: input.startsAt ?? null,
            expiresAt: input.expiresAt ?? null,
            promoterId: input.promoterId ?? null,
            createdById: actorId,
            ...(input.tierIds?.length ? { tiers: { connect: input.tierIds.map((id) => ({ id })) } } : {}),
          },
          include,
        });
        await writeAudit(
          {
            actor: { type: 'USER', userId: actorId },
            action: 'promo.create',
            entityType: 'PromoCode',
            entityId: created.id,
            after: view(created, undefined),
            meta,
          },
          tx,
        );
        return created;
      });
      return view(promo, undefined);
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      // A custom code that already exists is the host's to rename; a generated clash just retries.
      if (input.code) throw Errors.conflict('That code already exists. Choose another one.');
    }
  }
  throw new Error('could not generate a unique promo code');
}

export async function updatePromoCode(
  actorId: string,
  id: string,
  input: PromoUpdateInput,
  meta: RequestMeta,
) {
  const before = await load(id);
  const startsAt = input.startsAt === undefined ? before.startsAt : input.startsAt;
  const expiresAt = input.expiresAt === undefined ? before.expiresAt : input.expiresAt;
  if (startsAt && expiresAt && startsAt >= expiresAt)
    throw Errors.badRequest('The code must start before it expires');
  if (input.maxUses !== undefined && input.maxUses !== null && input.maxUses < before.usedCount) {
    throw Errors.badRequest(`This code has already been used ${before.usedCount} times`);
  }
  if (input.tierIds?.length && !before.eventId) {
    throw Errors.badRequest('A code for every party cannot be limited to some tiers');
  }
  await checkLinks(before.eventId, input.tierIds, input.promoterId);

  const updated = await prisma.$transaction(async (tx) => {
    const after = await tx.promoCode.update({
      where: { id },
      data: {
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.maxUses !== undefined ? { maxUses: input.maxUses } : {}),
        ...(input.maxUsesPerBuyer !== undefined ? { maxUsesPerBuyer: input.maxUsesPerBuyer } : {}),
        ...(input.startsAt !== undefined ? { startsAt: input.startsAt } : {}),
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        ...(input.promoterId !== undefined ? { promoterId: input.promoterId } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        ...(input.tierIds !== undefined
          ? { tiers: { set: input.tierIds.map((tierId) => ({ id: tierId })) } }
          : {}),
      },
      include,
    });
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: input.isActive === false && before.isActive ? 'promo.deactivate' : 'promo.update',
        entityType: 'PromoCode',
        entityId: id,
        before: view(before, undefined),
        after: view(after, undefined),
        meta,
      },
      tx,
    );
    return after;
  });
  return view(updated, (await statsFor([id])).get(id));
}

export async function deletePromoCode(actorId: string, id: string, meta: RequestMeta) {
  const promo = await load(id);
  const orders = await prisma.order.count({ where: { promoCodeId: id } });
  if (promo.usedCount > 0 || orders > 0) {
    throw Errors.conflict('This code has been used, so it is kept for your records. Switch it off instead.');
  }
  await prisma.$transaction(async (tx) => {
    await tx.promoCode.delete({ where: { id } });
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: 'promo.delete',
        entityType: 'PromoCode',
        entityId: id,
        before: view(promo, undefined),
        meta,
      },
      tx,
    );
  });
}

/** For the promo form's promoter picker. */
export async function promoterOptions() {
  return prisma.promoter.findMany({
    where: { isActive: true },
    select: { id: true, displayName: true },
    orderBy: { displayName: 'asc' },
  });
}
