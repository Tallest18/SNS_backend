import { z } from 'zod';
import { phoneSchema } from '../../lib/common-schemas.js';

const nullableText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => (v.length === 0 ? null : v))
    .nullable()
    .optional();

export const brandUpdateSchema = z
  .object({
    tagline: nullableText(120),
    instagramHandle: z
      .string()
      .trim()
      .regex(/^@?[A-Za-z0-9._]{1,30}$/, 'Instagram handles are letters, numbers, dots and underscores')
      .transform((v) => v.replace(/^@/, ''))
      .nullable()
      .optional(),
    /** The public WhatsApp number guests chat to (any local format → E.164). */
    whatsappNumber: phoneSchema.nullable().optional(),
    domain: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^(?=.{3,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/, 'Enter a domain like sns.ng (no https://)')
      .nullable()
      .optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' });
export type BrandUpdateInput = z.infer<typeof brandUpdateSchema>;
