import { z } from 'zod';
import { SLUG_PATTERN } from '../../lib/slug.js';
import { optionalReferralCodeSchema } from '../referrals/referrals.schema.js';

const SLUG = SLUG_PATTERN.source.slice(1, -1);

/**
 * The only pages the site reports. Pages whose address holds a key (ticket links, feedback links,
 * unsubscribe links) are not on this list, so a key can never end up in analytics.
 */
export const TRACKED_PATH = new RegExp(
  `^/(?:|events|past|gallery|gallery/${SLUG}|about|partner|privacy|verify|e/${SLUG}|e/${SLUG}/checkout)$`,
);

/** A random id the browser makes for one tab session (sessionStorage). Not a person. */
export const visitIdSchema = z.string().regex(/^[A-Za-z0-9_-]{16,40}$/);

/** "l.instagram.com", "com.whatsapp": a host name only, never a full address. */
export const referrerHostSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(120)
  .regex(/^[a-z0-9.-]+$/)
  .optional()
  .catch(undefined);

export const utmSchema = z
  .object({
    source: z.string().trim().max(80).optional(),
    medium: z.string().trim().max(80).optional(),
    campaign: z.string().trim().max(80).optional(),
  })
  .strict();

/** Sent with checkout: the visit that led to it, so the sale and the visit can be counted together. */
export const checkoutVisitSchema = z
  .object({ id: visitIdSchema, referrerHost: referrerHostSchema })
  .strict()
  .optional()
  .catch(undefined);

/** POST /public/analytics */
export const trackSchema = z
  .object({
    type: z.enum(['PAGE_VIEW', 'SHARE_CLICKED']),
    path: z.string().max(200).regex(TRACKED_PATH),
    visitId: visitIdSchema,
    referrerHost: referrerHostSchema,
    utm: utmSchema.optional().catch(undefined),
    referralCode: optionalReferralCodeSchema,
  })
  .strict();
export type TrackInput = z.infer<typeof trackSchema>;

export const eventIdParamsSchema = z.object({ id: z.uuid() });

export const editionsQuerySchema = z.object({ seriesId: z.uuid().optional() });

export const guestListQuerySchema = z.object({
  format: z.enum(['json', 'csv']).default('json'),
});
