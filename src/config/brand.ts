/**
 * SNS brand values the backend needs (email templates, share cards, OG images, WhatsApp copy).
 *
 * The web app's design tokens live in frontend/tailwind.config.ts + frontend/src/app/globals.css.
 * Keep these hex values in sync with the frontend's `--brand-*` CSS variables
 * (the frontend test `brand.test.ts` checks the frontend side; see DECISIONS.md D-07).
 */

export const brandColors = {
  black: '#0A0A0B',
  surface: '#141417',
  /** Flyer pink: large headlines, accents and shapes only. */
  pink: '#E5197E',
  /** Pink for body-size text on black (WCAG AA, 5.9:1). */
  pinkBright: '#F7449A',
  /** Pink for button fills behind white text, e.g. email "View ticket" buttons (WCAG AA, 5.0:1). */
  pinkDeep: '#D6146F',
  blue: '#1EA7E8',
  white: '#FFFFFF',
  grey: '#A1A1AA',
} as const;

export const brandFonts = {
  display: 'Knewave',
  body: 'Inter',
} as const;

export const brandIdentity = {
  name: 'Sugar & Secrets',
  shortName: 'SNS',
  // TODO(host): confirm the tagline, Instagram handle and domain.
  // These defaults are overridden by the "brand" Setting row (Admin → Settings).
  tagline: '[confirm with host]',
  instagramHandle: '[@handle]',
  /** The host's WhatsApp number (given 2026-12-07: 0903 066 9440). */
  whatsappNumber: '+2349030669440',
  domain: '[yourdomain.com]',
} as const;
