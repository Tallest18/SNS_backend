/**
 * Environment configuration, validated at startup with Zod.
 *
 * - Locally, values come from `backend/.env` (see `.env.example` for every variable).
 * - In production they come from the hosting platform's secret store; the `.env` file is not read.
 * - The process refuses to start if anything required is missing or unsafe for production.
 *   Error messages name the variable but never print its value.
 */
import { createHash, createPrivateKey, type KeyObject } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadEnv } from 'dotenv';
import { z } from 'zod';
import { normalizePhone } from '../lib/phone.js';

/** Paystack's API. Only the e2e tests point the API elsewhere (PAYSTACK_API_BASE_URL). */
export const PAYSTACK_API = 'https://api.paystack.co';
const here = path.dirname(fileURLToPath(import.meta.url));
if (process.env.NODE_ENV !== 'production') {
  // src/config → backend/.env (also correct from dist/config after a build).
  loadEnv({ path: path.resolve(here, '../../.env'), quiet: true });
}

/** "true"/"1" → true, "false"/"0" → false, empty or unset → undefined (use the default). */
const booleanString = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z
    .enum(['true', 'false', '1', '0'])
    .transform((v) => v === 'true' || v === '1')
    .optional(),
);

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined));

const base64Key32 = z.string().refine((v) => {
  try {
    return Buffer.from(v, 'base64').length === 32;
  } catch {
    return false;
  }
}, 'must be 32 random bytes, base64-encoded (generate with: openssl rand -base64 32)');

/** An Ed25519 private key from base64 PKCS#8 DER, or null if it isn't one. */
function parseEd25519PrivateKey(base64: string): KeyObject | null {
  try {
    const key = createPrivateKey({ key: Buffer.from(base64, 'base64'), format: 'der', type: 'pkcs8' });
    return key.asymmetricKeyType === 'ed25519' ? key : null;
  } catch {
    return null;
  }
}

/** Ed25519 private key from a 32-byte seed (RFC 8410 PKCS#8 prefix + seed). */
function ed25519FromSeed(seed: Buffer): KeyObject {
  const prefix = Buffer.from('302e020100300506032b657004220420', 'hex');
  return createPrivateKey({ key: Buffer.concat([prefix, seed]), format: 'der', type: 'pkcs8' });
}

