/**
 * Event request schemas. Unknown fields are stripped by Zod, so a request can't set server-owned
 * columns (status, publishedAt, salesPaused...) through the generic create/update endpoints.
 */
import { z } from 'zod';
import { SLUG_PATTERN } from '../../lib/slug.js';

/** ISO-8601 with an explicit offset (the admin UI sends Lagos time as +01:00 or UTC "Z"). */
export const isoDateTime = z.iso.datetime({ offset: true }).transform((value) => new Date(value));

/** Empty strings become null, so clearing a field in the UI clears it in the database. */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => (value.length === 0 ? null : value))
    .nullable()
    .optional();

export const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(80)
  .regex(SLUG_PATTERN, 'Use lowercase letters, numbers and single dashes');

export const flyerInputSchema = z
  .object({
    /** A file shipped with the web app, e.g. /brand/sns-wet-and-wild-flyer.jpg */
    url: z.string().trim().max(300).optional(),
    /** A Cloudinary upload made with a signature from /admin/media/flyer-signature */
    publicId: z.string().trim().max(200).optional(),
    alt: z.string().trim().min(5, 'Describe the flyer for people using screen readers').max(300),
    width: z.number().int().min(1).max(10_000).optional(),
    height: z.number().int().min(1).max(10_000).optional(),
  })
  .refine((v) => Boolean(v.url) !== Boolean(v.publicId), {
    message: 'Provide either an uploaded image or a /brand/ file',
  });
export type FlyerInput = z.infer<typeof flyerInputSchema>;

const lineupItem = z.object({
  name: z.string().trim().min(1).max(80),
  role: z.string().trim().max(40).default(''),
});
const faqItem = z.object({
  question: z.string().trim().min(3).max(200),
  answer: z.string().trim().min(1).max(1000),
});

const eventFields = {
  seriesId: z.uuid(),
  title: z.string().trim().min(3).max(120),
  slug: slugSchema.optional(),
  editionLabel: z.string().trim().min(1).max(20),
  editionSort: z.number().int().min(0).max(100_000),
  theme: optionalText(80),
  tagline: optionalText(160),
  description: optionalText(5000),
  startsAt: isoDateTime,
  endsAt: isoDateTime.nullable().optional(),
  doorsOpenAt: isoDateTime.nullable().optional(),
  venueId: z.uuid().nullable().optional(),
  venueRevealMode: z.enum(['PUBLIC', 'AFTER_PURCHASE', 'HOURS_BEFORE']).optional(),
  venueRevealHoursBefore: z.number().int().min(1).max(168).nullable().optional(),
  minAge: z.number().int().min(0).max(99).optional(),
  dressCode: optionalText(200),
  whatToBring: z.array(z.string().trim().min(1).max(80)).max(15).optional(),
  lineup: z.array(lineupItem).max(30).optional(),
  faqs: z.array(faqItem).max(30).optional(),
  maxTicketsPerBuyer: z.number().int().min(1).max(50).optional(),
  feeBearer: z.enum(['BUYER', 'HOST']).nullable().optional(),
  transferCutoffHours: z.number().int().min(0).max(168).optional(),
  compTicketLimit: z.number().int().min(0).max(1000).optional(),
  waitlistEnabled: z.boolean().optional(),
  flyer: flyerInputSchema.nullable().optional(),
};

export const eventCreateSchema = z.object(eventFields);
export type EventCreateInput = z.infer<typeof eventCreateSchema>;

export const eventUpdateSchema = z
  .object({ ...eventFields, seriesId: eventFields.seriesId.optional(), startsAt: isoDateTime.optional() })
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' });
export type EventUpdateInput = z.infer<typeof eventUpdateSchema>;

export const eventStatusSchema = z.object({
  status: z.enum(['DRAFT', 'PUBLISHED', 'SOLD_OUT', 'PAST', 'CANCELLED']),
});

export const pauseSalesSchema = z.object({
  reason: z.string().trim().min(3, 'Give a short reason (it goes in the audit log)').max(300),
});

export const eventIdParamsSchema = z.object({ id: z.uuid() });
export const eventStaffParamsSchema = z.object({ id: z.uuid(), userId: z.uuid() });
export const assignStaffSchema = z.object({ userId: z.uuid() }).strict();
export const eventSlugParamsSchema = z.object({ slug: slugSchema });

export const publicEventsQuerySchema = z.object({
  scope: z.enum(['upcoming', 'past', 'all']).default('upcoming'),
});
