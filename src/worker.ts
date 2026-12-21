/**
 * Background worker process: runs BullMQ jobs (ticket delivery, WhatsApp/email sends, host alerts,
 * reservation expiry, broadcasts, reminders, cleanup...).
 *
 * Run separately from the API in production (`npm run start:worker` in backend/; `npm run worker` locally).
 * Without REDIS_URL (local dev without Docker) jobs run inline in the API, so this exits.
 */
import './instrument.js';
import * as Sentry from '@sentry/node';
import { Queue, Worker } from 'bullmq';
import { APP_TIMEZONE } from './config/constants.js';
import { env } from './config/env.js';
import { runJob } from './jobs/handlers.js';
import { QUEUE_NAME, type JobName, type JobPayloads } from './jobs/queue.js';
import { logger } from './lib/logger.js';
import { prisma } from './lib/prisma.js';
import { closeRedisConnections, createRedisConnection } from './lib/redis.js';

async function main() {
  const workerConnection = createRedisConnection('queue');
  const schedulerConnection = createRedisConnection('queue');
  if (!env.REDIS_URL || !workerConnection || !schedulerConnection) {
    logger.info('REDIS_URL not set: jobs run inline inside the API process. Worker not needed; exiting.');
    return;
  }

  const worker = new Worker(
    QUEUE_NAME,
    async (job) => {
      await runJob(job.name as JobName, job.data as JobPayloads[JobName]);
    },
    { connection: workerConnection, concurrency: 5 },
  );
  worker.on('failed', (job, err) => {
    logger.error({ err, job: job?.name, jobId: job?.id, attempts: job?.attemptsMade }, 'job failed');
    if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) Sentry.captureException(err);
  });

  // Recurring jobs.
  const queue = new Queue(QUEUE_NAME, { connection: schedulerConnection });
  await queue.upsertJobScheduler(
    'cleanup-auth-daily',
    { pattern: '0 3 * * *', tz: APP_TIMEZONE },
    { name: 'cleanup-auth', data: {} },
  );
  // Safety net behind the per-order expiry job: releases lapsed holds and catches missed webhooks.
  await queue.upsertJobScheduler(
    'sweep-orders-minutely',
    { every: 60_000 },
    { name: 'sweep-orders', data: {} },
  );
  // Scheduled broadcasts, party reminders (24h / 3h before), thank-yous, early access, photo notices.
  await queue.upsertJobScheduler(
    'sweep-messages-minutely',
    { every: 60_000 },
    { name: 'sweep-messages', data: {} },
  );

  // Safety net: points for paid orders whose own job was lost.
  await queue.upsertJobScheduler(
    'sweep-loyalty-hourly',
    { every: 60 * 60_000 },
    { name: 'sweep-loyalty', data: {} },
  );

  logger.info('SNS worker started');

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'worker shutting down');
    await worker.close();
    await queue.close();
    await Promise.allSettled([prisma.$disconnect(), closeRedisConnections()]);
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err: unknown) => {
  logger.fatal({ err }, 'worker crashed');
  process.exit(1);
});
