/**
 * Privacy rights (NDPA 2023, Section 3A.4): a person's marketing choices and data deletion.
 *
 * Deletion flow: a signed-in attendee asks in My account (or the host records a request made by
 * message). The host completes it in Admin → Audience after a fresh 2FA check. Completing wipes the
 * person's name, number, email, messages, photo tags, sign-ins and loyalty history. What stays is
 * what the business must keep: orders and payments with amounts but no personal details.
 *
 * Only a peppered hash of the number and email is kept, in SuppressedDestination, so an old contact
 * list imported later can't quietly bring the person back.
 */
import type { Prisma } from '../../generated/prisma/client.js';
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { alertHost } from '../../lib/host-alerts.js';
import { logger } from '../../lib/logger.js';
import { destinationHash, sendMessage } from '../../lib/messaging.js';
import { fullName } from '../../lib/names.js';
import { maskEmail, maskPhone } from '../../lib/phone.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import { CONSENT_WORDING } from '../checkout/checkout.schema.js';
import {
  CONSENT_FLAG,
  MARKETING_CHANNELS,
  optOut,
  recordConsent,
  suppress,
  type MarketingChannel,
} from './consent.service.js';
import type { DeletionDecision, MyConsentsInput } from './contacts.schema.js';
import { contactOrThrow } from './contacts.service.js';

const TX_OPTIONS = { maxWait: 10_000, timeout: 30_000 } as const;
const DELETED_NAME = 'Deleted guest';

// ── My account ──

export async function getMyPrivacy(contactId: string) {
  const contact = await contactOrThrow(contactId);
  const request = await prisma.dataDeletionRequest.findFirst({
    where: { contactId },
    orderBy: { createdAt: 'desc' },
    select: { status: true, createdAt: true },
  });
  return {
    phone: contact.phone ? maskPhone(contact.phone) : null,
    email: contact.email ? maskEmail(contact.email) : null,
    consent: {
      whatsapp: contact.marketingWhatsapp,
      email: contact.marketingEmail,
      sms: contact.marketingSms,
    },
    wording: { whatsapp: CONSENT_WORDING.WHATSAPP, email: CONSENT_WORDING.EMAIL, sms: CONSENT_WORDING.SMS },
    deletionRequest: request ? { status: request.status, createdAt: request.createdAt.toISOString() } : null,
  };
}

const INPUT_KEY = { WHATSAPP: 'whatsapp', EMAIL: 'email', SMS: 'sms' } as const;

/** The person signed in with a one-time code, so this is really their own choice, either way. */
export async function updateMyConsents(contactId: string, input: MyConsentsInput, meta: RequestMeta) {
  const contact = await contactOrThrow(contactId);
  await prisma.$transaction(async (tx) => {
    for (const channel of MARKETING_CHANNELS) {
      const wanted = input[INPUT_KEY[channel]];
      if (wanted === undefined || wanted === contact[CONSENT_FLAG[channel]]) continue;
      const destination = channel === 'EMAIL' ? contact.email : contact.phone;
      if (wanted && !destination) {
        throw Errors.badRequest(
          channel === 'EMAIL' ? 'Add an email at checkout first' : 'There is no phone number on your account',
        );
      }
      await recordConsent(tx, {
        contactId,
        channel,
        granted: wanted,
        source: 'account',
        wording: wanted ? CONSENT_WORDING[channel] : null,
        ip: meta.ip,
      });
    }
  });
  return getMyPrivacy(contactId);
}

export async function requestDeletion(
  contactId: string,
  reason: string | null | undefined,
  meta: RequestMeta,
) {
  const contact = await contactOrThrow(contactId);
  const open = await prisma.dataDeletionRequest.findFirst({ where: { contactId, status: 'PENDING' } });
  if (!open) {
    const request = await prisma.dataDeletionRequest.create({
      data: { contactId, channel: contact.phone ? 'WHATSAPP' : 'EMAIL', reason: reason ?? null },
    });
    await writeAudit({
      actor: { type: 'CONTACT', contactId },
      action: 'privacy.deletion_requested',
      entityType: 'DataDeletionRequest',
      entityId: request.id,
      meta,
    });
    await alertHost(
      'DATA_DELETION',
      'A guest asked for their data to be deleted. Answer it within 30 days in Admin → Audience → Privacy requests.',
    );
  }
  return getMyPrivacy(contactId);
}

