/**
 * Checkout input. The client sends WHAT it wants (tier ids, quantities, codes, who is coming),
 * never HOW MUCH it costs: prices, fees and totals are always calculated on the server.
 * `.strict()` rejects unknown fields, so `priceKobo`, `totalKobo`, `status`… can't even be sent.
 */
import { z } from 'zod';
import { emailSchema, personNameSchema, phoneSchema } from '../../lib/common-schemas.js';
import { SLUG_PATTERN } from '../../lib/slug.js';
import { checkoutVisitSchema } from '../analytics/analytics.schema.js';
import { optionalReferralCodeSchema } from '../referrals/referrals.schema.js';

const optionalEmail = z.preprocess((v) => (v === '' || v === null ? undefined : v), emailSchema.optional());

const codeSchema = z
  .string()
  .trim()
  .min(3)
  .max(40)
  .regex(/^[A-Za-z0-9_-]+$/, 'Codes only contain letters, numbers, dashes and underscores')
  .transform((v) => v.toUpperCase());

export const checkoutItemSchema = z
  .object({
    tierId: z.uuid(),
    quantity: z.number().int().min(1).max(50),
    /** For CODE_UNLOCK tiers. */
    unlockCode: codeSchema.optional(),
  })
  .strict();

const itemsSchema = z
  .array(checkoutItemSchema)
  .min(1, 'Choose at least one ticket')
  .max(10)
  .refine((items) => new Set(items.map((i) => i.tierId)).size === items.length, 'Each tier can appear once');

export const quoteSchema = z
  .object({
    eventSlug: z.string().regex(SLUG_PATTERN),
    items: itemsSchema,
    promoCode: codeSchema.optional(),
    /** Use the signed-in guest's loyalty perks: member price and early access. */
    asMember: z.boolean().default(false),
    /** Needed after a few wrong codes (promo/code-guard.ts). */
    turnstileToken: z.string().max(4096).optional(),
  })
  .strict();

/** POST /checkout/unlock: an access code for hidden (code-unlock) tiers. */
export const unlockSchema = z
  .object({
    eventSlug: z.string().regex(SLUG_PATTERN),
    code: codeSchema,
    turnstileToken: z.string().max(4096).optional(),
  })
  .strict();

export const guestSchema = z.object({ name: personNameSchema, phone: phoneSchema }).strict();

export const checkoutSchema = z
  .object({
    eventSlug: z.string().regex(SLUG_PATTERN),
    items: itemsSchema,
    promoCode: codeSchema.optional(),
    /** Use the signed-in guest's loyalty perks. The order must be on the number they signed in with. */
    asMember: z.boolean().default(false),
    /** From the `?ref=` cookie. Only says who sent the buyer; it never changes the price. */
    referralCode: optionalReferralCodeSchema,
    buyer: z.object({ name: personNameSchema, phone: phoneSchema, email: optionalEmail }).strict(),
    /** Friends who get their own ticket (the buyer keeps the first one). */
    guests: z.array(guestSchema).max(49).default([]),
    /** Marketing opt-ins: unticked by default (NDPA 2023). Tickets are always delivered. */
    consent: z
      .object({ whatsapp: z.boolean().default(false), email: z.boolean().default(false) })
      .strict()
      .default({ whatsapp: false, email: false }),
    ageConfirmed: z.boolean().default(false),
    utm: z
      .object({
        source: z.string().trim().max(80).optional(),
        medium: z.string().trim().max(80).optional(),
        campaign: z.string().trim().max(80).optional(),
      })
      .strict()
      .optional(),
    /** The tab session that led here (analytics only: never affects the order). Bad values are dropped. */
    visit: checkoutVisitSchema,
    /** Read by the Turnstile middleware. */
    turnstileToken: z.string().max(4096).optional(),
  })
  .strict();

export type QuoteInput = z.infer<typeof quoteSchema>;
export type CheckoutInput = z.infer<typeof checkoutSchema>;

/** Idempotency-Key header: the browser makes one per checkout attempt, so a double tap can't buy twice. */
export const idempotencyKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{16,64}$/, 'Idempotency-Key must be 16–64 letters, numbers, dashes or underscores');

export const orderReferenceParamsSchema = z.object({
  reference: z.string().regex(/^SNS-[A-Z0-9]{16}$/, 'Unknown order reference'),
});

export const orderStatusQuerySchema = z.object({
  key: z
    .string()
    .regex(/^[A-Za-z0-9_-]{24}$/)
    .optional(),
});

/** Consent wording stored with each opt-in, exactly as shown at checkout. */
export const CONSENT_WORDING = {
  WHATSAPP: 'Send me SNS party news and first access on WhatsApp. I can reply STOP at any time.',
  EMAIL: 'Send me SNS party news by email. I can unsubscribe at any time.',
  SMS: 'Send me SNS party news by SMS. I can stop them at any time.',
} as const;
