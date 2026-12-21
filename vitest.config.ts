/**
 * API tests run against a real PostgreSQL test database (TEST_DATABASE_URL), never the dev DB.
 * Redis is disabled in tests: rate limits use in-memory stores and background jobs are recorded
 * (not executed) so tests can assert on them.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadEnv } from 'dotenv';
import { defineConfig } from 'vitest/config';

const here = path.dirname(fileURLToPath(import.meta.url));
const fileEnv: Record<string, string> = {};
loadEnv({ path: path.resolve(here, '.env'), processEnv: fileEnv, quiet: true });

const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ??
  fileEnv.TEST_DATABASE_URL ??
  'postgresql://sns:sns_local_dev_password@localhost:5432/sns_test';
// Read by src/test/global-setup.ts (which runs in this process, before the test workers).
process.env.SNS_TEST_DATABASE_URL = testDatabaseUrl;

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    globalSetup: ['src/test/global-setup.ts'],
    setupFiles: ['src/test/setup.ts'],
    // Integration tests share one database, so test files run one at a time.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 120_000,
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: testDatabaseUrl,
      REDIS_URL: '',
      LOG_LEVEL: 'silent',
      API_BASE_URL: 'http://localhost:4000',
      WEB_BASE_URL: 'http://localhost:3000',
      CORS_ORIGINS: 'http://localhost:3000',
      COOKIE_SECURE: 'false',
      // Test-only secrets (never used outside the test run).
      JWT_ACCESS_SECRET: 'test-only-jwt-secret-0123456789abcdefghijklmnop',
      DATA_ENCRYPTION_KEY: 'dGVzdC1vbmx5LWVuY3J5cHRpb24ta2V5LTMyLWJ5dGU=',
      HASH_PEPPER: 'test-only-hash-pepper-0123456789abcdefghijklmnop',
      TURNSTILE_SECRET_KEY: '',
      HOST_ALERT_PHONE: '+2348030000999',
      MESSAGING_PROVIDER: 'console',
      // Fake webhook secrets: tests sign their own payloads with them.
      WHATSAPP_APP_SECRET: 'test-only-whatsapp-app-secret',
      WHATSAPP_VERIFY_TOKEN: 'test-only-verify-token',
      RESEND_WEBHOOK_SECRET: 'whsec_dGVzdC1vbmx5LXJlc2VuZC1zZWNyZXQ=',
      // Fake Cloudinary account: tests replace the network call with setCloudinaryFetch().
      CLOUDINARY_CLOUD_NAME: 'sns-test',
      CLOUDINARY_API_KEY: '000000000000000',
      CLOUDINARY_API_SECRET: 'test-only-cloudinary-secret',
      // Fake Paystack test keys: tests replace the network call with setPaystackFetch().
      PAYSTACK_SECRET_KEY: 'sk_test_testonlysecretkey0123456789',
      PAYSTACK_PUBLIC_KEY: 'pk_test_testonlypublickey0123456789',
      PAYSTACK_WEBHOOK_IPS: '',
      // No TICKET_SIGNING_KEY: outside production the key is derived from HASH_PEPPER.
      TICKET_SIGNING_KEY: '',
    },
  },
});