export async function cancelDeletion(contactId: string, meta: RequestMeta) {
  const open = await prisma.dataDeletionRequest.findFirst({ where: { contactId, status: 'PENDING' } });
  if (!open) throw Errors.notFound('There is no open request');
  await prisma.dataDeletionRequest.delete({ where: { id: open.id } });
  await writeAudit({
    actor: { type: 'CONTACT', contactId },
    action: 'privacy.deletion_cancelled',
    entityType: 'DataDeletionRequest',
    entityId: open.id,
    meta,
  });
  return getMyPrivacy(contactId);
}

// ── Admin ──

/** The host records a request someone made by WhatsApp, email or in person. */
export async function requestDeletionForContact(actorId: string, contactId: string, meta: RequestMeta) {
  const contact = await contactOrThrow(contactId);
  const open = await prisma.dataDeletionRequest.findFirst({ where: { contactId, status: 'PENDING' } });
  if (open) throw Errors.conflict('There is already an open request for this person');
  const request = await prisma.dataDeletionRequest.create({
    data: {
      contactId,
      channel: contact.phone ? 'WHATSAPP' : 'EMAIL',
      reason: 'Asked by message; recorded by staff',
    },
  });
  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: 'privacy.deletion_requested',
    entityType: 'DataDeletionRequest',
    entityId: request.id,
    meta,
  });
  return { id: request.id };
}

async function upcomingTickets(contactId: string, now: Date): Promise<number> {
  return prisma.ticket.count({
    where: {
      holderContactId: contactId,
      status: 'VALID',
      event: { startsAt: { gt: now }, status: { not: 'CANCELLED' } },
    },
  });
}

export async function listDeletionRequests(status: 'PENDING' | 'COMPLETED' | 'REJECTED', now = new Date()) {
  const requests = await prisma.dataDeletionRequest.findMany({
    where: { status },
    include: { contact: true },
    orderBy: { createdAt: status === 'PENDING' ? 'asc' : 'desc' },
    take: 100,
  });
  const out = [];
  for (const request of requests) {
    const { contact } = request;
    const known = contact && !contact.anonymisedAt ? contact : null;
    out.push({
      id: request.id,
      status: request.status,
      reason: request.reason,
      createdAt: request.createdAt.toISOString(),
      resolvedAt: request.resolvedAt?.toISOString() ?? null,
      contact: known
        ? { id: known.id, name: fullName(known), phone: known.phone ? maskPhone(known.phone) : null }
        : null,
      upcomingTickets: known ? await upcomingTickets(known.id, now) : 0,
    });
  }
  return out;
}

/** Wipes everything personal about a contact. Irreversible. */
async function anonymiseTx(tx: Prisma.TransactionClient, contactId: string): Promise<void> {
  const contact = await tx.contact.findUniqueOrThrow({ where: { id: contactId } });
  const { phone, email } = contact;

  // Never market to this number / address again, even if it comes back in an imported list.
  await optOut(tx, contactId, MARKETING_CHANNELS, 'data-deletion');
  const hashes: string[] = [];
  for (const channel of MARKETING_CHANNELS satisfies readonly MarketingChannel[]) {
    const destination = channel === 'EMAIL' ? email : phone;
    if (!destination) continue;
    await suppress(tx, channel, destination, 'data-deletion');
    hashes.push(destinationHash(channel, destination));
  }

  // Orders and payments stay for the accounts, without the person.
  await tx.order.updateMany({
    where: { contactId },
    data: {
      buyerName: DELETED_NAME,
      buyerPhone: '',
      buyerEmail: null,
      guests: [],
      ip: null,
      deviceHash: null,
    },
  });
  await tx.ticket.updateMany({
    where: { holderContactId: contactId },
    data: { holderName: DELETED_NAME, holderPhone: null, holderEmail: null },
  });
  if (phone) {
    await tx.ticketTransfer.updateMany({
      where: { fromPhone: phone },
      data: { fromName: DELETED_NAME, fromPhone: null },
    });
    await tx.ticketTransfer.updateMany({
      where: { toPhone: phone },
      data: { toName: DELETED_NAME, toPhone: '' },
    });
    await removeFromGuestLists(tx, phone);
  }
  await tx.referralCode.updateMany({
    where: { contactId },
    data: { isActive: false, leaderboardOptIn: false, leaderboardName: null },
  });
  await tx.messageLog.updateMany({ where: { contactId }, data: { toHash: '', toMasked: '***' } });
  await tx.messageLog.updateMany({
    where: { toHash: { in: hashes } },
    data: { toHash: '', toMasked: '***', contactId },
  });
  await tx.consentRecord.updateMany({ where: { contactId }, data: { ip: null } });
  await tx.otpChallenge.deleteMany({ where: { destinationHash: { in: hashes } } });
  await tx.session.deleteMany({ where: { contactId } });
  await tx.waitlistEntry.deleteMany({ where: { contactId } });
  await tx.photoTag.deleteMany({ where: { contactId } });
  await tx.photoRemovalRequest.updateMany({ where: { contactId }, data: { contactId: null, reason: null } });
  await tx.partnerEnquiry.deleteMany({
    where: { OR: [...(phone ? [{ phone }] : []), ...(email ? [{ email }] : [])] },
  });
  await tx.analyticsEvent.updateMany({ where: { contactId }, data: { contactId: null, anonId: null } });
  await tx.testimonial.deleteMany({ where: { contactId } });
  await tx.loyaltyAccount.deleteMany({ where: { contactId } });
  await tx.contact.update({
    where: { id: contactId },
    data: {
      phone: null,
      email: null,
      firstName: null,
      lastName: null,
      instagramHandle: null,
      tags: [],
      notes: null,
      anonymisedAt: new Date(),
    },
  });
}

