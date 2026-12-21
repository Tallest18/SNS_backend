/**
 * Runs once before the API test suite: creates the test database if needed and applies all
 * migrations to it. Refuses to touch any database whose name doesn't contain "test".
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const apiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function prismaCliPath(): string {
  const require = createRequire(import.meta.url);
  const pkgJsonPath = require.resolve('prisma/package.json');
  const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as { bin: string | Record<string, string> };
  const bin = typeof pkg.bin === 'string' ? pkg.bin : (pkg.bin.prisma ?? 'build/index.js');
  return path.join(path.dirname(pkgJsonPath), bin);
}

export default async function setup(): Promise<void> {
  const raw = process.env.SNS_TEST_DATABASE_URL;
  if (!raw) throw new Error('SNS_TEST_DATABASE_URL is not set (see vitest.config.ts)');
  const url = new URL(raw);
  const dbName = decodeURIComponent(url.pathname.slice(1));
  if (!/^[A-Za-z0-9_]+$/.test(dbName) || !dbName.toLowerCase().includes('test')) {
    throw new Error(
      `Refusing to run tests against database "${dbName}": the test database name must contain "test".`,
    );
  }

  const adminUrl = new URL(url);
  adminUrl.pathname = '/postgres';
  const client = new pg.Client({ connectionString: adminUrl.toString() });
  try {
    await client.connect();
  } catch (error) {
    throw new Error(
      `Cannot connect to PostgreSQL at ${url.host}. Start it with "docker compose up -d" ` +
        `(or "npm run db:local" in backend/ without Docker). Original error: ${(error as Error).message}`,
    );
  }
  const exists = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
  if (exists.rowCount === 0) {
    // Identifier validated above (letters, digits, underscore only).
    await client.query(`CREATE DATABASE "${dbName}"`);
  }
  await client.end();

  execFileSync(process.execPath, [prismaCliPath(), 'migrate', 'deploy'], {
    cwd: apiRoot,
    // MIGRATION_DATABASE_URL is cleared so a value in .env can never point migrations elsewhere.
    env: { ...process.env, DATABASE_URL: url.toString(), MIGRATION_DATABASE_URL: '' },
    stdio: 'pipe',
  });
}
