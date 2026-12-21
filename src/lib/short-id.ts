/** UUIDs as 22 URL-safe characters, for links in messages (SMS and WhatsApp links should be short). */

const SHORT_ID = /^[A-Za-z0-9_-]{22}$/;

export function shortId(uuid: string): string {
  return Buffer.from(uuid.replace(/-/g, ''), 'hex').toString('base64url');
}

/** The UUID behind a short id, or null when it isn't one. */
export function parseShortId(value: string): string | null {
  if (!SHORT_ID.test(value)) return null;
  const hex = Buffer.from(value, 'base64url').toString('hex');
  if (hex.length !== 32) return null;
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
