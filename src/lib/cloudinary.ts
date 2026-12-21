/**
 * Cloudinary signed uploads (Section 3A.4 "File uploads: signed Cloudinary uploads only, admin-only.
 * Check file type and size. Strip EXIF/location data").
 *
 * Flow:
 *  1. An admin asks the API for a signature. The API picks a random public_id in our folder and signs
 *     (public_id, allowed_formats, timestamp). The browser can only upload THAT image, as an image.
 *  2. The browser uploads the file straight to Cloudinary (our servers never handle the bytes).
 *  3. When the admin saves the event, the API re-checks the image with Cloudinary's Admin API
 *     (exists, right folder, JPG/PNG/WebP, size and dimensions) before attaching it.
 *  4. The stored URL is a transformed delivery URL (f_auto,q_auto). Cloudinary strips metadata
 *     (EXIF, GPS location) from transformed images.
 *
 * No SDK: the signing algorithm is small and documented, which keeps dependencies (and disk) down.
 */
import { createHash } from 'node:crypto';
import { config, env } from '../config/env.js';
import { randomToken } from './crypto.js';
import { Errors } from './errors.js';

export const FLYER_FOLDER = 'sns/flyers';
export const FLYER_FORMATS = ['jpg', 'png', 'webp'] as const;
export const FLYER_MAX_BYTES = 10 * 1024 * 1024;
export const FLYER_MIN_SIDE = 400;
const PUBLIC_ID_PATTERN = /^sns\/flyers\/[A-Za-z0-9_-]{8,64}$/;

/** Logos (site logo, sponsor logos): Admin → Settings. Small, PNG/WebP/JPG. */
export const BRAND_FOLDER = 'sns/brand';
export const BRAND_IMAGE_RULES = {
  folder: BRAND_FOLDER,
  formats: ['png', 'webp', 'jpg'] as readonly string[],
  maxBytes: 5 * 1024 * 1024,
  minSide: 48,
  label: 'Logos',
};

/**
 * Cloudinary's signature: SHA-1 of the alphabetically sorted "key=value" pairs joined with "&",
 * immediately followed by the API secret.
 */
export function signCloudinaryParams(params: Record<string, string | number>, apiSecret: string): string {
  const toSign = Object.keys(params)
    .filter((key) => params[key] !== '' && params[key] !== undefined)
    .sort()
    .map((key) => `${key}=${params[key]}`)
    .join('&');
  return createHash('sha1')
    .update(toSign + apiSecret)
    .digest('hex');
}

export function requireCloudinary() {
  if (
    !config.cloudinaryEnabled ||
    !env.CLOUDINARY_CLOUD_NAME ||
    !env.CLOUDINARY_API_KEY ||
    !env.CLOUDINARY_API_SECRET
  ) {
    throw Errors.unavailable(
      'Image uploads are not set up yet. Add the CLOUDINARY_* settings to the backend environment.',
    );
  }
  return {
    cloudName: env.CLOUDINARY_CLOUD_NAME,
    apiKey: env.CLOUDINARY_API_KEY,
    apiSecret: env.CLOUDINARY_API_SECRET,
  };
}

export interface FlyerUploadSignature {
  uploadUrl: string;
  cloudName: string;
  apiKey: string;
  timestamp: number;
  publicId: string;
  allowedFormats: string;
  signature: string;
  maxBytes: number;
}

export function createFlyerUploadSignature(now = Date.now()): FlyerUploadSignature {
  return createUploadSignature(FLYER_FOLDER, FLYER_FORMATS, FLYER_MAX_BYTES, now);
}

