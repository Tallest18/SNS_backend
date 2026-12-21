import { describe, expect, it } from 'vitest';
import { staffCreateSchema } from '../staff/staff.schema.js';
import { mfaVerifySchema, otpRequestSchema } from './auth.schema.js';
import { emailSchema, newPasswordSchema, phoneSchema } from '../../lib/common-schemas.js';

describe('auth and staff schemas', () => {
  it('normalises emails', () => {
    expect(emailSchema.parse('  Tolu@Example.COM ')).toBe('tolu@example.com');
    expect(emailSchema.safeParse('not-an-email').success).toBe(false);
  });

  it('normalises phone numbers to E.164', () => {
    expect(phoneSchema.parse('0803 123 4567')).toBe('+2348031234567');
    expect(phoneSchema.safeParse('12345').success).toBe(false);
  });

  it('enforces the password policy', () => {
    expect(newPasswordSchema.safeParse('short').success).toBe(false);
    expect(newPasswordSchema.safeParse('aaaaaaaaaaaaaaaa').success).toBe(false);
    expect(newPasswordSchema.safeParse('wet-and-wild-2.0-party').success).toBe(true);
  });

  it('requires exactly one of code / recoveryCode for MFA', () => {
    const mfaToken = 'x'.repeat(40);
    expect(mfaVerifySchema.safeParse({ mfaToken }).success).toBe(false);
    expect(mfaVerifySchema.safeParse({ mfaToken, code: '123456' }).success).toBe(true);
    expect(mfaVerifySchema.safeParse({ mfaToken, code: '123456', recoveryCode: 'ABCDE-FGHJK' }).success).toBe(
      false,
    );
    const parsed = mfaVerifySchema.parse({ mfaToken, recoveryCode: 'abcde-fghjk' });
    expect(parsed.recoveryCode).toBe('ABCDEFGHJK');
  });

  it('OTP request needs a phone for WhatsApp/SMS and an email for EMAIL', () => {
    expect(otpRequestSchema.safeParse({ channel: 'WHATSAPP', phone: '08031234567' }).success).toBe(true);
    expect(otpRequestSchema.safeParse({ channel: 'WHATSAPP', email: 'a@b.co' }).success).toBe(false);
    expect(otpRequestSchema.safeParse({ channel: 'EMAIL', email: 'a@b.co' }).success).toBe(true);
  });

  it('never lets the API create another OWNER', () => {
    const base = { email: 'new@sns.test', name: 'New Person' };
    expect(staffCreateSchema.safeParse({ ...base, role: 'OWNER' }).success).toBe(false);
    expect(staffCreateSchema.safeParse({ ...base, role: 'ADMIN' }).success).toBe(true);
  });
});
