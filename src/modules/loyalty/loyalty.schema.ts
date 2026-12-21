import { z } from 'zod';
import { SLUG_PATTERN } from '../../lib/slug.js';

export const loyaltyRulesSchema = z
  .object({
    /** Off = no new points, no member prices and no early access. Points people have are kept. */
    enabled: z.boolean(),
    /** Ticket money (kobo, without fees) that earns one point: between ₦1 and ₦100,000. */
    koboPerPoint: z.number().int().min(100).max(10_000_000),
    checkInPoints: z.number().int().min(0).max(10_000),
    referralPoints: z.number().int().min(0).max(10_000),
    feedbackPoints: z.number().int().min(0).max(10_000),
  })
  .strict();
export type LoyaltyRules = z.infer<typeof loyaltyRulesSchema>;

const tierFields = {
  name: z.string().trim().min(2).max(40),
  minPoints: z.number().int().min(0).max(1_000_000),
  perks: z.array(z.string().trim().min(2).max(80)).max(8),
  /** Member price: 1000 = 10% off. At most half price. */
  discountBps: z.number().int().min(0).max(5_000).nullable(),
  /** The suggestion when a ticket type gets early access for this tier. */
  earlyAccessHours: z.number().int().min(1).max(336).nullable(),
  priorityEntry: z.boolean(),
};

export const loyaltyTierCreateSchema = z
  .object({
    ...tierFields,
    perks: tierFields.perks.default([]),
    discountBps: tierFields.discountBps.default(null),
    earlyAccessHours: tierFields.earlyAccessHours.default(null),
    priorityEntry: tierFields.priorityEntry.default(false),
  })
  .strict();
export type LoyaltyTierCreate = z.infer<typeof loyaltyTierCreateSchema>;

export const loyaltyTierUpdateSchema = z
  .object(tierFields)
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type LoyaltyTierUpdate = z.infer<typeof loyaltyTierUpdateSchema>;

export const pointsAdjustSchema = z
  .object({
    points: z
      .number()
      .int()
      .min(-100_000)
      .max(100_000)
      .refine((v) => v !== 0, 'Enter how many points to add or take away'),
    note: z.string().trim().min(3).max(200),
  })
  .strict();
export type PointsAdjust = z.infer<typeof pointsAdjustSchema>;

export const loyaltyTierParamsSchema = z.object({ id: z.uuid() });
export const memberParamsSchema = z.object({ contactId: z.uuid() });
export const memberEventParamsSchema = z.object({ slug: z.string().max(100).regex(SLUG_PATTERN) });
