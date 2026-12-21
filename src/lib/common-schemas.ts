import { z } from 'zod';
import { normalizePhone } from './phone.js';

/** Lower-cased, trimmed email. */
export const emailSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .pipe(z.email({ message: 'Enter a valid email address' }));

/** Any phone format a guest might type → E.164. */
export const phoneSchema = z
  .string()
  .max(32)
  .transform((value, ctx) => {
    const e164 = normalizePhone(value);
    if (!e164) {
      ctx.addIssue({ code: 'custom', message: 'Enter a valid WhatsApp / phone number' });
      return z.NEVER;
    }
    return e164;
  });

/** A person's display name. */
export const personNameSchema = z.string().trim().min(2).max(80);

/** New password policy: length beats complexity rules (NIST 800-63B). */
export const newPasswordSchema = z
  .string()
  .min(12, 'Use at least 12 characters')
  .max(128, 'Use at most 128 characters')
  .refine((value) => new Set(value).size >= 5, 'Password is too repetitive');

/** Six-digit code (TOTP or OTP). */
export const sixDigitCodeSchema = z
  .string()
  .trim()
  .regex(/^\d{6}$/, 'Enter the 6-digit code');

export const uuidSchema = z.uuid();

export const paginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.uuid().optional(),
});
