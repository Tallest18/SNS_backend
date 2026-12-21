/**
 * CSV import and export of the audience (Section 4.6).
 *
 * Import: the host's own WhatsApp contacts or broadcast list.
 *  - Consent is only taken from a consent column that says yes AND after the host confirms those
 *    people really agreed. No column, no confirmation, or anything but a clear yes = no consent.
 *  - It can never bring back someone who said STOP, unsubscribed or had their data deleted.
 *  - Existing contacts keep what they told SNS themselves: an import only fills in blanks.
 *
 * Export: full numbers, so it needs `audience:export` + a fresh 2FA check, is audited, and the
 * host gets a WhatsApp alert. Cells can't run as formulas in Excel (lib/csv.ts).
 */
import { parsePhoneNumberFromString } from 'libphonenumber-js/mobile';
import type { Contact, Prisma } from '../../generated/prisma/client.js';
import { writeAudit } from '../../lib/audit.js';
import { emailSchema } from '../../lib/common-schemas.js';
import { CsvError, parseCsv, toCsv, type CsvValue } from '../../lib/csv.js';
import { Errors } from '../../lib/errors.js';
import { alertHost } from '../../lib/host-alerts.js';
import { destinationHash } from '../../lib/messaging.js';
import { splitName } from '../../lib/names.js';
import { normalizePhone } from '../../lib/phone.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import { tagSchema } from '../segments/segments.schema.js';
import { CONSENT_FLAG, MARKETING_CHANNELS, type MarketingChannel } from './consent.service.js';
import type { ImportOptions } from './contacts.schema.js';
import { contactFilter, statsFor } from './contacts.service.js';

const MAX_ROWS = 5_000;
const CHUNK = 500;
const MAX_PROBLEMS = 50;

type Field =
  | 'name'
  | 'firstName'
  | 'lastName'
  | 'phone'
  | 'email'
  | 'instagram'
  | 'tags'
  | 'consentWHATSAPP'
  | 'consentEMAIL'
  | 'consentSMS';

/** Header names people really have: our own export, Google Contacts, phone apps, typed sheets. */
const HEADERS: Record<Field, RegExp> = {
  firstName: /^(first|given)[ _-]?name$/,
  lastName: /^(last|family|sur)[ _-]?name$/,
  name: /^(full[ _-]?)?name$|^contact( name)?$|^display name$/,
  consentWHATSAPP: /^(whatsapp[ _-]?)?(consent|opt[ _-]?in|opted[ _-]?in|agreed|marketing)$/,
  consentEMAIL: /^e-?mail[ _-]?(consent|opt[ _-]?in|marketing)$/,
  consentSMS: /^sms[ _-]?(consent|opt[ _-]?in|marketing)$/,
  phone: /^(whatsapp|phone|mobile|telephone|tel|cell)([ _-]?(number|no\.?|1 - value))?$|^number$/,
  email: /^e-?mail([ _-]?(address|1 - value))?$/,
  instagram: /^(instagram|ig)([ _-]?(handle|username))?$/,
  tags: /^(tags?|labels?|groups?)$/,
};
const FIELDS = Object.keys(HEADERS) as Field[];

const YES = /^(yes|y|true|1|ok|agreed|opted[ _-]?in)$/i;

interface ParsedRow {
  line: number;
  firstName: string | null;
  lastName: string | null;
  phone: string | null;
  email: string | null;
  instagram: string | null;
  tags: string[];
  consent: MarketingChannel[];
}

interface Problem {
  line: number;
  reason: string;
}

function mapColumns(header: string[]) {
  const columns = new Map<Field, number>();
  const ignored: string[] = [];
  header.forEach((raw, index) => {
    const name = raw.trim().toLowerCase();
    const field = FIELDS.find((f) => HEADERS[f].test(name) && !columns.has(f));
    if (field) columns.set(field, index);
    else if (name) ignored.push(raw.trim().slice(0, 40));
  });
  return { columns, ignored };
}

