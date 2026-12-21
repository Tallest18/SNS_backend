/**
 * Ticket QR tokens and capability links (Section 3A.2).
 *
 * QR token = "S1." + base64url(payload) + "." + base64url(Ed25519 signature)
 *   payload (42 bytes): format version, kind (0 static / 1 rotating), ticket id (16), event id (16),
 *   token version (uint32), 30-second time step (uint32; 0 for static).
 *
 * - The private key stays on the API. Scanners verify with the public key (offline in Phase 4), so
 *   nobody can mint a QR, but a valid signature alone never admits anyone: the ticket must exist,
 *   belong to the scanned event, be VALID and have the same token version (bumped on transfer).
 * - No personal data is ever in the QR.
 * - Rotating tokens (My tickets page) expire after about a minute, so screenshots stop working.
 *
 * Capability links: the WhatsApp/email ticket link carries an HMAC "view key" bound to the ticket id
 * and token version, so it stops working after a transfer. No database column needed.
 */
import { createPublicKey, sign, verify } from 'node:crypto';
import { ticketSigningKey } from '../config/env.js';
import { capability, isCapability } from './capability.js';
import { HUMAN_CODE_ALPHABET, randomFromAlphabet } from './crypto.js';

const PREFIX = 'S1.';
const FORMAT_VERSION = 1;
const PAYLOAD_BYTES = 42;
export const ROTATING_STEP_SECONDS = 30;
/** Accept the current step and one either side (clock skew + time to walk to the door). */
const ROTATING_STEP_TOLERANCE = 1;

const publicKey = createPublicKey(ticketSigningKey);

/** Raw 32-byte public key, base64: given to scanners so they can check signatures offline. */
export const ticketPublicKeyBase64 = (publicKey.export({ format: 'der', type: 'spki' }) as Buffer)
  .subarray(-32)
  .toString('base64');

export type TicketTokenKind = 'static' | 'rotating';

export interface TicketTokenClaims {
  ticketId: string;
  eventId: string;
  tokenVersion: number;
  kind: TicketTokenKind;
  step: number;
}

function uuidToBytes(uuid: string): Buffer {
  const hex = uuid.replace(/-/g, '');
  if (!/^[0-9a-f]{32}$/i.test(hex)) throw new Error('not a uuid');
  return Buffer.from(hex, 'hex');
}

