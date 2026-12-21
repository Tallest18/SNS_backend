/** Host-picked brand colours always stay readable (WCAG AA), like the default palette (D-06). */
import { describe, expect, it } from 'vitest';
import { contrast, DEFAULT_PALETTE, derivePalette } from './colour.js';

const BLACK = '#0A0A0B';
const CARD = '#1C1C21';

describe('derivePalette', () => {
  it('returns the hand-tuned SNS palette exactly for the default colours', () => {
    expect(derivePalette('#e5197e', '#1EA7E8')).toEqual({ ok: true, palette: DEFAULT_PALETTE });
  });

  it.each([
    ['#FFD400', '#00C2A8'],
    ['#7C3AED', '#22C55E'],
    ['#FF5A1F', '#3B82F6'],
    ['#FFFFFF', '#888888'],
  ])('works out readable shades for %s and %s', (main, second) => {
    const result = derivePalette(main, second);
    if (!result.ok) throw new Error(result.message);
    const { pink, pinkBright, pinkDeep, blue } = result.palette;
    expect(pink).toBe(main);
    expect(contrast(pink, BLACK)).toBeGreaterThanOrEqual(3);
    expect(contrast(pinkBright, CARD)).toBeGreaterThanOrEqual(4.5);
    expect(contrast('#FFFFFF', pinkDeep)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(blue, CARD)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(blue, BLACK)).toBeGreaterThanOrEqual(4.5);
  });

  it('refuses a main colour that disappears on black, and anything that is not a colour', () => {
    expect(derivePalette('#1A1A2E', '#1EA7E8')).toMatchObject({ ok: false });
    expect(derivePalette('red', '#1EA7E8')).toMatchObject({ ok: false });
    expect(derivePalette('#E5197E', 'url(x)')).toMatchObject({ ok: false });
  });
});
