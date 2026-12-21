import { describe, expect, it } from 'vitest';
import { isAllowedRedirectUrl, safeRelativePath } from './redirect.js';

describe('open-redirect protection', () => {
  it.each([
    ['/my-tickets', '/my-tickets'],
    ['/e/wet-and-wild?ref=ABC123', '/e/wet-and-wild?ref=ABC123'],
    ['/checkout/confirming#top', '/checkout/confirming#top'],
  ])('keeps safe relative path %s', (input, expected) => {
    expect(safeRelativePath(input)).toBe(expected);
  });

  it.each([
    ['//evil.com'],
    ['/\\evil.com'],
    ['https://evil.com'],
    ['javascript:alert(1)'],
    ['evil.com'],
    ['/ok\nSet-Cookie: x=1'],
    [''],
  ])('falls back for unsafe input %j', (input) => {
    expect(safeRelativePath(input, '/')).toBe('/');
  });

  const allowed = ['sns.example', 'www.sns.example', 'localhost'];

  it('allows our own https hosts', () => {
    expect(isAllowedRedirectUrl('https://sns.example/checkout/confirming', allowed)).toBe(true);
    expect(isAllowedRedirectUrl('https://www.sns.example/', allowed)).toBe(true);
    expect(isAllowedRedirectUrl('http://localhost:3000/x', allowed)).toBe(true);
  });

  it('rejects look-alike, http and credential-smuggling URLs', () => {
    expect(isAllowedRedirectUrl('https://sns.example.evil.com/', allowed)).toBe(false);
    expect(isAllowedRedirectUrl('https://evil-sns.example/', allowed)).toBe(false);
    expect(isAllowedRedirectUrl('http://sns.example/', allowed)).toBe(false);
    expect(isAllowedRedirectUrl('https://sns.example@evil.com/', allowed)).toBe(false);
    expect(isAllowedRedirectUrl('https://user:pass@sns.example/', allowed)).toBe(false);
    expect(isAllowedRedirectUrl('not a url', allowed)).toBe(false);
  });
});
