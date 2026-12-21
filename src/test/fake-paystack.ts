/**
 * An in-memory Paystack for tests (installed with setPaystackFetch). Records every call, and lets a
 * test decide what "verify" says about a reference (amount, currency, status…).
 */
import request from 'supertest';
import { resetPaystackFetch, setPaystackFetch, signWebhookBody } from '../lib/paystack.js';
import { prisma } from '../lib/prisma.js';
import type { TestApp } from './helpers.js';

export interface FakeTransaction {
  reference: string;
  amount: number;
  email: string;
  callbackUrl: string;
  metadata: Record<string, unknown>;
  /** What verify returns. Defaults to a successful NGN payment of the initialised amount. */
  verify?: Partial<{ status: string; amount: number; currency: string; reference: string; id: number }>;
  /** Card signature Paystack reports (a different card per payment unless a test sets one). */
  card?: string;
}

export interface FakePaystack {
  transactions: Map<string, FakeTransaction>;
  calls: { method: string; path: string; body: unknown }[];
  refunds: { transaction: string; note: string }[];
  /** Make the next calls fail (network error, a Paystack error, or Paystack refusing our key). */
  failWith: 'network' | 'error' | 'bad-key' | null;
  install(): void;
  uninstall(): void;
}

let nextId = 4_000_000_000;

export function createFakePaystack(): FakePaystack {
  const fake: FakePaystack = {
    transactions: new Map(),
    calls: [],
    refunds: [],
    failWith: null,
    install() {
      setPaystackFetch(async (url, init) => {
        const path = new URL(url).pathname;
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
        fake.calls.push({ method: init?.method ?? 'GET', path, body });
        if (fake.failWith === 'network') throw new TypeError('fetch failed');
        if (fake.failWith === 'error') return json(500, { status: false, message: 'Paystack is down' });
        if (fake.failWith === 'bad-key') return json(401, { status: false, message: 'Invalid key' });

        if (path === '/transaction/initialize' && body) {
          const reference = String(body.reference);
          fake.transactions.set(reference, {
            reference,
            amount: Number(body.amount),
            email: String(body.email),
            callbackUrl: String(body.callback_url),
            metadata: (body.metadata ?? {}) as Record<string, unknown>,
          });
          return json(200, {
            status: true,
            message: 'Authorization URL created',
            data: {
              authorization_url: `https://checkout.paystack.com/${reference.toLowerCase()}`,
              access_code: reference.toLowerCase(),
              reference,
            },
          });
        }
        const verifyMatch = /^\/transaction\/verify\/(.+)$/.exec(path);
        if (verifyMatch) {
          const reference = decodeURIComponent(verifyMatch[1]!);
          const tx = fake.transactions.get(reference);
          if (!tx) return json(400, { status: false, message: 'Transaction reference not found' });
          return json(200, {
            status: true,
            message: 'Verification successful',
            data: {
              id: nextId++,
              status: 'success',
              reference,
              amount: tx.amount,
              currency: 'NGN',
              channel: 'card',
              fees: 7_767,
              paid_at: new Date().toISOString(),
              authorization: { signature: tx.card ?? `SIG_card_${reference}` },
              customer: { email: tx.email, phone: '+2348000000000' },
              ...tx.verify,
            },
          });
        }
        if (path === '/refund' && body) {
          fake.refunds.push({ transaction: String(body.transaction), note: String(body.merchant_note) });
          return json(200, {
            status: true,
            message: 'Refund queued',
            data: { id: nextId++, status: 'pending' },
          });
        }
        return json(404, { status: false, message: 'Not found' });
      });
    },
    uninstall() {
      resetPaystackFetch();
    },
  };
  return fake;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** Sends a correctly signed Paystack webhook (exact raw bytes) to the app. */
export function sendWebhook(app: TestApp, payload: unknown, options: { signature?: string } = {}) {
  const raw = JSON.stringify(payload);
  return request(app)
    .post('/api/v1/webhooks/paystack')
    .set('Content-Type', 'application/json')
    .set('x-paystack-signature', options.signature ?? signWebhookBody(raw))
    .send(raw);
}

export function chargeSuccess(reference: string, amount: number) {
  return {
    event: 'charge.success',
    data: {
      id: nextId++,
      reference,
      amount,
      currency: 'NGN',
      status: 'success',
      customer: { email: 'x@y.z' },
    },
  };
}

/**
 * Buys tickets end to end (checkout → signed webhook → verify) and returns the paid order with its
 * tickets. `guests` get one ticket each; the rest stay with the buyer.
 */
export async function buyTickets(
  app: TestApp,
  input: {
    eventSlug: string;
    tierId: string;
    quantity?: number;
    phone?: string;
    name?: string;
    email?: string | null;
    guests?: { name: string; phone: string }[];
    promoCode?: string;
    referralCode?: string;
    /** A cookie-keeping agent: the same agent = the same phone/browser (device cookie). */
    agent?: ReturnType<typeof request.agent>;
    /** Set the card signature verify reports (needs the fake Paystack). */
    paystack?: FakePaystack;
    card?: string;
  },
) {
  const email = input.email === undefined ? 'ada@example.com' : input.email;
  const res = await (input.agent ?? request(app))
    .post('/api/v1/checkout')
    .set('Idempotency-Key', `test-${Math.random().toString(36).slice(2)}-${Date.now()}`)
    .send({
      eventSlug: input.eventSlug,
      items: [{ tierId: input.tierId, quantity: input.quantity ?? 1 }],
      buyer: {
        name: input.name ?? 'Ada Obi',
        phone: input.phone ?? '0803 123 4567',
        ...(email ? { email } : {}),
      },
      guests: input.guests ?? [],
      ageConfirmed: true,
      ...(input.promoCode ? { promoCode: input.promoCode } : {}),
      ...(input.referralCode ? { referralCode: input.referralCode } : {}),
    });
  if (res.status !== 201) throw new Error(`checkout failed: ${res.status} ${JSON.stringify(res.body)}`);
  const order = await prisma.order.findUniqueOrThrow({ where: { reference: res.body.checkout.reference } });
  if (input.card && input.paystack) input.paystack.transactions.get(order.reference)!.card = input.card;
  const hook = await sendWebhook(app, chargeSuccess(order.reference, order.totalKobo));
  if (hook.body.result !== 'processed') throw new Error(`payment failed: ${JSON.stringify(hook.body)}`);
  return prisma.order.findUniqueOrThrow({
    where: { id: order.id },
    include: { tickets: { orderBy: { createdAt: 'asc' } } },
  });
}
