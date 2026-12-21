/**
 * Database-level guarantees (migration `integrity_guards`). These hold even if application code
 * has a bug: overselling, negative money, invalid promo codes and invalid ratings are impossible.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { prisma } from './lib/prisma.js';

let eventId: string;

beforeEach(async () => {
  const series = await prisma.eventSeries.create({ data: { slug: 'sns', name: 'SNS' } });
  const event = await prisma.event.create({
    data: {
      seriesId: series.id,
      slug: 'sns-test',
      title: 'SNS Test',
      editionLabel: '9.0',
      editionSort: 9,
      startsAt: new Date(Date.now() + 86_400_000),
    },
  });
  eventId = event.id;
});

describe('ticket inventory', () => {
  it('can never sell or hold more than capacity', async () => {
    const tier = await prisma.ticketTier.create({
      data: { eventId, name: 'Regular', priceKobo: 1_500_000, capacity: 5 },
    });
    await prisma.ticketTier.update({ where: { id: tier.id }, data: { quantitySold: 3, quantityHeld: 2 } });
    await expect(
      prisma.ticketTier.update({ where: { id: tier.id }, data: { quantityHeld: { increment: 1 } } }),
    ).rejects.toThrow();
    await expect(
      prisma.ticketTier.update({ where: { id: tier.id }, data: { quantitySold: -1 } }),
    ).rejects.toThrow();
  });

  it('rejects negative prices and impossible bundles', async () => {
    await expect(
      prisma.ticketTier.create({ data: { eventId, name: 'Bad', priceKobo: -100, capacity: 5 } }),
    ).rejects.toThrow();
    await expect(
      prisma.ticketTier.create({
        data: {
          eventId,
          name: 'Bad bundle',
          priceKobo: 100,
          capacity: 5,
          type: 'GROUP_BUNDLE',
          bundleBuyQty: 4,
          bundlePayQty: 5,
        },
      }),
    ).rejects.toThrow();
  });
});

describe('promo codes', () => {
  it('percentage codes must be 1–100% and fixed codes must have a positive amount', async () => {
    await expect(
      prisma.promoCode.create({ data: { code: 'TOOBIG', discountType: 'PERCENT', percentOff: 150 } }),
    ).rejects.toThrow();
    await expect(
      prisma.promoCode.create({ data: { code: 'ZERO', discountType: 'FIXED', amountOffKobo: 0 } }),
    ).rejects.toThrow();
    await expect(
      prisma.promoCode.create({ data: { code: 'OK10', discountType: 'PERCENT', percentOff: 10 } }),
    ).resolves.toBeDefined();
  });

  it('usage can never exceed the limit', async () => {
    const promo = await prisma.promoCode.create({
      data: { code: 'LIMITED', discountType: 'PERCENT', percentOff: 10, maxUses: 1, usedCount: 1 },
    });
    await expect(
      prisma.promoCode.update({ where: { id: promo.id }, data: { usedCount: { increment: 1 } } }),
    ).rejects.toThrow();
  });
});

describe('other invariants', () => {
  it('testimonial ratings are 1–5 and contacts must be reachable', async () => {
    await expect(prisma.testimonial.create({ data: { eventId, rating: 6 } })).rejects.toThrow();
    await expect(prisma.contact.create({ data: { firstName: 'Ghost' } })).rejects.toThrow();
  });
});
