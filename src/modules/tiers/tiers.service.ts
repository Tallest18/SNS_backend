/**
 * Ticket tiers (Early Bird / Regular / VIP / Table / Group bundle). Owner + Admin only.
 *
 * Rules:
 *  - Capacity can never drop below what's already sold or held (also a DB CHECK constraint).
 *  - Tiers with sales or holds can't be deleted: deactivate them instead.
 *  - Unlock codes are stored as a peppered hash and never returned.
 *  - Tables seat 2+ people; group bundles need "buy N, pay for M" with N > M.
 */
import type { TicketTier, TierType } from '../../generated/prisma/client.js';
import { writeAudit } from '../../lib/audit.js';
import { pepperedHash } from '../../lib/crypto.js';
import { Errors } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import type { TierCreateInput, TierUpdateInput } from './tiers.schema.js';

export function hashUnlockCode(code: string): string {
  return pepperedHash(`tier-unlock:${code.trim().toUpperCase()}`);
}

export function toAdminTier(tier: TicketTier) {
  return {
    id: tier.id,
    eventId: tier.eventId,
    name: tier.name,
    description: tier.description,
    type: tier.type,
    priceKobo: tier.priceKobo,
    capacity: tier.capacity,
    quantitySold: tier.quantitySold,
    quantityHeld: tier.quantityHeld,
    remaining: Math.max(0, tier.capacity - tier.quantitySold - tier.quantityHeld),
    seatsPerUnit: tier.seatsPerUnit,
    bundleBuyQty: tier.bundleBuyQty,
    bundlePayQty: tier.bundlePayQty,
    minPerOrder: tier.minPerOrder,
    maxPerOrder: tier.maxPerOrder,
    salesStartAt: tier.salesStartAt?.toISOString() ?? null,
    salesEndAt: tier.salesEndAt?.toISOString() ?? null,
    visibility: tier.visibility,
    hasUnlockCode: Boolean(tier.unlockCodeHash),
    earlyAccessTierId: tier.earlyAccessTierId,
    earlyAccessHours: tier.earlyAccessHours,
    sortOrder: tier.sortOrder,
    isActive: tier.isActive,
  };
}
export type AdminTier = ReturnType<typeof toAdminTier>;

/** Audit snapshot (no unlock hash). */
function snapshot(tier: TicketTier) {
  const { unlockCodeHash: _hash, ...rest } = tier;
  return rest;
}

interface TierShape {
  type: TierType;
  seatsPerUnit: number;
  bundleBuyQty: number | null;
  bundlePayQty: number | null;
  minPerOrder: number;
  maxPerOrder: number;
  salesStartAt: Date | null;
  salesEndAt: Date | null;
  visibility: TicketTier['visibility'];
  hasUnlockCode: boolean;
  earlyAccessTierId: string | null;
  earlyAccessHours: number | null;
}

function validateShape(t: TierShape) {
  if (t.type === 'TABLE' && t.seatsPerUnit < 2)
    throw Errors.badRequest('A table must seat at least 2 people');
  if (t.type !== 'TABLE' && t.seatsPerUnit !== 1)
    throw Errors.badRequest('Only tables can seat more than 1 person');
  if (t.type === 'GROUP_BUNDLE') {
    if (!t.bundleBuyQty || !t.bundlePayQty || t.bundleBuyQty <= t.bundlePayQty) {
      throw Errors.badRequest('A group bundle needs "buy N, pay for M" with N bigger than M');
    }
  } else if (t.bundleBuyQty || t.bundlePayQty) {
    throw Errors.badRequest('Only group bundles can have a "buy N, pay for M" deal');
  }
  if (t.maxPerOrder < t.minPerOrder) throw Errors.badRequest('Max per order must be at least the minimum');
  if (t.salesStartAt && t.salesEndAt && t.salesEndAt <= t.salesStartAt) {
    throw Errors.badRequest('Sales must end after they start');
  }
  if (t.visibility === 'CODE_UNLOCK' && !t.hasUnlockCode) {
    throw Errors.badRequest('Code-unlock tiers need an unlock code');
  }
  if (Boolean(t.earlyAccessTierId) !== Boolean(t.earlyAccessHours)) {
    throw Errors.badRequest('Early access needs both a loyalty tier and how many hours early');
  }
  if (t.earlyAccessTierId && !t.salesStartAt) {
    throw Errors.badRequest('Set when sales start first: early access opens some hours before that');
  }
}

async function checkLoyaltyTier(id: string | null | undefined) {
  if (id && !(await prisma.loyaltyTier.findUnique({ where: { id }, select: { id: true } }))) {
    throw Errors.badRequest('That loyalty tier no longer exists');
  }
}

async function loadEditableEvent(eventId: string) {
  const event = await prisma.event.findUnique({ where: { id: eventId } });
  if (!event) throw Errors.notFound('Event not found');
  if (event.status === 'CANCELLED' || event.status === 'PAST') {
    throw Errors.conflict('Tickets for past or cancelled events can no longer be changed');
  }
  return event;
}