function bytesToUuid(bytes: Buffer): string {
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function currentStep(now = Date.now()): number {
  return Math.floor(now / 1000 / ROTATING_STEP_SECONDS);
}

export function signTicketToken(
  ticket: { id: string; eventId: string; tokenVersion: number },
  kind: TicketTokenKind = 'static',
  now = Date.now(),
): string {
  const payload = Buffer.alloc(PAYLOAD_BYTES);
  payload.writeUInt8(FORMAT_VERSION, 0);
  payload.writeUInt8(kind === 'rotating' ? 1 : 0, 1);
  uuidToBytes(ticket.id).copy(payload, 2);
  uuidToBytes(ticket.eventId).copy(payload, 18);
  payload.writeUInt32BE(ticket.tokenVersion, 34);
  payload.writeUInt32BE(kind === 'rotating' ? currentStep(now) : 0, 38);
  const signature = sign(null, payload, ticketSigningKey);
  return `${PREFIX}${payload.toString('base64url')}.${signature.toString('base64url')}`;
}

export type TokenInspection =
  | { ok: true; claims: TicketTokenClaims }
  /** SIGNATURE: not made by us (or damaged). STALE: ours, but a rotating QR that has expired. */
  | { ok: false; reason: 'SIGNATURE' | 'STALE' };

/**
 * Checks the signature (and expiry, for rotating tokens). Never throws. The caller MUST still check
 * the ticket in the database (see tickets.service.ts and scan.service.ts).
 */
export function inspectTicketToken(token: string, now = Date.now()): TokenInspection {
  const bad = { ok: false, reason: 'SIGNATURE' } as const;
  if (typeof token !== 'string' || token.length > 300 || !token.startsWith(PREFIX)) return bad;
  const parts = token.slice(PREFIX.length).split('.');
  if (parts.length !== 2) return bad;
  const [payloadPart, signaturePart] = parts as [string, string];
  if (!/^[A-Za-z0-9_-]+$/.test(payloadPart) || !/^[A-Za-z0-9_-]+$/.test(signaturePart)) return bad;
  const payload = Buffer.from(payloadPart, 'base64url');
  const signature = Buffer.from(signaturePart, 'base64url');
  if (payload.length !== PAYLOAD_BYTES || signature.length !== 64) return bad;
  try {
    if (!verify(null, payload, publicKey, signature)) return bad;
  } catch {
    return bad;
  }
  if (payload.readUInt8(0) !== FORMAT_VERSION) return bad;
  const kindByte = payload.readUInt8(1);
  if (kindByte > 1) return bad;
  const kind: TicketTokenKind = kindByte === 1 ? 'rotating' : 'static';
  const step = payload.readUInt32BE(38);
  if (kind === 'static' && step !== 0) return bad;
  if (kind === 'rotating' && Math.abs(currentStep(now) - step) > ROTATING_STEP_TOLERANCE) {
    return { ok: false, reason: 'STALE' };
  }
  return {
    ok: true,
    claims: {
      ticketId: bytesToUuid(payload.subarray(2, 18)),
      eventId: bytesToUuid(payload.subarray(18, 34)),
      tokenVersion: payload.readUInt32BE(34),
      kind,
      step,
    },
  };
}

/** Same check, returning the claims or null. */
export function verifyTicketToken(token: string, now = Date.now()): TicketTokenClaims | null {
  const inspection = inspectTicketToken(token, now);
  return inspection.ok ? inspection.claims : null;
}

// ── Capability keys (HMAC, domain-separated; see capability.ts) ──

/** Key in the ticket link sent on WhatsApp/email. Dies when the ticket is transferred. */
export function ticketViewKey(ticket: { id: string; tokenVersion: number }): string {
  return capability('ticket-view', ticket.id, ticket.tokenVersion);
}

export function isValidTicketViewKey(ticket: { id: string; tokenVersion: number }, key: string): boolean {
  return isCapability(key, ticketViewKey(ticket));
}

/**
 * Key for the holder's "I'm pulling up" share card. It only opens the card (party, first name,
 * referral link), never the ticket or its QR, so a copied image link can't be used to get in.
 * Dies on transfer, like the view key.
 */
export function ticketShareKey(ticket: { id: string; tokenVersion: number }): string {
  return capability('ticket-share', ticket.id, ticket.tokenVersion);
}

export function isValidTicketShareKey(ticket: { id: string; tokenVersion: number }, key: string): boolean {
  return isCapability(key, ticketShareKey(ticket));
}

/** Given only to the browser that started checkout, so the success page can show its tickets. */
export function orderAccessKey(order: { id: string }): string {
  return capability('order-access', order.id);
}

export function isValidOrderAccessKey(order: { id: string }, key: string): boolean {
  return isCapability(key, orderAccessKey(order));
}

// ── Human-friendly codes ──

/** 10-character ticket code (≈ 2^49), shown as XXXXX-XXXXX, for /verify and door search. */
export function newTicketCode(): string {
  return randomFromAlphabet(10, HUMAN_CODE_ALPHABET);
}

export function formatTicketCode(code: string): string {
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

/** Normalises what a person typed ("abcde-fghij", spaces, lower case) into a stored code. */
export function normaliseTicketCode(input: string): string {
  return input.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** Order / payment reference: "SNS-" + 16 characters (≈ 2^79), unguessable. */
export function newOrderReference(): string {
  return `SNS-${randomFromAlphabet(16, HUMAN_CODE_ALPHABET)}`;
}
