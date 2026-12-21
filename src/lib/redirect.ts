/**
 * Open-redirect protection (Section 3A.3). Every redirect / payment callback URL must pass these.
 */

/**
 * Returns a safe same-site relative path, or the fallback. Rejects protocol-relative URLs
 * ("//evil.com"), backslash tricks ("/\\evil.com"), schemes ("javascript:"), and control characters.
 */
export function safeRelativePath(input: string | null | undefined, fallback = '/'): string {
  if (typeof input !== 'string') return fallback;
  const value = input.trim();
  // eslint-disable-next-line no-control-regex
  if (value.length === 0 || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)) return fallback;
  if (!value.startsWith('/')) return fallback;
  if (value.startsWith('//') || value.startsWith('/\\')) return fallback;
  try {
    // Resolve against a dummy origin: if the host changes, it wasn't a pure path.
    const resolved = new URL(value, 'https://allowlist.invalid');
    if (resolved.host !== 'allowlist.invalid') return fallback;
    return resolved.pathname + resolved.search + resolved.hash;
  } catch {
    return fallback;
  }
}

/**
 * True when `url` is an absolute https URL on one of our own hosts (exact host match;
 * subdomains are only allowed when listed). In development, http://localhost is allowed
 * when "localhost" is in the allowlist.
 */
export function isAllowedRedirectUrl(
  url: string | null | undefined,
  allowedHosts: readonly string[],
): boolean {
  if (typeof url !== 'string' || url.length > 2048) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  if (!allowedHosts.map((h) => h.toLowerCase()).includes(host)) return false;
  if (parsed.protocol === 'https:') return true;
  return parsed.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1');
}
