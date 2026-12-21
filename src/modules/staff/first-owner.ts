/**
 * The first Owner account on a new (production) database, without any demo data
 * (`npm run db:seed` adds demo parties and orders, so it must not be used there).
 * Run once after the first deploy: `npm run owner:create` (see README "Deployment").
 */
import { z } from 'zod';
import { writeAudit } from '../../lib/audit.js';
import { emailSchema, newPasswordSchema, personNameSchema } from '../../lib/common-schemas.js';
import { Errors } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import { hashPassword } from '../auth/password.js';

export const firstOwnerSchema = z.object({
  email: emailSchema,
  name: personNameSchema,
  password: newPasswordSchema,
});

/** Creates the Owner, or refuses if there already is one (there is only ever one). */
export async function createFirstOwner(input: z.input<typeof firstOwnerSchema>) {
  const data = firstOwnerSchema.parse(input);
  if (await prisma.user.findFirst({ where: { role: 'OWNER' }, select: { id: true } })) {
    throw Errors.conflict('There is already an Owner account');
  }
  if (await prisma.user.findUnique({ where: { email: data.email }, select: { id: true } })) {
    throw Errors.conflict('A staff account with that email already exists');
  }
  const passwordHash = await hashPassword(data.password);
  return prisma.$transaction(async (tx) => {
    const owner = await tx.user.create({
      data: {
        email: data.email,
        name: data.name,
        role: 'OWNER',
        status: 'ACTIVE',
        passwordHash,
        passwordChangedAt: new Date(),
      },
      select: { id: true, email: true, name: true },
    });
    await writeAudit(
      {
        actor: { type: 'SYSTEM' },
        action: 'staff.owner_created',
        entityType: 'User',
        entityId: owner.id,
        after: { email: owner.email, name: owner.name, role: 'OWNER' },
      },
      tx,
    );
    return owner;
  });
}
