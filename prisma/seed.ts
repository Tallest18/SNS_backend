/**
 * Development seed data (Section 8).
 *
 *   npm run db:seed      (safe to re-run: on a seeded database it only adds missing samples)
 *   npm run db:reset     (wipe + migrate + seed)
 *
 * Creates: owner / door staff / promoter accounts, the "SNS" series with four editions
 * (1.0 past, 2.0 "Wet & Wild" past, the Mainland Christmas House Party on sale, 3.0 waitlist-only),
 * tiers, promo codes, ~50 contacts with consent records, paid orders, tickets, check-ins, gallery
 * placeholders, loyalty data.
 *
 * The Christmas party is the host's REAL event (date, area, tiers and prices from the host's flyer,
 * see DECISIONS.md D-36), so it gets no fake orders. Everything else is demo data: dates are
 * relative to "now", phone numbers use the obviously synthetic range +234 803 000 0xxx, and demo
 * prices are placeholders. Refuses to run in production unless SEED_ALLOW_PRODUCTION=true.
 */
import { brandColors, brandFonts, brandIdentity } from '../src/config/brand.js';
import type { Event, Prisma, TicketTier } from '../src/generated/prisma/client.js';
import { writeAudit } from '../src/lib/audit.js';
import { HUMAN_CODE_ALPHABET, randomFromAlphabet } from '../src/lib/crypto.js';
import { applyBasisPoints } from '../src/lib/money.js';
import { normalizePhone } from '../src/lib/phone.js';
import { prisma } from '../src/lib/prisma.js';
import { hashPassword } from '../src/modules/auth/password.js';
import { seedSamples } from './seed-samples.js';

const isProduction = process.env.NODE_ENV === 'production';
if (isProduction && process.env.SEED_ALLOW_PRODUCTION !== 'true') {
  console.error(
    'Refusing to seed a production database. Set SEED_ALLOW_PRODUCTION=true if you really mean it.',
  );
  process.exit(1);
}

function seedSecret(name: string, devDefault: string): string {
  const value = process.env[name];
  if (value && value.length >= 12) return value;
  if (isProduction) throw new Error(`${name} must be set (at least 12 characters) to seed production`);
  return devDefault;
}

const credentials = {
  owner: {
    email: (process.env.SEED_OWNER_EMAIL ?? 'owner@sns.local').toLowerCase(),
    password: seedSecret('SEED_OWNER_PASSWORD', 'sns-owner-dev-password'),
  },
  door: { email: 'door@sns.local', password: seedSecret('SEED_DOOR_PASSWORD', 'sns-door-dev-password') },
  promoter: {
    email: 'promoter@sns.local',
    password: seedSecret('SEED_PROMOTER_PASSWORD', 'sns-promoter-dev-password'),
  },
};

// ───────────── helpers ─────────────

