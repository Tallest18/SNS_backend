/**
 * Signed Cloudinary uploads (Section 3A.4): the signature algorithm, what the browser is allowed to
 * upload, and the server-side re-check before an image is attached to an event.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { config } from '../config/env.js';
import {
  FLYER_MAX_BYTES,
  createFlyerUploadSignature,
  setCloudinaryFetch,
  signCloudinaryParams,
  verifyFlyerUpload,
} from './cloudinary.js';
import { AppError } from './errors.js';

const realFetch = (input: string, init?: RequestInit) => fetch(input, init);

afterEach(() => {
  setCloudinaryFetch(realFetch);
  (config as { cloudinaryEnabled: boolean }).cloudinaryEnabled = true;
});

/** A fake Cloudinary Admin API that answers with `resource` (or a status code). */
function fakeCloudinary(resource: Record<string, unknown> | number) {
  const calls: { url: string; auth: string | null }[] = [];
  setCloudinaryFetch((url, init) => {
    calls.push({ url, auth: new Headers(init?.headers).get('Authorization') });
    if (typeof resource === 'number') return Promise.resolve(new Response('{}', { status: resource }));
    return Promise.resolve(Response.json(resource));
  });
  return calls;
}

async function rejection(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error('expected the promise to reject');
}

describe('signCloudinaryParams', () => {
  it("matches Cloudinary's documented example", () => {
    // https://cloudinary.com/documentation/authentication_signatures (example values)
    const signature = signCloudinaryParams(
      { eager: 'w_400,h_300,c_pad|w_260,h_200,c_crop', public_id: 'sample_image', timestamp: 1315060510 },
      'abcd',
    );
    expect(signature).toBe('bfd09f95f331f558cbd1320e67aa8d488770583e');
  });

  it('sorts keys and skips empty values', () => {
    expect(signCloudinaryParams({ b: 2, a: 1, c: '' }, 's')).toBe(signCloudinaryParams({ a: 1, b: 2 }, 's'));
  });
});

describe('createFlyerUploadSignature', () => {
  it('signs one random public id in the flyer folder, images only', () => {
    const now = Date.UTC(2026, 11, 8, 10, 0, 0);
    const sig = createFlyerUploadSignature(now);
    expect(sig.publicId).toMatch(/^sns\/flyers\/[A-Za-z0-9_-]{16}$/);
    expect(sig.uploadUrl).toBe('https://api.cloudinary.com/v1_1/sns-test/image/upload');
    expect(sig.allowedFormats).toBe('jpg,png,webp');
    expect(sig.timestamp).toBe(now / 1000);
    expect(sig.maxBytes).toBe(FLYER_MAX_BYTES);
    expect(sig.signature).toBe(
      signCloudinaryParams(
        { allowed_formats: 'jpg,png,webp', public_id: sig.publicId, timestamp: sig.timestamp },
        'test-only-cloudinary-secret',
      ),
    );
    // The API secret itself is never sent to the browser.
    expect(JSON.stringify(sig)).not.toContain('test-only-cloudinary-secret');
    expect(createFlyerUploadSignature(now).publicId).not.toBe(sig.publicId);
  });

  it('refuses with 503 when Cloudinary is not configured', () => {
    (config as { cloudinaryEnabled: boolean }).cloudinaryEnabled = false;
    expect(() => createFlyerUploadSignature()).toThrow(expect.objectContaining({ status: 503 }));
  });
});

describe('verifyFlyerUpload', () => {
  const publicId = 'sns/flyers/AbCdEfGh12345678';
  const good = { public_id: publicId, format: 'jpg', bytes: 250_000, width: 904, height: 1080 };

  it('accepts a real upload and returns a metadata-stripping delivery URL', async () => {
    const calls = fakeCloudinary(good);
    const flyer = await verifyFlyerUpload(publicId);
    expect(flyer).toEqual({
      publicId,
      url: `https://res.cloudinary.com/sns-test/image/upload/f_auto,q_auto/${publicId}`,
      width: 904,
      height: 1080,
    });
    expect(calls[0]?.url).toBe(`https://api.cloudinary.com/v1_1/sns-test/resources/image/upload/${publicId}`);
    expect(calls[0]?.auth).toMatch(/^Basic /);
  });

  it.each([
    'sns/other/AbCdEfGh12345678',
    'sns/flyers/../secrets/AbCdEfGh',
    'sns/flyers/short',
    'https://evil.example/x.jpg',
  ])('rejects public ids outside our flyer folder without calling Cloudinary: %s', async (id) => {
    const calls = fakeCloudinary(good);
    expect((await rejection(verifyFlyerUpload(id))).status).toBe(400);
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['an SVG (can carry scripts)', { ...good, format: 'svg' }],
    ['a GIF', { ...good, format: 'gif' }],
    ['a file over 10 MB', { ...good, bytes: FLYER_MAX_BYTES + 1 }],
    ['a tiny image', { ...good, width: 300, height: 300 }],
    ['a different image', { ...good, public_id: 'sns/flyers/SomethingElse999' }],
  ])('rejects %s', async (_label, resource) => {
    fakeCloudinary(resource);
    expect((await rejection(verifyFlyerUpload(publicId))).status).toBe(400);
  });

  it('says "not found" when the upload does not exist', async () => {
    fakeCloudinary(404);
    expect((await rejection(verifyFlyerUpload(publicId))).status).toBe(400);
  });

  it('returns 503 when Cloudinary is down or unreachable', async () => {
    fakeCloudinary(500);
    expect((await rejection(verifyFlyerUpload(publicId))).status).toBe(503);
    setCloudinaryFetch(() => Promise.reject(new Error('ECONNRESET')));
    expect((await rejection(verifyFlyerUpload(publicId))).status).toBe(503);
  });
});