/** Placeholder fragments that must never reach production. */
const UNSAFE_SECRET_MARKERS = ['change-me', 'changeme', 'test-only', 'dev-only', 'example'];

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),

    API_BASE_URL: z.url().default('http://localhost:4000'),
    WEB_BASE_URL: z.url().default('http://localhost:3000'),
    /** Comma-separated browser origins allowed to call the API. Defaults to WEB_BASE_URL. */
    CORS_ORIGINS: optionalString,
    /** Comma-separated hostnames we may redirect to (open-redirect allowlist). Defaults to WEB_BASE_URL's host. */
    REDIRECT_ALLOWED_HOSTS: optionalString,
    /** Number of reverse proxies in front of the API (Cloudflare + Render = 2). 0 locally. */
    TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
    COOKIE_DOMAIN: optionalString,
    COOKIE_SECURE: booleanString,
    API_DOCS_ENABLED: booleanString,

    DATABASE_URL: z.string().min(1, 'is required'),
    REDIS_URL: optionalString,

    JWT_ACCESS_SECRET: z.string().min(32, 'must be at least 32 characters'),
    ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
    STAFF_SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(14),
    ATTENDEE_SESSION_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(90),
    /** AES-256-GCM key for secrets at rest (TOTP secrets, queued OTP payloads). */
    DATA_ENCRYPTION_KEY: base64Key32,
    /** HMAC key for OTP codes and PII lookup hashes. */
    HASH_PEPPER: z.string().min(32, 'must be at least 32 characters'),

    TURNSTILE_SECRET_KEY: optionalString,
    /** The host's WhatsApp number for real-time security / sales alerts. */
    HOST_ALERT_PHONE: optionalString,
    /** console = print messages (development); live = WhatsApp Cloud API + Resend email. */
    MESSAGING_PROVIDER: z.enum(['console', 'live']).default('console'),
    SENTRY_DSN: optionalString,

    /** Paystack (checkout). Both or neither; without them online checkout is switched off. */
    PAYSTACK_SECRET_KEY: optionalString,
    PAYSTACK_PUBLIC_KEY: optionalString,
    /** Production refuses Paystack test keys unless this is true (staging). */
    PAYSTACK_ALLOW_TEST_KEYS: booleanString,
    /** Optional comma-separated allowlist of Paystack webhook source IPs (see README). */
    PAYSTACK_WEBHOOK_IPS: optionalString,
    /**
     * Only for the end-to-end tests (e2e/), which point the API at a local fake Paystack.
     * Production refuses anything but Paystack's real API.
     */
    PAYSTACK_API_BASE_URL: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z.url().default(PAYSTACK_API),
    ),

    /**
     * Ed25519 private key that signs ticket QR codes (PKCS#8 DER, base64). Required in production.
     * Generate: node -e "const {generateKeyPairSync}=require('crypto');console.log(generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'der'}).toString('base64'))"
     */
    TICKET_SIGNING_KEY: optionalString,

    /** WhatsApp Cloud API (MESSAGING_PROVIDER=live). */
    WHATSAPP_ACCESS_TOKEN: optionalString,
    WHATSAPP_PHONE_NUMBER_ID: optionalString,
    /** Approved message templates (business-initiated messages need templates). */
    WHATSAPP_TEMPLATE_LANGUAGE: z.string().default('en'),
    WHATSAPP_TICKET_TEMPLATE: optionalString,
    WHATSAPP_OTP_TEMPLATE: optionalString,
    WHATSAPP_ALERT_TEMPLATE: optionalString,
    WHATSAPP_WAITLIST_TEMPLATE: optionalString,
    WHATSAPP_REMINDER_TEMPLATE: optionalString,
    WHATSAPP_THANKS_TEMPLATE: optionalString,
    WHATSAPP_EARLY_ACCESS_TEMPLATE: optionalString,
    WHATSAPP_PHOTOS_TEMPLATE: optionalString,
    /** WhatsApp webhook: Meta signs each call with the app secret; the verify token is ours. */
    WHATSAPP_APP_SECRET: optionalString,
    WHATSAPP_VERIFY_TOKEN: optionalString,
    /** Resend (email). */
    RESEND_API_KEY: optionalString,
    EMAIL_FROM: optionalString,
    /** Signing secret of the Resend webhook (delivery, bounce and complaint events). */
    RESEND_WEBHOOK_SECRET: optionalString,
    /** Termii (SMS). Both or neither. */
    TERMII_API_KEY: optionalString,
    TERMII_SENDER_ID: optionalString,
    TERMII_API_BASE_URL: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z.url().default('https://v3.api.termii.com'),
    ),

    /** Cloudinary (flyer + gallery uploads). All three or none. */
    CLOUDINARY_CLOUD_NAME: optionalString,
    CLOUDINARY_API_KEY: optionalString,
    CLOUDINARY_API_SECRET: optionalString,
  })
  .superRefine((env, ctx) => {
    if (env.HOST_ALERT_PHONE && !normalizePhone(env.HOST_ALERT_PHONE)) {
      ctx.addIssue({ code: 'custom', path: ['HOST_ALERT_PHONE'], message: 'is not a valid phone number' });
    }
    const cloudinary = [env.CLOUDINARY_CLOUD_NAME, env.CLOUDINARY_API_KEY, env.CLOUDINARY_API_SECRET];
    if (cloudinary.some(Boolean) && !cloudinary.every(Boolean)) {
      ctx.addIssue({
        code: 'custom',
        path: ['CLOUDINARY_CLOUD_NAME'],
        message: 'set all three CLOUDINARY_* variables, or none',
      });
    }
    if (env.CLOUDINARY_CLOUD_NAME && !/^[a-z0-9_-]{1,64}$/i.test(env.CLOUDINARY_CLOUD_NAME)) {
      ctx.addIssue({ code: 'custom', path: ['CLOUDINARY_CLOUD_NAME'], message: 'is not a valid cloud name' });
    }

    const { PAYSTACK_SECRET_KEY: sk, PAYSTACK_PUBLIC_KEY: pk } = env;
    if (Boolean(sk) !== Boolean(pk)) {
      ctx.addIssue({
        code: 'custom',
        path: ['PAYSTACK_SECRET_KEY'],
        message: 'set both PAYSTACK_* keys, or none',
      });
    }
    if (sk && !/^sk_(test|live)_[A-Za-z0-9]+$/.test(sk)) {
      ctx.addIssue({
        code: 'custom',
        path: ['PAYSTACK_SECRET_KEY'],
        message: 'must look like sk_test_… or sk_live_…',
      });
    }
    if (pk && !/^pk_(test|live)_[A-Za-z0-9]+$/.test(pk)) {
      ctx.addIssue({
        code: 'custom',
        path: ['PAYSTACK_PUBLIC_KEY'],
        message: 'must look like pk_test_… or pk_live_…',
      });
    }
    if (sk && pk && sk.startsWith('sk_test_') !== pk.startsWith('pk_test_')) {
      ctx.addIssue({
        code: 'custom',
        path: ['PAYSTACK_PUBLIC_KEY'],
        message: 'test and live keys are mixed; use both test keys or both live keys',
      });
    }
    if (env.TICKET_SIGNING_KEY && !parseEd25519PrivateKey(env.TICKET_SIGNING_KEY)) {
      ctx.addIssue({
        code: 'custom',
        path: ['TICKET_SIGNING_KEY'],
        message: 'must be an Ed25519 private key (PKCS#8 DER, base64); see .env.example',
      });
    }
    if (env.MESSAGING_PROVIDER === 'live') {
      for (const key of ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID'] as const) {
        if (!env[key]) {
          ctx.addIssue({ code: 'custom', path: [key], message: 'is required when MESSAGING_PROVIDER=live' });
        }
      }
    }
    if (env.RESEND_API_KEY && !env.EMAIL_FROM) {
      ctx.addIssue({
        code: 'custom',
        path: ['EMAIL_FROM'],
        message: 'is required when RESEND_API_KEY is set',
      });
    }
    if (Boolean(env.TERMII_API_KEY) !== Boolean(env.TERMII_SENDER_ID)) {
      ctx.addIssue({
        code: 'custom',
        path: ['TERMII_SENDER_ID'],
        message: 'set both TERMII_API_KEY and TERMII_SENDER_ID, or neither',
      });
    }
    // The API key goes in the request body, so it may only ever be sent to Termii.
    const termii = new URL(env.TERMII_API_BASE_URL);
    if (termii.protocol !== 'https:' || !/(^|\.)termii\.com$/.test(termii.hostname)) {
      ctx.addIssue({
        code: 'custom',
        path: ['TERMII_API_BASE_URL'],
        message: 'must be an https://….termii.com address',
      });
    }
    if (env.WHATSAPP_VERIFY_TOKEN && env.WHATSAPP_VERIFY_TOKEN.length < 16) {
      ctx.addIssue({
        code: 'custom',
        path: ['WHATSAPP_VERIFY_TOKEN'],
        message: 'must be at least 16 characters',
      });
    }
    if (env.RESEND_WEBHOOK_SECRET && !/^whsec_[A-Za-z0-9+/=]{20,}$/.test(env.RESEND_WEBHOOK_SECRET)) {
      ctx.addIssue({
        code: 'custom',
        path: ['RESEND_WEBHOOK_SECRET'],
        message: 'must look like whsec_… (Resend → Webhooks → Signing secret)',
      });
    }
    if (env.NODE_ENV !== 'production') return;

    const require = (key: keyof typeof env, why: string) => {
      if (!env[key])
        ctx.addIssue({ code: 'custom', path: [key], message: `is required in production (${why})` });
    };
    require('REDIS_URL', 'rate limits and background jobs must be shared across instances');
    require('TURNSTILE_SECRET_KEY', 'bot protection on OTP, checkout and forms');
    require('HOST_ALERT_PHONE', 'real-time security alerts to the host');
    require('TICKET_SIGNING_KEY', 'ticket QR codes must be signed with a dedicated key');
    require('WHATSAPP_APP_SECRET', 'STOP replies and delivery receipts arrive through the signed webhook');
    require('WHATSAPP_VERIFY_TOKEN', 'Meta needs it to connect the WhatsApp webhook');
    if (env.RESEND_API_KEY) require('RESEND_WEBHOOK_SECRET', 'bounces and spam complaints must stop emails');
    if (env.MESSAGING_PROVIDER !== 'live') {
      ctx.addIssue({
        code: 'custom',
        path: ['MESSAGING_PROVIDER'],
        message: 'must be "live" in production (tickets and login codes are sent on WhatsApp)',
      });
    }
    if (sk?.startsWith('sk_test_') && env.PAYSTACK_ALLOW_TEST_KEYS !== true) {
      ctx.addIssue({
        code: 'custom',
        path: ['PAYSTACK_SECRET_KEY'],
        message:
          'is a TEST key in production; use live keys (or set PAYSTACK_ALLOW_TEST_KEYS=true on staging)',
      });
    }

    if (env.PAYSTACK_API_BASE_URL !== PAYSTACK_API) {
      ctx.addIssue({
        code: 'custom',
        path: ['PAYSTACK_API_BASE_URL'],
        message: `must be ${PAYSTACK_API} in production (other values are for the e2e tests only)`,
      });
    }

    for (const key of ['API_BASE_URL', 'WEB_BASE_URL'] as const) {
      if (!env[key].startsWith('https://')) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'must be https in production' });
      }
    }
    if (env.COOKIE_SECURE === false) {
      ctx.addIssue({ code: 'custom', path: ['COOKIE_SECURE'], message: 'cannot be false in production' });
    }
    for (const key of ['JWT_ACCESS_SECRET', 'HASH_PEPPER'] as const) {
      const value = env[key].toLowerCase();
      if (UNSAFE_SECRET_MARKERS.some((marker) => value.includes(marker))) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: 'looks like a placeholder; generate a real secret',
        });
      }
    }
  });

