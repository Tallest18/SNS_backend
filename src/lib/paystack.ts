/**
 * Paystack client (no SDK): initialise a transaction, verify it, refund it, and check webhook
 * signatures. Docs: https://paystack.com/docs/api/
 *
 * Security rules (Section 3A.1):
 * - Only the SECRET key is used here, server-side. The browser only ever gets the public key.
 * - A webhook is trusted only if its `x-paystack-signature` is a valid HMAC-SHA512 of the RAW body,
 *   compared in constant time.
 * - Even a genuine webhook isn't enough on its own: payments.service.ts always calls
 *   verifyTransaction() and checks status, amount, currency and reference against the order.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { config, env } from '../config/env.js';
import { Errors } from './errors.js';
import { logger } from './logger.js';

const TIMEOUT_MS = 10_000;

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
let fetchImpl: FetchLike = (input, init) => fetch(input, init);

/** Tests replace the network with a fake Paystack. */
export function setPaystackFetch(next: FetchLike): void {
  fetchImpl = next;
}
export function resetPaystackFetch(): void {
  fetchImpl = (input, init) => fetch(input, init);
}

function secretKey(): string {
  if (!config.paystackEnabled || !env.PAYSTACK_SECRET_KEY) {
    throw Errors.unavailable(
      'Online payments are not set up yet. Please message us on WhatsApp for tickets.',
    );
  }
  return env.PAYSTACK_SECRET_KEY;
}

interface PaystackEnvelope<T> {
  status: boolean;
  message: string;
  data: T;
}

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const key = secretKey();
  let response: Response;
  try {
    response = await fetchImpl(`${env.PAYSTACK_API_BASE_URL.replace(/\/+$/, '')}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (error) {
    logger.warn({ err: error, path }, 'paystack unreachable');
    throw Errors.unavailable('Could not reach the payment provider. Please try again in a moment.');
  }
  let parsed: PaystackEnvelope<T> | undefined;
  try {
    parsed = (await response.json()) as PaystackEnvelope<T>;
  } catch {
    parsed = undefined;
  }
  if (!response.ok || !parsed?.status) {
    // Paystack's message can be shown to staff, but never echo raw provider responses to buyers.
    logger.warn({ path, status: response.status, message: parsed?.message }, 'paystack request failed');
    throw new PaystackError(response.status, parsed?.message ?? 'Payment provider error');
  }
  return parsed.data;
}

export class PaystackError extends Error {
  constructor(
    public readonly httpStatus: number,
    message: string,
  ) {
    super(message);
    this.name = 'PaystackError';
  }
}

// ── Transactions ──

export interface InitializeInput {
  reference: string;
  amountKobo: number;
  email: string;
  callbackUrl: string;
  /** Ids only: never put personal data in Paystack metadata. */
  metadata: Record<string, string>;
}

export interface InitializeResult {
  authorizationUrl: string;
  accessCode: string;
  reference: string;
}

export async function initializeTransaction(input: InitializeInput): Promise<InitializeResult> {
  const data = await call<{ authorization_url: string; access_code: string; reference: string }>(
    'POST',
    '/transaction/initialize',
    {
      reference: input.reference,
      amount: input.amountKobo,
      currency: 'NGN',
      email: input.email,
      callback_url: input.callbackUrl,
      metadata: { ...input.metadata, cancel_action: input.callbackUrl },
      channels: ['card', 'bank_transfer', 'ussd', 'bank'],
    },
  );
  if (
    data.reference !== input.reference ||
    !data.authorization_url.startsWith('https://checkout.paystack.com/')
  ) {
    throw new PaystackError(502, 'Unexpected response from the payment provider');
  }
  return {
    authorizationUrl: data.authorization_url,
    accessCode: data.access_code,
    reference: data.reference,
  };
}

/** The fields of Paystack's verify-transaction response that we rely on. */
export interface VerifiedTransaction {
  id: number;
  status: string;
  reference: string;
  amount: number;
  currency: string;
  channel?: string;
  fees?: number;
  paid_at?: string | null;
  authorization?: { signature?: string | null } | null;
}

export async function verifyTransaction(reference: string): Promise<VerifiedTransaction> {
  return call<VerifiedTransaction>('GET', `/transaction/verify/${encodeURIComponent(reference)}`);
}

export interface RefundResult {
  id: number;
  status: string;
}

/** Full refund of a transaction (by our reference). */
export async function createRefund(reference: string, note: string): Promise<RefundResult> {
  const data = await call<{ id: number; status: string }>('POST', '/refund', {
    transaction: reference,
    merchant_note: note.slice(0, 200),
  });
  return { id: data.id, status: data.status };
}

// ── Webhooks ──

/** True only for a valid HMAC-SHA512 (hex) of the raw body, compared in constant time. */
export function isValidWebhookSignature(rawBody: Buffer, signature: string | undefined): boolean {
  if (!signature || !env.PAYSTACK_SECRET_KEY || !/^[0-9a-f]{128}$/i.test(signature)) return false;
  const expected = createHmac('sha512', env.PAYSTACK_SECRET_KEY).update(rawBody).digest();
  const given = Buffer.from(signature, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Test helper: sign a body the way Paystack does. */
export function signWebhookBody(rawBody: string | Buffer, secret = env.PAYSTACK_SECRET_KEY ?? ''): string {
  return createHmac('sha512', secret).update(rawBody).digest('hex');
}
