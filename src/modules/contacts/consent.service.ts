/**
 * Marketing consent (NDPA 2023, Section 3A.4). Every yes and every no is a ConsentRecord with its
 * source, wording, IP and time; nothing is ever overwritten. A database trigger copies the newest
 * answer per channel onto the contact, which is what segments and broadcasts filter on.
 *
 * Two strengths of "yes":
 *  - `recordConsent`: the person is known to be the one answering (signed in, paying, replying).
 *  - `grantFromForm`: an open form or an imported list, where anyone could type anyone's number. It
 *    can never undo a STOP, an unsubscribe or a data deletion.
 */
import { capability, isCapability } from '../../lib/capability.js';
import { env } from '../../config/env.js';
import { destinationHash } from '../../lib/messaging.js';
import { prisma, type Db } from '../../lib/prisma.js';
import { parseShortId, shortId } from '../../lib/short-id.js';

export const MARKETING_CHANNELS = ['WHATSAPP', 'EMAIL', 'SMS'] as const;
export type MarketingChannel = (typeof MARKETING_CHANNELS)[number];

/** The contact column that holds the current answer for each channel. */
export const CONSENT_FLAG = {
  WHATSAPP: 'marketingWhatsapp',
  EMAIL: 'marketingEmail',
  SMS: 'marketingSms',
} as const;

export interface ConsentInput {
  contactId: string;
  channel: MarketingChannel;
  granted: boolean;
  /** "checkout", "waitlist", "home-page", "csv-import", "whatsapp-stop", "unsubscribe-link"... */
  source: string;
  wording?: string | null;
  ip?: string | null;
}

export async function recordConsent(db: Db, input: ConsentInput): Promise<void> {
  await db.consentRecord.create({
    data: {
      contactId: input.contactId,
      channel: input.channel,
      granted: input.granted,
      source: input.source,
      wording: input.wording ?? null,
      ip: input.ip ?? null,
    },
  });
}

async function latest(db: Db, contactId: string, channel: MarketingChannel) {
  return db.consentRecord.findFirst({
    where: { contactId, channel },
    orderBy: { createdAt: 'desc' },
    select: { granted: true },
  });
}

/** They were asked and said no (or stopped). Not the same as never having been asked. */
export async function hasOptedOut(db: Db, contactId: string, channel: MarketingChannel): Promise<boolean> {
  return (await latest(db, contactId, channel))?.granted === false;
}

export async function isSuppressed(db: Db, channel: MarketingChannel, destination: string): Promise<boolean> {
  const row = await db.suppressedDestination.findUnique({
    where: { hash: destinationHash(channel, destination) },
    select: { hash: true },
  });
  return row !== null;
}

export async function suppress(
  db: Db,
  channel: MarketingChannel,
  destination: string,
  reason: string,
): Promise<void> {
  const hash = destinationHash(channel, destination);
  await db.suppressedDestination.createMany({ data: [{ hash, reason }], skipDuplicates: true });
}

/** A yes from an open form: recorded only if it doesn't contradict an earlier no. */
export async function grantFromForm(
  db: Db,
  input: Omit<ConsentInput, 'granted'> & { destination: string },
): Promise<boolean> {
  const { destination, ...consent } = input;
  if (await hasOptedOut(db, consent.contactId, consent.channel)) return false;
  if (await isSuppressed(db, consent.channel, destination)) return false;
  await recordConsent(db, { ...consent, granted: true });
  return true;
}

/** Stops marketing on the given channels. Safe to repeat: an existing no isn't recorded twice. */
export async function optOut(
  db: Db,
  contactId: string,
  channels: readonly MarketingChannel[],
  source: string,
  ip?: string | null,
): Promise<void> {
  for (const channel of channels) {
    if (await hasOptedOut(db, contactId, channel)) continue;
    await recordConsent(db, { contactId, channel, granted: false, source, ip: ip ?? null });
  }
}

// ── Unsubscribe links ──

const CHANNEL_CODE: Record<MarketingChannel, string> = { WHATSAPP: 'w', EMAIL: 'e', SMS: 's' };

const unsubscribeKey = (contactId: string) => capability('unsubscribe', contactId);

/** 46 characters: the contact's short id + a key only we can make. */
export function unsubscribeToken(contactId: string): string {
  return shortId(contactId) + unsubscribeKey(contactId);
}

/** The contact a token belongs to, or null if it wasn't made by us. */
export function contactFromUnsubscribeToken(token: string): string | null {
  const contactId = parseShortId(token.slice(0, 22));
  return contactId && isCapability(token.slice(22), unsubscribeKey(contactId)) ? contactId : null;
}

/** The page a person opens from an email or SMS. */
export function unsubscribeLink(contactId: string, channel: MarketingChannel): string {
  return new URL(`/u/${unsubscribeToken(contactId)}?c=${CHANNEL_CODE[channel]}`, env.WEB_BASE_URL).toString();
}

/** Called by Gmail / Yahoo when someone presses their own "Unsubscribe" button (RFC 8058). */
export function oneClickUnsubscribeUrl(contactId: string): string {
  return new URL(
    `/api/v1/public/unsubscribe/one-click?t=${unsubscribeToken(contactId)}`,
    env.API_BASE_URL,
  ).toString();
}

export async function unsubscribe(
  token: string,
  channel: MarketingChannel,
  source: string,
  ip: string,
): Promise<boolean> {
  const contactId = contactFromUnsubscribeToken(token);
  if (!contactId) return false;
  const contact = await prisma.contact.findUnique({ where: { id: contactId }, select: { id: true } });
  if (!contact) return false;
  await optOut(prisma, contactId, [channel], source, ip);
  return true;
}
