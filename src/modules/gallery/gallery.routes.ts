import { Router } from 'express';
import { requireContact } from '../../middleware/auth.js';
import { createRateLimiter } from '../../middleware/rate-limit.js';
import { requirePermission } from '../../middleware/roles.js';
import { requireTurnstile, type TurnstileVerifier } from '../../middleware/turnstile.js';
import * as controller from './gallery.controller.js';

const MINUTE = 60_000;

/** /api/v1/admin/gallery: Owner + Admin (`gallery:manage`). */
export function adminGalleryRoutes(): Router {
  const router = Router();
  router.use(requirePermission('gallery:manage'));
  // Tagging a few hundred photos after a party is normal work, so this is higher than `sensitive`.
  const write = createRateLimiter({ name: 'gallery-write', windowMs: 15 * MINUTE, limit: 1000 });

  router.get('/', controller.listAlbums);
  router.get('/removal-requests', controller.listRemovals);
  router.post('/removal-requests/:id', write, controller.decideRemoval);
  router.patch('/photos/:id', write, controller.updatePhoto);
  router.delete('/photos/:id', write, controller.deletePhoto);
  router.post('/photos/:id/tags', write, controller.tag);
  router.delete('/photos/:id/tags/:contactId', write, controller.untag);
  router.get('/:eventId', controller.getAlbum);
  router.patch('/:eventId', write, controller.updateAlbum);
  router.post('/:eventId/signatures', write, controller.signUploads);
  router.post('/:eventId/photos', write, controller.addPhotos);
  router.get('/:eventId/guests', controller.searchGuests);
  return router;
}

/** /api/v1/public/gallery: published albums, and asking for a photo to be taken down. */
export function publicGalleryRoutes(options: { turnstile: TurnstileVerifier }): Router {
  const router = Router();
  router.get('/', controller.publicAlbums);
  router.get('/:slug', controller.publicAlbum);
  router.post(
    '/photos/:id/removal',
    createRateLimiter({ name: 'photo-removal', windowMs: 60 * MINUTE, limit: 10, securityEvent: true }),
    requireTurnstile(options.turnstile),
    controller.requestRemoval,
  );
  return router;
}

/** /api/v1/me/photos: "find my photos" for the signed-in guest. */
export function myPhotoRoutes(): Router {
  const router = Router();
  router.use(requireContact);
  const write = createRateLimiter({ name: 'photo-self-tag', windowMs: 15 * MINUTE, limit: 120 });
  router.get('/', controller.myPhotos);
  router.put('/:id/tag', write, controller.tagMe);
  router.delete('/:id/tag', write, controller.untagMe);
  return router;
}
