/** Waitlist ("Notify me"): input schemas. */
import { z } from 'zod';
import { emailSchema, personNameSchema, phoneSchema } from '../../lib/common-schemas.js';
import { SLUG_PATTERN } from '../../lib/slug.js';

const optionalEmail = z.preprocess((v) => (v === '' || v === null ? undefined : v), emailSchema.optional());

export const waitlistJoinSchema = z
  .object({
    name: personNameSchema,
    phone: phoneSchema,
    email: optionalEmail,
    /** The tier they're waiting for (optional). */
    tierId: z.uuid().optional(),
    /** General SNS news is a separate, unticked opt-in (NDPA 2023). The waitlist message itself was asked for. */
    consent: z
      .object({ whatsapp: z.boolean().default(false) })
      .strict()
      .default({ whatsapp: false }),
    /** Read by the Turnstile middleware. */
    turnstileToken: z.string().max(4096).optional(),
  })
  .strict();
export type WaitlistJoinInput = z.infer<typeof waitlistJoinSchema>;

export const WAITLIST_MESSAGES = ['ON_SALE', 'SPOTS_OPEN'] as const;
export type WaitlistMessage = (typeof WAITLIST_MESSAGES)[number];

export const waitlistNotifySchema = z.object({ message: z.enum(WAITLIST_MESSAGES) }).strict();

export const slugParamsSchema = z.object({ slug: z.string().regex(SLUG_PATTERN) });
export const eventParamsSchema = z.object({ eventId: z.uuid() });
export const entryParamsSchema = z.object({ eventId: z.uuid(), entryId: z.uuid() });
