/**
 * How the site looks (Section 4.9 Settings: "brand (logo, colours, fonts...)"), and sponsor logos for
 * the home page (Section 4.1). Edited in Admin → Settings by Owner/Admin (`settings:write`).
 *
 *  - Setting "look":     two colours (the shades are worked out so text stays readable, lib/colour.ts),
 *                        a headline font from a short list the site ships with, and an optional logo.
 *  - Setting "sponsors": up to 12 logos with a name and an optional https link.
 * Logos are signed Cloudinary uploads, checked with Cloudinary before they are saved (Section 3A.4).
 */
import { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client.js';
import { writeAudit } from '../../lib/audit.js';
import { verifyBrandImage } from '../../lib/cloudinary.js';
import { DEFAULT_PALETTE, derivePalette, type Palette } from '../../lib/colour.js';
import { randomToken } from '../../lib/crypto.js';
import { Errors } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';

/** The headline fonts the website bundles (frontend/src/app/layout.tsx). Knewave is the SNS default. */
export const HEADLINE_FONTS = ['knewave', 'permanent-marker', 'bangers'] as const;
export type HeadlineFont = (typeof HEADLINE_FONTS)[number];

const hex = z
  .string()
  .trim()
  .regex(/^#[0-9a-fA-F]{6}$/, 'Colours look like #E5197E')
  .transform((v) => v.toUpperCase());
const logoId = z.string().regex(/^sns\/brand\/[A-Za-z0-9_-]{8,64}$/, 'Upload the logo again');

export const lookUpdateSchema = z
  .object({
    mainColour: hex.optional(),
    secondColour: hex.optional(),
    headlineFont: z.enum(HEADLINE_FONTS).optional(),
    /** null puts the SNS wordmark back. */
    logoPublicId: logoId.nullable().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type LookUpdateInput = z.infer<typeof lookUpdateSchema>;

const httpsUrl = z
  .string()
  .trim()
  .max(300)
  .url('Enter a full link, starting with https://')
  .refine((v) => v.startsWith('https://'), 'Links must start with https://');

export const sponsorsUpdateSchema = z
  .object({
    sponsors: z
      .array(
        z
          .object({
            /** Kept for existing logos so they aren't checked again; new ones get an id here. */
            id: z
              .string()
              .regex(/^[A-Za-z0-9_-]{8,24}$/)
              .optional(),
            name: z.string().trim().min(1).max(60),
            url: httpsUrl.nullable().optional(),
            logoPublicId: logoId,
          })
          .strict(),
      )
      .max(12, 'Up to 12 sponsors'),
  })
  .strict();
export type SponsorsUpdateInput = z.infer<typeof sponsorsUpdateSchema>;

interface Logo {
  publicId: string;
  url: string;
  width: number;
  height: number;
}

export interface LookSettings {
  mainColour: string;
  secondColour: string;
  headlineFont: HeadlineFont;
  logo: Logo | null;
}

export interface Sponsor {
  id: string;
  name: string;
  url: string | null;
  logo: Logo;
}

const DEFAULT_LOOK: LookSettings = {
  mainColour: DEFAULT_PALETTE.pink,
  secondColour: DEFAULT_PALETTE.blue,
  headlineFont: 'knewave',
  logo: null,
};

const logoSchema = z.object({
  publicId: z.string(),
  url: z.string().startsWith('https://res.cloudinary.com/'),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
const storedLook = z.object({
  mainColour: hex,
  secondColour: hex,
  headlineFont: z.enum(HEADLINE_FONTS),
  logo: logoSchema.nullable(),
});
const storedSponsors = z.array(
  z.object({ id: z.string(), name: z.string(), url: z.string().nullable(), logo: logoSchema }),
);

export async function getLook(): Promise<LookSettings> {
  const row = await prisma.setting.findUnique({ where: { key: 'look' } });
  const parsed = storedLook.safeParse(row?.value);
  return parsed.success ? parsed.data : DEFAULT_LOOK;
}

export async function getSponsors(): Promise<Sponsor[]> {
  const row = await prisma.setting.findUnique({ where: { key: 'sponsors' } });
  const parsed = storedSponsors.safeParse(row?.value);
  return parsed.success ? parsed.data : [];
}

/** What the public site needs: the four colours, the font and the logo. Never fails. */
export async function publicTheme() {
  const look = await getLook();
  const derived = derivePalette(look.mainColour, look.secondColour);
  const palette: Palette = derived.ok ? derived.palette : { ...DEFAULT_PALETTE };
  return {
    ...palette,
    headlineFont: look.headlineFont,
    logo: look.logo ? { url: look.logo.url, width: look.logo.width, height: look.logo.height } : null,
    isDefault:
      palette.pink === DEFAULT_PALETTE.pink &&
      palette.blue === DEFAULT_PALETTE.blue &&
      look.headlineFont === 'knewave' &&
      !look.logo,
  };
}

async function saveSetting(
  key: 'look' | 'sponsors',
  value: unknown,
  actorId: string,
  audit: { before: unknown; after: unknown },
  meta: RequestMeta,
) {
  const json = value as Prisma.InputJsonValue;
  await prisma.$transaction(async (tx) => {
    await tx.setting.upsert({
      where: { key },
      create: { key, value: json, updatedById: actorId },
      update: { value: json, updatedById: actorId },
    });
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: `settings.${key}`,
        entityType: 'Setting',
        entityId: key,
        before: audit.before,
        after: audit.after,
        meta,
      },
      tx,
    );
  });
}

export async function updateLook(actorId: string, input: LookUpdateInput, meta: RequestMeta) {
  const before = await getLook();
  const after: LookSettings = {
    mainColour: input.mainColour ?? before.mainColour,
    secondColour: input.secondColour ?? before.secondColour,
    headlineFont: input.headlineFont ?? before.headlineFont,
    logo: before.logo,
  };
  const derived = derivePalette(after.mainColour, after.secondColour);
  if (!derived.ok) throw Errors.badRequest(derived.message);
  if (input.logoPublicId === null) after.logo = null;
  else if (input.logoPublicId && input.logoPublicId !== before.logo?.publicId) {
    after.logo = await verifyBrandImage(input.logoPublicId);
  }
  await saveSetting('look', after, actorId, { before, after }, meta);
  return { look: after, palette: derived.palette };
}

export async function updateSponsors(actorId: string, input: SponsorsUpdateInput, meta: RequestMeta) {
  const before = await getSponsors();
  const after: Sponsor[] = [];
  for (const item of input.sponsors) {
    const known = before.find((s) => s.logo.publicId === item.logoPublicId);
    after.push({
      id: item.id ?? known?.id ?? randomToken(9),
      name: item.name,
      url: item.url ?? null,
      // Logos already saved were checked then; new ones are checked with Cloudinary now.
      logo: known?.logo ?? (await verifyBrandImage(item.logoPublicId)),
    });
  }
  await saveSetting(
    'sponsors',
    after,
    actorId,
    { before: before.map((s) => s.name), after: after.map((s) => s.name) },
    meta,
  );
  return after;
}
