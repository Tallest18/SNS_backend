/**
 * Brand colours the host can change (Admin → Settings → Look), kept readable (WCAG AA).
 *
 * The host picks two colours. The site needs four, the same way the default palette works
 * (DECISIONS.md D-06):
 *   pink       the picked main colour: headlines, glows and shapes (needs 3:1 on black)
 *   pinkBright a lighter shade for small text on dark cards (4.5:1)
 *   pinkDeep   a deeper shade for buttons with white text (white needs 4.5:1 on it)
 *   blue       the second colour: links and badges; as text on dark cards it needs 4.5:1
 * The shades keep the hue and only move the lightness, so they still look like the picked colour.
 */
const HEX = /^#[0-9a-f]{6}$/i;

export const DEFAULT_PALETTE = {
  pink: '#E5197E',
  pinkBright: '#F7449A',
  pinkDeep: '#D6146F',
  blue: '#1EA7E8',
} as const;
export type Palette = { [K in keyof typeof DEFAULT_PALETTE]: string };

const BLACK = '#0A0A0B';
/** The lightest dark surface text sits on (cards). */
const CARD = '#1C1C21';
const WHITE = '#FFFFFF';

export const isHexColour = (value: string) => HEX.test(value);

function rgb(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

function toHsl(hex: string): [number, number, number] {
  const [r, g, b] = rgb(hex).map((c) => c / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h / 6, s, l];
}

function fromHsl(h: number, s: number, l: number): string {
  const hue = (p: number, q: number, t: number) => {
    const x = t < 0 ? t + 1 : t > 1 ? t - 1 : t;
    if (x < 1 / 6) return p + (q - p) * 6 * x;
    if (x < 1 / 2) return q;
    if (x < 2 / 3) return p + (q - p) * (2 / 3 - x) * 6;
    return p;
  };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const channels = s === 0 ? [l, l, l] : [hue(p, q, h + 1 / 3), hue(p, q, h), hue(p, q, h - 1 / 3)];
  return `#${channels
    .map((c) =>
      Math.round(c * 255)
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`.toUpperCase();
}

/** Moves the lightness up or down in small steps until `ok` holds (or gives up at the end). */
function shift(hex: string, direction: 1 | -1, ok: (candidate: string) => boolean): string | null {
  const [h, s, l] = toHsl(hex);
  for (let step = 0; step <= 200; step++) {
    const lightness = l + direction * step * 0.005;
    if (lightness < 0 || lightness > 1) break;
    const candidate = fromHsl(h, s, lightness);
    if (ok(candidate)) return candidate;
  }
  return null;
}

export type PaletteResult = { ok: true; palette: Palette } | { ok: false; message: string };

export function derivePalette(main: string, second: string): PaletteResult {
  if (!isHexColour(main) || !isHexColour(second)) return { ok: false, message: 'Colours look like #E5197E' };
  const pink = main.toUpperCase();
  const blue = second.toUpperCase();
  if (pink === DEFAULT_PALETTE.pink && blue === DEFAULT_PALETTE.blue) {
    return { ok: true, palette: { ...DEFAULT_PALETTE } };
  }
  if (contrast(pink, BLACK) < 3) {
    return {
      ok: false,
      message: 'The main colour is too dark to see on the black background. Pick a brighter one.',
    };
  }
  const pinkBright = shift(pink, 1, (c) => contrast(c, CARD) >= 4.5);
  const pinkDeep = shift(pink, -1, (c) => contrast(WHITE, c) >= 4.5);
  const readableBlue = shift(blue, 1, (c) => contrast(c, CARD) >= 4.5);
  if (!pinkBright || !pinkDeep || !readableBlue) {
    return { ok: false, message: 'These colours can’t be made readable. Try a stronger colour.' };
  }
  return { ok: true, palette: { pink, pinkBright, pinkDeep, blue: readableBlue } };
}
