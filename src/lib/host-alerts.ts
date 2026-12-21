/**
 * Real-time WhatsApp alerts to the host (Section 3A.5). Alerts are queued, so they never slow down
 * or break the request that triggered them. Messages contain no PII beyond masked values.
 */
import { config } from '../config/env.js';
import { enqueue, type HostAlertKind } from '../jobs/queue.js';
import { logger } from './logger.js';
import { sendMessage } from './messaging.js';

const LABELS: Record<HostAlertKind, string> = {
  NEW_DEVICE_LOGIN: 'New device login',
  ACCOUNT_LOCKED: 'Account locked',
  TOKEN_THEFT: 'Possible stolen session',
  RECOVERY_CODE_USED: '2FA recovery code used',
  STAFF_CHANGE: 'Staff change',
  SALES_PAUSED: 'Ticket sales PAUSED',
  SALES_RESUMED: 'Ticket sales resumed',
  PAYMENT_FLAGGED: 'Payment FLAGGED (no tickets issued)',
  PAYMENT_OVERRIDE: 'Manual payment override',
  REFUND: 'Refund',
  CHARGEBACK: 'Chargeback / payment reversed',
  COMP_TICKETS: 'Free (comp) tickets issued',
  WEBHOOK_MISSING: 'Paystack webhook did not arrive',
  PAYMENTS_DOWN: 'Online checkout is FAILING',
  SCAN_FRAUD: 'Suspicious scans at the door',
  AUDIENCE_EXPORT: 'Guest list downloaded',
  DATA_DELETION: 'Data deletion request',
  BROADCAST: 'Broadcast',
  SALES_MILESTONE: 'Sales milestone 🎉',
  TIER_SOLD_OUT: 'Sold out 🔥',
  PHOTO_REMOVAL: 'Photo removal request',
  PARTNER_ENQUIRY: 'New enquiry 💼',
};

/** Good news: no "if this wasn't expected" warning. */
const GOOD_NEWS: ReadonlySet<HostAlertKind> = new Set([
  'SALES_MILESTONE',
  'TIER_SOLD_OUT',
  'PARTNER_ENQUIRY',
]);

export async function alertHost(kind: HostAlertKind, message: string): Promise<void> {
  if (!config.hostAlertPhone) {
    logger.warn({ kind }, 'HOST_ALERT_PHONE not set: host alert not sent');
    return;
  }
  try {
    await enqueue('host-alert', { kind, message });
  } catch (error) {
    logger.error({ err: error, kind }, 'failed to queue host alert');
  }
}

/** Called by the job handler. */
export async function deliverHostAlert(kind: HostAlertKind, message: string): Promise<void> {
  if (!config.hostAlertPhone) return;
  await sendMessage({
    channel: 'WHATSAPP',
    to: config.hostAlertPhone,
    purpose: 'HOST_ALERT',
    text:
      `🔔 SNS alert: ${LABELS[kind]}\n${message}` +
      (GOOD_NEWS.has(kind) ? '' : "\n\nIf this wasn't expected, open the admin dashboard → Security."),
    // WhatsApp template parameters can't contain line breaks.
    template: {
      kind: 'alert',
      params: [`${LABELS[kind]}: ${message}`.replace(/\s*\n+\s*/g, ' · ').slice(0, 1000)],
    },
  });
}
