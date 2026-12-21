/** Referral links, rewards, the leaderboard and the promoter dashboard: input schemas. */
import { z } from 'zod';
import { REFERRALS } from '../../config/constants.js';
import { SLUG_PATTERN } from '../../lib/slug.js';

/** `?ref=CODE`: letters and digits only. Stored upper-case. */
export const referralCodeSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9]{4,16}$/)
  .transform((v) => v.toUpperCase());

/** A referral code that came from a cookie: a malformed one is dropped, never an error. */
export const optionalReferralCodeSchema = referralCodeSchema.optional().catch(undefined);

export const referralClickSchema = z
  .object({ code: referralCodeSchema, eventSlug: z.string().regex(SLUG_PATTERN) })
  .strict();

/** Shown on the public leaderboard: letters, spaces and a few name characters only. */
export const leaderboardNameSchema = z
  .string()
  .trim()
  .min(2)
  .max(24)
  .regex(/^[\p{L}\p{N} .'-]+$/u, 'Use letters, numbers, spaces, dots, dashes or apostrophes');

export const myReferralUpdateSchema = z
  .object({
    leaderboardOptIn: z.boolean(),
    leaderboardName: leaderboardNameSchema.optional(),
  })
  .strict();

export const REWARD_TYPES = ['DRINK_VOUCHER', 'TICKET_REFUND'] as const;

/** A party's (or the site's) referral reward rule. */
export const referralRuleSchema = z
  .object({
    enabled: z.boolean(),
    friendsNeeded: z.number().int().min(1).max(50),
    reward: z.enum(REWARD_TYPES),
    /** What the guest sees: "a free drink at the bar", "your ticket money back"... */
    label: z.string().trim().min(3).max(80),
  })
  .strict();
export type ReferralRule = z.infer<typeof referralRuleSchema>;

export const DEFAULT_REFERRAL_RULE: ReferralRule = { ...REFERRALS.defaultRule };

/** PUT /admin/events/:id/referral-rule: a rule, or null to use the site-wide one. */
export const eventReferralRuleSchema = z.object({ rule: referralRuleSchema.nullable() }).strict();

export const rewardDecisionSchema = z
  .object({
    action: z.enum(['approve', 'reject', 'mark-paid']),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

export const attributionDecisionSchema = z
  .object({
    action: z.enum(['clear', 'reject']),
    note: z.string().trim().min(3).max(500),
  })
  .strict();

export const rewardListQuerySchema = z.object({
  status: z.enum(['PENDING_REVIEW', 'APPROVED', 'PAID', 'REJECTED']).optional(),
});

export const promoterUpdateSchema = z
  .object({
    displayName: z.string().trim().min(2).max(60).optional(),
    /** Commission in basis points: 500 = 5%. Null = no commission. */
    commissionBps: z.number().int().min(0).max(5000).nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to change');

export const idParamsSchema = z.object({ id: z.uuid() });
export const slugParamsSchema = z.object({ slug: z.string().regex(SLUG_PATTERN) });
