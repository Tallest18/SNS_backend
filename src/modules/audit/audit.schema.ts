import { z } from 'zod';

export const auditQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  /** Opaque cursor: the id of the last row of the previous page. */
  cursor: z.uuid().optional(),
  action: z.string().max(100).optional(),
  /** "order." matches order.refund, order.comp... (the activity screen's filter). */
  actionPrefix: z
    .string()
    .regex(/^[a-z_-]{2,40}\.$/)
    .optional(),
  entityType: z.string().max(100).optional(),
  entityId: z.string().max(100).optional(),
  actorUserId: z.uuid().optional(),
});

export const securityEventQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.uuid().optional(),
  type: z.string().max(100).optional(),
  severity: z.enum(['INFO', 'WARN', 'CRITICAL']).optional(),
});
