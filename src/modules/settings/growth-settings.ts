/**
 * Growth settings (Phase 5), edited in Admin → Settings:
 *  - Setting "referral":  the site-wide referral reward rule (a party can override it).
 *  - Setting "shareCard": the headline on guests' "I'm pulling up" share cards.
 */
import { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client.js';
import { writeAudit } from '../../lib/audit.js';
import { prisma, type Db } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import {
  DEFAULT_REFERRAL_RULE,
  referralRuleSchema,
  type ReferralRule,
} from '../referrals/referrals.schema.js';

export const DEFAULT_SHARE_HEADLINE = "I'm pulling up to {event}";

/** A headline with only the {event} and {theme} placeholders. */
export const shareHeadlineSchema = z
  .string()
  .trim()
  .min(5)
  .max(80)
  .refine(
    (v) => v.replace(/\{(event|theme)\}/g, '').match(/[{}]/) === null,
    'Only {event} and {theme} can be used in curly brackets',
  );

export const growthSettingsSchema = z
  .object({
    referralRule: referralRuleSchema.optional(),
    shareHeadline: shareHeadlineSchema.optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type GrowthSettingsInput = z.infer<typeof growthSettingsSchema>;

export interface GrowthSettings {
  referralRule: ReferralRule;
  shareHeadline: string;
}

/** The site-wide referral reward rule (the default until the host saves one). */
export async function siteReferralRule(db: Db = prisma): Promise<ReferralRule> {
  const row = await db.setting.findUnique({ where: { key: 'referral' } });
  const parsed = referralRuleSchema.safeParse(row?.value);
  return parsed.success ? parsed.data : DEFAULT_REFERRAL_RULE;
}

/** A party's own rule if it has one, otherwise the site-wide rule. */
export async function referralRuleFor(
  event: { referralRule: Prisma.JsonValue | null },
  db: Db = prisma,
): Promise<{ rule: ReferralRule; own: boolean }> {
  const parsed = referralRuleSchema.safeParse(event.referralRule);
  if (parsed.success) return { rule: parsed.data, own: true };
  return { rule: await siteReferralRule(db), own: false };
}

export async function shareHeadlineTemplate(db: Db = prisma): Promise<string> {
  const row = await db.setting.findUnique({ where: { key: 'shareCard' } });
  const parsed = shareHeadlineSchema.safeParse((row?.value as { headline?: unknown } | null)?.headline);
  return parsed.success ? parsed.data : DEFAULT_SHARE_HEADLINE;
}

/** "I'm pulling up to {event}" → "I'm pulling up to SNS Wet & Wild". */
export function renderShareHeadline(
  template: string,
  event: { title: string; theme: string | null },
): string {
  const theme = event.theme && !/^\[.*\]$/.test(event.theme.trim()) ? event.theme.trim() : event.title;
  return template.replaceAll('{event}', event.title).replaceAll('{theme}', theme).slice(0, 120);
}

export async function getGrowthSettings(): Promise<GrowthSettings> {
  return { referralRule: await siteReferralRule(), shareHeadline: await shareHeadlineTemplate() };
}

export async function updateGrowthSettings(
  actorId: string,
  input: GrowthSettingsInput,
  meta: RequestMeta,
): Promise<GrowthSettings> {
  const before = await getGrowthSettings();
  const after: GrowthSettings = {
    referralRule: input.referralRule ?? before.referralRule,
    shareHeadline: input.shareHeadline ?? before.shareHeadline,
  };
  await prisma.$transaction(async (tx) => {
    if (input.referralRule) {
      const value = input.referralRule as Prisma.InputJsonValue;
      await tx.setting.upsert({
        where: { key: 'referral' },
        create: { key: 'referral', value, updatedById: actorId },
        update: { value, updatedById: actorId },
      });
    }
    if (input.shareHeadline) {
      const value = { headline: input.shareHeadline } as Prisma.InputJsonValue;
      await tx.setting.upsert({
        where: { key: 'shareCard' },
        create: { key: 'shareCard', value, updatedById: actorId },
        update: { value, updatedById: actorId },
      });
    }
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: 'settings.growth',
        entityType: 'Setting',
        entityId: 'growth',
        before,
        after,
        meta,
      },
      tx,
    );
  });
  return after;
}
