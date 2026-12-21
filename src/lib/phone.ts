/**
 * Phone number helpers. Numbers are stored in E.164 (+2348031234567).
 *
 * Accepts the formats Nigerians actually type, e.g.:
 *   08031234567, 0803 123 4567, 8031234567, 2348031234567, +234 803 123 4567,
 *   +234 (0) 803 123 4567, 002348031234567
 * and international numbers with a "+" (diaspora guests), e.g. +44 7911 123456.
 *
 * Uses libphonenumber's MOBILE metadata: these are WhatsApp numbers, so they must be real mobile
 * numbers. (The default "min" metadata only checks length and would accept 080312345678, one digit
 * too many.) The frontend uses the same metadata so both sides agree.
 */
import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js/mobile';
import { DEFAULT_PHONE_COUNTRY } from '../config/constants.js';

/** Returns the E.164 form, or null if the input isn't a valid mobile number. */
export function normalizePhone(
  input: string | null | undefined,
  defaultCountry: CountryCode = DEFAULT_PHONE_COUNTRY,
): string | null {
  if (typeof input !== 'string') return null;
  let text = input.trim();
  if (text.length === 0 || text.length > 32) return null;

  // Drop a "(0)" trunk prefix written after the country code: +234 (0) 803...
  text = text.replace(/\(\s*0\s*\)/g, '');
  // Keep only digits and a leading plus.
  const hasPlus = text.startsWith('+');
  let digits = text.replace(/\D/g, '');
  if (digits.length === 0) return null;

  // 00 international prefix → +
  let international = hasPlus;
  if (!international && digits.startsWith('00')) {
    digits = digits.slice(2);
    international = true;
  }
  // "2348031234567" typed without the plus.
  if (!international && digits.startsWith('234') && digits.length === 13) {
    international = true;
  }

  const candidate = international ? `+${digits}` : digits;
  const parsed = parsePhoneNumberFromString(candidate, defaultCountry);
  if (!parsed || !parsed.isValid()) return null;
  return parsed.number;
}

export function isValidPhone(input: string | null | undefined): boolean {
  return normalizePhone(input) !== null;
}

/**
 * Masks a phone number for staff views and logs: +2348034524521 → "+234 803 *** 4521".
 * Never throws; returns "***" for unparseable input.
 */
export function maskPhone(e164: string | null | undefined): string {
  if (!e164) return '***';
  const parsed = parsePhoneNumberFromString(e164);
  if (!parsed) return '***';
  const national = parsed.nationalNumber;
  if (national.length < 7) return `+${parsed.countryCallingCode} ***`;
  return `+${parsed.countryCallingCode} ${national.slice(0, 3)} *** ${national.slice(-4)}`;
}

/** Masks an email for staff views and logs: tolu.adeyemi@gmail.com → "to***@gmail.com". */
export function maskEmail(email: string | null | undefined): string {
  if (!email) return '***';
  const at = email.indexOf('@');
  if (at < 1) return '***';
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  return `${local.slice(0, Math.min(2, local.length))}***@${domain}`;
}

/** wa.me deep link (digits only, no plus) with an optional pre-filled message. */
export function whatsappLink(e164: string, message?: string): string {
  const digits = e164.replace(/\D/g, '');
  const query = message ? `?text=${encodeURIComponent(message)}` : '';
  return `https://wa.me/${digits}${query}`;
}
