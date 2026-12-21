import type { Request, Response } from 'express';
import { contactId, parseInput, requestMeta, staffId } from '../../lib/request.js';
import {
  albumParamsSchema,
  albumUpdateSchema,
  gallerySlugParamsSchema,
  guestSearchQuerySchema,
  photoParamsSchema,
  photosAddSchema,
  photoTagParamsSchema,
  photoTagSchema,
  photoUpdateSchema,
  publicPhotosQuerySchema,
  removalDecisionSchema,
  removalListQuerySchema,
  removalRequestSchema,
  uploadSignaturesSchema,
} from './gallery.schema.js';
import * as gallery from './gallery.service.js';

// ── Admin ──

export async function listAlbums(_req: Request, res: Response) {
  res.json(await gallery.listAlbums());
}

export async function getAlbum(req: Request, res: Response) {
  const { eventId } = parseInput(albumParamsSchema, req.params);
  res.json({ album: await gallery.getAlbum(eventId) });
}

export async function updateAlbum(req: Request, res: Response) {
  const { eventId } = parseInput(albumParamsSchema, req.params);
  const input = parseInput(albumUpdateSchema, req.body);
  res.json({ album: await gallery.updateAlbum(staffId(req), eventId, input, requestMeta(req)) });
}

/** Signatures for uploading straight from the browser to Cloudinary. */
export async function signUploads(req: Request, res: Response) {
  const { eventId } = parseInput(albumParamsSchema, req.params);
  const { count } = parseInput(uploadSignaturesSchema, req.body);
  res.set('Cache-Control', 'no-store');
  res.json(await gallery.uploadSignatures(eventId, count));
}

export async function addPhotos(req: Request, res: Response) {
  const { eventId } = parseInput(albumParamsSchema, req.params);
  const input = parseInput(photosAddSchema, req.body);
  res.status(201).json({ photos: await gallery.addPhotos(staffId(req), eventId, input, requestMeta(req)) });
}

export async function searchGuests(req: Request, res: Response) {
  const { eventId } = parseInput(albumParamsSchema, req.params);
  const { q } = parseInput(guestSearchQuerySchema, req.query);
  res.json({ data: await gallery.searchGuests(eventId, q) });
}

export async function updatePhoto(req: Request, res: Response) {
  const { id } = parseInput(photoParamsSchema, req.params);
  const input = parseInput(photoUpdateSchema, req.body);
  res.json({ photo: await gallery.updatePhoto(staffId(req), id, input, requestMeta(req)) });
}

export async function deletePhoto(req: Request, res: Response) {
  const { id } = parseInput(photoParamsSchema, req.params);
  await gallery.deletePhoto(staffId(req), id, requestMeta(req));
  res.status(204).end();
}

export async function tag(req: Request, res: Response) {
  const { id } = parseInput(photoParamsSchema, req.params);
  const input = parseInput(photoTagSchema, req.body);
  res.json({ photo: await gallery.tagGuest(staffId(req), id, input.contactId, requestMeta(req)) });
}

export async function untag(req: Request, res: Response) {
  const params = parseInput(photoTagParamsSchema, req.params);
  res.json({
    photo: await gallery.untagGuest(staffId(req), params.id, params.contactId, requestMeta(req)),
  });
}

export async function listRemovals(req: Request, res: Response) {
  const { status } = parseInput(removalListQuerySchema, req.query);
  res.json({ data: await gallery.listRemovals(status) });
}

export async function decideRemoval(req: Request, res: Response) {
  const { id } = parseInput(photoParamsSchema, req.params);
  const { decision } = parseInput(removalDecisionSchema, req.body);
  await gallery.decideRemoval(staffId(req), id, decision, requestMeta(req));
  res.status(204).end();
}

// ── Public ──

/** Short on purpose: a photo that gets hidden should vanish quickly. */
function cacheBriefly(res: Response) {
  res.set('Cache-Control', 'public, max-age=15');
}

export async function publicAlbums(_req: Request, res: Response) {
  cacheBriefly(res);
  res.json({ data: await gallery.listPublicAlbums() });
}

export async function publicAlbum(req: Request, res: Response) {
  const { slug } = parseInput(gallerySlugParamsSchema, req.params);
  const page = parseInput(publicPhotosQuerySchema, req.query);
  cacheBriefly(res);
  res.json({ album: await gallery.getPublicAlbum(slug, page) });
}

/** Works signed in or not. The answer never says whether the photo was hidden already. */
export async function requestRemoval(req: Request, res: Response) {
  const { id } = parseInput(photoParamsSchema, req.params);
  const { reason } = parseInput(removalRequestSchema, req.body);
  const contact = req.auth?.kind === 'contact' ? req.auth.contactId : null;
  await gallery.requestRemoval(id, contact, reason ?? null, requestMeta(req));
  res.status(202).json({ ok: true });
}

// ── Signed-in guests ──

export async function myPhotos(req: Request, res: Response) {
  res.set('Cache-Control', 'no-store');
  res.json(await gallery.myPhotos(contactId(req)));
}

export async function tagMe(req: Request, res: Response) {
  const { id } = parseInput(photoParamsSchema, req.params);
  await gallery.tagMyself(contactId(req), id);
  res.status(204).end();
}

export async function untagMe(req: Request, res: Response) {
  const { id } = parseInput(photoParamsSchema, req.params);
  await gallery.untagMyself(contactId(req), id);
  res.status(204).end();
}
