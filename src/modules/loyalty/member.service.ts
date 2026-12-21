/**
 * What a loyalty tier gets you at checkout (Section 4.8): member prices and early access.
 *
 * Both need a signed-in guest (a one-time code sent to their number) and only work for an order on
 * that same number, so a perk can't be passed around. Someone flagged for a chargeback or referral
 * abuse keeps their points but gets no perks until the host clears the flag.
 */
import type { LoyaltyTier, TicketTier } from '../../generated/prisma/client.js';
import { prisma } from '../../lib/prisma.js';
import { loyaltyRules } from './points.service.js';

const HOUR = 3_600_000;

export interface Member {
  contactId: string;
  phone: string | null;
  tier: Pick<LoyaltyTier, 'id' | 'name' | 'minPoints' | 'discountBps' | 'priorityEntry'>;
}

/** The member behind a signed-in contact, or null when they have no perks right now. */
export async function memberFor(contactId: string): Promise<Member | null> {
  if (!(await loyaltyRules()).enabled) return null;
  const contact = await prisma.contact.findUnique({
    where: { id: contactId },
    select: {
      phone: true,
      flaggedAt: true,
      anonymisedAt: true,
      loyaltyAccount: {
        select: {
          tier: { select: { id: true, name: true, minPoints: true, discountBps: true, priorityEntry: true } },
        },
      },
    },
  });
  const tier = contact?.loyaltyAccount?.tier;
  if (!contact || !tier || contact.flaggedAt || contact.anonymisedAt) return null;
  return { contactId, phone: contact.phone, tier };
}

/** Enough of a ticket type to work out its early access. */
export type EarlyAccessTier = Pick<TicketTier, 'salesStartAt' | 'earlyAccessHours'> & {
  earlyAccessTier?: Pick<LoyaltyTier, 'name' | 'minPoints'> | null;
};

/** When members can start buying, or null when this ticket type has no early access. */
export function earlyAccessOpensAt(tier: EarlyAccessTier): Date | null {
  if (!tier.salesStartAt || !tier.earlyAccessHours || !tier.earlyAccessTier) return null;
  return new Date(tier.salesStartAt.getTime() - tier.earlyAccessHours * HOUR);
}

/** True when this member may buy now although general sales haven't started. */
export function hasEarlyAccess(tier: EarlyAccessTier, member: Member | null, now: Date): boolean {
  const opensAt = earlyAccessOpensAt(tier);
  return Boolean(
    opensAt && member && now >= opensAt && member.tier.minPoints >= tier.earlyAccessTier!.minPoints,
  );
}
