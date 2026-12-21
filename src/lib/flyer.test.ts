import { describe, expect, it } from 'vitest';
import { isAllowedFlyerUrl, isLocalBrandPath } from './flyer.js';

describe('flyer URL allow-list', () => {
  it.each([
    '/brand/sns-mainland-christmas-house-party-flyer.jpg',
    '/brand/sns-wet-and-wild-flyer.jpg',
    '/brand/flyer.webp',
    'https://res.cloudinary.com/sns-test/image/upload/f_auto,q_auto/sns/flyers/AbCdEfGh12345678',
  ])('allows %s', (url) => {
    expect(isAllowedFlyerUrl(url)).toBe(true);
  });

  it.each([
    'https://evil.example/flyer.jpg',
    'http://res.cloudinary.com/sns-test/image/upload/x.jpg',
    'https://res.cloudinary.com/someone-else/image/upload/x.jpg',
    'https://user:pass@res.cloudinary.com/sns-test/image/upload/x.jpg',
    'https://res.cloudinary.com.evil.example/sns-test/image/upload/x.jpg',
    'javascript:alert(1)',
    'data:image/svg+xml;base64,PHN2Zz4=',
    '/brand/../admin/secret.jpg',
    '/brand/logo.svg',
    '//evil.example/brand/x.jpg',
    '/brand/x.jpg?onerror=alert(1)',
  ])('rejects %s', (url) => {
    expect(isAllowedFlyerUrl(url)).toBe(false);
  });

  it('only treats files directly under /brand/ as local', () => {
    expect(isLocalBrandPath('/brand/sns-logo.jpg')).toBe(true);
    expect(isLocalBrandPath('/brand/nested/sns-logo.jpg')).toBe(false);
  });
});