function readTable(csv: string): string[][] {
  try {
    return parseCsv(csv, { maxRows: MAX_ROWS + 1 });
  } catch (error) {
    if (error instanceof CsvError) throw Errors.badRequest(error.message);
    throw error;
  }
}

function readRows(csv: string, extraTag: string | undefined) {
  const [header, ...body] = readTable(csv);
  if (!header || body.length === 0) throw Errors.badRequest('The file has no contacts in it');
  const { columns, ignored } = mapColumns(header);
  if (!columns.has('phone') && !columns.has('email')) {
    throw Errors.badRequest(
      'No phone or email column found. The first row must name the columns, e.g. name, phone, email, consent.',
    );
  }

  const rows: ParsedRow[] = [];
  const problems: Problem[] = [];
  const seen = new Set<string>();
  body.forEach((cells, index) => {
    const line = index + 2; // 1-based, after the header
    // Our own export protects cells with a leading apostrophe; take it off again.
    const get = (field: Field) =>
      (cells[columns.get(field) ?? -1] ?? '')
        .trim()
        .replace(/^'(?=[=+\-@])/, '')
        .slice(0, 200);
    const rawPhone = get('phone').split(/ ::: |[;,/]/)[0]!; // Google puts several numbers in one cell
    const phone = normalizePhone(rawPhone);
    const parsedEmail = emailSchema.safeParse(get('email'));
    const email = parsedEmail.success ? parsedEmail.data : null;
    if (!phone && !email) {
      problems.push({
        line,
        reason:
          rawPhone || get('email')
            ? 'The phone number or email is not valid'
            : 'There is no phone number or email',
      });
      return;
    }
    if ((phone && seen.has(phone)) || (email && seen.has(email))) {
      problems.push({ line, reason: 'The same person is in the file twice' });
      return;
    }
    if (phone) seen.add(phone);
    if (email) seen.add(email);

    const named = get('name') ? splitName(get('name')) : { firstName: null, lastName: null };
    const tags = [extraTag ?? '', ...get('tags').split(/[,;|]/)].flatMap((tag) => {
      const parsed = tagSchema.safeParse(tag);
      return parsed.success ? [parsed.data] : [];
    });
    rows.push({
      line,
      firstName: (get('firstName') || (named.firstName ?? '')).slice(0, 60) || null,
      lastName: (get('lastName') || (named.lastName ?? '')).slice(0, 60) || null,
      phone,
      email,
      instagram: /^@?([A-Za-z0-9._]{1,30})$/.exec(get('instagram'))?.[1] ?? null,
      tags: [...new Set(tags)].slice(0, 20),
      consent: MARKETING_CHANNELS.filter(
        (channel) => YES.test(get(`consent${channel}`)) && (channel === 'EMAIL' ? email : phone),
      ),
    });
  });
  return { rows, problems, columns: [...columns.keys()], ignored, total: body.length };
}

type ContactIndex = Map<string, Contact>;

const findExisting = (row: ParsedRow, contacts: ContactIndex) =>
  (row.phone ? contacts.get(row.phone) : undefined) ?? (row.email ? contacts.get(row.email) : undefined);

/** Contacts already in the database, by phone and by email. */
async function loadExisting(rows: ParsedRow[]): Promise<ContactIndex> {
  const existing = await prisma.contact.findMany({
    where: {
      OR: [
        { phone: { in: rows.flatMap((r) => r.phone ?? []) } },
        { email: { in: rows.flatMap((r) => r.email ?? []) } },
      ],
    },
  });
  const index: ContactIndex = new Map();
  for (const contact of existing) {
    if (contact.phone) index.set(contact.phone, contact);
    if (contact.email) index.set(contact.email, contact);
  }
  return index;
}

const consentKey = (row: ParsedRow, channel: MarketingChannel) => `${row.line}:${channel}`;

/** People in this file SNS must not message again, whatever the file says. */
async function blockedConsents(rows: ParsedRow[], contacts: ContactIndex): Promise<Set<string>> {
  const wanted = rows.flatMap((row) =>
    row.consent.map((channel) => ({
      row,
      channel,
      hash: destinationHash(channel, channel === 'EMAIL' ? row.email! : row.phone!),
    })),
  );
  const [suppressed, answers] = await Promise.all([
    prisma.suppressedDestination.findMany({ where: { hash: { in: wanted.map((w) => w.hash) } } }),
    // The newest answer per person and channel: `distinct` keeps the first row of the ordering.
    prisma.consentRecord.findMany({
      where: { contactId: { in: [...new Set([...contacts.values()].map((c) => c.id))] } },
      orderBy: { createdAt: 'desc' },
      distinct: ['contactId', 'channel'],
      select: { contactId: true, channel: true, granted: true },
    }),
  ]);
  const suppressedHashes = new Set(suppressed.map((s) => s.hash));
  const saidNo = new Set(answers.filter((a) => !a.granted).map((a) => `${a.contactId}:${a.channel}`));
  return new Set(
    wanted
      .filter(({ row, channel, hash }) => {
        const contact = findExisting(row, contacts);
        return suppressedHashes.has(hash) || (contact && saidNo.has(`${contact.id}:${channel}`));
      })
      .map(({ row, channel }) => consentKey(row, channel)),
  );
}

const IMPORT_WORDING =
  'Imported from a contact list by SNS staff, who confirmed that this person agreed to get SNS messages.';

export async function importContacts(
  actorId: string,
  csv: string,
  options: ImportOptions,
  meta: RequestMeta,
) {
  const { rows, problems, columns, ignored, total } = readRows(csv, options.tag);
  const contacts = await loadExisting(rows);
  const blocked = await blockedConsents(rows, contacts);

  const creates: Prisma.ContactCreateManyInput[] = [];
  const updates: { id: string; data: Prisma.ContactUpdateInput }[] = [];
  const consents: { row: ParsedRow; channel: MarketingChannel }[] = [];
  let unchanged = 0;
  for (const row of rows) {
    const contact = findExisting(row, contacts);
    if (!contact) {
      creates.push({
        phone: row.phone,
        email: row.email,
        firstName: row.firstName,
        lastName: row.lastName,
        instagramHandle: row.instagram,
        tags: row.tags,
        source: 'IMPORT',
      });
    } else {
      const tags = [...new Set([...contact.tags, ...row.tags])].slice(0, 20);
      const data: Prisma.ContactUpdateInput = {
        ...(!contact.firstName && row.firstName ? { firstName: row.firstName, lastName: row.lastName } : {}),
        ...(!contact.phone && row.phone && !contacts.has(row.phone) ? { phone: row.phone } : {}),
        ...(!contact.email && row.email && !contacts.has(row.email) ? { email: row.email } : {}),
        ...(!contact.instagramHandle && row.instagram ? { instagramHandle: row.instagram } : {}),
        ...(tags.length > contact.tags.length ? { tags } : {}),
      };
      if (Object.keys(data).length > 0) updates.push({ id: contact.id, data });
      else unchanged++;
    }
    if (!options.consentConfirmed) continue;
    for (const channel of row.consent) {
      // Said no before, or already said yes: nothing to record.
      if (blocked.has(consentKey(row, channel)) || contact?.[CONSENT_FLAG[channel]]) continue;
      consents.push({ row, channel });
    }
  }

  const consentCount = (channel: MarketingChannel) => consents.filter((c) => c.channel === channel).length;
  const result = {
    dryRun: options.dryRun,
    rows: total,
    added: creates.length,
    updated: updates.length,
    unchanged,
    skipped: problems.length,
    problems: problems.slice(0, MAX_PROBLEMS),
    consent: {
      whatsapp: consentCount('WHATSAPP'),
      email: consentCount('EMAIL'),
      sms: consentCount('SMS'),
    },
    /** Marked yes in the file, but they said no to SNS before (or asked to be deleted). */
    keptOptedOut: blocked.size,
    consentNeedsConfirmation: !options.consentConfirmed && rows.some((r) => r.consent.length > 0),
    columns,
    ignoredColumns: ignored,
  };
  if (options.dryRun) return result;

  for (let i = 0; i < creates.length; i += CHUNK) {
    await prisma.contact.createMany({ data: creates.slice(i, i + CHUNK), skipDuplicates: true });
  }
  for (const { id, data } of updates) await prisma.contact.update({ where: { id }, data });
  if (consents.length > 0) {
    const saved = await loadExisting(rows);
    const records = consents.flatMap(({ row, channel }) => {
      const contact = findExisting(row, saved);
      if (!contact) return [];
      return [
        {
          contactId: contact.id,
          channel,
          granted: true,
          source: 'csv-import',
          wording: IMPORT_WORDING,
          ip: meta.ip,
        },
      ];
    });
    for (let i = 0; i < records.length; i += CHUNK) {
      await prisma.consentRecord.createMany({ data: records.slice(i, i + CHUNK) });
    }
  }
  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: 'audience.import',
    entityType: 'Contact',
    after: {
      rows: result.rows,
      added: result.added,
      updated: result.updated,
      skipped: result.skipped,
      consent: result.consent,
      consentConfirmed: options.consentConfirmed,
      keptOptedOut: result.keptOptedOut,
    },
    meta,
  });
  return result;
}

