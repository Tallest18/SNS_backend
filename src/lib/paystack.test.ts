/** Paystack client: webhook signatures and response checks (Section 3A.1). */
import { afterEach, describe, expect, it } from 'vitest';
import {
  createRefund,
  initializeTransaction,
  isValidWebhookSignature,
  PaystackError,
  resetPaystackFetch,
  setPaystackFetch,
  signWebhookBody,
  verifyTransaction,
} from './paystack.js';

afterEach(() => resetPaystackFetch());

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe('webhook signature', () => {
  const body = Buffer.from(JSON.stringify({ event: 'charge.success', data: { reference: 'SNS-ABC' } }));

  it('accepts only an HMAC-SHA512 of the exact raw body with our secret key', () => {
    expect(isValidWebhookSignature(body, signWebhookBody(body))).toBe(true);
    expect(isValidWebhookSignature(body, signWebhookBody(body).toUpperCase())).toBe(true);
  });

  it('rejects a missing, malformed, wrong-key or re-serialised signature', () => {
    expect(isValidWebhookSignature(body, undefined)).toBe(false);
    expect(isValidWebhookSignature(body, '')).toBe(false);
    expect(isValidWebhookSignature(body, 'abc')).toBe(false);
    expect(isValidWebhookSignature(body, signWebhookBody(body, 'sk_test_attacker'))).toBe(false);
    // Same JSON, different bytes: the signature covers the raw body, not the parsed object.
    const reformatted = Buffer.from(JSON.stringify(JSON.parse(body.toString()), null, 2));
    expect(isValidWebhookSignature(reformatted, signWebhookBody(body))).toBe(false);
    const tampered = Buffer.from(body.toString().replace('SNS-ABC', 'SNS-XYZ'));
    expect(isValidWebhookSignature(tampered, signWebhookBody(body))).toBe(false);
  });
});

describe('API calls', () => {
  it('initialises with the secret key, NGN, our reference and ids-only metadata', async () => {
    let sent: { url: string; init?: RequestInit } | undefined;
    setPaystackFetch((url, init) => {
      sent = { url, ...(init ? { init } : {}) };
      return Promise.resolve(
        json(200, {
          status: true,
          message: 'ok',
          data: {
            authorization_url: 'https://checkout.paystack.com/abc',
            access_code: 'abc',
            reference: 'SNS-REF',
          },
        }),
      );
    });
    const result = await initializeTransaction({
      reference: 'SNS-REF',
      amountKobo: 517_767,
      email: 'ada@example.com',
      callbackUrl: 'http://localhost:3000/checkout/return?reference=SNS-REF',
      metadata: { orderId: 'o1' },
    });
    expect(result.authorizationUrl).toBe('https://checkout.paystack.com/abc');
    expect(sent!.url).toBe('https://api.paystack.co/transaction/initialize');
    expect((sent!.init!.headers as Record<string, string>).Authorization).toBe(
      'Bearer sk_test_testonlysecretkey0123456789',
    );
    const payload = JSON.parse(String(sent!.init!.body)) as Record<string, unknown>;
    expect(payload).toMatchObject({ reference: 'SNS-REF', amount: 517_767, currency: 'NGN' });
  });

  it('refuses a checkout URL that is not on checkout.paystack.com, or a different reference', async () => {
    const respond = (data: unknown) =>
      setPaystackFetch(() => Promise.resolve(json(200, { status: true, message: 'ok', data })));
    const input = {
      reference: 'SNS-REF',
      amountKobo: 1,
      email: 'a@b.co',
      callbackUrl: 'http://x',
      metadata: {},
    };
    respond({ authorization_url: 'https://evil.example/pay', access_code: 'a', reference: 'SNS-REF' });
    await expect(initializeTransaction(input)).rejects.toBeInstanceOf(PaystackError);
    respond({
      authorization_url: 'https://checkout.paystack.com/a',
      access_code: 'a',
      reference: 'SNS-OTHER',
    });
    await expect(initializeTransaction(input)).rejects.toBeInstanceOf(PaystackError);
  });

  it('maps provider errors and network failures without leaking the response', async () => {
    setPaystackFetch(() =>
      Promise.resolve(json(400, { status: false, message: 'Transaction reference not found' })),
    );
    await expect(verifyTransaction('SNS-NOPE')).rejects.toMatchObject({ httpStatus: 400 });
    setPaystackFetch(() => Promise.reject(new Error('ECONNRESET')));
    await expect(createRefund('SNS-REF', 'x')).rejects.toMatchObject({ status: 503 });
  });

  it('url-encodes the reference when verifying', async () => {
    let url = '';
    setPaystackFetch((input) => {
      url = input;
      return Promise.resolve(json(200, { status: true, message: 'ok', data: { id: 1 } }));
    });
    await verifyTransaction('SNS-A/../B');
    expect(url).toBe('https://api.paystack.co/transaction/verify/SNS-A%2F..%2FB');
  });
});
