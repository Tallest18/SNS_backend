// Local PostgreSQL WITHOUT Docker (fallback for machines where Docker isn't available).
//
//   npm run db:local        → starts PostgreSQL 17 on 127.0.0.1:5432 and keeps running (Ctrl+C to stop)
//   npm run db:local:stop   → stops it (use this if the terminal was closed without Ctrl+C)
//
// Uses the `embedded-postgres` package (downloads official binaries for your OS on npm install).
// Data lives in backend/.local-db (git-ignored). Credentials match docker-compose.yml and
// .env.example, and the `sns` + `sns_test` databases are created on first start.
// Docker Compose remains the recommended setup; this is a convenience for local development only.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const databaseDir = path.resolve(here, '../.local-db/pg17');
const port = Number(process.env.LOCAL_PG_PORT ?? 5432);

/** pg_ctl from the embedded-postgres binaries installed for this OS. */
function pgCtlPath() {
  const base = path.resolve(here, '../node_modules/@embedded-postgres');
  const exe = process.platform === 'win32' ? 'pg_ctl.exe' : 'pg_ctl';
  for (const dir of existsSync(base) ? readdirSync(base) : []) {
    const candidate = path.join(base, dir, 'native', 'bin', exe);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('pg_ctl not found: run npm install in backend/ first');
}

function isRunning() {
  if (!existsSync(path.join(databaseDir, 'PG_VERSION'))) return false;
  // pg_ctl status: exit 0 = running, 3 = not running.
  return spawnSync(pgCtlPath(), ['status', '-D', databaseDir], { stdio: 'ignore' }).status === 0;
}

if (process.argv.includes('--stop')) {
  if (!isRunning()) {
    console.log('Local PostgreSQL is not running.');
  } else {
    execFileSync(pgCtlPath(), ['stop', '-D', databaseDir, '-m', 'fast'], { stdio: 'inherit' });
  }
  process.exit(0);
}

if (isRunning()) {
  console.log(
    `Local PostgreSQL is already running on 127.0.0.1:${port}. Stop it with: npm run db:local:stop`,
  );
  process.exit(0);
}

// Imported only now: the package registers exit hooks that would complain about the early exits above.
const { default: EmbeddedPostgres } = await import('embedded-postgres');

const pg = new EmbeddedPostgres({
  databaseDir,
  user: 'sns',
  password: 'sns_local_dev_password',
  port,
  persistent: true,
  // UTF-8 like Docker / Neon / Supabase. Without this, Windows defaults to WIN1252 and rejects ₦, emoji, etc.
  initdbFlags: ['--encoding=UTF8', '--locale=C'],
  onLog: () => {},
});

if (!existsSync(path.join(databaseDir, 'PG_VERSION'))) {
  console.log(`initialising a new local database in ${databaseDir}`);
  await pg.initialise();
}

await pg.start();
for (const name of ['sns', 'sns_test']) {
  try {
    await pg.createDatabase(name);
    console.log(`created database "${name}"`);
  } catch {
    // already exists
  }
}
console.log(`PostgreSQL 17 running on 127.0.0.1:${port} (user "sns"). Press Ctrl+C to stop.`);

const stop = async () => {
  await pg.stop();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
setInterval(() => {}, 1 << 30);
