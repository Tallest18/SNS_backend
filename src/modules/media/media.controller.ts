import type { Request, Response } from 'express';
import {
  BRAND_IMAGE_RULES,
  createFlyerUploadSignature,
  createUploadSignature,
} from '../../lib/cloudinary.js';

/** Returns a one-off signature that lets the browser upload ONE flyer image to our Cloudinary folder. */
export function flyerSignature(_req: Request, res: Response) {
  res.set('Cache-Control', 'no-store');
  res.json(createFlyerUploadSignature());
}

/** One logo upload (site logo or a sponsor's), for Admin → Settings. */
export function brandSignature(_req: Request, res: Response) {
  res.set('Cache-Control', 'no-store');
  const { folder, formats, maxBytes } = BRAND_IMAGE_RULES;
  res.json(createUploadSignature(folder, formats, maxBytes));
}
