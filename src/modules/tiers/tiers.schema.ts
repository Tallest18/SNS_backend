/**
 * Ticket tier schemas. Prices are integer KOBO (the admin UI converts naira → kobo before sending).
 * Server-owned counters (quantitySold, quantityHeld) are not accepted: Zod strips unknown keys.
 */
import { z } from 'zod';
import { MAX_AMOUNT_KOBO } from '../../lib/money.js';
import { isoDateTime } from '../events/events.schema.js';

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => (value.length === 0 ? null : value))
    .nullable()
    .optional();

const tierFields = {
  name: z.string().trim().min(2).max(60),
  description: optionalText(400),
  type: z.enum(['EARLY_BIRD', 'REGULAR', 'VIP', 'TABLE', 'GROUP_BUNDLE']),
  priceKobo: z.number().int().min(0).max(MAX_AMOUNT_KOBO),
  capacity: z.number().int().min(0).max(100_000),
  seatsPerUnit: z.number().int().min(1).max(30).optional(),
  bundleBuyQty: z.number().int().min(2).max(50).nullable().optional(),
  bundlePayQty: z.number().int().min(1).max(49).nullable().optional(),
  minPerOrder: z.number().int().min(1).max(50).optional(),
  maxPerOrder: z.number().int().min(1).max(50).optional(),
  salesStartAt: isoDateTime.nullable().optional(),
  salesEndAt: isoDateTime.nullable().optional(),
  visibility: z.enum(['PUBLIC', 'HIDDEN', 'CODE_UNLOCK']).optional(),
  /** Plain code for CODE_UNLOCK tiers; stored only as a peppered hash. */
  unlockCode: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9-]{6,40}$/, 'Unlock codes are 6–40 letters, numbers or dashes')
    .optional(),
  /** Loyalty early access: members of this tier (or higher) can buy this many hours early. */
  earlyAccessTierId: z.uuid().nullable().optional(),
  earlyAccessHours: z.number().int().min(1).max(336).nullable().optional(),
  sortOrder: z.number().int().min(0).max(1000).optional(),
  isActive: z.boolean().optional(),
};

export const tierCreateSchema = z.object(tierFields);
export type TierCreateInput = z.infer<typeof tierCreateSchema>;

export const tierUpdateSchema = z
  .object(tierFields)
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' });
export type TierUpdateInput = z.infer<typeof tierUpdateSchema>;

export const tierIdParamsSchema = z.object({ id: z.uuid() });
export const eventIdParamsSchema = z.object({ eventId: z.uuid() });
