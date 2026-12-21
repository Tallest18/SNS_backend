/** Promo codes (admin). Amounts are integer kobo; the server works out every discount. */
import { z } from 'zod';
import { isoDateTime } from '../events/events.schema.js';

/** A code the host types: 6–30 letters, digits or dashes. Stored upper-case. */
export const customPromoCodeSchema = z
  .string()
  .trim()
  .min(6, 'Use at least 6 characters, so the code is hard to guess')
  .max(30)
  .regex(/^[A-Za-z0-9-]+$/, 'Use letters, numbers and dashes only')
  .transform((v) => v.toUpperCase());

const limits = {
  description: z.string().trim().max(200).nullable().optional(),
  /** Null = no overall limit. */
  maxUses: z.number().int().min(1).max(100_000).nullable().optional(),
  /** Null = no per-buyer limit. Defaults to 1. */
  maxUsesPerBuyer: z.number().int().min(1).max(50).nullable().optional(),
  startsAt: isoDateTime.nullable().optional(),
  expiresAt: isoDateTime.nullable().optional(),
  /** Codes for a promoter count towards their sales and commission. */
  promoterId: z.uuid().nullable().optional(),
  /** Only these tiers (needs an event). Empty = every tier. */
  tierIds: z.array(z.uuid()).max(20).optional(),
};

function datesInOrder(v: { startsAt?: Date | null | undefined; expiresAt?: Date | null | undefined }) {
  return !v.startsAt || !v.expiresAt || v.startsAt < v.expiresAt;
}

export const promoCreateSchema = z
  .object({
    /** Leave out to generate a long random code. */
    code: customPromoCodeSchema.optional(),
    /** Null = every party. */
    eventId: z.uuid().nullable().default(null),
    discountType: z.enum(['PERCENT', 'FIXED']),
    percentOff: z.number().int().min(1).max(100).optional(),
    /** ₦100 to ₦1,000,000. */
    amountOffKobo: z.number().int().min(10_000).max(100_000_000).optional(),
    ...limits,
  })
  .strict()
  .refine(
    (v) => (v.discountType === 'PERCENT' ? v.percentOff !== undefined : v.amountOffKobo !== undefined),
    {
      message: 'Enter the discount',
      path: ['discount'],
    },
  )
  .refine(
    (v) => (v.discountType === 'PERCENT' ? v.amountOffKobo === undefined : v.percentOff === undefined),
    {
      message: 'Choose either a percentage or a fixed amount',
      path: ['discount'],
    },
  )
  .refine((v) => !v.tierIds?.length || v.eventId !== null, {
    message: 'Choose the party before limiting the code to some tiers',
    path: ['tierIds'],
  })
  .refine(datesInOrder, { message: 'The code must start before it expires', path: ['expiresAt'] });
export type PromoCreateInput = z.infer<typeof promoCreateSchema>;

/** The code, party and discount can't change after creation: make a new code instead. */
export const promoUpdateSchema = z
  .object({ ...limits, isActive: z.boolean().optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change')
  .refine(datesInOrder, { message: 'The code must start before it expires', path: ['expiresAt'] });
export type PromoUpdateInput = z.infer<typeof promoUpdateSchema>;

export const promoListQuerySchema = z.object({
  eventId: z.uuid().optional(),
  q: z
    .string()
    .trim()
    .max(30)
    .transform((v) => v.toUpperCase())
    .optional(),
});

export const promoIdParamsSchema = z.object({ id: z.uuid() });
