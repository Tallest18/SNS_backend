/**
 * Platform settings (Section 4.9): who pays the card fee, and which services are connected.
 *
 *  - Setting "fees": the default fee rule. A party can still set its own (Event.feeBearer).
 *    Changing it is a billing setting, so only the Owner can (`settings:billing`).
 *  - Integrations: on/off, test/live and "set or not" only. Key values never leave the server;
 *    the only key the browser ever sees is Paystack's public key, at checkout (Section 3A.4).
 */
import { z } from 'zod';
import { config, env } from '../../config/env.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { writeAudit } from '../../lib/audit.js';
import { maskPhone } from '../../lib/phone.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';

export const feesUpdateSchema = z.object({ feeBearer: z.enum(['BUYER', 'HOST']) }).strict();
export type FeesUpdateInput = z.infer<typeof feesUpdateSchema>;

export async function getFees(): Promise<{ feeBearer: 'BUYER' | 'HOST' }> {
  const row = await prisma.setting.findUnique({ where: { key: 'fees' } });
  const stored = (row?.value ?? {}) as { feeBearer?: unknown };
  return { feeBearer: stored.feeBearer === 'HOST' ? 'HOST' : 'BUYER' };
}

export async function updateFees(actorId: string, input: FeesUpdateInput, meta: RequestMeta) {
  const before = await getFees();
  await prisma.$transaction(async (tx) => {
    const value = { feeBearer: input.feeBearer } as Prisma.InputJsonValue;
    await tx.setting.upsert({
      where: { key: 'fees' },
      create: { key: 'fees', value, updatedById: actorId },
      update: { value, updatedById: actorId },
    });
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: 'settings.fees',
        entityType: 'Setting',
        entityId: 'fees',
        before,
        after: input,
        meta,
      },
      tx,
    );
  });
  return getFees();
}

const set = (value: string | undefined) => Boolean(value);

/** What's connected. Booleans and modes only: never a key, token or secret. */
export function integrationStatus() {
  const live = env.MESSAGING_PROVIDER === 'live';
  return {
    payments: {
      paystack: config.paystackEnabled,
      mode: config.paystackEnabled ? (config.paystackTestMode ? 'test' : 'live') : null,
      webhookIpAllowlist: config.paystackWebhookIps.length > 0,
    },
    messaging: {
      provider: env.MESSAGING_PROVIDER,
      whatsapp: live && set(env.WHATSAPP_ACCESS_TOKEN) && set(env.WHATSAPP_PHONE_NUMBER_ID),
      whatsappWebhook: set(env.WHATSAPP_APP_SECRET) && set(env.WHATSAPP_VERIFY_TOKEN),
      templates: {
        ticket: set(env.WHATSAPP_TICKET_TEMPLATE),
        otp: set(env.WHATSAPP_OTP_TEMPLATE),
        alert: set(env.WHATSAPP_ALERT_TEMPLATE),
        waitlist: set(env.WHATSAPP_WAITLIST_TEMPLATE),
        reminder: set(env.WHATSAPP_REMINDER_TEMPLATE),
        thanks: set(env.WHATSAPP_THANKS_TEMPLATE),
        earlyAccess: set(env.WHATSAPP_EARLY_ACCESS_TEMPLATE),
        photos: set(env.WHATSAPP_PHOTOS_TEMPLATE),
      },
      email: set(env.RESEND_API_KEY),
      emailWebhook: set(env.RESEND_WEBHOOK_SECRET),
      sms: set(env.TERMII_API_KEY),
    },
    media: { cloudinary: config.cloudinaryEnabled },
    security: {
      turnstile: config.turnstileEnabled,
      hostAlertsTo: config.hostAlertPhone ? maskPhone(config.hostAlertPhone) : null,
      sentry: set(env.SENTRY_DSN),
      redis: set(env.REDIS_URL),
      ticketSigningKey: set(env.TICKET_SIGNING_KEY),
    },
  };
}
