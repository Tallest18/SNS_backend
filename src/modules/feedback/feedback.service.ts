/**
 * Feedback after a party, and the testimonials on the home page (Section 4.7).
 *
 * - The thank-you message carries a personal link. Its key is an HMAC over the ticket and its
 *   holder, so it can't be guessed, and it stops working for a ticket that was passed on.
 * - Only people who were checked in can answer, once per party. They can change their answer, but a
 *   changed answer always goes back to review: approved text can't be swapped for something else.
 * - Nothing is public unless the guest ticked "you may show this" AND the host approved it (also a
 *   database rule). Staff can't edit what a guest wrote.
 */
import { FEEDBACK } from '../../config/constants.js';
import { env } from '../../config/env.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { writeAudit } from '../../lib/audit.js';
import { capability, isCapability } from '../../lib/capability.js';
import { Errors } from '../../lib/errors.js';
import { fullName, greetingName } from '../../lib/names.js';
import { maskPhone } from '../../lib/phone.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import { parseShortId, shortId } from '../../lib/short-id.js';
import { eventEndsAt } from '../events/events-public.service.js';
import { awardTx, loyaltyRules } from '../loyalty/points.service.js';
import type { FeedbackInput, TestimonialListQuery } from './feedback.schema.js';

const DAY = 24 * 3_600_000;

interface TicketRef {
  id: string;
  holderContactId: string | null;
}

const keyFor = (ticket: TicketRef) => capability('feedback', ticket.id, ticket.holderContactId ?? '');

export function feedbackLink(ticket: TicketRef): string {
  return new URL(`/feedback/${shortId(ticket.id)}${keyFor(ticket)}`, env.WEB_BASE_URL).toString();
}

/** The ticket behind a link. Every problem looks the same, so links can't be probed. */
async function ticketFor(token: string, now: Date) {
  const ticketId = parseShortId(token.slice(0, 22));
  const ticket = ticketId
    ? await prisma.ticket.findUnique({
        where: { id: ticketId },
        include: {
          event: { select: { id: true, title: true, slug: true, startsAt: true, endsAt: true } },
          holderContact: { select: { id: true, firstName: true, lastName: true, anonymisedAt: true } },
        },
      })
    : null;
  if (
    !ticket?.holderContact ||
    ticket.holderContact.anonymisedAt ||
    ticket.status !== 'CHECKED_IN' ||
    !isCapability(token.slice(22), keyFor(ticket))
  ) {
    throw Errors.notFound('This feedback link does not work');
  }
  if (now.getTime() > eventEndsAt(ticket.event).getTime() + FEEDBACK.openDays * DAY) {
    throw Errors.conflict('Feedback for this party is closed. See you at the next one!');
  }
  return { event: ticket.event, contact: ticket.holderContact };
}

/** "Ada Obi" → "Ada O.": the suggestion for the public name. */
function publicName(person: { firstName: string | null; lastName: string | null }): string | null {
  const first = person.firstName?.trim().split(/\s+/)[0];
  if (!first) return null;
  const initial = person.lastName?.trim().charAt(0).toUpperCase();
  return initial ? `${first} ${initial}.` : first;
}

export async function getFeedbackForm(token: string, now = new Date()) {
  const { event, contact } = await ticketFor(token, now);
  const [mine, rules] = await Promise.all([
    prisma.testimonial.findUnique({
      where: { eventId_contactId: { eventId: event.id, contactId: contact.id } },
    }),
    loyaltyRules(),
  ]);
  return {
    event: { title: event.title, slug: event.slug, startsAt: event.startsAt.toISOString() },
    firstName: greetingName(contact.firstName),
    suggestedName: publicName(contact),
    points: rules.enabled ? rules.feedbackPoints : 0,
    mine: mine
      ? {
          rating: mine.rating,
          comment: mine.comment,
          displayName: mine.displayName,
          allowPublic: mine.allowPublic,
        }
      : null,
  };
}

