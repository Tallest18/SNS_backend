/**
 * The host's audience (Section 4.6): one contact per person, with what they bought, where they
 * came, who they brought, and what they agreed to.
 *
 * - Phone numbers and emails are masked in every staff view (Section 3A.4). Showing one person's
 *   number needs `audience:export`, is rate-limited and is written to the audit log.
 * - Staff can add tags and notes and can switch marketing OFF for someone. They can't switch it ON:
 *   only the person can agree.
 */
import { Prisma, type Contact } from '../../generated/prisma/client.js';
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { fullName, splitName } from '../../lib/names.js';
import { maskEmail, maskPhone, normalizePhone, whatsappLink } from '../../lib/phone.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import { CONSENT_WORDING } from '../checkout/checkout.schema.js';
import { rulesOf, segmentConditions, segmentOrThrow } from '../segments/segments.service.js';
import { grantFromForm, optOut, type MarketingChannel } from './consent.service.js';
import type { ContactListQuery, ContactUpdateInput, SubscribeInput } from './contacts.schema.js';

// ── Finding people ──

/** `%` and `_` are wildcards in LIKE; someone typing them means the characters themselves. */
const likeText = (text: string) => `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;

function searchCondition(q: string): Prisma.Sql {
  const phone = normalizePhone(q);
  if (phone) return Prisma.sql`c."phone" = ${phone}`;
  // A whole email only: partial matches would let someone page through addresses.
  if (q.indexOf('@') > 0) return Prisma.sql`c."email" = ${q.toLowerCase()}`;
  const like = likeText(q.replace(/^@/, ''));
  return Prisma.sql`(concat_ws(' ', c."firstName", c."lastName") ILIKE ${like} OR c."instagramHandle" ILIKE ${like})`;
}

export interface ContactStats {
  tickets: number;
  partiesAttended: number;
  spentKobo: number;
}

/** Tickets held, parties attended and ticket money spent, for a page of contacts. */
export async function statsFor(ids: string[]): Promise<Map<string, ContactStats>> {
  const stats = new Map<string, ContactStats>(
    ids.map((id) => [id, { tickets: 0, partiesAttended: 0, spentKobo: 0 }]),
  );
  if (ids.length === 0) return stats;
  const [tickets, orders] = await Promise.all([
    prisma.ticket.groupBy({
      by: ['holderContactId', 'eventId', 'status'],
      where: { holderContactId: { in: ids }, status: { in: ['VALID', 'CHECKED_IN'] } },
      _count: { _all: true },
    }),
    prisma.order.groupBy({
      by: ['contactId'],
      where: { contactId: { in: ids }, status: 'PAID' },
      _sum: { totalKobo: true, feeKobo: true },
    }),
  ]);
  const attended = new Map<string, Set<string>>();
  for (const row of tickets) {
    const id = row.holderContactId!;
    stats.get(id)!.tickets += row._count._all;
    if (row.status !== 'CHECKED_IN') continue;
    attended.set(id, (attended.get(id) ?? new Set<string>()).add(row.eventId));
  }
  for (const [id, parties] of attended) stats.get(id)!.partiesAttended = parties.size;
  for (const row of orders) {
    stats.get(row.contactId)!.spentKobo = (row._sum.totalKobo ?? 0) - (row._sum.feeKobo ?? 0);
  }
  return stats;
}

const consentView = (contact: Contact) => ({
  whatsapp: contact.marketingWhatsapp,
  email: contact.marketingEmail,
  sms: contact.marketingSms,
});

export async function contactFilter(
  query: { q?: string | undefined; segmentId?: string | undefined; tag?: string | undefined },
  now: Date,
): Promise<Prisma.Sql> {
  const rules = query.segmentId ? rulesOf(await segmentOrThrow(query.segmentId)) : {};
  const where = segmentConditions(rules, now);
  if (query.q) where.push(searchCondition(query.q));
  if (query.tag) where.push(Prisma.sql`${query.tag} = ANY(c."tags")`);
  return Prisma.join(where, ' AND ');
}

/** Every tag in use, for the filter and the tag picker. */
async function allTags(): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ tag: string }[]>`
    SELECT DISTINCT unnest("tags") AS "tag" FROM "Contact" WHERE "anonymisedAt" IS NULL ORDER BY 1 LIMIT 200`;
  return rows.map((r) => r.tag);
}

export async function listContacts(query: ContactListQuery, now = new Date()) {
  const where = await contactFilter(query, now);
  const offset = (query.page - 1) * query.limit;
  const [rows, counts] = await Promise.all([
    prisma.$queryRaw<{ id: string }[]>`
      SELECT c."id" FROM "Contact" c WHERE ${where}
       ORDER BY c."createdAt" DESC, c."id" LIMIT ${query.limit} OFFSET ${offset}`,
    prisma.$queryRaw<{ total: bigint }[]>`SELECT COUNT(*) AS "total" FROM "Contact" c WHERE ${where}`,
  ]);
  const ids = rows.map((r) => r.id);
  const [contacts, stats, tags] = await Promise.all([
    prisma.contact.findMany({
      where: { id: { in: ids } },
      include: { loyaltyAccount: { include: { tier: { select: { name: true } } } } },
    }),
    statsFor(ids),
    allTags(),
  ]);
  const byId = new Map(contacts.map((c) => [c.id, c]));
  return {
    total: Number(counts[0]!.total),
    page: query.page,
    limit: query.limit,
    tags,
    contacts: ids.flatMap((id) => {
      const contact = byId.get(id);
      if (!contact) return [];
      return [
        {
          id,
          name: fullName(contact),
          phone: contact.phone ? maskPhone(contact.phone) : null,
          email: contact.email ? maskEmail(contact.email) : null,
          tags: contact.tags,
          source: contact.source,
          consent: consentView(contact),
          loyaltyTier: contact.loyaltyAccount?.tier?.name ?? null,
          flagged: contact.flaggedAt !== null,
          lastAttendedAt: contact.lastAttendedAt?.toISOString() ?? null,
          createdAt: contact.createdAt.toISOString(),
          ...stats.get(id)!,
        },
      ];
    }),
  };
}

// ── One person ──

export async function contactOrThrow(id: string): Promise<Contact> {
  const contact = await prisma.contact.findUnique({ where: { id } });
  if (!contact || contact.anonymisedAt) throw Errors.notFound('Contact not found');
  return contact;
}

export async function getContact(id: string) {
  const contact = await contactOrThrow(id);
  const [stats, tickets, orders, consents, referrals, waitlist, messages, loyalty, deletion] =
    await Promise.all([
      statsFor([id]),
      prisma.ticket.findMany({
        where: { holderContactId: id },
        select: {
          id: true,
          status: true,
          checkedInAt: true,
          tier: { select: { name: true } },
          event: { select: { title: true, editionLabel: true, startsAt: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      prisma.order.findMany({
        where: { contactId: id, status: { notIn: ['EXPIRED', 'CANCELLED'] } },
        select: {
          id: true,
          reference: true,
          status: true,
          totalKobo: true,
          createdAt: true,
          event: { select: { title: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 25,
      }),
      prisma.consentRecord.findMany({
        where: { contactId: id },
        select: { channel: true, granted: true, source: true, wording: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: 25,
      }),
      prisma.referralAttribution.count({
        where: { referralCode: { contactId: id }, status: { in: ['PAID', 'CONFIRMED'] } },
      }),
      prisma.waitlistEntry.findMany({
        where: { contactId: id, status: { in: ['WAITING', 'NOTIFIED'] } },
        select: { status: true, event: { select: { title: true } } },
      }),
      prisma.messageLog.findMany({
        where: { contactId: id, purpose: { not: 'OTP' } },
        select: {
          channel: true,
          purpose: true,
          status: true,
          createdAt: true,
          broadcast: { select: { name: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 15,
      }),
      prisma.loyaltyAccount.findUnique({ where: { contactId: id }, include: { tier: true } }),
      prisma.dataDeletionRequest.findFirst({
        where: { contactId: id, status: 'PENDING' },
        select: { id: true, createdAt: true },
      }),
    ]);
  return {
    id: contact.id,
    firstName: contact.firstName,
    lastName: contact.lastName,
    name: fullName(contact),
    phone: contact.phone ? maskPhone(contact.phone) : null,
    email: contact.email ? maskEmail(contact.email) : null,
    instagramHandle: contact.instagramHandle,
    source: contact.source,
    tags: contact.tags,
    notes: contact.notes,
    consent: consentView(contact),
    flaggedReason: contact.flaggedAt ? (contact.flaggedReason ?? 'Flagged') : null,
    createdAt: contact.createdAt.toISOString(),
    lastAttendedAt: contact.lastAttendedAt?.toISOString() ?? null,
    stats: { ...stats.get(id)!, referrals },
    loyalty: loyalty
      ? {
          tier: loyalty.tier?.name ?? null,
          points: loyalty.pointsBalance,
          lifetimePoints: loyalty.lifetimePoints,
        }
      : null,
    deletionRequest: deletion ? { id: deletion.id, createdAt: deletion.createdAt.toISOString() } : null,
    tickets: tickets.map((t) => ({
      id: t.id,
      status: t.status,
      tier: t.tier.name,
      event: t.event.title,
      edition: t.event.editionLabel,
      startsAt: t.event.startsAt.toISOString(),
      checkedInAt: t.checkedInAt?.toISOString() ?? null,
    })),
    orders: orders.map((o) => ({
      id: o.id,
      reference: o.reference,
      status: o.status,
      totalKobo: o.totalKobo,
      event: o.event.title,
      createdAt: o.createdAt.toISOString(),
    })),
    consentHistory: consents.map((c) => ({ ...c, createdAt: c.createdAt.toISOString() })),
    waitlist: waitlist.map((w) => ({ event: w.event.title, status: w.status })),
    messages: messages.map((m) => ({
      channel: m.channel,
      purpose: m.purpose,
      status: m.status,
      broadcast: m.broadcast?.name ?? null,
      createdAt: m.createdAt.toISOString(),
    })),
  };
}
export type ContactProfile = Awaited<ReturnType<typeof getContact>>;

export async function updateContact(
  actorId: string,
  id: string,
  input: ContactUpdateInput,
  meta: RequestMeta,
): Promise<ContactProfile> {
  const before = await contactOrThrow(id);
  await prisma.contact.update({
    where: { id },
    data: {
      ...(input.firstName !== undefined ? { firstName: input.firstName } : {}),
      ...(input.lastName !== undefined ? { lastName: input.lastName } : {}),
      ...(input.instagramHandle !== undefined ? { instagramHandle: input.instagramHandle } : {}),
      ...(input.tags !== undefined ? { tags: input.tags } : {}),
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
    },
  });
  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: 'contact.update',
    entityType: 'Contact',
    entityId: id,
    // The audit log can never be edited, so it records which fields changed, not personal details.
    before: { tags: before.tags },
    after: { fields: Object.keys(input), ...(input.tags ? { tags: input.tags } : {}) },
    meta,
  });
  return getContact(id);
}

/** Someone asked the host in person or by DM to stop the messages. */
export async function staffOptOut(
  actorId: string,
  id: string,
  channels: MarketingChannel[],
  meta: RequestMeta,
): Promise<ContactProfile> {
  await contactOrThrow(id);
  await optOut(prisma, id, channels, 'staff', meta.ip);
  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: 'contact.opt_out',
    entityType: 'Contact',
    entityId: id,
    after: { channels },
    meta,
  });
  return getContact(id);
}

/** One person's full number, so the host can chat with them. Audited every time. */
export async function revealContact(actorId: string, id: string, meta: RequestMeta) {
  const contact = await contactOrThrow(id);
  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: 'contact.reveal',
    entityType: 'Contact',
    entityId: id,
    meta,
  });
  return {
    phone: contact.phone,
    email: contact.email,
    whatsappLink: contact.phone ? whatsappLink(contact.phone) : null,
  };
}

// ── "Get first access on WhatsApp" (home page) ──

/**
 * Adds someone to the audience from the open sign-up form. The answer is always the same, so the
 * form can't be used to check who is on the list, and it can't re-subscribe someone who said STOP.
 */
export async function subscribe(input: SubscribeInput, meta: RequestMeta): Promise<{ subscribed: true }> {
  await prisma.$transaction(async (tx) => {
    const contact = await tx.contact.upsert({
      where: { phone: input.phone },
      create: { phone: input.phone, ...splitName(input.name), source: 'SUBSCRIBE' },
      update: {},
    });
    if (contact.marketingWhatsapp) return;
    await grantFromForm(tx, {
      contactId: contact.id,
      destination: input.phone,
      channel: 'WHATSAPP',
      source: 'home-page',
      wording: CONSENT_WORDING.WHATSAPP,
      ip: meta.ip,
    });
  });
  return { subscribed: true };
}
