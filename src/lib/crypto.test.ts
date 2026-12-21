import { describe, expect, it } from 'vitest';
import {
  HUMAN_CODE_ALPHABET,
  decryptSecret,
  encryptSecret,
  pepperedHash,
  randomDigits,
  randomFromAlphabet,
  randomToken,
  safeEqual,
  sealJson,
  unsealJson,
} from './crypto.js';

describe('crypto helpers', () => {
  it('encrypts and decrypts secrets (AES-256-GCM), with a fresh IV each time', () => {
    const a = encryptSecret('JBSWY3DPEHPK3PXP');
    const b = encryptSecret('JBSWY3DPEHPK3PXP');
    expect(a).not.toBe(b);
    expect(a).not.toContain('JBSWY3DPEHPK3PXP');
    expect(decryptSecret(a)).toBe('JBSWY3DPEHPK3PXP');
  });

  it('detects tampering with encrypted data', () => {
    const sealed = encryptSecret('top secret');
    const parts = sealed.split('.');
    const data = Buffer.from(parts[3]!, 'base64url');
    data[0] = data[0]! ^ 0xff;
    parts[3] = data.toString('base64url');
    expect(() => decryptSecret(parts.join('.'))).toThrow();
  });

  it('seals JSON job payloads', () => {
    const sealed = sealJson({ code: '123456', destination: '+2348031234567' });
    expect(sealed).not.toContain('123456');
    expect(sealed).not.toContain('2348031234567');
    expect(unsealJson(sealed)).toEqual({ code: '123456', destination: '+2348031234567' });
  });

  it('compares in constant time and handles different lengths', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });

  it('peppered hashes are deterministic but not plain SHA-256', () => {
    expect(pepperedHash('123456')).toBe(pepperedHash('123456'));
    expect(pepperedHash('123456')).not.toBe(
      '8d969eef6ecad3c29a3a629280e686cf0c3f5d5a86aff3ca12020c923adc6c92',
    );
  });

  it('generates random tokens and codes of the right shape', () => {
    expect(randomToken(32)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(randomDigits(6)).toMatch(/^\d{6}$/);
    const code = randomFromAlphabet(200, HUMAN_CODE_ALPHABET);
    expect(code).toHaveLength(200);
    expect(code).not.toMatch(/[01OIL]/);
  });
});
