/**
 * Creates the first Owner account on a new database (production included), with no demo data.
 *
 *   SEED_OWNER_EMAIL=host@example.com SEED_OWNER_PASSWORD='a long passphrase' npm run owner:create
 *
 * Uses the API's own environment (DATABASE_URL etc.). Refuses if an Owner already exists. The Owner
 * sets up 2FA on first sign-in. Remove SEED_OWNER_PASSWORD from the environment afterwards.
 */
import { createFirstOwner } from './modules/staff/first-owner.js';
import { prisma } from './lib/prisma.js';

async function main() {
  const owner = await createFirstOwner({
    email: process.env.SEED_OWNER_EMAIL ?? '',
    name: process.env.SEED_OWNER_NAME ?? 'SNS Host',
    password: process.env.SEED_OWNER_PASSWORD ?? '',
  });
  console.log(`Owner account created for ${owner.email}. Sign in at /admin/login and set up 2FA.`);
}

main()
  .catch((error: unknown) => {
    const issues = (error as { issues?: { path: unknown[]; message: string }[] }).issues;
    console.error(
      issues
        ? `Check SEED_OWNER_EMAIL / SEED_OWNER_NAME / SEED_OWNER_PASSWORD: ${issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`
        : error instanceof Error
          ? error.message
          : 'Could not create the Owner account',
    );
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
