/**
 * Redis connections (rate-limit counters and BullMQ queues).
 *
 * Redis is REQUIRED in production (enforced in env.ts) so limits and jobs are shared by every API
 * instance. Locally it's optional: without REDIS_URL, rate limits are in-memory and jobs run inline.
 */
import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { logger } from './logger.js';

const connections: Redis[] = [];

/**
 * Creates a new connection. BullMQ workers need `maxRetriesPerRequest: null`; request-path
 * connections (rate limiting) use a small retry count so an outage fails fast instead of hanging.
 */
export function createRedisConnection(purpose: 'queue' | 'rate-limit'): Redis | null {
  if (!env.REDIS_URL) return null;
  const connection = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: purpose === 'queue' ? null : 2,
    enableReadyCheck: true,
    connectionName: `sns-api:${purpose}`,
  });
  connection.on('error', (err) => logger.error({ err, purpose }, 'redis connection error'));
  connections.push(connection);
  return connection;
}

let rateLimitConnection: Redis | null | undefined;
export function getRateLimitRedis(): Redis | null {
  if (rateLimitConnection === undefined) rateLimitConnection = createRedisConnection('rate-limit');
  return rateLimitConnection;
}

export async function pingRedis(): Promise<'ok' | 'disabled' | 'error'> {
  const redis = getRateLimitRedis();
  if (!redis) return 'disabled';
  try {
    return (await redis.ping()) === 'PONG' ? 'ok' : 'error';
  } catch {
    return 'error';
  }
}

export async function closeRedisConnections(): Promise<void> {
  await Promise.allSettled(connections.map((c) => c.quit()));
}
