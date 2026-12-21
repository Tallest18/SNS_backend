import { z } from 'zod';

/** 22 characters of ticket id + a 24-character key only we can make. */
export const feedbackTokenParamsSchema = z.object({
  token: z.string().regex(/^[A-Za-z0-9_-]{46}$/, 'This link is not complete'),
});

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((v) => (v === '' ? null : v))
    .nullable()
    .default(null);

export const feedbackSchema = z
  .object({
    rating: z.number().int().min(1).max(5),
    comment: optionalText(600),
    /** The name shown with the comment if it goes on the website. */
    displayName: optionalText(40),
    /** Unticked by default: may SNS show this on the website? */
    allowPublic: z.boolean().default(false),
  })
  .strict();
export type FeedbackInput = z.infer<typeof feedbackSchema>;

export const testimonialListQuerySchema = z.object({
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED']).default('PENDING'),
  eventId: z.uuid().optional(),
});
export type TestimonialListQuery = z.infer<typeof testimonialListQuerySchema>;

export const testimonialParamsSchema = z.object({ id: z.uuid() });
export const testimonialDecisionSchema = z.object({ status: z.enum(['APPROVED', 'REJECTED']) }).strict();
