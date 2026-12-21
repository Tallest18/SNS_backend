/**
 * Pricing engine (pure: no database, no I/O). Every amount a buyer pays is calculated here on the
 * server from database prices. The client only ever sends tier ids, quantities and codes.
 *
 * Order of operations per line: unit price × quantity → group-bundle discount → promo discount OR
 * loyalty member discount (never both: the caller picks the better one for the buyer).
 * Then the processing fee is added when the buyer bears it (Paystack's local card pricing).
 * All amounts are integer kobo.
 */

export type FeeBearer = 'BUYER' | 'HOST';

export interface PricingTier {
  id: string;
  type: 'EARLY_BIRD' | 'REGULAR' | 'VIP' | 'TABLE' | 'GROUP_BUNDLE';
  priceKobo: number;
  seatsPerUnit: number;
  bundleBuyQty: number | null;
  bundlePayQty: number | null;
}

export interface PricingPromo {
  discountType: 'PERCENT' | 'FIXED';
  percentOff: number | null;
  amountOffKobo: number | null;
  /** Empty = the code applies to every tier. */
  tierIds: string[];
}

/** Paystack Nigeria local pricing: 1.5% + ₦100, the ₦100 waived under ₦2,500, capped at ₦2,000. */
export interface FeeRule {
  bearer: FeeBearer;
  percentBps: number;
  flatKobo: number;
  flatWaivedBelowKobo: number;
  capKobo: number;
}

export const PAYSTACK_LOCAL_FEES: Omit<FeeRule, 'bearer'> = {
  percentBps: 150,
  flatKobo: 10_000,
  flatWaivedBelowKobo: 250_000,
  capKobo: 200_000,
};

export interface PricedLine {
  tierId: string;
  quantity: number;
  /** Admissions issued: quantity × seats per unit (a table of 6 = 6 tickets). */
  tickets: number;
  unitPriceKobo: number;
  subtotalKobo: number;
  bundleDiscountKobo: number;
  promoDiscountKobo: number;
  memberDiscountKobo: number;
  totalKobo: number;
}

export interface Quote {
  lines: PricedLine[];
  subtotalKobo: number;
  bundleDiscountKobo: number;
  promoDiscountKobo: number;
  memberDiscountKobo: number;
  /** subtotal − discounts: what the tickets cost. */
  ticketsTotalKobo: number;
  /** Added to the buyer's total (0 when the host absorbs the fee). */
  feeKobo: number;
  /** What the buyer is charged. */
  totalKobo: number;
  feeBearer: FeeBearer;
  /** Estimated processor fee on the charge (deducted by Paystack from the payout). */
  processorFeeKobo: number;
  ticketCount: number;
}

/** Paystack's fee on a charge of `chargeKobo` (rounded up, so estimates never undercount). */
export function processorFee(
  chargeKobo: number,
  rule: Omit<FeeRule, 'bearer'> = PAYSTACK_LOCAL_FEES,
): number {
  if (chargeKobo <= 0) return 0;
  const percent = Math.ceil((chargeKobo * rule.percentBps) / 10_000);
  const flat = chargeKobo >= rule.flatWaivedBelowKobo ? rule.flatKobo : 0;
  return Math.min(percent + flat, rule.capKobo);
}

/**
 * The smallest charge that leaves the host with at least `netKobo` after the processor fee
 * (used when the buyer bears the fee).
 */
export function grossUp(netKobo: number, rule: Omit<FeeRule, 'bearer'> = PAYSTACK_LOCAL_FEES): number {
  if (netKobo <= 0) return 0;
  const keep = 10_000 - rule.percentBps;
  const covers = (charge: number) => charge - processorFee(charge, rule) >= netKobo;
  // The lowest charge that could work in each fee band: no flat fee, flat fee, capped. The fee is
  // rounded up, so an estimate can be a kobo or two short: step up from each one.
  const estimates = [
    Math.ceil((netKobo * 10_000) / keep),
    Math.max(rule.flatWaivedBelowKobo, Math.ceil(((netKobo + rule.flatKobo) * 10_000) / keep)),
    netKobo + rule.capKobo,
  ];
  let best = netKobo + rule.capKobo; // always covers: the fee never exceeds the cap
  for (const estimate of estimates) {
    for (let charge = estimate; charge < Math.min(best, estimate + 10); charge++) {
      if (covers(charge)) {
        best = charge;
        break;
      }
    }
  }
  return best;
}

