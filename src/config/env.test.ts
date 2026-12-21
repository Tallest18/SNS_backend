/** The API refuses to start in production with unsafe configuration (Section 3A.4 secrets/headers). */
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { checkEnv } from './env.js';

const ticketKey = generateKeyPairSync('ed25519')
  .privateKey.export({ format: 'der', type: 'pkcs8' })
  .toString('base64');

const base = {
  DATABASE_URL: 'postgresql://sns:pw@db.internal:5432/sns',
  JWT_ACCESS_SECRET: 'Zq8vP1rL6mXw3tYb9nKc2hJd5gFs7aQe0uRi4oTy',
  DATA_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString('base64'),
  HASH_PEPPER: 'Lm3nB8vC1xZ6aS9dF2gH5jK0qW7eR4tY',
};

const productionReady = {
  ...base,
  NODE_ENV: 'production',
  API_BASE_URL: 'https://api.sns.ng',
  WEB_BASE_URL: 'https://sns.ng',
  REDIS_URL: 'rediss://default:pw@redis.internal:6379',
  TURNSTILE_SECRET_KEY: '0x4AAAAAAA-real-secret',
  HOST_ALERT_PHONE: '0803 123 4567',
  TICKET_SIGNING_KEY: ticketKey,
  MESSAGING_PROVIDER: 'live',
  WHATSAPP_ACCESS_TOKEN: 'EAAG-real-token',
  WHATSAPP_PHONE_NUMBER_ID: '123456789012345',
  WHATSAPP_APP_SECRET: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
  WHATSAPP_VERIFY_TOKEN: 'q7Rk2mXw9sLp4vTz',
  PAYSTACK_SECRET_KEY: 'sk_live_abc123',
  PAYSTACK_PUBLIC_KEY: 'pk_live_abc123',
};

describe('environment validation', () => {
  it('accepts a complete production configuration', () => {
    expect(checkEnv(productionReady).success).toBe(true);
  });

  it('refuses production without Redis, Turnstile, host alerts, a ticket key or live messaging, with http URLs, insecure cookies or placeholder secrets', () => {
    const result = checkEnv({
      ...base,
      NODE_ENV: 'production',
      API_BASE_URL: 'http://api.sns.ng',
      WEB_BASE_URL: 'http://sns.ng',
      COOKIE_SECURE: 'false',
      JWT_ACCESS_SECRET: 'change-me-change-me-change-me-change-me',
    });
    expect(result.success).toBe(false);
    const paths = result.error!.issues.map((issue) => issue.path.join('.'));
    expect(paths).toEqual(
      expect.arrayContaining([
        'REDIS_URL',
        'TURNSTILE_SECRET_KEY',
        'HOST_ALERT_PHONE',
        'TICKET_SIGNING_KEY',
        'MESSAGING_PROVIDER',
        'API_BASE_URL',
        'WEB_BASE_URL',
        'COOKIE_SECURE',
        'JWT_ACCESS_SECRET',
      ]),
    );
  });

  it('rejects short secrets, a wrong-size encryption key and an invalid alert phone', () => {
    const result = checkEnv({
      ...base,
      JWT_ACCESS_SECRET: 'too-short',
      DATA_ENCRYPTION_KEY: Buffer.alloc(16).toString('base64'),
      HOST_ALERT_PHONE: '12345',
    });
    expect(result.success).toBe(false);
    const paths = result.error!.issues.map((issue) => issue.path.join('.'));
    expect(paths).toEqual(expect.arrayContaining(['JWT_ACCESS_SECRET', 'DATA_ENCRYPTION_KEY']));
  });

  it('refuses Paystack test keys in production unless staging explicitly allows them', () => {
    const testKeys = {
      ...productionReady,
      PAYSTACK_SECRET_KEY: 'sk_test_abc',
      PAYSTACK_PUBLIC_KEY: 'pk_test_abc',
    };
    const refused = checkEnv(testKeys);
    expect(refused.success).toBe(false);
    expect(refused.error!.issues.map((i) => i.path.join('.'))).toContain('PAYSTACK_SECRET_KEY');
    expect(checkEnv({ ...testKeys, PAYSTACK_ALLOW_TEST_KEYS: 'true' }).success).toBe(true);
  });

  it('only lets the e2e tests point the API at a fake Paystack, never production', () => {
    const fake = { PAYSTACK_API_BASE_URL: 'http://127.0.0.1:4010' };
    expect(checkEnv({ ...base, ...fake }).success).toBe(true);
    const refused = checkEnv({ ...productionReady, ...fake });
    expect(refused.error!.issues.map((i) => i.path.join('.'))).toContain('PAYSTACK_API_BASE_URL');
    // An empty line in .env (as in .env.example) means "the real Paystack".
    const blank = checkEnv({ ...productionReady, PAYSTACK_API_BASE_URL: '' });
    expect(blank.success).toBe(true);
    expect(blank.data?.PAYSTACK_API_BASE_URL).toBe('https://api.paystack.co');
  });

  it('rejects half-set, malformed or mixed Paystack keys and a bad ticket key', () => {
    const paths = (input: Record<string, string>) =>
      checkEnv({ ...base, ...input }).error?.issues.map((i) => i.path.join('.')) ?? [];
    expect(paths({ PAYSTACK_SECRET_KEY: 'sk_test_abc' })).toContain('PAYSTACK_SECRET_KEY');
    expect(paths({ PAYSTACK_SECRET_KEY: 'secret', PAYSTACK_PUBLIC_KEY: 'pk_test_abc' })).toContain(
      'PAYSTACK_SECRET_KEY',
    );
    expect(paths({ PAYSTACK_SECRET_KEY: 'sk_live_abc', PAYSTACK_PUBLIC_KEY: 'pk_test_abc' })).toContain(
      'PAYSTACK_PUBLIC_KEY',
    );
    expect(paths({ TICKET_SIGNING_KEY: Buffer.alloc(48, 1).toString('base64') })).toContain(
      'TICKET_SIGNING_KEY',
    );
    expect(paths({ MESSAGING_PROVIDER: 'live' })).toEqual(
      expect.arrayContaining(['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID']),
    );
    expect(paths({ RESEND_API_KEY: 're_abc' })).toContain('EMAIL_FROM');
  });

  it('treats an empty boolean as "use the default", not as false', () => {
    const result = checkEnv({ ...base, API_DOCS_ENABLED: '', COOKIE_SECURE: '' });
    expect(result.success).toBe(true);
    expect(result.data?.API_DOCS_ENABLED).toBeUndefined();
    expect(result.data?.COOKIE_SECURE).toBeUndefined();
  });
});
