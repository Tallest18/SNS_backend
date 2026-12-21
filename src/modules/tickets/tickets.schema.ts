import { z } from 'zod';
import { personNameSchema, phoneSchema } from '../../lib/common-schemas.js';

export const ticketIdParamsSchema = z.object({ id: z.uuid() });

export const ticketLinkQuerySchema = z.object({
  k: z.string().regex(/^[A-Za-z0-9_-]{24}$/, 'Invalid ticket link'),
});

export const verifyQuerySchema = z.object({
  code: z.string().trim().min(5).max(20),
});

export const transferSchema = z.object({ name: personNameSchema, phone: phoneSchema }).strict();
