/** Audience (CRM), consent and privacy requests: input schemas. */
import { z } from 'zod';
import { personNameSchema, phoneSchema } from '../../lib/common-schemas.js';
import { tagSchema } from '../segments/segments.schema.js';

const nullableText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => v || null)
    .nullable()
    .optional();

const channelSchema = z.enum(['WHATSAPP', 'EMAIL', 'SMS']);

const queryFlag = (fallback: 'true' | 'false') =>
  z
    .enum(['true', 'false'])
    .default(fallback)
    .transform((v) => v === 'true');

export const contactListQuerySchema = z.object({
  /** Part of a name, or a full phone number / email. */
  q: z.string().trim().min(2).max(120).optional(),
  segmentId: z.uuid().optional(),
  tag: tagSchema.optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
export type ContactListQuery = z.infer<typeof contactListQuerySchema>;

export const contactParamsSchema = z.object({ id: z.uuid() });

export const contactUpdateSchema = z
  .object({
    firstName: nullableText(60),
    lastName: nullableText(60),
    instagramHandle: z
      .string()
      .trim()
      .regex(/^@?[A-Za-z0-9._]{1,30}$/, 'Instagram handles are letters, numbers, dots and underscores')
      .transform((v) => v.replace(/^@/, ''))
      .nullable()
      .optional(),
    tags: z
      .array(tagSchema)
      .max(20)
      .transform((tags) => [...new Set(tags)])
      .optional(),
    notes: nullableText(1000),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type ContactUpdateInput = z.infer<typeof contactUpdateSchema>;

/** Staff can only turn marketing OFF for someone. Turning it on is the person's own choice. */
export const staffOptOutSchema = z.object({ channels: z.array(channelSchema).min(1).max(3) }).strict();

export const importQuerySchema = z.object({
  /** true = only report what would happen. */
  dryRun: queryFlag('true'),
  /** The host confirms the people marked "yes" really agreed. Without it no consent is imported. */
  consentConfirmed: queryFlag('false'),
  /** Added to everyone in the file, e.g. "whatsapp list". */
  tag: tagSchema.optional(),
});
export type ImportOptions = z.infer<typeof importQuerySchema>;

export const exportSchema = z.object({ segmentId: z.uuid().optional() }).strict();

// ── Public: "Get first access on WhatsApp", unsubscribe ──

export const subscribeSchema = z
  .object({
    name: personNameSchema,
    phone: phoneSchema,
    /** The checkbox must be ticked by the person: there is no "subscribe without agreeing". */
    consent: z.literal(true, { error: 'Tick the box to get SNS news on WhatsApp' }),
    /** Read by the Turnstile middleware. */
    turnstileToken: z.string().max(4096).optional(),
  })
  .strict();
export type SubscribeInput = z.infer<typeof subscribeSchema>;

/** Short contact id (22) + capability key (24). */
export const unsubscribeTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{46}$/, 'This link is incomplete');

export const unsubscribeSchema = z
  .object({ token: unsubscribeTokenSchema, channel: channelSchema.default('EMAIL') })
  .strict();
export const oneClickQuerySchema = z.object({ t: unsubscribeTokenSchema });

// ── My privacy (signed-in attendee) ──

export const myConsentsSchema = z
  .object({
    whatsapp: z.boolean().optional(),
    email: z.boolean().optional(),
    sms: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type MyConsentsInput = z.infer<typeof myConsentsSchema>;

export const deletionRequestSchema = z.object({ reason: nullableText(500) }).strict();

// ── Admin: data deletion requests ──

export const deletionListQuerySchema = z.object({
  status: z.enum(['PENDING', 'COMPLETED', 'REJECTED']).default('PENDING'),
});
export const deletionDecisionSchema = z
  .object({
    decision: z.enum(['COMPLETE', 'REJECT']),
    /** Why it was turned down; the person sees this. */
    note: z.string().trim().min(3).max(300).optional(),
  })
  .strict()
  .refine((v) => v.decision === 'COMPLETE' || v.note, {
    path: ['note'],
    message: 'Say why, so the person understands',
  });
export type DeletionDecision = z.infer<typeof deletionDecisionSchema>;