/** Someone else may have bought this person a ticket: their name and number sit in that order's guest list. */
async function removeFromGuestLists(tx: Prisma.TransactionClient, phone: string): Promise<void> {
  const orders = await tx.order.findMany({
    where: { guests: { array_contains: [{ phone }] } },
    select: { id: true, guests: true },
  });
  for (const order of orders) {
    const guests = Array.isArray(order.guests) ? order.guests : [];
    await tx.order.update({
      where: { id: order.id },
      data: {
        guests: guests.filter(
          (guest) => !(guest && typeof guest === 'object' && 'phone' in guest && guest.phone === phone),
        ) as Prisma.InputJsonValue,
      },
    });
  }
}

export async function decideDeletion(
  actorId: string,
  requestId: string,
  input: DeletionDecision,
  meta: RequestMeta,
  now = new Date(),
): Promise<void> {
  const request = await prisma.dataDeletionRequest.findUnique({
    where: { id: requestId },
    include: { contact: true },
  });
  if (!request) throw Errors.notFound('Request not found');
  if (request.status !== 'PENDING') throw Errors.conflict('This request was already answered');
  const { contact } = request;

  if (input.decision === 'COMPLETE' && contact && (await upcomingTickets(contact.id, now)) > 0) {
    throw Errors.conflict(
      'This person still holds a ticket for an upcoming party, and deleting their data would lock them out. ' +
        'Refund or transfer the ticket first, or wait until the party is over.',
    );
  }

  await prisma.$transaction(async (tx) => {
    const moved = await tx.dataDeletionRequest.updateMany({
      where: { id: requestId, status: 'PENDING' },
      data: {
        status: input.decision === 'COMPLETE' ? 'COMPLETED' : 'REJECTED',
        resolvedById: actorId,
        resolvedAt: now,
        // The reason may contain personal details, so it goes with the rest.
        ...(input.decision === 'COMPLETE' ? { reason: null } : {}),
      },
    });
    if (moved.count !== 1) throw Errors.conflict('This request was already answered');
    if (input.decision === 'COMPLETE' && contact) await anonymiseTx(tx, contact.id);
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: input.decision === 'COMPLETE' ? 'privacy.deletion_completed' : 'privacy.deletion_rejected',
        entityType: 'DataDeletionRequest',
        entityId: requestId,
        ...(input.note ? { reason: input.note } : {}),
        meta,
      },
      tx,
    );
  }, TX_OPTIONS);

  if (contact) await tellPerson(contact, input);
}

/** One last message with the outcome. The address comes from before the deletion and isn't kept. */
async function tellPerson(
  contact: { id: string; phone: string | null; email: string | null },
  input: DeletionDecision,
): Promise<void> {
  const to = contact.phone ?? contact.email;
  if (!to) return;
  const text =
    input.decision === 'COMPLETE'
      ? 'As you asked, SNS (Sugar & Secrets) has deleted your personal data. You will not hear from us again unless you sign up or buy a ticket.'
      : `About your request to delete your SNS data: we can't do it yet. ${input.note}`;
  try {
    await sendMessage({
      channel: contact.phone ? 'WHATSAPP' : 'EMAIL',
      to,
      purpose: 'TRANSACTIONAL',
      subject: 'Your SNS data request',
      text,
    });
    if (input.decision === 'COMPLETE') {
      // The log of this very message is the last trace of the number: wipe it too.
      await prisma.messageLog.updateMany({
        where: { toHash: destinationHash(contact.phone ? 'WHATSAPP' : 'EMAIL', to) },
        data: { toHash: '', toMasked: '***' },
      });
    }
  } catch (error) {
    // A failed goodbye message must not undo the deletion.
    logger.warn({ err: error, contactId: contact.id }, 'could not send the data request outcome');
  }
}