function bundleDiscount(tier: PricingTier, quantity: number): number {
  if (tier.type !== 'GROUP_BUNDLE' || !tier.bundleBuyQty || tier.bundlePayQty === null) return 0;
  const freePerBundle = tier.bundleBuyQty - tier.bundlePayQty;
  if (freePerBundle <= 0) return 0;
  return Math.floor(quantity / tier.bundleBuyQty) * freePerBundle * tier.priceKobo;
}

/** Splits `amount` across `weights` in proportion, exactly (largest remainder). */
function splitProportionally(amount: number, weights: number[]): number[] {
  const total = weights.reduce((a, b) => a + b, 0);
  if (total === 0 || amount === 0) return weights.map(() => 0);
  const raw = weights.map((w) => (amount * w) / total);
  const floors = raw.map(Math.floor);
  let left = amount - floors.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => ({ i, frac: r - Math.floor(r) })).sort((a, b) => b.frac - a.frac);
  for (const { i } of order) {
    if (left <= 0) break;
    floors[i]! += 1;
    left -= 1;
  }
  return floors;
}

/** The buyer's loyalty tier discount, in basis points (1000 = 10%). */
export interface MemberDiscount {
  memberBps: number;
}

export function priceOrder(
  lines: { tier: PricingTier; quantity: number }[],
  fees: FeeRule,
  /** One extra discount per order: a promo code or a member price. */
  extra?: PricingPromo | MemberDiscount | null,
): Quote {
  const priced: PricedLine[] = lines.map(({ tier, quantity }) => {
    if (!Number.isInteger(quantity) || quantity < 1)
      throw new RangeError('quantity must be a positive integer');
    if (!Number.isInteger(tier.priceKobo) || tier.priceKobo < 0)
      throw new RangeError('price must be integer kobo');
    const subtotalKobo = tier.priceKobo * quantity;
    const bundleDiscountKobo = bundleDiscount(tier, quantity);
    return {
      tierId: tier.id,
      quantity,
      tickets: quantity * Math.max(1, tier.seatsPerUnit),
      unitPriceKobo: tier.priceKobo,
      subtotalKobo,
      bundleDiscountKobo,
      promoDiscountKobo: 0,
      memberDiscountKobo: 0,
      totalKobo: subtotalKobo - bundleDiscountKobo,
    };
  });

  if (extra && 'memberBps' in extra) {
    const bps = Math.min(10_000, Math.max(0, Math.trunc(extra.memberBps)));
    for (const line of priced) {
      line.memberDiscountKobo = Math.floor((line.totalKobo * bps) / 10_000);
      line.totalKobo -= line.memberDiscountKobo;
    }
  } else if (extra) {
    const promo = extra;
    const eligible = priced.map((line) => promo.tierIds.length === 0 || promo.tierIds.includes(line.tierId));
    if (promo.discountType === 'PERCENT') {
      const pct = Math.min(100, Math.max(0, promo.percentOff ?? 0));
      priced.forEach((line, i) => {
        if (eligible[i]) line.promoDiscountKobo = Math.floor((line.totalKobo * pct) / 100);
      });
    } else {
      const eligibleTotal = priced.reduce((sum, line, i) => sum + (eligible[i] ? line.totalKobo : 0), 0);
      const off = Math.min(Math.max(0, promo.amountOffKobo ?? 0), eligibleTotal);
      const shares = splitProportionally(
        off,
        priced.map((line, i) => (eligible[i] ? line.totalKobo : 0)),
      );
      priced.forEach((line, i) => (line.promoDiscountKobo = shares[i]!));
    }
    priced.forEach((line) => (line.totalKobo -= line.promoDiscountKobo));
  }

  const sum = (pick: (line: PricedLine) => number) => priced.reduce((total, line) => total + pick(line), 0);
  const ticketsTotalKobo = sum((l) => l.totalKobo);
  const totalKobo = fees.bearer === 'BUYER' ? grossUp(ticketsTotalKobo, fees) : ticketsTotalKobo;
  return {
    lines: priced,
    subtotalKobo: sum((l) => l.subtotalKobo),
    bundleDiscountKobo: sum((l) => l.bundleDiscountKobo),
    promoDiscountKobo: sum((l) => l.promoDiscountKobo),
    memberDiscountKobo: sum((l) => l.memberDiscountKobo),
    ticketsTotalKobo,
    feeKobo: totalKobo - ticketsTotalKobo,
    totalKobo,
    feeBearer: fees.bearer,
    processorFeeKobo: processorFee(totalKobo, fees),
    ticketCount: sum((l) => l.tickets),
  };
}
