/** Pricing engine: every amount a buyer pays is computed here, on the server (Section 3A.1). */
import { describe, expect, it } from 'vitest';
import {
  grossUp,
  PAYSTACK_LOCAL_FEES,
  priceOrder,
  processorFee,
  type FeeRule,
  type PricingTier,
} from './pricing.js';

const buyer: FeeRule = { bearer: 'BUYER', ...PAYSTACK_LOCAL_FEES };
const host: FeeRule = { bearer: 'HOST', ...PAYSTACK_LOCAL_FEES };

const tier = (id: string, priceKobo: number, extra: Partial<PricingTier> = {}): PricingTier => ({
  id,
  type: 'REGULAR',
  priceKobo,
  seatsPerUnit: 1,
  bundleBuyQty: null,
  bundlePayQty: null,
  ...extra,
});

/** The smallest charge that leaves at least `net` after the fee, by brute force. */
function bruteForceGrossUp(net: number): number {
  for (let charge = net; ; charge++) if (charge - processorFee(charge) >= net) return charge;
}

describe('Paystack fee', () => {
  it('is 1.5% with the ₦100 waived under ₦2,500, capped at ₦2,000', () => {
    expect(processorFee(0)).toBe(0);
    expect(processorFee(200_000)).toBe(3_000); // ₦2,000 → ₦30
    expect(processorFee(249_999)).toBe(3_750);
    expect(processorFee(250_000)).toBe(13_750); // ₦2,500 → ₦37.50 + ₦100
    expect(processorFee(1_000_000)).toBe(25_000); // ₦10,000 → ₦250
    expect(processorFee(50_000_000)).toBe(200_000); // capped
  });
});

describe('grossUp (buyer pays the fee)', () => {
  it('matches the flyer prices', () => {
    expect(grossUp(500_000)).toBe(517_767); // Girls ₦5,000
    expect(grossUp(1_000_000)).toBe(1_025_381); // Regular ₦10,000
    expect(grossUp(200_000)).toBe(203_046);
    expect(grossUp(20_000_000)).toBe(20_200_000); // fee capped
  });

  it('always covers the fee and is never more than needed (brute force)', () => {
    const nets = [1, 99, 100, 236_250, 236_251, 245_999, 246_000, 246_249, 246_250, 250_000, 12_466_667];
    for (let i = 0; i < 400; i++) nets.push(1 + Math.floor(Math.random() * 400_000));
    for (let i = 0; i < 20; i++) nets.push(12_200_000 + Math.floor(Math.random() * 500_000));
    for (const net of nets) {
      const charge = grossUp(net);
      expect(charge - processorFee(charge), `net ${net}`).toBeGreaterThanOrEqual(net);
      expect(charge, `net ${net}`).toBe(bruteForceGrossUp(net));
    }
  });
});

describe('priceOrder', () => {
  it('prices from tier prices and adds the fee when the buyer bears it', () => {
    const quote = priceOrder([{ tier: tier('girls', 500_000), quantity: 2 }], buyer);
    expect(quote.subtotalKobo).toBe(1_000_000);
    expect(quote.ticketsTotalKobo).toBe(1_000_000);
    expect(quote.totalKobo).toBe(grossUp(1_000_000));
    expect(quote.feeKobo).toBe(quote.totalKobo - 1_000_000);
    expect(quote.ticketCount).toBe(2);
  });

  it('charges the ticket price only when the host absorbs the fee', () => {
    const quote = priceOrder([{ tier: tier('regular', 1_000_000), quantity: 1 }], host);
    expect(quote.totalKobo).toBe(1_000_000);
    expect(quote.feeKobo).toBe(0);
    expect(quote.processorFeeKobo).toBe(25_000);
  });

  it('applies group bundles (buy 5, pay for 4) per complete bundle', () => {
    const bundle = tier('squad', 500_000, { type: 'GROUP_BUNDLE', bundleBuyQty: 5, bundlePayQty: 4 });
    expect(priceOrder([{ tier: bundle, quantity: 4 }], host).bundleDiscountKobo).toBe(0);
    expect(priceOrder([{ tier: bundle, quantity: 5 }], host).totalKobo).toBe(2_000_000);
    expect(priceOrder([{ tier: bundle, quantity: 11 }], host).bundleDiscountKobo).toBe(1_000_000);
  });

  it('counts seats for tables (one table of 6 = 6 tickets)', () => {
    const table = tier('table', 30_000_000, { type: 'TABLE', seatsPerUnit: 6 });
    const quote = priceOrder([{ tier: table, quantity: 2 }], host);
    expect(quote.ticketCount).toBe(12);
    expect(quote.totalKobo).toBe(60_000_000);
  });

  it('applies a percentage promo only to eligible tiers, rounding the discount down', () => {
    const quote = priceOrder(
      [
        { tier: tier('girls', 500_001), quantity: 1 },
        { tier: tier('vip', 5_000_000), quantity: 1 },
      ],
      host,
      { discountType: 'PERCENT', percentOff: 10, amountOffKobo: null, tierIds: ['girls'] },
    );
    expect(quote.lines[0]!.promoDiscountKobo).toBe(50_000); // floor(50,000.1)
    expect(quote.lines[1]!.promoDiscountKobo).toBe(0);
    expect(quote.totalKobo).toBe(500_001 - 50_000 + 5_000_000);
  });

  it('splits a fixed promo exactly across lines and never below zero', () => {
    const lines = [
      { tier: tier('a', 100_000), quantity: 1 },
      { tier: tier('b', 200_000), quantity: 1 },
      { tier: tier('c', 300_001), quantity: 1 },
    ];
    const quote = priceOrder(lines, host, {
      discountType: 'FIXED',
      percentOff: null,
      amountOffKobo: 100_000,
      tierIds: [],
    });
    expect(quote.promoDiscountKobo).toBe(100_000);
    expect(quote.lines.reduce((sum, l) => sum + l.promoDiscountKobo, 0)).toBe(100_000);

    const huge = priceOrder([{ tier: tier('a', 100_000), quantity: 1 }], host, {
      discountType: 'FIXED',
      percentOff: null,
      amountOffKobo: 999_999_999,
      tierIds: [],
    });
    expect(huge.totalKobo).toBe(0);
  });

  it('member price: basis points off every line after the bundle deal, rounded down', () => {
    const quote = priceOrder(
      [
        { tier: tier('a', 333_333), quantity: 1 },
        { tier: tier('b', 1_000_000), quantity: 2 },
      ],
      host,
      { memberBps: 1_000 },
    );
    expect(quote.lines.map((l) => l.memberDiscountKobo)).toEqual([33_333, 200_000]);
    expect(quote).toMatchObject({ memberDiscountKobo: 233_333, promoDiscountKobo: 0, totalKobo: 2_100_000 });
    // Nothing below zero, whatever the number.
    expect(priceOrder([{ tier: tier('a', 100), quantity: 1 }], host, { memberBps: 99_999 }).totalKobo).toBe(
      0,
    );
    expect(priceOrder([{ tier: tier('a', 100), quantity: 1 }], host, { memberBps: -5 }).totalKobo).toBe(100);
  });

  it('rejects impossible quantities and non-integer prices', () => {
    expect(() => priceOrder([{ tier: tier('a', 100), quantity: 0 }], host)).toThrow(RangeError);
    expect(() => priceOrder([{ tier: tier('a', 100), quantity: 1.5 }], host)).toThrow(RangeError);
    expect(() => priceOrder([{ tier: tier('a', 10.5), quantity: 1 }], host)).toThrow(RangeError);
  });
});
