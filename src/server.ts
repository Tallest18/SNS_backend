/** HTTP server entry point. */
import './instrument.js';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { closeJobs, enqueue } from './jobs/queue.js';
import { logger } from './lib/logger.js';
import { prisma } from './lib/prisma.js';
import { closeRedisConnections } from './lib/redis.js';

const app = createApp();
const server = app.listen(env.PORT, () => {
  logger.info(`SNS API listening on ${env.API_BASE_URL} (docs: ${env.API_BASE_URL}/api/docs)`);
});

// Without Redis there is no worker, so the API runs the every-minute jobs itself (dev only).
const sweeper = env.REDIS_URL
  ? null
  : setInterval(() => {
      for (const job of ['sweep-orders', 'sweep-messages'] as const) {
        enqueue(job, {}).catch((err: unknown) => logger.error({ err, job }, 'sweep failed'));
      }
    }, 60_000);
sweeper?.unref();

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  server.close();
  if (sweeper) clearInterval(sweeper);
  await Promise.allSettled([closeJobs(), prisma.$disconnect(), closeRedisConnections()]);
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
