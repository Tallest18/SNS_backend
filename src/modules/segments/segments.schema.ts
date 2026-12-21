/** Segments: saved filters over the audience ("attended 2+ editions", "bought VIP"...). */
import { z } from 'zod';
import { ContactSource, TierType } from '../../generated/prisma/enums.js';

/** A tag as the host types it: "VIP table", "lekki-crew". Stored lower-case. */
export const tagSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(30)
  .regex(/^[\p{L}\p{N}][\p{L}\p{N} _-]*$/u, 'Tags are letters, numbers, spaces and dashes');

/** Every rule that is set must match (AND). No rules = everyone. Unknown rules are refused. */
export const segmentRulesSchema = z
  .object({
    /** Checked in at this many different parties or more. */
    attendedMin: z.number().int().min(1).max(50).optional(),
    /** Has come before, but not in the last N days. */
    inactiveDays: z.number().int().min(7).max(1095).optional(),
    /** Has paid for a ticket of this type at any party. */
    boughtTierType: z.enum(TierType).optional(),
    /** Holds (or used) a ticket for this party. */
    hasTicketEventId: z.uuid().optional(),
    /** Doesn't have a ticket for this party yet. */
    noTicketEventId: z.uuid().optional(),
    /** Was checked in at this party. */
    attendedEventId: z.uuid().optional(),
    waitlistEventId: z.uuid().optional(),
    /** Has at least one of these tags. */
    tagsAny: z.array(tagSchema).min(1).max(10).optional(),
    loyaltyTierId: z.uuid().optional(),
    /** Ticket money spent, in kobo. */
    spentMinKobo: z.number().int().min(1).max(1_000_000_000).optional(),
    source: z.enum(ContactSource).optional(),
  })
  .strict();
export type SegmentRules = z.infer<typeof segmentRulesSchema>;

export const segmentCreateSchema = z
  .object({
    name: z.string().trim().min(2).max(60),
    description: z
      .string()
      .trim()
      .max(200)
      .transform((v) => v || null)
      .nullable()
      .optional(),
    rules: segmentRulesSchema.refine((v) => Object.keys(v).length > 0, 'Choose at least one rule'),
  })
  .strict();
export type SegmentCreateInput = z.infer<typeof segmentCreateSchema>;

export const segmentUpdateSchema = segmentCreateSchema
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type SegmentUpdateInput = z.infer<typeof segmentUpdateSchema>;

export const segmentPreviewSchema = z.object({ rules: segmentRulesSchema }).strict();
export const segmentParamsSchema = z.object({ id: z.uuid() });
