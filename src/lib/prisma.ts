import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient, type Prisma } from '../generated/prisma/client.js';
import { env } from '../config/env.js';

/**
 * The single Prisma client for the process. Queries are parameterised by Prisma; raw SQL must use
 * the `$queryRaw` tagged template (enforced by ESLint).
 */
export const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: env.DATABASE_URL }),
});

/** A Prisma client or an interactive-transaction client. */
export type Db = typeof prisma | Prisma.TransactionClient;
