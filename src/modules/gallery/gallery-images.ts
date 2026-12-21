/**
 * Event photos on Cloudinary (Sections 3A.4 and 4.7).
 *
 * - Admins only, one signature per file. The signature fixes the file name (in this album's own
 *   folder), the allowed formats and the transformation, so a browser can't change any of them.
 * - The transformation runs BEFORE Cloudinary stores the image: it is resized, gets the SNS
 *   watermark and is saved as a new JPG. The original, with its EXIF and GPS data, is never kept.
 * - When photos are saved the API asks Cloudinary itself what was uploaded (type, size, dimensions).
 * - A hidden photo is moved to Cloudinary's "authenticated" type, so links people copied earlier stop
 *   working too. Admins still see it through a signed link.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { env } from '../../config/env.js';
import {
  cloudinaryAdminGet,
  cloudinaryPost,
  requireCloudinary,
  signCloudinaryParams,
} from '../../lib/cloudinary.js';
import { randomToken } from '../../lib/crypto.js';
import { Errors } from '../../lib/errors.js';
import { shortId } from '../../lib/short-id.js';

export const GALLERY_FORMATS = ['jpg', 'png', 'webp'] as const;
/** What the browser may send. It shrinks photos first, so this is only reached by odd files. */
export const GALLERY_MAX_BYTES = 10 * 1024 * 1024;
export const GALLERY_MAX_SIDE = 2400;
const GALLERY_MIN_SIDE = 200;
export const WATERMARK_ID = 'sns/brand/watermark';

/** Resize, put the SNS logo in the corner, save as a fresh JPG (no metadata). */
export const INCOMING_TRANSFORMATION = [
  `c_limit,h_${GALLERY_MAX_SIDE},w_${GALLERY_MAX_SIDE}`,
  `l_${WATERMARK_ID.replaceAll('/', ':')}`,
  'c_scale,fl_relative,w_0.18',
  'o_85',
  'fl_layer_apply,g_south_east,x_30,y_30',
  'q_88',
].join('/');

/** Every album has its own folder, so a photo can only be added to the album it was uploaded for. */
export const albumFolder = (albumId: string) => `sns/gallery/${shortId(albumId)}`;

const PUBLIC_ID_PATTERN = /^sns\/gallery\/[A-Za-z0-9_-]{22}\/[A-Za-z0-9_-]{16}$/;
export const isGalleryPublicId = (publicId: string) => PUBLIC_ID_PATTERN.test(publicId);

// ── The watermark ──

let watermarkReady = false;

/** Tests start from an empty Cloudinary. */
export function resetWatermark(): void {
  watermarkReady = false;
}

/** Puts the SNS logo in Cloudinary once, so the host has nothing to set up. */
async function ensureWatermark(): Promise<void> {
  if (watermarkReady) return;
  const found = await cloudinaryAdminGet(`resources/image/upload/${WATERMARK_ID}`);
  if (found.status === 404) {
    const png = await readFile(new URL('../../../assets/watermark.png', import.meta.url));
    const uploaded = await cloudinaryPost(
      'image/upload',
      { public_id: WATERMARK_ID, overwrite: 'true' },
      `data:image/png;base64,${png.toString('base64')}`,
    );
    if (!uploaded.ok) throw Errors.unavailable('Could not prepare the SNS watermark. Please try again.');
  } else if (!found.ok) {
    throw Errors.unavailable('Could not check the SNS watermark with Cloudinary. Please try again.');
  }
  watermarkReady = true;
}

// ── Uploading ──

export async function createUploadSignatures(albumId: string, count: number, now = Date.now()) {
  const { cloudName, apiKey, apiSecret } = requireCloudinary();
  await ensureWatermark();
  const params = {
    timestamp: Math.floor(now / 1000),
    allowed_formats: GALLERY_FORMATS.join(','),
    format: 'jpg',
    transformation: INCOMING_TRANSFORMATION,
  };
  return {
    uploadUrl: `https://api.cloudinary.com/v1_1/${cloudName}/image/upload`,
    apiKey,
    /** Sent with every file, exactly as signed. */
    params,
    maxBytes: GALLERY_MAX_BYTES,
    maxSide: GALLERY_MAX_SIDE,
    uploads: Array.from({ length: count }, () => {
      const publicId = `${albumFolder(albumId)}/${randomToken(12)}`;
      return { publicId, signature: signCloudinaryParams({ ...params, public_id: publicId }, apiSecret) };
    }),
  };
}

export interface VerifiedPhoto {
  publicId: string;
  url: string;
  width: number;
  height: number;
}

