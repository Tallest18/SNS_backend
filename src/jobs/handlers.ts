/**
 * Job processors: one function per job name. Run by the worker (BullMQ) or inline in dev.
 */
import { ANALYTICS } from '../config/constants.js';
import { unsealJson } from '../lib/crypto.js';
import { enqueue, type JobName, type JobPayloads } from './queue.js';
import { logger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { deliverHostAlert } from '../lib/host-alerts.js';
import type { OtpDelivery } from '../modules/auth/otp.service.js';
import { otpMessageText } from '../modules/auth/otp.service.js';
import { sendMessage } from '../lib/messaging.js';
import { runBroadcastBatch, sweepBroadcasts } from '../modules/broadcasts/broadcasts.service.js';
import { pruneAnalytics } from '../modules/analytics/tracking.service.js';
import { setFileHidden } from '../modules/gallery/gallery-images.js';
import { awardCheckIn, awardOrder, awardReferral, sweepLoyalty } from '../modules/loyalty/points.service.js';
import {
  recordAttendance,
  sweepEarlyAccess,
  sweepPhotoNotices,
  sweepReminders,
  sweepThankYous,
} from '../modules/notifications/notifications.service.js';
import { expireOrder, sweepExpiredOrders } from '../modules/payments/payments.service.js';
import { confirmReferralForOrder } from '../modules/referrals/referrals.service.js';
import { deliverTickets } from '../modules/tickets/tickets.delivery.js';
import { sendWaitlistMessages } from '../modules/waitlist/waitlist.service.js';

type Processors = { [N in JobName]: (data: JobPayloads[N]) => Promise<void> };

const DAY_MS = 24 * 60 * 60 * 1000;

export const processors: Processors = {
  'host-alert': async ({ kind, message }) => {
    await deliverHostAlert(kind, message);
  },

  'send-otp': async ({ sealed }) => {
    const delivery = unsealJson<OtpDelivery>(sealed);
    await sendMessage({
      channel: delivery.channel,
      to: delivery.destination,
      purpose: 'OTP',
      subject: 'Your SNS login code',
      text: otpMessageText(delivery.code),
      ...(delivery.contactId ? { contactId: delivery.contactId } : {}),
      template: { kind: 'otp', params: [delivery.code] },
    });
  },

  'expire-order': async ({ orderId }) => {
    await expireOrder(orderId);
  },

  'sweep-orders': async () => {
    const expired = await sweepExpiredOrders();
    if (expired > 0) logger.info({ expired }, 'expired unpaid checkout holds');
  },

  'deliver-tickets': async (data) => {
    await deliverTickets(data);
  },

  'notify-waitlist': async ({ eventId, message }) => {
    const result = await sendWaitlistMessages(eventId, message);
    logger.info({ eventId, ...result }, 'waitlist messages sent');
  },

  'referral-checkin': async ({ orderId }) => {
    await confirmReferralForOrder(orderId);
    await awardReferral(orderId);
  },

  'ticket-checked-in': async ({ ticketId }) => {
    await recordAttendance(ticketId);
    await awardCheckIn(ticketId);
  },

  'loyalty-order': async ({ orderId }) => {
    await awardOrder(orderId);
  },

  'sweep-loyalty': async () => {
    const awarded = await sweepLoyalty();
    if (awarded > 0) logger.warn({ awarded }, 'awarded loyalty points that had been missed');
  },

  'photo-privacy': async ({ photoId }) => {
    const photo = await prisma.photo.findUnique({ where: { id: photoId } });
    if (photo) await setFileHidden(photo.publicId, photo.isHidden);
  },

  'send-broadcast': async ({ broadcastId }) => {
    const { more, waitMs } = await runBroadcastBatch(broadcastId);
    if (more) await enqueue('send-broadcast', { broadcastId }, { delayMs: waitMs });
  },

  'sweep-messages': async () => {
    const broadcasts = await sweepBroadcasts();
    const reminders = await sweepReminders();
    const thanks = await sweepThankYous();
    const earlyAccess = await sweepEarlyAccess();
    const photos = await sweepPhotoNotices();
    if (broadcasts.length + reminders + thanks + earlyAccess + photos > 0) {
      logger.info(
        { broadcasts: broadcasts.length, reminders, thanks, earlyAccess, photos },
        'automated messages',
      );
    }
  },

  /** Daily housekeeping: expired auth artefacts and old visit rows (ANALYTICS.keepDays). */
  'cleanup-auth': async () => {
    const now = Date.now();
    const [otps, refreshTokens] = await prisma.$transaction([
      prisma.otpChallenge.deleteMany({ where: { createdAt: { lt: new Date(now - 2 * DAY_MS) } } }),
      prisma.refreshToken.deleteMany({ where: { expiresAt: { lt: new Date(now - 7 * DAY_MS) } } }),
    ]);
    const visits = await pruneAnalytics(ANALYTICS.keepDays);
    logger.info({ otps: otps.count, refreshTokens: refreshTokens.count, visits }, 'daily cleanup done');
  },
};

export async function runJob<N extends JobName>(name: N, data: JobPayloads[N]): Promise<void> {
  const processor = processors[name] as (payload: JobPayloads[N]) => Promise<void>;
  await processor(data);
}