// ── Export ──

const EXPORT_HEADER = [
  'First name',
  'Last name',
  'Phone',
  'Email',
  'Instagram',
  'Tags',
  'WhatsApp consent',
  'Email consent',
  'SMS consent',
  'Parties attended',
  'Tickets',
  'Spent (NGN)',
  'Loyalty tier',
  'Source',
  'Added',
];

/** "+234 803 123 4567": readable, and Excel doesn't turn it into 2.34803E+12. */
export function spacedPhone(phone: string | null): string {
  return phone ? (parsePhoneNumberFromString(phone)?.formatInternational() ?? phone) : '';
}

export async function exportContacts(
  actorId: string,
  segmentId: string | undefined,
  meta: RequestMeta,
  now = new Date(),
): Promise<{ csv: string; count: number }> {
  const where = await contactFilter({ segmentId }, now);
  const ids = (
    await prisma.$queryRaw<{ id: string }[]>`
      SELECT c."id" FROM "Contact" c WHERE ${where} ORDER BY c."createdAt", c."id"`
  ).map((r) => r.id);

  const rows: CsvValue[][] = [];
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK);
    const [contacts, stats] = await Promise.all([
      prisma.contact.findMany({
        where: { id: { in: chunk } },
        include: { loyaltyAccount: { include: { tier: { select: { name: true } } } } },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      }),
      statsFor(chunk),
    ]);
    for (const c of contacts) {
      const s = stats.get(c.id)!;
      rows.push([
        c.firstName,
        c.lastName,
        spacedPhone(c.phone),
        c.email,
        c.instagramHandle,
        c.tags.join('; '),
        c.marketingWhatsapp,
        c.marketingEmail,
        c.marketingSms,
        s.partiesAttended,
        s.tickets,
        (s.spentKobo / 100).toFixed(2),
        c.loyaltyAccount?.tier?.name,
        c.source,
        c.createdAt.toISOString().slice(0, 10),
      ]);
    }
  }
  await writeAudit({
    actor: { type: 'USER', userId: actorId },
    action: 'audience.export',
    entityType: segmentId ? 'Segment' : 'Contact',
    ...(segmentId ? { entityId: segmentId } : {}),
    after: { contacts: rows.length },
    meta,
  });
  await alertHost('AUDIENCE_EXPORT', `${rows.length} contacts were downloaded with their phone numbers.`);
  return { csv: toCsv(EXPORT_HEADER, rows), count: rows.length };
}
