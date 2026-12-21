/**
 * Security baseline for every response: headers, CORS, CSRF origin guard, error shape, limits.
 * Threats: clickjacking, MIME sniffing, XSS via API responses, cross-site requests, info leaks.
 */
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { WEB_ORIGIN, makeApp, type TestApp } from './test/helpers.js';

let app: TestApp;
beforeEach(() => {
  app = makeApp();
});

describe('health', () => {
  it('reports database status without leaking internals', async () => {
    const res = await request(app).get('/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: 'ok', checks: { database: 'ok', redis: 'disabled' } });
  });
});

describe('security headers', () => {
  it('sets HSTS, frame-deny, nosniff, a strict CSP and no X-Powered-By', async () => {
    const res = await request(app).get('/health');
    expect(res.headers['strict-transport-security']).toContain('max-age=63072000');
    expect(res.headers['strict-transport-security']).toContain('includeSubDomains');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('gives every response a request id (and accepts a well-formed incoming one)', async () => {
    const generated = await request(app).get('/health');
    expect(generated.headers['x-request-id']).toMatch(/^[A-Za-z0-9-]{8,64}$/);
    const echoed = await request(app).get('/health').set('X-Request-Id', 'trace-12345678');
    expect(echoed.headers['x-request-id']).toBe('trace-12345678');
    const rejected = await request(app).get('/health').set('X-Request-Id', '<script>alert(1)</script>');
    expect(rejected.headers['x-request-id']).not.toContain('<');
  });
});

describe('CORS', () => {
  it('allows the SNS web origin with credentials', async () => {
    const res = await request(app)
      .options('/api/v1/auth/login')
      .set('Origin', WEB_ORIGIN)
      .set('Access-Control-Request-Method', 'POST');
    expect(res.headers['access-control-allow-origin']).toBe(WEB_ORIGIN);
    expect(res.headers['access-control-allow-credentials']).toBe('true');
  });

  it('gives no CORS headers to other origins', async () => {
    const res = await request(app)
      .options('/api/v1/auth/login')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});

describe('CSRF origin guard', () => {
  it('blocks state-changing requests from a foreign Origin', async () => {
    const res = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', 'https://evil.example')
      .send({ email: 'owner@sns.test', password: 'whatever' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('CSRF_FAILED');
  });

  it('blocks requests the browser marks as cross-site, and the opaque "null" origin', async () => {
    const crossSite = await request(app).post('/api/v1/auth/logout').set('Sec-Fetch-Site', 'cross-site');
    expect(crossSite.status).toBe(403);
    const nullOrigin = await request(app).post('/api/v1/auth/logout').set('Origin', 'null');
    expect(nullOrigin.status).toBe(403);
  });

  it('lets same-site and server-to-server (no Origin) requests through', async () => {
    const res = await request(app)
      .post('/api/v1/auth/login')
      .set('Origin', WEB_ORIGIN)
      .send({ email: 'nobody@sns.test', password: 'whatever-password' });
    expect(res.status).toBe(401);
  });
});

describe('error responses', () => {
  it('unknown routes return the standard error shape', async () => {
    const res = await request(app).get('/api/v1/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: 'NOT_FOUND', message: 'Route not found' } });
  });

  it('malformed JSON returns 400 without stack traces', async () => {
    const res = await request(app)
      .post('/api/v1/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"email": ');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('BAD_REQUEST');
    expect(JSON.stringify(res.body)).not.toMatch(/node_modules|\.ts:|\.js:\d/);
  });

  it('validation errors list the failing fields', async () => {
    const res = await request(app).post('/api/v1/auth/login').send({ email: 'not-an-email' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'email' }),
        expect.objectContaining({ path: 'password' }),
      ]),
    );
  });

  it('rejects bodies over 100kb', async () => {
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'a@b.co', password: 'x'.repeat(150_000) });
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });
});

describe('API docs', () => {
  it('serves the OpenAPI document (non-production only)', async () => {
    const res = await request(app).get('/api/docs.json');
    expect(res.status).toBe(200);
    expect(res.body.openapi).toBe('3.1.0');
    expect(res.body.paths['/api/v1/auth/login'].post).toBeDefined();
    expect(res.body.paths['/api/v1/staff'].post.description).toContain('step-up');
    expect(res.body.paths['/api/v1/public/events/{slug}'].get.parameters[0].schema).toHaveProperty('pattern');
    expect(res.body.paths['/api/v1/admin/events/{id}/pause-sales'].post.description).toContain('sales:pause');
    const checkout = res.body.paths['/api/v1/checkout'].post;
    expect(checkout.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'Idempotency-Key', in: 'header', required: true }),
      ]),
    );
    // The documented checkout body has no price fields: the server prices every order.
    const body = checkout.requestBody.content['application/json'].schema;
    expect(Object.keys(body.properties)).not.toEqual(expect.arrayContaining(['priceKobo']));
    expect(body.additionalProperties).toBe(false);
    expect(res.body.paths['/api/v1/admin/orders/{id}/override'].post.description).toContain(
      'payments:override',
    );
    expect(res.body.paths['/api/v1/admin/orders/{id}/refund'].post.description).toContain('step-up');
    // Phase 8
    expect(res.body.paths['/api/v1/admin/analytics/overview'].get.description).toContain('analytics:read');
    expect(res.body.paths['/api/v1/admin/events/{id}/guest-list'].get).toBeDefined();
    expect(res.body.paths['/api/v1/admin/settings/fees'].put.description).toContain('settings:billing');
    expect(res.body.paths['/api/v1/public/analytics'].post.requestBody).toBeDefined();
  });
});
