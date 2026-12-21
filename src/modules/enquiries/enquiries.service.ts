/**
 * "Partner with SNS" and "Book us" (Section 4.7): a public form that lands in the host's inbox.
 *
 * The WhatsApp alert only says that something came in and what kind: the name, number and message
 * stay in the admin dashboard. Staff see full contact details here on purpose, because answering is
 * the whole point; opening one is limited to `enquiries:manage`.
 */
import type { PartnerEnquiry, PartnerEnquiryKind } from '../../generated/prisma/client.js';
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { alertHost } from '../../lib/host-alerts.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import type { EnquiryInput, EnquiryListQuery, EnquiryUpdate } from './enquiries.schema.js';

const KIND_TEXT: Record<PartnerEnquiryKind, string> = {
  BRAND_PARTNERSHIP: 'brand partnership',
  SPONSORSHIP: 'sponsorship',
  PRIVATE_EVENT: 'private event booking',
  OTHER: 'general',
};

export async function createEnquiry(input: EnquiryInput): Promise<void> {
  await prisma.partnerEnquiry.create({
    data: {
      kind: input.kind,
      name: input.name,
      company: input.company ?? null,
      email: input.email ?? null,
      phone: input.phone ?? null,
      message: input.message,
      budget: input.budget ?? null,
      preferredDate: input.preferredDate ? new Date(`${input.preferredDate}T12:00:00Z`) : null,
    },
  });
  await alertHost(
    'PARTNER_ENQUIRY',
    `You have a new ${KIND_TEXT[input.kind]} enquiry. Read and answer it in Admin → Enquiries.`,
  );
}

function toEnquiry(e: PartnerEnquiry) {
  return {
    id: e.id,
    kind: e.kind,
    name: e.name,
    company: e.company,
    email: e.email,
    phone: e.phone,
    message: e.message,
    budget: e.budget,
    preferredDate: e.preferredDate?.toISOString().slice(0, 10) ?? null,
    status: e.status,
    notes: e.notes,
    createdAt: e.createdAt.toISOString(),
  };
}

export async function listEnquiries(query: EnquiryListQuery) {
  const [rows, open] = await Promise.all([
    prisma.partnerEnquiry.findMany({
      where: query.status ? { status: query.status } : {},
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    }),
    prisma.partnerEnquiry.count({ where: { status: 'NEW' } }),
  ]);
  const page = rows.slice(0, query.limit);
  return {
    newCount: open,
    data: page.map(toEnquiry),
    nextCursor: rows.length > query.limit ? page[page.length - 1]!.id : null,
  };
}

export async function updateEnquiry(actorId: string, id: string, input: EnquiryUpdate, meta: RequestMeta) {
  const before = await prisma.partnerEnquiry.findUnique({ where: { id } });
  if (!before) throw Errors.notFound('Enquiry not found');
  const after = await prisma.$transaction(async (tx) => {
    const updated = await tx.partnerEnquiry.update({
      where: { id },
      data: {
        ...(input.status ? { status: input.status } : {}),
        ...(input.notes !== undefined ? { notes: input.notes } : {}),
      },
    });
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: 'enquiry.update',
        entityType: 'PartnerEnquiry',
        entityId: id,
        before: { status: before.status },
        after: { status: updated.status, notesChanged: before.notes !== updated.notes },
        meta,
      },
      tx,
    );
    return updated;
  });
  return toEnquiry(after);
}

/** For spam, and for people who ask for their details to be removed. */
export async function deleteEnquiry(actorId: string, id: string, meta: RequestMeta): Promise<void> {
  const before = await prisma.partnerEnquiry.findUnique({ where: { id } });
  if (!before) throw Errors.notFound('Enquiry not found');
  await prisma.$transaction(async (tx) => {
    await tx.partnerEnquiry.delete({ where: { id } });
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: 'enquiry.delete',
        entityType: 'PartnerEnquiry',
        entityId: id,
        before: { kind: before.kind, status: before.status },
        meta,
      },
      tx,
    );
  });
}
