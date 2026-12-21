import { prisma } from '../lib/prisma.js';

let resetSql: string | undefined;

/**
 * Empties every table between tests, in ONE statement (no interactive transaction, so no
 * transaction timeout on a slow machine).
 *
 * - DELETE, not TRUNCATE: test tables hold a handful of rows, and TRUNCATE creates new files for
 *   every table and index, which takes seconds per test on Windows.
 * - `SET LOCAL session_replication_role = replica` disables triggers (foreign-key checks and the
 *   AuditLog append-only guard) for this statement's transaction only. That needs a superuser,
 *   which the local/CI test database user is; the production app user must NOT be (SECURITY.md).
 */
export async function resetDatabase(): Promise<void> {
  if (!resetSql) {
    const rows = await prisma.$queryRaw<{ tablename: string }[]>`
      SELECT tablename FROM pg_tables
      WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
    const deletes = rows.map((r) => `DELETE FROM "public"."${r.tablename.replace(/"/g, '""')}";`).join(' ');
    resetSql = `DO $reset$ BEGIN SET LOCAL session_replication_role = 'replica'; ${deletes} END $reset$;`;
  }
  // Table names come from pg_catalog and are quoted above; there is no user input here.
  // eslint-disable-next-line no-restricted-properties
  await prisma.$executeRawUnsafe(resetSql);
}
