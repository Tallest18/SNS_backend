/**
 * Request schemas for the auth module. The backend's Zod schemas are the source of truth for
 * validation; the frontend mirrors the form-level rules in frontend/src/lib/validators.ts.
 */
import { z } from 'zod';
import { emailSchema, newPasswordSchema, phoneSchema, sixDigitCodeSchema } from '../../lib/common-schemas.js';

// ───────────── Staff (Owner / Admin / Door staff / Promoter) ─────────────

export const loginSchema = z.object({
  email: emailSchema,
  // No policy checks on login: just bound the length (argon2 DoS protection).
  password: z.string().min(1).max(128),
});
export type LoginInput = z.infer<typeof loginSchema>;

/** Recovery codes look like "K7M4Q-2XD9P"; accept lower-case and a missing dash. */
export const recoveryCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .transform((v) => v.replace(/[\s-]/g, ''))
  .pipe(z.string().regex(/^[A-Z2-9]{10}$/, 'Invalid recovery code'));

export const mfaVerifySchema = z
  .object({
    mfaToken: z.string().min(20).max(2048),
    code: sixDigitCodeSchema.optional(),
    recoveryCode: recoveryCodeSchema.optional(),
  })
  .refine((v) => Boolean(v.code) !== Boolean(v.recoveryCode), {
    message: 'Provide either a 6-digit code or a recovery code',
  });
export type MfaVerifyInput = z.infer<typeof mfaVerifySchema>;

export const enrollStartSchema = z.object({
  enrollmentToken: z.string().min(20).max(2048),
});

export const enrollConfirmSchema = z.object({
  enrollmentToken: z.string().min(20).max(2048),
  code: sixDigitCodeSchema,
});

export const totpCodeBodySchema = z.object({ code: sixDigitCodeSchema });

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: newPasswordSchema,
});
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;

export const acceptInviteSchema = z.object({
  token: z.string().min(20).max(256),
  password: newPasswordSchema,
});

// ───────────── Attendees (one-time password by WhatsApp / SMS / email) ─────────────

export const otpRequestSchema = z.discriminatedUnion('channel', [
  z.object({
    channel: z.enum(['WHATSAPP', 'SMS']),
    phone: phoneSchema,
    turnstileToken: z.string().max(4096).optional(),
  }),
  z.object({
    channel: z.literal('EMAIL'),
    email: emailSchema,
    turnstileToken: z.string().max(4096).optional(),
  }),
]);
export type OtpRequestInput = z.infer<typeof otpRequestSchema>;

export const otpVerifySchema = z.discriminatedUnion('channel', [
  z.object({ channel: z.enum(['WHATSAPP', 'SMS']), phone: phoneSchema, code: sixDigitCodeSchema }),
  z.object({ channel: z.literal('EMAIL'), email: emailSchema, code: sixDigitCodeSchema }),
]);
export type OtpVerifyInput = z.infer<typeof otpVerifySchema>;
