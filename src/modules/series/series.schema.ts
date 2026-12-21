import { z } from 'zod';
import { slugSchema } from '../events/events.schema.js';

export const seriesCreateSchema = z.object({
  slug: slugSchema,
  name: z.string().trim().min(2).max(60),
  description: z.string().trim().max(1000).optional(),
});
export type SeriesCreateInput = z.infer<typeof seriesCreateSchema>;
