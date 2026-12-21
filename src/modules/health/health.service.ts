import { prisma } from '../../lib/prisma.js';
import { pingRedis } from '../../lib/redis.js';

export interface HealthReport {
  healthy: boolean;
  checks: { database: 'ok' | 'error'; redis: 'ok' | 'disabled' | 'error' };
}

export async function checkHealth(): Promise<HealthReport> {
  let database: 'ok' | 'error' = 'ok';
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch {
    database = 'error';
  }
  const redis = await pingRedis();
  return { healthy: database === 'ok' && redis !== 'error', checks: { database, redis } };
}
