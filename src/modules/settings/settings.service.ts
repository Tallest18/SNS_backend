/**
 * Brand settings (stored in Setting "brand"). The public site reads them through GET /public/site;
 * Owner/Admin edit them (`settings:write`). Placeholder values like "[confirm with host]" are
 * treated as "not set" so the site never shows them.
 */
import { brandColors, brandFonts, brandIdentity } from '../../config/brand.js';
import { config } from '../../config/env.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { writeAudit } from '../../lib/audit.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import { loyaltyRules } from '../loyalty/points.service.js';
import { getSponsors, publicTheme } from './look-settings.js';
import type { BrandUpdateInput } from './settings.schema.js';

export interface BrandSettings {
  name: string;
  shortName: string;
  tagline: string | null;
  instagramHandle: string | null;
  whatsappNumber: string | null;
  domain: string | null;
}

const isPlaceholder = (value: unknown) =>
  typeof value !== 'string' || value.trim() === '' || /^\[.*\]$/.test(value.trim());
const clean = (value: unknown): string | null => (isPlaceholder(value) ? null : (value as string).trim());

export async function getBrandSettings(): Promise<BrandSettings> {
  const row = await prisma.setting.findUnique({ where: { key: 'brand' } });
  const stored = (row?.value ?? {}) as Record<string, unknown>;
  // A saved value (even an explicit null, i.e. "cleared in admin") wins; otherwise use config/brand.ts.
  const pick = (key: keyof typeof brandIdentity) => clean(key in stored ? stored[key] : brandIdentity[key]);
  return {
    name: pick('name') ?? brandIdentity.name,
    shortName: pick('shortName') ?? brandIdentity.shortName,
    tagline: pick('tagline'),
    instagramHandle: pick('instagramHandle')?.replace(/^@/, '') ?? null,
    whatsappNumber: pick('whatsappNumber'),
    domain: pick('domain'),
  };
}

/** Safe for anyone: these values are printed on flyers anyway. */
export async function getPublicSite() {
  const [brand, loyalty, theme, sponsors] = await Promise.all([
    getBrandSettings(),
    loyaltyRules(),
    publicTheme(),
    getSponsors(),
  ]);
  return {
    ...brand,
    instagramUrl: brand.instagramHandle ? `https://instagram.com/${brand.instagramHandle}` : null,
    whatsappLink: brand.whatsappNumber ? `https://wa.me/${brand.whatsappNumber.replace(/\D/g, '')}` : null,
    // Tells the site whether to show online checkout or the WhatsApp booking fallback.
    checkout: { enabled: config.paystackEnabled, testMode: config.paystackTestMode },
    // Checkout offers members a sign-in for their price only while the programme is on.
    rewards: { enabled: loyalty.enabled },
    // Colours, headline font and logo from Admin → Settings → Look (always readable, lib/colour.ts).
    theme,
    sponsors: sponsors.map((s) => ({
      name: s.name,
      url: s.url,
      logo: s.logo.url,
      width: s.logo.width,
      height: s.logo.height,
    })),
  };
}

export async function updateBrandSettings(actorId: string, input: BrandUpdateInput, meta: RequestMeta) {
  const before = await getBrandSettings();
  const after: BrandSettings = {
    ...before,
    ...(input.tagline !== undefined ? { tagline: input.tagline } : {}),
    ...(input.instagramHandle !== undefined ? { instagramHandle: input.instagramHandle } : {}),
    ...(input.whatsappNumber !== undefined ? { whatsappNumber: input.whatsappNumber } : {}),
    ...(input.domain !== undefined ? { domain: input.domain } : {}),
  };
  const value = { ...after, colors: brandColors, fonts: brandFonts } as Prisma.InputJsonValue;
  await prisma.$transaction(async (tx) => {
    await tx.setting.upsert({
      where: { key: 'brand' },
      create: { key: 'brand', value, updatedById: actorId },
      update: { value, updatedById: actorId },
    });
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: 'settings.brand',
        entityType: 'Setting',
        entityId: 'brand',
        before,
        after,
        meta,
      },
      tx,
    );
  });
  return after;
}
