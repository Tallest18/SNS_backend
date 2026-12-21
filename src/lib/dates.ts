/** Dates in messages: always Lagos time, whatever the server's clock says. */
import { APP_TIMEZONE } from '../config/constants.js';

/** "Sat 19 Dec, 9:00 pm" */
export function formatLagosShort(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: APP_TIMEZONE,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '';
  return `${get('weekday')} ${get('day')} ${get('month')}, ${get('hour')}:${get('minute')} ${get('dayPeriod').toLowerCase()}`;
}

const LAGOS_OFFSET_MS = 60 * 60 * 1000;

/**
 * Midnight in Lagos, as a UTC instant. Lagos is UTC+1 all year (no daylight saving, DECISIONS.md D-04),
 * so a fixed offset is exact.
 */
export function lagosDayStart(date: Date): Date {
  const local = new Date(date.getTime() + LAGOS_OFFSET_MS);
  local.setUTCHours(0, 0, 0, 0);
  return new Date(local.getTime() - LAGOS_OFFSET_MS);
}

/** "2026-12-19": the Lagos calendar day of an instant. */
export function lagosDateKey(date: Date): string {
  return new Date(date.getTime() + LAGOS_OFFSET_MS).toISOString().slice(0, 10);
}