export async function createTier(
  actorId: string,
  eventId: string,
  input: TierCreateInput,
  meta: RequestMeta,
) {
  await loadEditableEvent(eventId);
  const shape: TierShape = {
    type: input.type,
    seatsPerUnit: input.seatsPerUnit ?? (input.type === 'TABLE' ? 2 : 1),
    bundleBuyQty: input.bundleBuyQty ?? null,
    bundlePayQty: input.bundlePayQty ?? null,
    minPerOrder: input.minPerOrder ?? 1,
    maxPerOrder: input.maxPerOrder ?? 10,
    salesStartAt: input.salesStartAt ?? null,
    salesEndAt: input.salesEndAt ?? null,
    visibility: input.visibility ?? 'PUBLIC',
    hasUnlockCode: Boolean(input.unlockCode),
    earlyAccessTierId: input.earlyAccessTierId ?? null,
    earlyAccessHours: input.earlyAccessHours ?? null,
  };
  validateShape(shape);
  await checkLoyaltyTier(shape.earlyAccessTierId);
  const sortOrder = input.sortOrder ?? (await prisma.ticketTier.count({ where: { eventId } })) + 1;

  const tier = await prisma.$transaction(async (tx) => {
    const created = await tx.ticketTier.create({
      data: {
        eventId,
        name: input.name,
        description: input.description ?? null,
        type: input.type,
        priceKobo: input.priceKobo,
        capacity: input.capacity,
        seatsPerUnit: shape.seatsPerUnit,
        bundleBuyQty: shape.bundleBuyQty,
        bundlePayQty: shape.bundlePayQty,
        minPerOrder: shape.minPerOrder,
        maxPerOrder: shape.maxPerOrder,
        salesStartAt: shape.salesStartAt,
        salesEndAt: shape.salesEndAt,
        visibility: shape.visibility,
        unlockCodeHash: input.unlockCode ? hashUnlockCode(input.unlockCode) : null,
        earlyAccessTierId: shape.earlyAccessTierId,
        earlyAccessHours: shape.earlyAccessHours,
        sortOrder,
        isActive: input.isActive ?? true,
      },
    });
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: 'tier.create',
        entityType: 'TicketTier',
        entityId: created.id,
        after: snapshot(created),
        meta,
      },
      tx,
    );
    return created;
  });
  return toAdminTier(tier);
}

export async function updateTier(actorId: string, id: string, input: TierUpdateInput, meta: RequestMeta) {
  const before = await prisma.ticketTier.findUnique({ where: { id } });
  if (!before) throw Errors.notFound('Ticket type not found');
  await loadEditableEvent(before.eventId);

  const capacity = input.capacity ?? before.capacity;
  if (capacity < before.quantitySold + before.quantityHeld) {
    throw Errors.conflict(
      `Capacity can't be lower than the ${before.quantitySold + before.quantityHeld} already sold or being bought`,
    );
  }
  validateShape({
    type: input.type ?? before.type,
    seatsPerUnit: input.seatsPerUnit ?? before.seatsPerUnit,
    bundleBuyQty: input.bundleBuyQty !== undefined ? input.bundleBuyQty : before.bundleBuyQty,
    bundlePayQty: input.bundlePayQty !== undefined ? input.bundlePayQty : before.bundlePayQty,
    minPerOrder: input.minPerOrder ?? before.minPerOrder,
    maxPerOrder: input.maxPerOrder ?? before.maxPerOrder,
    salesStartAt: input.salesStartAt !== undefined ? input.salesStartAt : before.salesStartAt,
    salesEndAt: input.salesEndAt !== undefined ? input.salesEndAt : before.salesEndAt,
    visibility: input.visibility ?? before.visibility,
    hasUnlockCode: Boolean(input.unlockCode) || Boolean(before.unlockCodeHash),
    earlyAccessTierId:
      input.earlyAccessTierId !== undefined ? input.earlyAccessTierId : before.earlyAccessTierId,
    earlyAccessHours: input.earlyAccessHours !== undefined ? input.earlyAccessHours : before.earlyAccessHours,
  });
  await checkLoyaltyTier(input.earlyAccessTierId);
  if (
    before.quantitySold > 0 &&
    input.seatsPerUnit !== undefined &&
    input.seatsPerUnit !== before.seatsPerUnit
  ) {
    throw Errors.conflict('Seats per table can’t change after tables have been sold');
  }

  const { unlockCode, ...rest } = input;
  const tier = await prisma.$transaction(async (tx) => {
    const after = await tx.ticketTier.update({
      where: { id },
      data: { ...rest, ...(unlockCode ? { unlockCodeHash: hashUnlockCode(unlockCode) } : {}) },
    });
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: 'tier.update',
        entityType: 'TicketTier',
        entityId: id,
        before: snapshot(before),
        after: snapshot(after),
        meta,
      },
      tx,
    );
    return after;
  });
  return toAdminTier(tier);
}

export async function deleteTier(actorId: string, id: string, meta: RequestMeta) {
  const tier = await prisma.ticketTier.findUnique({ where: { id } });
  if (!tier) throw Errors.notFound('Ticket type not found');
  const used =
    tier.quantitySold > 0 ||
    tier.quantityHeld > 0 ||
    (await prisma.orderItem.count({ where: { tierId: id } })) > 0;
  if (used)
    throw Errors.conflict('This ticket type has orders. Switch it off (inactive) instead of deleting it.');
  await prisma.$transaction(async (tx) => {
    await tx.ticketTier.delete({ where: { id } });
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: 'tier.delete',
        entityType: 'TicketTier',
        entityId: id,
        before: snapshot(tier),
        meta,
      },
      tx,
    );
  });
}
