import { z } from 'zod';
import { SLUG_PATTERN } from '../../lib/slug.js';

export const albumParamsSchema = z.object({ eventId: z.uuid() });
export const photoParamsSchema = z.object({ id: z.uuid() });
export const photoTagParamsSchema = z.object({ id: z.uuid(), contactId: z.uuid() });
export const gallerySlugParamsSchema = z.object({ slug: z.string().max(100).regex(SLUG_PATTERN) });

const altText = z
  .string()
  .trim()
  .max(200)
  .transform((v) => (v === '' ? null : v))
  .nullable();

export const albumUpdateSchema = z
  .object({ title: z.string().trim().min(2).max(120).optional(), isPublished: z.boolean().optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type AlbumUpdate = z.infer<typeof albumUpdateSchema>;

/** How many files the browser is about to upload. */
export const uploadSignaturesSchema = z.object({ count: z.number().int().min(1).max(50) }).strict();

export const photosAddSchema = z
  .object({
    photos: z
      .array(z.object({ publicId: z.string().max(120), alt: altText.optional() }).strict())
      .min(1)
      .max(50)
      .refine((list) => new Set(list.map((p) => p.publicId)).size === list.length, 'A photo is listed twice'),
  })
  .strict();
export type PhotosAdd = z.infer<typeof photosAddSchema>;

export const photoUpdateSchema = z
  .object({ alt: altText.optional(), isHidden: z.boolean().optional() })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update');
export type PhotoUpdate = z.infer<typeof photoUpdateSchema>;

export const photoTagSchema = z.object({ contactId: z.uuid() }).strict();
export const guestSearchQuerySchema = z.object({ q: z.string().trim().min(2).max(60) });

export const publicPhotosQuerySchema = z.object({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(60).default(48),
});

export const removalRequestSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .max(500)
      .transform((v) => (v === '' ? null : v))
      .nullable()
      .optional(),
    turnstileToken: z.string().max(4096).optional(),
  })
  .strict();

export const removalListQuerySchema = z.object({
  status: z.enum(['PENDING', 'COMPLETED', 'REJECTED']).default('PENDING'),
});

export const removalDecisionSchema = z
  .object({
    /** HIDE keeps the file for the host, DELETE wipes it, KEEP turns the request down. */
    decision: z.enum(['HIDE', 'DELETE', 'KEEP']),
  })
  .strict();
export type RemovalDecision = z.infer<typeof removalDecisionSchema>['decision'];
