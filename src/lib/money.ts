/**
 * Money helpers. All amounts are INTEGER KOBO (₦1 = 100 kobo). Never use floats for money.
 */

export const KOBO_PER_NAIRA = 100;

/** Upper bound for a single amount: ₦20,000,000. Keeps arithmetic well inside safe integers. */
export const MAX_AMOUNT_KOBO = 2_000_000_000;

export function isValidKobo(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= MAX_AMOUNT_KOBO;
}

export function assertKobo(value: unknown, label = 'amount'): asserts value is number {
  if (!isValidKobo(value)) {
    throw new RangeError(`${label} must be a non-negative integer number of kobo (got ${String(value)})`);
  }
}

/**
 * Converts a naira amount typed by an admin (e.g. "15000" or "15,000.50") into kobo.
 * Parses the decimal string directly, so 0.1 + 0.2 style float errors can't creep in.
 * Returns null if the input isn't a valid amount with at most 2 decimal places.
 */
export function parseNairaToKobo(input: string | number): number | null {
  const text = String(input).replace(/[₦,\s]/g, '');
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) return null;
  const naira = Number(match[1]);
  const koboPart = Number((match[2] ?? '').padEnd(2, '0'));
  const total = naira * KOBO_PER_NAIRA + koboPart;
  return isValidKobo(total) ? total : null;
}

/**
 * Formats kobo as naira for display: 1500000 → "₦15,000"; 1500050 → "₦15,000.50".
 * Kobo are only shown when non-zero (prices are almost always whole naira).
 */
export function formatNaira(kobo: number, options: { alwaysShowKobo?: boolean } = {}): string {
  assertKobo(kobo);
  const naira = Math.floor(kobo / KOBO_PER_NAIRA);
  const remainder = kobo % KOBO_PER_NAIRA;
  const grouped = naira.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  if (remainder === 0 && !options.alwaysShowKobo) return `₦${grouped}`;
  return `₦${grouped}.${remainder.toString().padStart(2, '0')}`;
}

/**
 * Applies a rate in basis points (1 bp = 0.01%, so 1000 bps = 10%) to an amount, rounding half up.
 * Pure integer maths: (amount × bps + 5000) / 10000.
 */
export function applyBasisPoints(amountKobo: number, bps: number): number {
  assertKobo(amountKobo);
  if (!Number.isSafeInteger(bps) || bps < 0 || bps > 10_000) {
    throw new RangeError(`bps must be an integer between 0 and 10000 (got ${bps})`);
  }
  return Math.floor((amountKobo * bps + 5_000) / 10_000);
}