export type Env = z.infer<typeof EnvSchema>;

/** Validates an environment without exiting (used at startup and by env.test.ts). */
export function checkEnv(source: Record<string, string | undefined>) {
  return EnvSchema.safeParse(source);
}

function parseEnv(): Env {
  const result = checkEnv(process.env);
  if (result.success) return result.data;
  const problems = result.error.issues
    .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('\n');
  const message = `Invalid environment configuration:\n${problems}\nSee .env.example for every variable.`;
  if (process.env.NODE_ENV === 'test') throw new Error(message);
  console.error(message);
  process.exit(1);
}

export const env = parseEnv();

const splitList = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

/** Derived, ready-to-use configuration. */
export const config = {
  isProduction: env.NODE_ENV === 'production',
  isTest: env.NODE_ENV === 'test',
  isDevelopment: env.NODE_ENV === 'development',
  corsOrigins: env.CORS_ORIGINS ? splitList(env.CORS_ORIGINS) : [new URL(env.WEB_BASE_URL).origin],
  redirectAllowedHosts: env.REDIRECT_ALLOWED_HOSTS
    ? splitList(env.REDIRECT_ALLOWED_HOSTS)
    : [new URL(env.WEB_BASE_URL).hostname],
  cookieSecure: env.COOKIE_SECURE ?? env.NODE_ENV === 'production',
  apiDocsEnabled: env.API_DOCS_ENABLED ?? env.NODE_ENV !== 'production',
  hostAlertPhone: env.HOST_ALERT_PHONE ? normalizePhone(env.HOST_ALERT_PHONE) : null,
  turnstileEnabled: Boolean(env.TURNSTILE_SECRET_KEY),
  cloudinaryEnabled: Boolean(
    env.CLOUDINARY_CLOUD_NAME && env.CLOUDINARY_API_KEY && env.CLOUDINARY_API_SECRET,
  ),
  paystackEnabled: Boolean(env.PAYSTACK_SECRET_KEY && env.PAYSTACK_PUBLIC_KEY),
  paystackTestMode: env.PAYSTACK_SECRET_KEY?.startsWith('sk_test_') ?? true,
  paystackWebhookIps: splitList(env.PAYSTACK_WEBHOOK_IPS),
} as const;

/**
 * The ticket-signing key. Production must set TICKET_SIGNING_KEY. Elsewhere, when it's missing, a key
 * is derived from HASH_PEPPER so tickets stay valid across restarts without extra setup.
 */
export const ticketSigningKey: KeyObject =
  (env.TICKET_SIGNING_KEY ? parseEd25519PrivateKey(env.TICKET_SIGNING_KEY) : null) ??
  ed25519FromSeed(createHash('sha256').update(`sns-ticket-signing:${env.HASH_PEPPER}`).digest());
