/** Ticket QR signatures and capability keys (Section 3A.2): forged or tampered QRs never verify. */
import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  currentStep,
  formatTicketCode,
  isValidOrderAccessKey,
  isValidTicketViewKey,
  newOrderReference,
  newTicketCode,
  normaliseTicketCode,
  orderAccessKey,
  ROTATING_STEP_SECONDS,
  signTicketToken,
  ticketPublicKeyBase64,
  ticketViewKey,
  verifyTicketToken,
} from './ticket-token.js';

const ticket = {
  id: '3f6c2a1e-8b7d-4c5e-9f0a-1b2c3d4e5f60',
  eventId: 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d',
  tokenVersion: 3,
};

describe('ticket QR tokens', () => {
  it('round-trips a static token without any personal data', () => {
    const token = signTicketToken(ticket);
    expect(token).toMatch(/^S1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(token.length).toBeLessThan(160); // small enough for a dense-but-scannable QR
    expect(verifyTicketToken(token)).toEqual({
      ...{ ticketId: ticket.id, eventId: ticket.eventId },
      tokenVersion: 3,
      kind: 'static',
      step: 0,
    });
  });

  it('rejects a token whose payload was edited (e.g. a different ticket or version)', () => {
    const [prefix, payload, signature] = signTicketToken(ticket).split('.') as [string, string, string];
    const bytes = Buffer.from(payload, 'base64url');
    bytes.writeUInt32BE(4, 34); // bump tokenVersion
    expect(verifyTicketToken(`${prefix}.${bytes.toString('base64url')}.${signature}`)).toBeNull();
    const other = Buffer.from(payload, 'base64url');
    other[5] = other[5]! ^ 0xff; // change the ticket id
    expect(verifyTicketToken(`${prefix}.${other.toString('base64url')}.${signature}`)).toBeNull();
  });

  it('rejects a token signed with any other key (nobody can mint tickets)', () => {
    const attacker = generateKeyPairSync('ed25519').privateKey;
    const [prefix, payload] = signTicketToken(ticket).split('.') as [string, string];
    const forged = sign(null, Buffer.from(payload, 'base64url'), attacker).toString('base64url');
    expect(verifyTicketToken(`${prefix}.${payload}.${forged}`)).toBeNull();
  });

  it('rejects junk without throwing', () => {
    for (const junk of [
      '',
      'S1.',
      'S1.a.b',
      'S2.' + 'A'.repeat(56) + '.' + 'A'.repeat(86),
      'x'.repeat(5000),
    ]) {
      expect(verifyTicketToken(junk)).toBeNull();
    }
    expect(verifyTicketToken(null as unknown as string)).toBeNull();
  });

  it('rotating tokens expire after about a minute, so screenshots stop working', () => {
    const now = Date.UTC(2027, 0, 19, 21, 0, 0);
    const token = signTicketToken(ticket, 'rotating', now);
    expect(verifyTicketToken(token, now)?.kind).toBe('rotating');
    expect(verifyTicketToken(token, now + ROTATING_STEP_SECONDS * 1000)).not.toBeNull();
    expect(verifyTicketToken(token, now + 3 * ROTATING_STEP_SECONDS * 1000)).toBeNull();
    expect(verifyTicketToken(token, now - 3 * ROTATING_STEP_SECONDS * 1000)).toBeNull();
    expect(currentStep(now)).toBe(Math.floor(now / 30_000));
  });

  it('publishes a 32-byte public key for offline scanners', () => {
    expect(Buffer.from(ticketPublicKeyBase64, 'base64')).toHaveLength(32);
  });
});

describe('capability keys', () => {
  it('a ticket link key stops working when the ticket is transferred (version bump)', () => {
    const key = ticketViewKey(ticket);
    expect(key).toHaveLength(24);
    expect(isValidTicketViewKey(ticket, key)).toBe(true);
    expect(isValidTicketViewKey({ ...ticket, tokenVersion: 4 }, key)).toBe(false);
    expect(isValidTicketViewKey({ ...ticket, id: ticket.eventId }, key)).toBe(false);
    expect(isValidTicketViewKey(ticket, key.slice(0, 23) + (key.endsWith('A') ? 'B' : 'A'))).toBe(false);
    expect(isValidTicketViewKey(ticket, '')).toBe(false);
  });

  it('an order access key only opens its own order, and differs from ticket keys', () => {
    const key = orderAccessKey({ id: ticket.id });
    expect(isValidOrderAccessKey({ id: ticket.id }, key)).toBe(true);
    expect(isValidOrderAccessKey({ id: ticket.eventId }, key)).toBe(false);
    expect(key).not.toBe(ticketViewKey({ id: ticket.id, tokenVersion: 0 }));
  });
});

describe('codes', () => {
  it('generates unguessable references and readable ticket codes', () => {
    const refs = new Set(Array.from({ length: 500 }, newOrderReference));
    expect(refs.size).toBe(500);
    for (const ref of refs) expect(ref).toMatch(/^SNS-[A-Z0-9]{16}$/);
    const code = newTicketCode();
    expect(code).toMatch(/^[A-Z0-9]{10}$/);
    expect(formatTicketCode(code)).toBe(`${code.slice(0, 5)}-${code.slice(5)}`);
    expect(normaliseTicketCode(` ${formatTicketCode(code).toLowerCase()} `)).toBe(code);
  });
});
