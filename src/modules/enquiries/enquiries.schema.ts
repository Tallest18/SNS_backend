import { z } from 'zod';
import {
  emailSchema,
  paginationQuerySchema,
  personNameSchema,
  phoneSchema,
} from '../../lib/common-schemas.js';

const blank = (v: unknown) => (typeof v === 'string' && v.trim() === '' ? undefined : (v ?? undefined));
const optionalText = (max: number) => z.preprocess(blank, z.string().trim().max(max).optional());

export const ENQUIRY_KINDS = ['BRAND_PARTNERSHIP', 'SPONSORSHIP', 'PRIVATE_EVENT', 'OTHER'] as const;

/** Partner with SNS / book us. One way to answer (WhatsApp or email) is required. */
export const enquirySchema = z
  .object({
    kind: z.enum(ENQUIRY_KINDS),
    name: personNameSchema,
    company: optionalText(120),
    email: z.preprocess(blank, emailSchema.optional()),
    phone: z.preprocess(blank, phoneSchema.optional()),
    message: z.string().trim().min(10, 'Tell us a little more').max(2000),
    budget: optionalText(60),
    /** YYYY-MM-DD */
    preferredDate: z.preprocess(blank, z.iso.date().optional()),
    turnstileToken: z.string().max(4096).optional(),
  })
  .strict()
  .refine((v) => v.email || v.phone, {
    path: ['phone'],
    message: 'Leave a WhatsApp number or an email so we can answer',
  });
export type EnquiryInput = z.infer<typeof enquirySchema>;

const statuses = z.enum(['NEW', 'IN_PROGRESS', 'CLOSED']);
export const enquiryListQuerySchema = paginationQuerySchema.extend({ status: statuses.optional() });
export type EnquiryListQuery = z.infer<typeof enquiryListQuerySchema>;

export const enquiryParamsSchema = z.object({ id: z.uuid() });
export const enquiryUpdateSchema = z
  .object({
    status: statuses.optional(),
    notes: z
      .string()
      .trim()
      .max(2000)
      .transform((v) => (v === '' ? null : v))
      .nullable()
      .optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type EnquiryUpdate = z.infer<typeof enquiryUpdateSchema>;
