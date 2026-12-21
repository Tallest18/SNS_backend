/**
 * Background jobs.
 *
 * - With Redis (staging/production, or Docker locally): jobs go to a BullMQ queue and the separate
 *   worker process (src/worker.ts) runs them, with retries and exponential backoff.
 * - Without Redis (local dev without Docker): jobs run inline in the API process.
 * - In tests: jobs are only RECORDED, so tests can assert what would have been sent.
 *
 * Job payloads that contain secrets (e.g. OTP codes) are sealed with AES-256-GCM before queueing.
 */
import { Queue } from 'bullmq';
import { config } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { createRedisConnection } from '../lib/redis.js';

export type HostAlertKind =
  | 'NEW_DEVICE_LOGIN'
  | 'ACCOUNT_LOCKED'
  | 'TOKEN_THEFT'
  | 'RECOVERY_CODE_USED'
  | 'STAFF_CHANGE'
  | 'SALES_PAUSED'
  | 'SALES_RESUMED'
  | 'PAYMENT_FLAGGED'
  | 'PAYMENT_OVERRIDE'
  | 'REFUND'
  | 'CHARGEBACK'
  | 'COMP_TICKETS'
  | 'WEBHOOK_MISSING'
  | 'PAYMENTS_DOWN'
  | 'SCAN_FRAUD'
  | 'AUDIENCE_EXPORT'
  | 'DATA_DELETION'
  | 'BROADCAST'
  | 'SALES_MILESTONE'
  | 'TIER_SOLD_OUT'
  | 'PHOTO_REMOVAL'
  | 'PARTNER_ENQUIRY';

export interface JobPayloads {
  'host-alert': { kind: HostAlertKind; message: string };
  /** Sealed { channel, destination, code, contactId }. */
  'send-otp': { sealed: string };
  'cleanup-auth': Record<string, never>;
  /** Release one order's 15-minute hold if it still isn't paid. */
  'expire-order': { orderId: string };
  /** Every minute: expire overdue holds (safety net for missed delayed jobs). */
  'sweep-orders': Record<string, never>;
  /** Send tickets on WhatsApp (+ email). `ticketIds` limits it to some tickets (resend / transfer). */
  'deliver-tickets': {
    orderId: string;
    ticketIds?: string[];
    reason: 'purchase' | 'resend' | 'transfer' | 'comp';
    /** Delivery retries only resend the tickets that failed. */
    attempt?: number;
  };
  /** Message everyone still waiting for a party (the host pressed "Notify waitlist"). */
  'notify-waitlist': { eventId: string; message: 'ON_SALE' | 'SPOTS_OPEN' };
  /** A ticket from this order was scanned in: a referral that brought it now counts. */
  'referral-checkin': { orderId: string };
  /** A ticket was scanned in: remember when this person last came. */
  'ticket-checked-in': { ticketId: string };
  /** Send the next batch of a broadcast; re-queues itself until everyone has been messaged. */
  'send-broadcast': { broadcastId: string };
  /** Award the points a paid order earns (Phase 7). */
  'loyalty-order': { orderId: string };
  /** Hourly: award points for paid orders whose job was lost. */
  'sweep-loyalty': Record<string, never>;
  /** A photo was hidden or shown again: lock or unlock the file itself at Cloudinary. */
  'photo-privacy': { photoId: string };
  /** Every minute: scheduled broadcasts, reminders, thank-yous, early access and photo notices. */
  'sweep-messages': Record<string, never>;
}

export interface EnqueueOptions {
  /** Run no earlier than this many milliseconds from now. */
  delayMs?: number;
}

export type JobName = keyof JobPayloads;

export const QUEUE_NAME = 'sns-jobs';

export interface RecordedJob<N extends JobName = JobName> {
  name: N;
  data: JobPayloads[N];
  options: EnqueueOptions;
}

interface JobDispatcher {
  enqueue<N extends JobName>(name: N, data: JobPayloads[N], options?: EnqueueOptions): Promise<void>;
  close(): Promise<void>;
}

class BullMqDispatcher implements JobDispatcher {
  private queue: Queue | undefined;

  private getQueue(): Queue {
    if (!this.queue) {
      const connection = createRedisConnection('queue');
      if (!connection) throw new Error('REDIS_URL is not configured');
      this.queue = new Queue(QUEUE_NAME, {
        connection,
        defaultJobOptions: {
          attempts: 5,
          backoff: { type: 'exponential', delay: 2_000 },
          removeOnComplete: { count: 1_000 },
          removeOnFail: { count: 5_000 },
        },
      });
    }
    return this.queue;
  }

  async enqueue<N extends JobName>(
    name: N,
    data: JobPayloads[N],
    options: EnqueueOptions = {},
  ): Promise<void> {
    await this.getQueue().add(name, data, options.delayMs ? { delay: options.delayMs } : undefined);
  }

  async close(): Promise<void> {
    await this.queue?.close();
  }
}

class InlineDispatcher implements JobDispatcher {
  async enqueue<N extends JobName>(
    name: N,
    data: JobPayloads[N],
    options: EnqueueOptions = {},
  ): Promise<void> {
    // Imported lazily: processors depend on services that themselves enqueue jobs.
    const { runJob } = await import('./handlers.js');
    const run = () => {
      runJob(name, data).catch((err: unknown) => logger.error({ err, job: name }, 'inline job failed'));
    };
    if (options.delayMs) setTimeout(run, options.delayMs).unref();
    else setImmediate(run);
  }

  async close(): Promise<void> {}
}

class RecordingDispatcher implements JobDispatcher {
  readonly jobs: RecordedJob[] = [];

  async enqueue<N extends JobName>(
    name: N,
    data: JobPayloads[N],
    options: EnqueueOptions = {},
  ): Promise<void> {
    this.jobs.push({ name, data, options } as RecordedJob);
  }

  async close(): Promise<void> {}
}

const recorder = new RecordingDispatcher();

function chooseDispatcher(): JobDispatcher {
  if (config.isTest) return recorder;
  if (process.env.REDIS_URL) return new BullMqDispatcher();
  logger.warn('REDIS_URL not set: background jobs will run inline in the API process (dev only)');
  return new InlineDispatcher();
}

const dispatcher = chooseDispatcher();

export function enqueue<N extends JobName>(
  name: N,
  data: JobPayloads[N],
  options?: EnqueueOptions,
): Promise<void> {
  return dispatcher.enqueue(name, data, options);
}

export function closeJobs(): Promise<void> {
  return dispatcher.close();
}

/** Test helpers. */
export function getRecordedJobs<N extends JobName>(name?: N): RecordedJob<N>[] {
  return recorder.jobs.filter((job) => !name || job.name === name) as RecordedJob<N>[];
}

export function clearRecordedJobs(): void {
  recorder.jobs.length = 0;
}
