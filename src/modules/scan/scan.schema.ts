import { z } from 'zod';
import { SCANNER } from '../../config/constants.js';

export const scanEventParamsSchema = z.object({ eventId: z.uuid() });

/** A QR token from the camera, or a ticket id picked from the manual search. Never both. */
const ticketRef = {
  token: z.string().trim().min(1).max(300).optional(),
  ticketId: z.uuid().optional(),
};
const exactlyOne = (value: { token?: string | undefined; ticketId?: string | undefined }) =>
  Boolean(value.token) !== Boolean(value.ticketId);

export const checkInSchema = z
  .object(ticketRef)
  .strict()
  .refine(exactlyOne, { message: 'Send the scanned QR or the ticket picked from search (one of them)' });
export type CheckInInput = z.infer<typeof checkInSchema>;

export const registerDeviceSchema = z
  .object({
    /** What the door team calls this phone, shown on "ALREADY USED … by Door 1". */
    label: z
      .string()
      .trim()
      .min(1, 'Give this phone a name, e.g. Door 1')
      .max(40)
      .regex(/^[\p{L}\p{N} .,'()#&-]+$/u, 'Use letters, numbers and spaces'),
  })
  .strict();

export const searchQuerySchema = z.object({ q: z.string().trim().min(2).max(80) });

export const syncSchema = z
  .object({
    scans: z
      .array(
        z
          .object({
            ...ticketRef,
            /** Made by the phone for each offline scan (UUID). Makes a retried sync harmless. */
            clientScanId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
            /** The phone's clock when it scanned. */
            scannedAt: z.iso.datetime({ offset: true }),
          })
          .strict()
          .refine(exactlyOne, { message: 'Each scan needs a QR or a ticket id' }),
      )
      .min(1)
      .max(SCANNER.syncBatch),
  })
  .strict();
export type SyncInput = z.infer<typeof syncSchema>;