export async function saveFeedback(
  token: string,
  input: FeedbackInput,
  meta: RequestMeta,
  now = new Date(),
): Promise<{ pointsEarned: number }> {
  const { event, contact } = await ticketFor(token, now);
  const rules = await loyaltyRules();
  const answer = {
    rating: input.rating,
    comment: input.comment,
    displayName: input.displayName ?? publicName(contact),
    allowPublic: input.allowPublic,
  };
  return prisma.$transaction(async (tx) => {
    const saved = await tx.testimonial.upsert({
      where: { eventId_contactId: { eventId: event.id, contactId: contact.id } },
      create: { eventId: event.id, contactId: contact.id, ...answer },
      // Back to the review list, whatever it was before.
      update: { ...answer, status: 'PENDING', approvedAt: null, approvedById: null },
    });
    await writeAudit(
      {
        actor: { type: 'CONTACT', contactId: contact.id },
        action: 'feedback.save',
        entityType: 'Testimonial',
        entityId: saved.id,
        after: { rating: input.rating, allowPublic: input.allowPublic },
        meta,
      },
      tx,
    );
    const earned =
      rules.enabled &&
      (await awardTx(tx, {
        contactId: contact.id,
        points: rules.feedbackPoints,
        reason: 'FEEDBACK',
        key: `feedback:${event.id}:${contact.id}`,
      }));
    return { pointsEarned: earned ? rules.feedbackPoints : 0 };
  });
}

// ── Home page ──

export async function listPublicTestimonials() {
  const rows = await prisma.testimonial.findMany({
    where: {
      status: 'APPROVED',
      allowPublic: true,
      comment: { not: null },
      event: { status: { in: ['PUBLISHED', 'SOLD_OUT', 'PAST'] } },
    },
    select: {
      id: true,
      rating: true,
      comment: true,
      displayName: true,
      event: { select: { title: true, slug: true } },
    },
    orderBy: [{ approvedAt: 'desc' }, { id: 'asc' }],
    take: FEEDBACK.homePageCount,
  });
  return rows.map((t) => ({ ...t, displayName: t.displayName ?? 'SNS guest' }));
}

// ── Admin ──

export async function listTestimonials(query: TestimonialListQuery) {
  const scope: Prisma.TestimonialWhereInput = query.eventId ? { eventId: query.eventId } : {};
  const [rows, byStatus, average] = await Promise.all([
    prisma.testimonial.findMany({
      where: { ...scope, status: query.status },
      include: {
        event: { select: { id: true, title: true } },
        contact: { select: { id: true, firstName: true, lastName: true, phone: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      take: 100,
    }),
    prisma.testimonial.groupBy({ by: ['status'], where: scope, _count: true }),
    prisma.testimonial.aggregate({ where: scope, _avg: { rating: true }, _count: true }),
  ]);
  const count = (status: string) => byStatus.find((s) => s.status === status)?._count ?? 0;
  return {
    counts: { PENDING: count('PENDING'), APPROVED: count('APPROVED'), REJECTED: count('REJECTED') },
    averageRating: average._avg.rating === null ? null : Math.round(average._avg.rating * 10) / 10,
    answers: average._count,
    data: rows.map((t) => ({
      id: t.id,
      rating: t.rating,
      comment: t.comment,
      displayName: t.displayName,
      allowPublic: t.allowPublic,
      status: t.status,
      createdAt: t.createdAt.toISOString(),
      event: t.event,
      contact: t.contact
        ? {
            id: t.contact.id,
            name: fullName(t.contact),
            phone: t.contact.phone ? maskPhone(t.contact.phone) : null,
          }
        : null,
    })),
  };
}

export async function decideTestimonial(
  actorId: string,
  id: string,
  status: 'APPROVED' | 'REJECTED',
  meta: RequestMeta,
): Promise<void> {
  const before = await prisma.testimonial.findUnique({ where: { id } });
  if (!before) throw Errors.notFound('Feedback not found');
  if (status === 'APPROVED') {
    if (!before.allowPublic) throw Errors.conflict('This guest did not agree to have this on the website');
    if (!before.comment) throw Errors.conflict('There is no comment to show, only a rating');
  }
  await prisma.$transaction(async (tx) => {
    // `updatedAt` in the filter: if the guest changed the text while staff were reading the old one,
    // the new text is not approved by accident.
    const moved = await tx.testimonial.updateMany({
      where: { id, updatedAt: before.updatedAt },
      data: {
        status,
        approvedAt: status === 'APPROVED' ? new Date() : null,
        approvedById: status === 'APPROVED' ? actorId : null,
      },
    });
    if (moved.count !== 1) throw Errors.conflict('The guest just changed this. Refresh and read it again.');
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: status === 'APPROVED' ? 'testimonial.approve' : 'testimonial.reject',
        entityType: 'Testimonial',
        entityId: id,
        before: { status: before.status },
        after: { status },
        meta,
      },
      tx,
    );
  });
}
