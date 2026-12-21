import { z } from 'zod';
import { ASSIGNABLE_ROLES } from '../../config/roles.js';
import { emailSchema, personNameSchema, phoneSchema } from '../../lib/common-schemas.js';

/** OWNER is deliberately not assignable through the API. */
export const staffCreateSchema = z.object({
  email: emailSchema,
  name: personNameSchema,
  role: z.enum(ASSIGNABLE_ROLES),
  phone: phoneSchema.optional(),
});
export type StaffCreateInput = z.infer<typeof staffCreateSchema>;

export const staffUpdateSchema = z
  .object({
    name: personNameSchema.optional(),
    role: z.enum(ASSIGNABLE_ROLES).optional(),
    status: z.enum(['ACTIVE', 'DISABLED']).optional(),
    phone: phoneSchema.nullable().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' });
export type StaffUpdateInput = z.infer<typeof staffUpdateSchema>;

export const staffIdParamsSchema = z.object({ id: z.uuid() });
