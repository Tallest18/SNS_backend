/**
 * Which flyer URLs may be stored on an event. Only images we control:
 *  - our own Cloudinary account (after verifyFlyerUpload), or
 *  - files shipped with the web app under /brand/ (seeded flyers, local development).
 * Anything else (external hosts, data: or javascript: URLs, path tricks) is rejected, so an admin
 * account can't be used to embed tracking pixels or hostile content on the public site.
 */
import { env } from '../config/env.js';

const LOCAL_BRAND_PATH = /^\/brand\/[a-z0-9][a-z0-9-]{0,100}\.(?:jpe?g|png|webp)$/;

export function isAllowedFlyerUrl(url: string): boolean {
  if (LOCAL_BRAND_PATH.test(url)) return true;
  if (!env.CLOUDINARY_CLOUD_NAME) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === 'https:' &&
    parsed.hostname === 'res.cloudinary.com' &&
    parsed.pathname.startsWith(`/${env.CLOUDINARY_CLOUD_NAME}/image/upload/`) &&
    !parsed.username &&
    !parsed.password
  );
}

export function isLocalBrandPath(url: string): boolean {
  return LOCAL_BRAND_PATH.test(url);
}
