import { z } from 'zod';
import { emailSchema, personNameSchema, phoneSchema } from '../../lib/common-schemas.js';

export const ORDER_STATUSES = [
  'PENDING',
  'PAID',
  'FLAGGED',
  'CANCELLED',
  'EXPIRED',
  'REFUNDED',
  'PARTIALLY_REFUNDED',
] as const;

export const orderListQuerySchema = z.object({
  eventId: z.uuid().optional(),
  status: z.enum(ORDER_STATUSES).optional(),
  comp: z.enum(['true', 'false']).optional(),
  q: z.string().trim().min(2).max(80).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.uuid().optional(),
});

export const orderIdParamsSchema = z.object({ id: z.uuid() });

const reason = z.string().trim().min(10, 'Write a short reason (at least 10 characters)').max(500);

export const refundSchema = z.object({ reason }).strict();

/** Owner-only manual override: a written reason is mandatory and goes to the audit log + host alert. */
export const overrideSchema = z.object({ reason }).strict();

export const compSchema = z
  .object({
    eventId: z.uuid(),
    tierId: z.uuid(),
    quantity: z.number().int().min(1).max(10),
    name: personNameSchema,
    phone: phoneSchema,
    email: z.preprocess((v) => (v === '' || v === null ? undefined : v), emailSchema.optional()),
    reason,
  })
  .strict();

export type OrderListQuery = z.infer<typeof orderListQuerySchema>;
export type CompInput = z.infer<typeof compSchema>;
