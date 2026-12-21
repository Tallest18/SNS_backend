/**
 * "Do this only once" markers (table OnceKey). Automated messages claim their key before sending,
 * so a retried job, a second worker or a restart never messages anyone twice.
 */
import { prisma, type Db } from './prisma.js';

/** True for exactly one caller per key. */
export async function claimOnce(key: string, db: Db = prisma): Promise<boolean> {
  const { count } = await db.onceKey.createMany({ data: [{ key }], skipDuplicates: true });
  return count === 1;
}

/** Gives a claim back after a failed send, so the next run tries again. */
export async function releaseOnce(key: string, db: Db = prisma): Promise<void> {
  await db.onceKey.deleteMany({ where: { key } });
}
