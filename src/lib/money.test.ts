import { describe, expect, it } from 'vitest';
import { applyBasisPoints, assertKobo, formatNaira, isValidKobo, parseNairaToKobo } from './money.js';

describe('money (integer kobo only)', () => {
  it('formats kobo as naira', () => {
    expect(formatNaira(0)).toBe('₦0');
    expect(formatNaira(1_500_000)).toBe('₦15,000');
    expect(formatNaira(1_500_050)).toBe('₦15,000.50');
    expect(formatNaira(20_000_000)).toBe('₦200,000');
    expect(formatNaira(100, { alwaysShowKobo: true })).toBe('₦1.00');
  });

  it('parses admin-typed naira amounts without float errors', () => {
    expect(parseNairaToKobo('15000')).toBe(1_500_000);
    expect(parseNairaToKobo('15,000')).toBe(1_500_000);
    expect(parseNairaToKobo('₦15,000.5')).toBe(1_500_050);
    expect(parseNairaToKobo('0.1')).toBe(10);
    expect(parseNairaToKobo('0.29')).toBe(29); // 0.29 * 100 = 28.999999999999996 with floats
    expect(parseNairaToKobo(1999.99)).toBe(199_999);
  });

  it('rejects invalid amounts', () => {
    expect(parseNairaToKobo('-5')).toBeNull();
    expect(parseNairaToKobo('1.234')).toBeNull();
    expect(parseNairaToKobo('abc')).toBeNull();
    expect(parseNairaToKobo('')).toBeNull();
    expect(parseNairaToKobo('99999999999')).toBeNull(); // above MAX_AMOUNT_KOBO
  });

  it('only accepts non-negative safe integers as kobo', () => {
    expect(isValidKobo(100)).toBe(true);
    expect(isValidKobo(10.5)).toBe(false);
    expect(isValidKobo(-1)).toBe(false);
    expect(isValidKobo(Number.NaN)).toBe(false);
    expect(isValidKobo('100')).toBe(false);
    expect(() => assertKobo(0.1)).toThrow(RangeError);
  });

  it('applies basis points with integer rounding (half up)', () => {
    expect(applyBasisPoints(1_500_000, 1_000)).toBe(150_000); // 10%
    expect(applyBasisPoints(333, 5_000)).toBe(167); // 166.5 → 167
    expect(applyBasisPoints(1_000, 0)).toBe(0);
    expect(applyBasisPoints(1_000, 10_000)).toBe(1_000);
    expect(() => applyBasisPoints(1_000, 10_001)).toThrow(RangeError);
    expect(() => applyBasisPoints(1_000, 12.5)).toThrow(RangeError);
  });
});