/** A one-off signature for ONE image in `folder` (the browser can't pick another name or folder). */
export function createUploadSignature(
  folder: string,
  formats: readonly string[],
  maxBytes: number,
  now = Date.now(),
): FlyerUploadSignature {
  const { cloudName, apiKey, apiSecret } = requireCloudinary();
  const timestamp = Math.floor(now / 1000);
  const publicId = `${folder}/${randomToken(12)}`;
  const allowedFormats = formats.join(',');
  return {
    uploadUrl: `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`,
    cloudName,
    apiKey,
    timestamp,
    publicId,
    allowedFormats,
    signature: signCloudinaryParams(
      { allowed_formats: allowedFormats, public_id: publicId, timestamp },
      apiSecret,
    ),
    maxBytes,
  };
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
let fetchImpl: FetchLike = (input, init) => fetch(input, init);

/** Tests swap in a fake Cloudinary. */
export function setCloudinaryFetch(next: FetchLike): void {
  fetchImpl = next;
}

/** Every call to Cloudinary's API goes through here: fixed host, short timeout, one error message. */
async function callCloudinary(path: string, init: RequestInit = {}): Promise<Response> {
  const { cloudName } = requireCloudinary();
  try {
    return await fetchImpl(`https://api.cloudinary.com/v1_1/${cloudName}/${path}`, {
      ...init,
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw Errors.unavailable('Could not reach Cloudinary. Please try again.');
  }
}

/** Cloudinary's Admin API (reads): key and secret as Basic auth, server to server only. */
export function cloudinaryAdminGet(path: string): Promise<Response> {
  const { apiKey, apiSecret } = requireCloudinary();
  const auth = Buffer.from(`${apiKey}:${apiSecret}`).toString('base64');
  return callCloudinary(path, { headers: { Authorization: `Basic ${auth}` } });
}

/** Cloudinary's Upload API (upload, rename, destroy): the parameters are signed here, on the server. */
export function cloudinaryPost(
  action: 'image/upload' | 'image/rename' | 'image/destroy',
  params: Record<string, string | number>,
  /** Sent but not signed (Cloudinary's rule for `file`). */
  file?: string,
): Promise<Response> {
  const { apiKey, apiSecret } = requireCloudinary();
  const signed = { ...params, timestamp: Math.floor(Date.now() / 1000) };
  const body = new FormData();
  for (const [key, value] of Object.entries(signed)) body.set(key, String(value));
  body.set('api_key', apiKey);
  body.set('signature', signCloudinaryParams(signed, apiSecret));
  if (file) body.set('file', file);
  return callCloudinary(action, { method: 'POST', body });
}

/** Transformed delivery URL: modern format + compression, metadata stripped. */
export function flyerDeliveryUrl(publicId: string, cloudName: string): string {
  return `https://res.cloudinary.com/${cloudName}/image/upload/f_auto,q_auto/${publicId}`;
}

export interface VerifiedFlyer {
  publicId: string;
  url: string;
  width: number;
  height: number;
}

/** Confirms an uploaded flyer with Cloudinary's Admin API before it is attached to an event. */
export async function verifyFlyerUpload(publicId: string): Promise<VerifiedFlyer> {
  const { cloudName } = requireCloudinary();
  if (!PUBLIC_ID_PATTERN.test(publicId))
    throw Errors.badRequest('That image was not uploaded through SNS admin');

  const response = await cloudinaryAdminGet(`resources/image/upload/${publicId}`);
  if (response.status === 404)
    throw Errors.badRequest('The uploaded image was not found. Please upload it again.');
  if (!response.ok) throw Errors.unavailable('Could not check the image with Cloudinary. Please try again.');

  const resource = (await response.json()) as {
    public_id?: string;
    format?: string;
    bytes?: number;
    width?: number;
    height?: number;
  };
  if (resource.public_id !== publicId) throw Errors.badRequest('Image check failed');
  if (!resource.format || !(FLYER_FORMATS as readonly string[]).includes(resource.format)) {
    throw Errors.badRequest('Flyers must be JPG, PNG or WebP images');
  }
  if (!resource.bytes || resource.bytes > FLYER_MAX_BYTES) {
    throw Errors.badRequest('Flyers must be 10 MB or smaller');
  }
  if (!resource.width || !resource.height || Math.min(resource.width, resource.height) < FLYER_MIN_SIDE) {
    throw Errors.badRequest(`Flyers must be at least ${FLYER_MIN_SIDE}px on each side`);
  }
  return {
    publicId,
    url: flyerDeliveryUrl(publicId, cloudName),
    width: resource.width,
    height: resource.height,
  };
}

/** Confirms an uploaded logo (Settings) the same way as a flyer: our folder, right type, size and shape. */
export async function verifyBrandImage(publicId: string): Promise<VerifiedFlyer> {
  const { cloudName } = requireCloudinary();
  const rules = BRAND_IMAGE_RULES;
  if (!new RegExp(`^${rules.folder}/[A-Za-z0-9_-]{8,64}$`).test(publicId)) {
    throw Errors.badRequest('That image was not uploaded through SNS admin');
  }
  const response = await cloudinaryAdminGet(`resources/image/upload/${publicId}`);
  if (response.status === 404)
    throw Errors.badRequest('The uploaded image was not found. Please upload it again.');
  if (!response.ok) throw Errors.unavailable('Could not check the image with Cloudinary. Please try again.');
  const resource = (await response.json()) as {
    public_id?: string;
    format?: string;
    bytes?: number;
    width?: number;
    height?: number;
  };
  if (resource.public_id !== publicId) throw Errors.badRequest('Image check failed');
  if (!resource.format || !rules.formats.includes(resource.format)) {
    throw Errors.badRequest(`${rules.label} must be PNG, WebP or JPG images`);
  }
  if (!resource.bytes || resource.bytes > rules.maxBytes)
    throw Errors.badRequest(`${rules.label} must be 5 MB or smaller`);
  if (!resource.width || !resource.height || Math.min(resource.width, resource.height) < rules.minSide) {
    throw Errors.badRequest(`${rules.label} must be at least ${rules.minSide}px on each side`);
  }
  return {
    publicId,
    url: flyerDeliveryUrl(publicId, cloudName),
    width: resource.width,
    height: resource.height,
  };
}
