import { describe, expect, it } from 'vitest';
import { SLUG_PATTERN, slugify, uniqueSlug } from './slug.js';

describe('slugify', () => {
  it.each([
    ['SNS Mainland Christmas House Party', 'sns-mainland-christmas-house-party'],
    ['Wet & Wild', 'wet-and-wild'],
    ['  SNS 2.0 — Wet & Wild!!  ', 'sns-2-0-wet-and-wild'],
    ['Café Fiesta', 'cafe-fiesta'],
    ['<script>alert(1)</script>', 'script-alert-1-script'],
    ['../../etc/passwd', 'etc-passwd'],
    ['!!!', 'event'],
  ])('%s → %s', (input, expected) => {
    expect(slugify(input)).toBe(expected);
    expect(SLUG_PATTERN.test(slugify(input))).toBe(true);
  });

  it('caps the length without leaving a trailing dash', () => {
    const slug = slugify(`${'a'.repeat(79)} b`);
    expect(slug.length).toBeLessThanOrEqual(80);
    expect(slug.endsWith('-')).toBe(false);
  });
});

describe('uniqueSlug', () => {
  it('returns the base when it is free', async () => {
    expect(await uniqueSlug('party', () => Promise.resolve(false))).toBe('party');
  });

  it('adds -2, -3... until a free one is found', async () => {
    const taken = new Set(['party', 'party-2']);
    expect(await uniqueSlug('party', (s) => Promise.resolve(taken.has(s)))).toBe('party-3');
  });
});
