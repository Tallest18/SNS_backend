/** An in-memory Cloudinary for tests: uploads, the Admin API, rename (hide / show) and destroy. */
import { setCloudinaryFetch, signCloudinaryParams } from '../lib/cloudinary.js';

interface StoredImage {
  type: 'upload' | 'authenticated';
  format: string;
  bytes: number;
  width: number;
  height: number;
}

const SECRET = 'test-only-cloudinary-secret';
const json = (status: number, body: unknown) => Promise.resolve(Response.json(body, { status }));

export function createFakeCloudinary() {
  const images = new Map<string, StoredImage>();
  const calls: { method: string; path: string; params: Record<string, string> }[] = [];
  const fake = {
    images,
    calls,
    down: false,
    /** What a browser does with a signature from the API. */
    put(publicId: string, data: Partial<StoredImage> = {}) {
      images.set(publicId, {
        type: 'upload',
        format: 'jpg',
        bytes: 400_000,
        width: 1600,
        height: 1067,
        ...data,
      });
    },
    install() {
      setCloudinaryFetch((input, init) => {
        const url = new URL(input);
        const path = url.pathname.replace('/v1_1/sns-test/', '');
        const params: Record<string, string> = {};
        if (init?.body instanceof FormData) {
          init.body.forEach((value, key) => (params[key] = String(value)));
        }
        calls.push({ method: init?.method ?? 'GET', path, params });
        if (fake.down) return Promise.reject(new TypeError('fetch failed'));

        if (init?.method === 'POST') {
          // Cloudinary refuses anything whose signature doesn't cover exactly what was sent.
          const { signature, api_key: _key, file: _file, ...signed } = params;
          if (signature !== signCloudinaryParams(signed, SECRET)) return json(401, { error: 'signature' });
        }
        if (path === 'image/upload') {
          fake.put(params.public_id!, { format: 'png' });
          return json(200, { public_id: params.public_id });
        }
        if (path === 'image/rename') {
          const image = images.get(params.from_public_id!);
          if (!image || image.type !== params.type) return json(404, { error: 'not found' });
          image.type = params.to_type as StoredImage['type'];
          return json(200, {});
        }
        if (path === 'image/destroy') {
          const image = images.get(params.public_id!);
          if (image?.type === params.type) images.delete(params.public_id!);
          return json(200, { result: image ? 'ok' : 'not found' });
        }
        if (path === 'resources/image/upload') {
          return json(200, {
            resources: url.searchParams.getAll('public_ids[]').flatMap((id) => {
              const image = images.get(id);
              return image ? [{ public_id: id, ...image }] : [];
            }),
          });
        }
        const single = images.get(path.replace('resources/image/upload/', ''));
        const id = path.replace('resources/image/upload/', '');
        return single ? json(200, { public_id: id, ...single }) : json(404, {});
      });
    },
    uninstall() {
      setCloudinaryFetch((input, init) => fetch(input, init));
    },
  };
  return fake;
}
