/**
 * Prisma CLI configuration (Prisma 7+).
 *
 * Loads backend/.env explicitly. The database URL may be empty during `prisma generate`
 * (e.g. postinstall in CI); migrate/seed commands then fail with a clear connection error.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadEnv } from 'dotenv';
import { defineConfig } from 'prisma/config';

const here = path.dirname(fileURLToPath(import.meta.url));
loadEnv({ path: path.join(here, '.env'), quiet: true });

export default defineConfig({
  schema: path.join(here, 'prisma', 'schema.prisma'),
  migrations: {
    path: path.join(here, 'prisma', 'migrations'),
    seed: 'tsx prisma/seed.ts',
  },
  datasource: {
    // Production: migrations run as the database owner (MIGRATION_DATABASE_URL), while the app itself
    // connects as a least-privilege user (DATABASE_URL). See SECURITY.md §9.
    url: process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL || '',
  },
});
