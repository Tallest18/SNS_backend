/** Message templates and broadcasts: input schemas. */
import { z } from 'zod';
import { emailSchema, phoneSchema } from '../../lib/common-schemas.js';
import { TEMPLATE_VARIABLES, unknownPlaceholders } from './render.js';

const channelSchema = z.enum(['WHATSAPP', 'EMAIL', 'SMS']);

const emptyToNull = (v: string) => v || null;

const bodySchema = z
  .string()
  .trim()
  .min(10, 'Write at least 10 characters')
  .max(1000, 'Keep it under 1,000 characters')
  .refine(
    (body) => unknownPlaceholders(body).length === 0,
    `Only these can go in double curly brackets: ${TEMPLATE_VARIABLES.map((v) => `{{${v}}}`).join(', ')}`,
  )
  // Meta refuses templates that start or end with a variable, or have two side by side.
  .refine(
    (body) => !/^\{\{\w+\}\}|\{\{\w+\}\}$|\}\}\s*\{\{/.test(body),
    "Don't start or end with a {{...}} placeholder, or put two next to each other (WhatsApp refuses those)",
  );

const templateFields = {
  name: z.string().trim().min(3).max(60),
  channel: channelSchema.default('WHATSAPP'),
  /** Email subject. Placeholders work here too. */
  subject: z
    .string()
    .trim()
    .max(120)
    .refine((v) => unknownPlaceholders(v).length === 0, 'Unknown placeholder in the subject')
    .refine((v) => !/[\r\n]/.test(v), 'The subject is one line')
    .transform(emptyToNull)
    .nullable()
    .optional(),
  body: bodySchema,
  /** The name this message was approved under in WhatsApp Manager. */
  waTemplateName: z
    .string()
    .trim()
    .regex(/^[a-z0-9_]{0,512}$/, 'WhatsApp template names are lower-case letters, numbers and underscores')
    .transform(emptyToNull)
    .nullable()
    .optional(),
  waLanguage: z
    .string()
    .trim()
    .regex(/^[a-z]{2,3}(_[A-Z]{2})?$/, 'A language code like en or en_GB')
    .default('en'),
  /** The host says Meta approved it. Without that, WhatsApp won't deliver it. */
  waApproved: z.boolean().default(false),
};

export const templateCreateSchema = z
  .object(templateFields)
  .strict()
  .refine((v) => !v.waApproved || v.waTemplateName, {
    path: ['waTemplateName'],
    message: 'Enter the template name from WhatsApp Manager',
  })
  .refine((v) => v.channel !== 'EMAIL' || v.subject, {
    path: ['subject'],
    message: 'An email needs a subject',
  });
export type TemplateInput = z.infer<typeof templateCreateSchema>;

export const idParamsSchema = z.object({ id: z.uuid() });

/** A page on our own site: "/e/sns-christmas". Never a full URL, "//" or a backslash. */
export const linkPathSchema = z
  .string()
  .trim()
  .max(300)
  .regex(/^\/(?![/\\])[^\s\\<>"']*$/, 'Choose a page on the SNS site, like /events');

export const broadcastCreateSchema = z
  .object({
    name: z.string().trim().min(3).max(80),
    segmentId: z.uuid(),
    templateId: z.uuid(),
    /** In order of preference: each person gets ONE message, on the first one they agreed to. */
    channels: z
      .array(channelSchema)
      .min(1, 'Choose at least one channel')
      .max(3)
      .refine((v) => new Set(v).size === v.length, 'Each channel once'),
    eventId: z.uuid().nullable().optional(),
    linkPath: linkPathSchema.nullable().optional(),
  })
  .strict();
export type BroadcastInput = z.infer<typeof broadcastCreateSchema>;

export const broadcastUpdateSchema = broadcastCreateSchema
  .partial()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type BroadcastUpdateInput = z.infer<typeof broadcastUpdateSchema>;

export const testSendSchema = z.discriminatedUnion('channel', [
  z.object({ channel: z.literal('WHATSAPP'), to: phoneSchema }).strict(),
  z.object({ channel: z.literal('SMS'), to: phoneSchema }).strict(),
  z.object({ channel: z.literal('EMAIL'), to: emailSchema }).strict(),
]);
export type TestSendInput = z.infer<typeof testSendSchema>;

export const sendSchema = z
  .object({
    /** Leave out to send now. */
    scheduledAt: z.iso.datetime({ offset: true }).optional(),
  })
  .strict();

export const clickParamsSchema = z.object({ token: z.string().regex(/^[A-Za-z0-9_-]{22}$/) });
