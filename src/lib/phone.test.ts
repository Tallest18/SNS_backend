import { describe, expect, it } from 'vitest';
import { maskEmail, maskPhone, normalizePhone, whatsappLink } from './phone.js';

describe('normalizePhone (E.164)', () => {
  it.each([
    ['08031234567', '+2348031234567'],
    ['0803 123 4567', '+2348031234567'],
    ['0803-123-4567', '+2348031234567'],
    ['8031234567', '+2348031234567'],
    ['2348031234567', '+2348031234567'],
    ['+2348031234567', '+2348031234567'],
    ['+234 803 123 4567', '+2348031234567'],
    ['+234 (0) 803 123 4567', '+2348031234567'],
    ['002348031234567', '+2348031234567'],
    ['  09051234567  ', '+2349051234567'],
    ['07061234567', '+2347061234567'],
    ['08141234567', '+2348141234567'],
    ['+44 7911 123456', '+447911123456'],
    ['+1 (415) 555-2671', '+14155552671'],
  ])('%s → %s', (input, expected) => {
    expect(normalizePhone(input)).toBe(expected);
  });

  it.each([
    [''],
    ['   '],
    ['12345'],
    ['0803123456'], // one digit short
    ['080312345678'], // one digit too many
    ['not a number'],
    ['+999 123 456 789'],
    ['0'.repeat(40)],
  ])('rejects %j', (input) => {
    expect(normalizePhone(input)).toBeNull();
  });

  it('rejects non-strings', () => {
    expect(normalizePhone(null)).toBeNull();
    expect(normalizePhone(undefined)).toBeNull();
  });
});

describe('masking for staff views and logs', () => {
  it('masks phone numbers', () => {
    expect(maskPhone('+2348034524521')).toBe('+234 803 *** 4521');
    expect(maskPhone('+447911123456')).toBe('+44 791 *** 3456');
    expect(maskPhone(null)).toBe('***');
    expect(maskPhone('garbage')).toBe('***');
  });

  it('masks emails', () => {
    expect(maskEmail('tolu.adeyemi@gmail.com')).toBe('to***@gmail.com');
    expect(maskEmail('a@b.co')).toBe('a***@b.co');
    expect(maskEmail('nope')).toBe('***');
  });
});

describe('whatsappLink', () => {
  it('builds a wa.me link with a pre-filled message', () => {
    expect(whatsappLink('+2348031234567', 'Hi SNS! Tickets for Wet & Wild?')).toBe(
      'https://wa.me/2348031234567?text=Hi%20SNS!%20Tickets%20for%20Wet%20%26%20Wild%3F',
    );
  });
});
