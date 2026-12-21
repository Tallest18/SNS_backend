import { z } from 'zod';

const venueFields = {
  name: z.string().trim().min(2).max(100),
  /** Full address: only shown publicly according to each event's reveal rule. */
  address: z.string().trim().min(5).max(300),
  /** Public hint shown before the reveal, e.g. "Ikeja". */
  area: z.string().trim().max(80).nullable().optional(),
  city: z.string().trim().min(2).max(60).optional(),
  mapUrl: z
    .url({ protocol: /^https$/, message: 'Map links must start with https://' })
    .max(500)
    .nullable()
    .optional(),
  notes: z.string().trim().max(1000).nullable().optional(),
};

export const venueCreateSchema = z.object(venueFields);
export type VenueCreateInput = z.infer<typeof venueCreateSchema>;

export const venueUpdateSchema = z
  .object(venueFields)
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to update' });
export type VenueUpdateInput = z.infer<typeof venueUpdateSchema>;

export const venueIdParamsSchema = z.object({ id: z.uuid() });