/** Deterministic PRNG so the demo data looks the same on every machine. */
function mulberry32(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(20261207);
const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
const chance = (p: number) => rand() < p;

/** Lagos is UTC+1 all year (no daylight saving). */
const LAGOS_UTC_OFFSET_HOURS = 1;

/** A Date for `hour:minute` Lagos time, `days` days from today (Lagos calendar). */
function lagosTime(days: number, hour: number, minute = 0): Date {
  const lagosNow = new Date(Date.now() + LAGOS_UTC_OFFSET_HOURS * 3_600_000);
  return new Date(
    Date.UTC(
      lagosNow.getUTCFullYear(),
      lagosNow.getUTCMonth(),
      lagosNow.getUTCDate() + days,
      hour - LAGOS_UTC_OFFSET_HOURS,
      minute,
    ),
  );
}

/** Days from today to the first Saturday at least `minDays` away (parties are on Saturdays). */
function saturdayAtLeast(minDays: number): number {
  const lagosToday = new Date(Date.now() + LAGOS_UTC_OFFSET_HOURS * 3_600_000).getUTCDay();
  let days = minDays;
  while ((lagosToday + days) % 7 !== 6) days += 1;
  return days;
}

const ticketCode = () => `SNS-${randomFromAlphabet(8, HUMAN_CODE_ALPHABET)}`;
const orderReference = () => `SNS-${randomFromAlphabet(12, HUMAN_CODE_ALPHABET)}`;
const naira = (amount: number) => amount * 100;

/**
 * PLACEHOLDER fee until the Phase 3 pricing engine: Paystack local cards, 1.5% + ₦100
 * (the ₦100 is waived under ₦2,500), capped at ₦2,000. Integer kobo maths only.
 */
function processingFeeKobo(amountKobo: number): number {
  if (amountKobo === 0) return 0;
  const percentage = applyBasisPoints(amountKobo, 150);
  const flat = amountKobo >= naira(2_500) ? naira(100) : 0;
  return Math.min(percentage + flat, naira(2_000));
}

// ───────────── sample people (synthetic) ─────────────

const FIRST_NAMES = [
  'Tolu',
  'Ada',
  'Chioma',
  'Kemi',
  'Bisi',
  'Ngozi',
  'Amaka',
  'Funke',
  'Zainab',
  'Halima',
  'Tobi',
  'Seun',
  'Femi',
  'Emeka',
  'Chidi',
  'Ifeanyi',
  'Tunde',
  'Dayo',
  'Yemi',
  'Sade',
  'Bukola',
  'Ife',
  'Nneka',
  'Uche',
  'Obinna',
  'Kelechi',
  'Aisha',
  'Fatima',
  'Simi',
  'Temi',
  'Damilola',
  'Bolu',
  'Ebuka',
  'Chiamaka',
  'Ezinne',
  'Folake',
  'Jide',
  'Lola',
  'Moyo',
  'Nkechi',
  'Osas',
  'Precious',
  'Rukky',
  'Somto',
  'Timi',
  'Uju',
  'Wale',
  'Yinka',
  'Zara',
  'Kunle',
] as const;
const LAST_NAMES = [
  'Adeyemi',
  'Okafor',
  'Balogun',
  'Eze',
  'Bello',
  'Okonkwo',
  'Adebayo',
  'Nwosu',
  'Ogunleye',
  'Ibekwe',
  'Abubakar',
  'Danjuma',
  'Akinola',
  'Chukwu',
  'Obi',
  'Lawal',
  'Afolabi',
  'Uzor',
  'Etim',
  'Oyelaran',
] as const;

const CONSENT_WORDING = 'Yes, send me SNS news and early access on WhatsApp. I can reply STOP at any time.';

interface PaidOrderInput {
  event: Event;
  contact: {
    id: string;
    firstName: string | null;
    lastName: string | null;
    phone: string | null;
    email: string | null;
  };
  items: { tier: TicketTier; quantity: number }[];
  paidAt: Date;
  promo?: { id: string; percentOff: number };
  referralCodeId?: string;
  checkIn?: { staffUserId: string; at: Date };
}

async function createPaidOrder(input: PaidOrderInput) {
  const buyerName = [input.contact.firstName, input.contact.lastName].filter(Boolean).join(' ');
  const subtotal = input.items.reduce((sum, item) => sum + item.tier.priceKobo * item.quantity, 0);
  const discount = input.promo ? applyBasisPoints(subtotal, input.promo.percentOff * 100) : 0;
  const fee = processingFeeKobo(subtotal - discount);
  const reference = orderReference();

  const order = await prisma.order.create({
    data: {
      reference,
      eventId: input.event.id,
      contactId: input.contact.id,
      buyerName,
      buyerPhone: input.contact.phone ?? '',
      buyerEmail: input.contact.email,
      status: 'PAID',
      subtotalKobo: subtotal,
      discountKobo: discount,
      feeKobo: fee,
      totalKobo: subtotal - discount + fee,
      feeBearer: 'BUYER',
      promoCodeId: input.promo?.id ?? null,
      referralCodeId: input.referralCodeId ?? null,
      ageConfirmedAt: input.paidAt,
      trafficSource: pick(['WHATSAPP', 'WHATSAPP', 'WHATSAPP', 'INSTAGRAM', 'DIRECT'] as const),
      paidAt: input.paidAt,
      createdAt: new Date(input.paidAt.getTime() - 3 * 60_000),
      items: {
        create: input.items.map((item, index) => {
          const itemSubtotal = item.tier.priceKobo * item.quantity;
          const itemDiscount = index === 0 ? discount : 0;
          return {
            tierId: item.tier.id,
            quantity: item.quantity,
            unitPriceKobo: item.tier.priceKobo,
            subtotalKobo: itemSubtotal,
            promoDiscountKobo: itemDiscount,
            totalKobo: itemSubtotal - itemDiscount,
          };
        }),
      },
      payments: {
        create: {
          provider: 'PAYSTACK',
          reference,
          providerTransactionId: `seed-${reference}`,
          status: 'SUCCESS',
          amountKobo: subtotal - discount + fee,
          paidAmountKobo: subtotal - discount + fee,
          channel: pick(['card', 'bank_transfer', 'card'] as const),
          paidAt: input.paidAt,
          verifiedAt: input.paidAt,
        },
      },
    },
    include: { items: true },
  });

  const tickets: Prisma.TicketCreateManyInput[] = [];
  for (const item of order.items) {
    const tier = input.items.find((i) => i.tier.id === item.tierId)!.tier;
    const seats = item.quantity * tier.seatsPerUnit;
    for (let seat = 0; seat < seats; seat += 1) {
      const isBuyer = seat === 0;
      tickets.push({
        code: ticketCode(),
        orderId: order.id,
        orderItemId: item.id,
        eventId: input.event.id,
        tierId: tier.id,
        holderContactId: isBuyer ? input.contact.id : null,
        holderName: isBuyer ? buyerName : `${buyerName.split(' ')[0]}'s guest ${seat}`,
        holderPhone: isBuyer ? input.contact.phone : null,
        status: input.checkIn ? 'CHECKED_IN' : 'VALID',
        checkedInAt: input.checkIn?.at ?? null,
        checkedInById: input.checkIn?.staffUserId ?? null,
      });
    }
    await prisma.ticketTier.update({
      where: { id: tier.id },
      data: { quantitySold: { increment: item.quantity } },
    });
  }
  await prisma.ticket.createMany({ data: tickets });

  if (input.checkIn) {
    const created = await prisma.ticket.findMany({ where: { orderId: order.id }, select: { id: true } });
    await prisma.checkIn.createMany({
      data: created.map((t) => ({
        eventId: input.event.id,
        ticketId: t.id,
        staffUserId: input.checkIn!.staffUserId,
        result: 'VALID' as const,
        scannedAt: input.checkIn!.at,
      })),
    });
  }
  return { order, ticketCount: tickets.length, spentKobo: subtotal - discount };
}

// ───────────── main ─────────────

async function main() {
  if (await prisma.eventSeries.findUnique({ where: { slug: 'sns' } })) {
    const added = await seedSamples();
    console.log(
      added.length
        ? `Seed data was already present. Added what was new: ${added.join(', ')}.`
        : 'Seed data is already present. Run `npm run db:reset` for a fresh database.',
    );
    return;
  }
  console.log('Seeding SNS demo data…');

  // Settings
  await prisma.setting.createMany({
    data: [
      { key: 'brand', value: { ...brandIdentity, colors: brandColors, fonts: brandFonts } },
      { key: 'fees', value: { feeBearer: 'BUYER' } },
      { key: 'referral', value: { qualifyingReferrals: 3, rewardType: 'DRINK_VOUCHER', attributionDays: 7 } },
      {
        key: 'loyalty',
        value: { koboPerPoint: naira(100), checkInPoints: 50, referralPoints: 100, feedbackPoints: 20 },
      },
      { key: 'shareCard', value: { headline: "I'm pulling up to SNS {theme}" } },
    ],
  });

  const loyaltyTiers = await Promise.all([
    prisma.loyaltyTier.create({
      data: { name: 'Sugar', slug: 'sugar', minPoints: 0, sortOrder: 1, perks: ['Birthday shout-out'] },
    }),
    prisma.loyaltyTier.create({
      data: {
        name: 'Secret Keeper',
        slug: 'secret-keeper',
        minPoints: 500,
        sortOrder: 2,
        earlyAccessHours: 24,
        perks: ['24h early access to tickets', 'Priority entry line'],
        priorityEntry: true,
      },
    }),
    prisma.loyaltyTier.create({
      data: {
        name: 'Inner Circle',
        slug: 'inner-circle',
        minPoints: 1_500,
        sortOrder: 3,
        earlyAccessHours: 48,
        discountBps: 1_000,
        perks: ['48h early access', '10% off every ticket', 'Priority entry line', 'One free entry a year'],
        priorityEntry: true,
      },
    }),
  ]);

  // Staff accounts (the Owner sets up 2FA on first sign-in)
  const [ownerHash, doorHash, promoterHash] = await Promise.all([
    hashPassword(credentials.owner.password),
    hashPassword(credentials.door.password),
    hashPassword(credentials.promoter.password),
  ]);
  const owner = await prisma.user.create({
    data: {
      email: credentials.owner.email,
      name: 'SNS Host',
      role: 'OWNER',
      status: 'ACTIVE',
      passwordHash: ownerHash,
      passwordChangedAt: new Date(),
    },
  });
  const door = await prisma.user.create({
    data: {
      email: credentials.door.email,
      name: 'Door 1',
      role: 'DOOR_STAFF',
      status: 'ACTIVE',
      passwordHash: doorHash,
      passwordChangedAt: new Date(),
    },
  });
  const promoterUser = await prisma.user.create({
    data: {
      email: credentials.promoter.email,
      name: 'Sample Promoter',
      role: 'PROMOTER',
      status: 'ACTIVE',
      passwordHash: promoterHash,
      passwordChangedAt: new Date(),
      promoter: { create: { displayName: 'Sample Promoter', commissionBps: 500 } },
    },
    include: { promoter: true },
  });
  const promoter = promoterUser.promoter!;

  // Venue + series
  const venue = await prisma.venue.create({
    data: {
      name: 'Private villa with pool',
      address: '[Exact address: confirm with host] Lekki Phase 1, Lagos',
      area: 'Lekki Phase 1',
      notes: 'Address is shared with ticket holders only.',
    },
  });
  const series = await prisma.eventSeries.create({
    data: {
      slug: 'sns',
      name: 'SNS',
      description: 'Sugar & Secrets: themed, adults-only house parties in Lagos.',
    },
  });

  // ── Editions ──
  const edition1Day = saturdayAtLeast(0) - 7 * 17; // a Saturday about four months ago
  const sns1 = await prisma.event.create({
    data: {
      seriesId: series.id,
      slug: 'sns-1-0',
      title: 'SNS 1.0',
      editionLabel: '1.0',
      editionSort: 1,
      theme: null,
      tagline: 'Where it all started.',
      description: 'The very first Sugar & Secrets.',
      status: 'PAST',
      startsAt: lagosTime(edition1Day, 21),
      endsAt: lagosTime(edition1Day + 1, 4),
      venueId: venue.id,
      publishedAt: lagosTime(edition1Day - 30, 12),
    },
  });
  const sns1Tiers = {
    regular: await prisma.ticketTier.create({
      data: { eventId: sns1.id, name: 'Regular', priceKobo: naira(10_000), capacity: 100, sortOrder: 1 },
    }),
    vip: await prisma.ticketTier.create({
      data: {
        eventId: sns1.id,
        name: 'VIP',
        type: 'VIP',
        priceKobo: naira(25_000),
        capacity: 30,
        sortOrder: 2,
      },
    }),
  };

  const edition2Day = saturdayAtLeast(0) - 7 * 8; // a Saturday about two months ago
  const sns2 = await prisma.event.create({
    data: {
      seriesId: series.id,
      slug: 'sns-wet-and-wild',
      title: 'SNS Wet & Wild',
      editionLabel: '2.0',
      editionSort: 2,
      theme: 'Wet & Wild',
      tagline: 'Water guns out. Inhibitions off.',
      description:
        'SNS 2.0 is a pool party: water guns, splash zones, DJs and a lot of pink and blue. Come ready to get wet.',
      flyerUrl: '/brand/sns-wet-and-wild-flyer.jpg',
      flyerAlt:
        'SNS Wet & Wild (SNS 2.0) flyer: water splashes, green water guns and bold white, blue and pink brush lettering.',
      flyerWidth: 640,
      flyerHeight: 640,
      status: 'PAST',
      startsAt: lagosTime(edition2Day, 15),
      endsAt: lagosTime(edition2Day, 23, 30),
      doorsOpenAt: lagosTime(edition2Day, 14, 30),
      venueId: venue.id,
      venueRevealMode: 'AFTER_PURCHASE',
      dressCode: 'Swimwear and summer fits',
      whatToBring: ['Swimwear', 'Water gun', 'Towel', 'Waterproof phone pouch', 'Valid ID (18+)'],
      lineup: [{ name: '[DJ: confirm with host]', role: 'DJ' }],
      faqs: [
        {
          question: 'Where is it?',
          answer: 'Lekki Phase 1. The exact address is sent to ticket holders on WhatsApp.',
        },
        {
          question: 'Is there an age limit?',
          answer: '18+ only. Bring a valid ID: it may be checked at the door.',
        },
        {
          question: 'Can I transfer my ticket?',
          answer: 'Yes, from My Tickets, up to 24 hours before the party.',
        },
      ],
      publishedAt: lagosTime(edition2Day - 30, 12),
    },
  });

  // ── The host's real event, from their flyer (brand-assets/sns-mainland-christmas-house-party-flyer.jpg) ──
  const ikeja = await prisma.venue.create({
    data: {
      name: '[Venue name: confirm with host]',
      address: '[Exact address: confirm with host], Ikeja, Lagos',
      area: 'Ikeja',
      notes: 'Mainland Christmas House Party. Address is shared with ticket holders only.',
    },
  });
  const xmasPerks = 'Access to food, drinks, games and vibes.';
  const christmas = await prisma.event.create({
    data: {
      seriesId: series.id,
      slug: 'sns-mainland-christmas-house-party',
      title: 'SNS Mainland Christmas House Party',
      editionLabel: 'Christmas',
      editionSort: 3,
      theme: 'Christmas House Party',
      tagline: 'Come hungry. Come thirsty. Come ready to vibe.',
      description:
        'SNS presents the ultimate Mainland Christmas house party in Ikeja: food, drinks, games and vibes all night. ' +
        'VIPs get unlimited cocktails all night, the VIP room and the after party.',
      flyerUrl: '/brand/sns-mainland-christmas-house-party-flyer.jpg',
      // No date in the alt text: the flyer still shows the original 19 December date (DECISIONS D-46).
      flyerAlt:
        'SNS Mainland Christmas House Party flyer: Ikeja, Lagos. ' +
        'Girls ₦5K, Regular ₦10K, VIP ₦50K. Come hungry. Come thirsty. Come ready to vibe.',
      flyerWidth: 904,
      flyerHeight: 1080,
      status: 'PUBLISHED',
      // Tuesday 19 January 2027, 9:00 PM Lagos (UTC+1), moved from 19 December at the host's request.
      // A fixed date: this is a real event.
      startsAt: new Date('2027-01-19T21:00:00+01:00'),
      venueId: ikeja.id,
      venueRevealMode: 'AFTER_PURCHASE',
      // The flyer marks only VIP as 18+, so no event-wide age limit. TODO(host): confirm (DECISIONS D-36).
      minAge: 0,
      whatToBring: ['Your ticket', 'Valid ID (VIP is 18+)'],
      faqs: [
        {
          question: 'Where is it?',
          answer: 'Ikeja, on the Lagos Mainland. The exact address is sent to ticket holders on WhatsApp.',
        },
        {
          question: 'What do I get?',
          answer:
            'Girls and Regular tickets: food, drinks, games and vibes. VIP: food, unlimited cocktails all night, the VIP room and the after party.',
        },
        { question: 'Is there an age limit?', answer: 'VIP is strictly 18+. Bring a valid ID.' },
      ],
      publishedAt: new Date(),
    },
  });
  // Prices are from the flyer. Capacities and per-order limits are placeholders: confirm with the host.
  await prisma.ticketTier.createMany({
    data: [
      {
        eventId: christmas.id,
        name: 'Girls',
        description: `For the ladies. ${xmasPerks}`,
        priceKobo: naira(5_000),
        capacity: 150,
        maxPerOrder: 6,
        sortOrder: 1,
      },
      {
        eventId: christmas.id,
        name: 'Regular',
        description: xmasPerks,
        priceKobo: naira(10_000),
        capacity: 150,
        maxPerOrder: 6,
        sortOrder: 2,
      },
      {
        eventId: christmas.id,
        name: 'VIP',
        type: 'VIP',
        description: 'Food and unlimited cocktails all night, the VIP room and the after party. 18+ only.',
        priceKobo: naira(50_000),
        capacity: 40,
        maxPerOrder: 4,
        sortOrder: 3,
      },
    ],
  });

  const edition3Day = saturdayAtLeast(90);
  const sns3 = await prisma.event.create({
    data: {
      seriesId: series.id,
      slug: 'sns-3-0',
      title: 'SNS 3.0',
      editionLabel: '3.0',
      editionSort: 4,
      theme: '[TBA]',
      tagline: 'The next secret is coming. Join the waitlist for first access.',
      status: 'PUBLISHED',
      startsAt: lagosTime(edition3Day, 21),
      waitlistEnabled: true,
      publishedAt: new Date(),
    },
  });

  await prisma.eventStaff.createMany({
    data: [sns2, christmas].map((e) => ({ eventId: e.id, userId: door.id, assignedById: owner.id })),
  });

  // ── Contacts with consent ──
  const contacts = [];
  for (let i = 0; i < 50; i += 1) {
    const firstName = FIRST_NAMES[i % FIRST_NAMES.length]!;
    const lastName = pick(LAST_NAMES);
    const phone = normalizePhone(`0803000${String(i + 1).padStart(4, '0')}`);
    if (!phone) throw new Error(`invalid seed phone for contact ${i}`);
    const email = chance(0.6) ? `${firstName}.${lastName}.${i}@example.com`.toLowerCase() : null;
    const createdAt = lagosTime(-Math.floor(rand() * 200) - 10, 12);
    const contact = await prisma.contact.create({
      data: {
        phone,
        email,
        firstName,
        lastName,
        source: pick(['CHECKOUT', 'CHECKOUT', 'WAITLIST', 'IMPORT'] as const),
        tags: ['seed-data', ...(chance(0.2) ? ['vip-regular'] : [])],
        createdAt,
      },
    });
    const consents: Prisma.ConsentRecordCreateManyInput[] = [];
    if (chance(0.7)) {
      consents.push({
        contactId: contact.id,
        channel: 'WHATSAPP',
        granted: true,
        source: 'checkout',
        wording: CONSENT_WORDING,
        createdAt,
      });
    }
    if (email && chance(0.5)) {
      consents.push({
        contactId: contact.id,
        channel: 'EMAIL',
        granted: true,
        source: 'checkout',
        wording: CONSENT_WORDING,
        createdAt,
      });
    }
    if (consents.length) await prisma.consentRecord.createMany({ data: consents });
    contacts.push(contact);
  }

  // ── Promo + referral codes ──
  const wetWild10 = await prisma.promoCode.create({
    data: {
      code: 'WETWILD10',
      description: '10% off Wet & Wild',
      eventId: sns2.id,
      discountType: 'PERCENT',
      percentOff: 10,
      maxUses: 100,
      maxUsesPerBuyer: 1,
      expiresAt: sns2.startsAt,
      createdById: owner.id,
    },
  });
  await prisma.promoCode.create({
    data: {
      code: `SPLASH-${randomFromAlphabet(8, HUMAN_CODE_ALPHABET)}`,
      description: 'Sample promoter: ₦2,000 off',
      eventId: sns2.id,
      discountType: 'FIXED',
      amountOffKobo: naira(2_000),
      maxUses: 50,
      promoterId: promoter.id,
      createdById: owner.id,
    },
  });
  const promoterReferral = await prisma.referralCode.create({
    data: {
      code: randomFromAlphabet(6, HUMAN_CODE_ALPHABET),
      ownerType: 'PROMOTER',
      promoterId: promoter.id,
      ownerKey: `promoter:${promoter.id}`,
      clicks: 37,
      leaderboardOptIn: true,
    },
  });

  // ── SNS 1.0 orders: 30 buyers, most checked in ──
  const spentByContact = new Map<string, number>();
  const checkInsByContact = new Map<string, number>();
  let sns1Tickets = 0;
  for (const contact of contacts.slice(0, 30)) {
    const vip = chance(0.2);
    const checkedIn = chance(0.85);
    const result = await createPaidOrder({
      event: sns1,
      contact,
      items: [{ tier: vip ? sns1Tiers.vip : sns1Tiers.regular, quantity: chance(0.3) ? 2 : 1 }],
      paidAt: lagosTime(edition1Day - Math.floor(rand() * 20) - 1, 19),
      ...(checkedIn
        ? { checkIn: { staffUserId: door.id, at: lagosTime(edition1Day, 21, Math.floor(rand() * 59)) } }
        : {}),
    });
    sns1Tickets += result.ticketCount;
    spentByContact.set(contact.id, (spentByContact.get(contact.id) ?? 0) + result.spentKobo);
    if (checkedIn) {
      checkInsByContact.set(contact.id, 1);
      await prisma.contact.update({ where: { id: contact.id }, data: { lastAttendedAt: sns1.startsAt } });
    }
  }

  // ── SNS 2.0 tiers + orders ──
  const earlyBirdBuyers = contacts.slice(10, 22); // 12 orders, some returning guests
  const earlyBirdQuantities = earlyBirdBuyers.map(() => (chance(0.3) ? 2 : 1));
  const earlyBirdSold = earlyBirdQuantities.reduce((a, b) => a + b, 0);
  const sns2Tiers = {
    earlyBird: await prisma.ticketTier.create({
      data: {
        eventId: sns2.id,
        name: 'Early Bird',
        type: 'EARLY_BIRD',
        description: 'Limited first release.',
        priceKobo: naira(10_000),
        capacity: earlyBirdSold, // seeded as SOLD OUT
        salesEndAt: lagosTime(edition2Day - 14, 23, 59),
        maxPerOrder: 2,
        sortOrder: 1,
      },
    }),
    regular: await prisma.ticketTier.create({
      data: {
        eventId: sns2.id,
        name: 'Regular',
        priceKobo: naira(15_000),
        capacity: 150,
        maxPerOrder: 6,
        sortOrder: 2,
      },
    }),
    vip: await prisma.ticketTier.create({
      data: {
        eventId: sns2.id,
        name: 'VIP',
        type: 'VIP',
        description: 'Fast-lane entry, VIP deck by the pool, welcome cocktail.',
        priceKobo: naira(30_000),
        capacity: 40,
        maxPerOrder: 4,
        sortOrder: 3,
      },
    }),
    table: await prisma.ticketTier.create({
      data: {
        eventId: sns2.id,
        name: 'Cabana Table (6 people)',
        type: 'TABLE',
        description: 'Private poolside cabana for 6, one bottle included.',
        priceKobo: naira(250_000),
        capacity: 8,
        seatsPerUnit: 6,
        maxPerOrder: 1,
        sortOrder: 4,
      },
    }),
  };

  /** Wet & Wild is over: most buyers were scanned in at the door. */
  async function wetWildOrder(input: Omit<PaidOrderInput, 'event' | 'checkIn'>) {
    const checkedIn = chance(0.85);
    const result = await createPaidOrder({
      ...input,
      event: sns2,
      ...(checkedIn
        ? { checkIn: { staffUserId: door.id, at: lagosTime(edition2Day, 15, Math.floor(rand() * 59)) } }
        : {}),
    });
    if (checkedIn) {
      await prisma.contact.update({
        where: { id: input.contact.id },
        data: { lastAttendedAt: sns2.startsAt },
      });
    }
    return result;
  }

  let sns2Tickets = 0;
  for (const [index, contact] of earlyBirdBuyers.entries()) {
    const r = await wetWildOrder({
      contact,
      items: [{ tier: sns2Tiers.earlyBird, quantity: earlyBirdQuantities[index]! }],
      paidAt: lagosTime(edition2Day - 30 + Math.floor(index / 3), 20),
    });
    sns2Tickets += r.ticketCount;
  }
  // A guest who brought friends to Wet & Wild and chose to appear on its leaderboard.
  const guestReferral = await prisma.referralCode.create({
    data: {
      code: randomFromAlphabet(7, HUMAN_CODE_ALPHABET),
      ownerType: 'CONTACT',
      contactId: contacts[22]!.id,
      ownerKey: `contact:${contacts[22]!.id}`,
      clicks: 11,
      leaderboardOptIn: true,
      leaderboardName: 'Sample guest',
    },
  });
  const referredBy = (index: number) =>
    index === 1 || index === 2 ? promoterReferral.id : index === 3 || index === 4 ? guestReferral.id : null;

  for (const [index, contact] of contacts.slice(22, 30).entries()) {
    const r = await wetWildOrder({
      contact,
      items: [{ tier: sns2Tiers.regular, quantity: chance(0.4) ? 2 : 1 }],
      paidAt: lagosTime(edition2Day - 12 + Math.floor(index / 2), 21),
      ...(index === 0 ? { promo: { id: wetWild10.id, percentOff: 10 } } : {}),
      ...(referredBy(index) ? { referralCodeId: referredBy(index)! } : {}),
    });
    sns2Tickets += r.ticketCount;
    if (index === 0) {
      await prisma.promoRedemption.create({
        data: {
          promoCodeId: wetWild10.id,
          orderId: r.order.id,
          contactId: contact.id,
          discountKobo: r.order.discountKobo,
        },
      });
      await prisma.promoCode.update({ where: { id: wetWild10.id }, data: { usedCount: { increment: 1 } } });
    }
    const referralCodeId = referredBy(index);
    if (referralCodeId) {
      // Referrals only count once the guest was scanned in at the door (Phase 5).
      const checkedIn = await prisma.ticket.count({ where: { orderId: r.order.id, status: 'CHECKED_IN' } });
      await prisma.referralAttribution.create({
        data: {
          referralCodeId,
          orderId: r.order.id,
          eventId: sns2.id,
          status: checkedIn > 0 ? 'CONFIRMED' : 'PAID',
          confirmedAt: checkedIn > 0 ? sns2.startsAt : null,
        },
      });
    }
  }
  for (const contact of contacts.slice(30, 33)) {
    sns2Tickets += (
      await wetWildOrder({
        contact,
        items: [{ tier: sns2Tiers.vip, quantity: 1 }],
        paidAt: lagosTime(edition2Day - 5, 18),
      })
    ).ticketCount;
  }
  sns2Tickets += (
    await wetWildOrder({
      contact: contacts[33]!,
      items: [{ tier: sns2Tiers.table, quantity: 1 }],
      paidAt: lagosTime(edition2Day - 2, 22),
    })
  ).ticketCount;

  // ── SNS 3.0 waitlist ──
  await prisma.waitlistEntry.createMany({
    data: contacts.slice(34, 46).map((c) => ({ eventId: sns3.id, contactId: c.id })),
  });

  // ── Gallery placeholders + sample testimonials for SNS 1.0 ──
  await prisma.galleryAlbum.create({
    data: {
      eventId: sns1.id,
      title: 'SNS 1.0: the first night',
      isPublished: true,
      publishedAt: new Date(),
      photos: {
        create: Array.from({ length: 6 }, (_, i) => ({
          publicId: `placeholder-${i + 1}`,
          url: '/brand/gallery-placeholder.svg',
          width: 1080,
          height: 1080,
          alt: `Placeholder photo ${i + 1} (real event photos are uploaded in Phase 7)`,
          sortOrder: i,
        })),
      },
    },
  });
  await prisma.testimonial.createMany({
    data: contacts.slice(0, 3).map((c, i) => ({
      eventId: sns1.id,
      contactId: c.id,
      rating: 5 - (i % 2),
      displayName: 'Sample guest',
      comment: '[Sample feedback: real feedback arrives from the link sent after each party]',
      // Waiting for review, so the admin page has something to try. Sample text never goes public.
      allowPublic: true,
    })),
  });

  // ── Loyalty balances from SNS 1.0 ──
  for (const contact of contacts.slice(0, 30)) {
    const purchasePoints = Math.floor((spentByContact.get(contact.id) ?? 0) / naira(100));
    const checkInPoints = (checkInsByContact.get(contact.id) ?? 0) * 50;
    const total = purchasePoints + checkInPoints;
    const tier = [...loyaltyTiers].reverse().find((t) => total >= t.minPoints)!;
    const account = await prisma.loyaltyAccount.create({
      data: { contactId: contact.id, tierId: tier.id, pointsBalance: total, lifetimePoints: total },
    });
    await prisma.pointsTransaction.createMany({
      data: [
        {
          accountId: account.id,
          points: purchasePoints,
          reason: 'TICKET_PURCHASE',
          idempotencyKey: `seed:purchase:${contact.id}`,
        },
        ...(checkInPoints
          ? [
              {
                accountId: account.id,
                points: checkInPoints,
                reason: 'CHECK_IN' as const,
                idempotencyKey: `seed:checkin:${contact.id}`,
              },
            ]
          : []),
      ],
    });
  }

  await seedSamples();

  await writeAudit({
    actor: { type: 'SYSTEM' },
    action: 'seed.run',
    after: { contacts: contacts.length, sns1Tickets, sns2Tickets },
  });

  console.log(`
✅ Seed complete
   Editions : SNS 1.0 (past, ${sns1Tickets} tickets) · SNS 2.0 Wet & Wild (past, ${sns2Tickets} tickets)
              Mainland Christmas House Party (on sale: Girls ₦5k, Regular ₦10k, VIP ₦50k) · SNS 3.0 (waitlist)
   Contacts : ${contacts.length} (synthetic numbers +234 803 000 0001–0050)
   Promo    : WETWILD10 (10% off Wet & Wild) + one promoter code
   Referrals: the promoter's link and one guest on the Wet & Wild leaderboard

   Staff sign-in (development only; change these before any real use):
     Owner     ${credentials.owner.email} / ${isProduction ? '(from SEED_OWNER_PASSWORD)' : credentials.owner.password}
               → sets up 2FA (authenticator app) on first sign-in
     Door      ${credentials.door.email} / ${isProduction ? '(from SEED_DOOR_PASSWORD)' : credentials.door.password}
     Promoter  ${credentials.promoter.email} / ${isProduction ? '(from SEED_PROMOTER_PASSWORD)' : credentials.promoter.password}
`);
}

main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    void prisma.$disconnect();
  });