/** Asks Cloudinary about up to 100 uploads in one call. Anything missing or odd is refused. */
export async function verifyUploads(albumId: string, publicIds: string[]): Promise<VerifiedPhoto[]> {
  const folder = `${albumFolder(albumId)}/`;
  if (publicIds.some((id) => !isGalleryPublicId(id) || !id.startsWith(folder))) {
    throw Errors.badRequest('Those photos were not uploaded for this album');
  }
  const query = new URLSearchParams({ max_results: '100' });
  for (const id of publicIds) query.append('public_ids[]', id);
  const response = await cloudinaryAdminGet(`resources/image/upload?${query.toString()}`);
  if (!response.ok) throw Errors.unavailable('Could not check the photos with Cloudinary. Please try again.');
  const body = (await response.json()) as {
    resources?: { public_id?: string; format?: string; bytes?: number; width?: number; height?: number }[];
  };
  const found = new Map((body.resources ?? []).map((r) => [r.public_id, r]));
  return publicIds.map((publicId) => {
    const image = found.get(publicId);
    if (!image)
      throw Errors.badRequest('One of the photos did not finish uploading. Please upload it again.');
    if (
      !image.format ||
      !(GALLERY_FORMATS as readonly string[]).includes(image.format) ||
      !image.bytes ||
      image.bytes > GALLERY_MAX_BYTES ||
      !image.width ||
      !image.height ||
      Math.min(image.width, image.height) < GALLERY_MIN_SIDE ||
      Math.max(image.width, image.height) > GALLERY_MAX_SIDE
    ) {
      throw Errors.badRequest('Photos must be normal JPG, PNG or WebP pictures');
    }
    return {
      publicId,
      url: deliveryUrl(publicId, 'f_auto,q_auto'),
      width: image.width,
      height: image.height,
    };
  });
}

// ── Showing ──

function deliveryUrl(publicId: string, transformation: string, extension = ''): string {
  return `https://res.cloudinary.com/${env.CLOUDINARY_CLOUD_NAME}/image/upload/${transformation}/${publicId}${extension}`;
}

/** A link to a hidden photo, signed with the API secret. Only admins ever receive one. */
function authenticatedUrl(publicId: string, transformation: string): string {
  const { cloudName, apiSecret } = requireCloudinary();
  const path = `${transformation}/${publicId}`;
  const signature = createHash('sha1')
    .update(path + apiSecret)
    .digest('base64url')
    .slice(0, 8);
  return `https://res.cloudinary.com/${cloudName}/image/authenticated/s--${signature}--/${path}`;
}

const THUMB = 'c_fill,g_auto,h_480,w_480/f_auto,q_auto';
const VIEW = 'c_limit,h_1600,w_1600/f_auto,q_auto';

export interface PhotoUrls {
  thumbUrl: string;
  viewUrl: string;
  downloadUrl: string;
}

/** `fileName` is what the guest's phone calls the download, e.g. "sns-wet-and-wild-12". */
export function photoUrls(photo: { publicId: string; url: string }, fileName: string): PhotoUrls {
  if (!isGalleryPublicId(photo.publicId) || !env.CLOUDINARY_CLOUD_NAME) {
    return { thumbUrl: photo.url, viewUrl: photo.url, downloadUrl: photo.url };
  }
  return {
    thumbUrl: deliveryUrl(photo.publicId, THUMB),
    viewUrl: deliveryUrl(photo.publicId, VIEW),
    downloadUrl: deliveryUrl(photo.publicId, `fl_attachment:${fileName}`, '.jpg'),
  };
}

/** The small picture for the admin page. Hidden photos need the signed link. */
export function adminPhotoUrls(photo: { publicId: string; url: string; isHidden: boolean }) {
  if (!isGalleryPublicId(photo.publicId) || !env.CLOUDINARY_CLOUD_NAME) return { thumbUrl: photo.url };
  return {
    thumbUrl: photo.isHidden ? authenticatedUrl(photo.publicId, THUMB) : deliveryUrl(photo.publicId, THUMB),
  };
}

// ── Hiding and deleting the file itself ──

/** Switches the file between public and signed-links-only. Safe to repeat. */
export async function setFileHidden(publicId: string, hidden: boolean): Promise<void> {
  if (!isGalleryPublicId(publicId)) return;
  const response = await cloudinaryPost('image/rename', {
    from_public_id: publicId,
    to_public_id: publicId,
    type: hidden ? 'upload' : 'authenticated',
    to_type: hidden ? 'authenticated' : 'upload',
    invalidate: 'true',
  });
  // 404: it has already been moved (a repeated job), or it was deleted.
  if (!response.ok && response.status !== 404) {
    throw Errors.unavailable(`Cloudinary could not ${hidden ? 'hide' : 'show'} the photo`);
  }
}

/** Deletes the file for good, whichever state it is in. */
export async function deleteFile(publicId: string): Promise<void> {
  if (!isGalleryPublicId(publicId)) return;
  for (const type of ['upload', 'authenticated']) {
    const response = await cloudinaryPost('image/destroy', { public_id: publicId, type, invalidate: 'true' });
    if (!response.ok && response.status !== 404)
      throw Errors.unavailable('Cloudinary could not delete the photo');
  }
}
