/**
 * Party photos (Section 4.7): albums, public gallery, "find my photos", and photo privacy.
 *
 * Who can do what:
 *  - Owner / Admin upload, publish, tag, hide and delete. Every change is in the audit log.
 *  - Everyone sees photos of PUBLISHED albums that are not hidden. Names are never shown: who is
 *    tagged in a photo is known only to that person and the host.
 *  - A signed-in guest can tag themselves, and only in photos of a party they had a ticket for.
 *  - Anyone can ask for a photo to be taken down. If the host had tagged the person asking, the
 *    photo is hidden straight away; otherwise the host gets an alert and hides it in one tap.
 */
import { GALLERY } from '../../config/constants.js';
import type { Photo, Prisma } from '../../generated/prisma/client.js';
import { enqueue } from '../../jobs/queue.js';
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { alertHost } from '../../lib/host-alerts.js';
import { logger } from '../../lib/logger.js';
import { fullName } from '../../lib/names.js';
import { maskPhone } from '../../lib/phone.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import {
  adminPhotoUrls,
  createUploadSignatures,
  deleteFile,
  photoUrls,
  verifyUploads,
} from './gallery-images.js';
import type { AlbumUpdate, PhotosAdd, PhotoUpdate, RemovalDecision } from './gallery.schema.js';

const PHOTO_ORDER = [
  { sortOrder: 'asc' },
  { createdAt: 'asc' },
  { id: 'asc' },
] satisfies Prisma.PhotoOrderByWithRelationInput[];
const user = (userId: string) => ({ type: 'USER', userId }) as const;

// ── Admin: albums ──

/** Parties that can have photos: any that has started. Newest first. */
export async function listAlbums(now = new Date()) {
  const events = await prisma.event.findMany({
    where: {
      OR: [
        { startsAt: { lte: now }, status: { in: ['PUBLISHED', 'SOLD_OUT', 'PAST'] } },
        { gallery: { isNot: null } },
      ],
    },
    select: {
      id: true,
      slug: true,
      title: true,
      startsAt: true,
      gallery: { select: { id: true, isPublished: true, _count: { select: { photos: true } } } },
    },
    orderBy: { startsAt: 'desc' },
    take: 100,
  });
  const pending = await prisma.photoRemovalRequest.count({ where: { status: 'PENDING' } });
  return {
    pendingRemovals: pending,
    albums: events.map((e) => ({
      eventId: e.id,
      slug: e.slug,
      title: e.title,
      startsAt: e.startsAt.toISOString(),
      isPublished: e.gallery?.isPublished ?? false,
      photos: e.gallery?._count.photos ?? 0,
    })),
  };
}

/** Every party has at most one album; it is made the first time it's needed. */
async function albumFor(eventId: string) {
  const event = await prisma.event.findUnique({ where: { id: eventId } });
  if (!event) throw Errors.notFound('Event not found');
  if (event.status === 'DRAFT' || event.status === 'CANCELLED') {
    throw Errors.conflict('Photos can be added once the party has been published');
  }
  const album = await prisma.galleryAlbum.upsert({
    where: { eventId },
    create: { eventId, title: event.title },
    update: {},
  });
  return { event, album };
}

const adminPhotoInclude = {
  tags: {
    orderBy: { createdAt: 'asc' },
    select: {
      source: true,
      contact: { select: { id: true, firstName: true, lastName: true, phone: true } },
    },
  },
} satisfies Prisma.PhotoInclude;

function toAdminPhoto(photo: Prisma.PhotoGetPayload<{ include: typeof adminPhotoInclude }>) {
  return {
    id: photo.id,
    ...adminPhotoUrls(photo),
    width: photo.width,
    height: photo.height,
    alt: photo.alt,
    isHidden: photo.isHidden,
    hiddenReason: photo.hiddenReason,
    tags: photo.tags.map((tag) => ({
      contactId: tag.contact.id,
      name: fullName(tag.contact),
      phone: tag.contact.phone ? maskPhone(tag.contact.phone) : null,
      source: tag.source,
    })),
  };
}

async function adminPhotos(where: Prisma.PhotoWhereInput) {
  const photos = await prisma.photo.findMany({
    where,
    include: adminPhotoInclude,
    orderBy: PHOTO_ORDER,
    take: GALLERY.maxPhotos,
  });
  return photos.map(toAdminPhoto);
}

/** Changes to one photo answer with just that photo, so a big album isn't sent again every time. */
async function adminPhoto(id: string) {
  const [photo] = await adminPhotos({ id });
  if (!photo) throw Errors.notFound('Photo not found');
  return photo;
}

export async function getAlbum(eventId: string) {
  const { event, album } = await albumFor(eventId);
  return {
    eventId,
    slug: event.slug,
    eventTitle: event.title,
    title: album.title,
    isPublished: album.isPublished,
    publishedAt: album.publishedAt?.toISOString() ?? null,
    maxPhotos: GALLERY.maxPhotos,
    photos: await adminPhotos({ albumId: album.id }),
  };
}

export async function updateAlbum(actorId: string, eventId: string, input: AlbumUpdate, meta: RequestMeta) {
  const { album } = await albumFor(eventId);
  if (input.isPublished && !album.isPublished) {
    const visible = await prisma.photo.count({ where: { albumId: album.id, isHidden: false } });
    if (visible === 0) throw Errors.conflict('Add some photos before you publish the album');
  }
  await prisma.$transaction(async (tx) => {
    await tx.galleryAlbum.update({
      where: { id: album.id },
      data: {
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.isPublished !== undefined ? { isPublished: input.isPublished } : {}),
        ...(input.isPublished && !album.publishedAt ? { publishedAt: new Date() } : {}),
      },
    });
    await writeAudit(
      {
        actor: user(actorId),
        action: 'gallery.album.update',
        entityType: 'GalleryAlbum',
        entityId: album.id,
        before: { title: album.title, isPublished: album.isPublished },
        after: { ...input },
        meta,
      },
      tx,
    );
  });
  return { title: input.title ?? album.title, isPublished: input.isPublished ?? album.isPublished };
}

// ── Admin: photos ──

async function roomFor(albumId: string, count: number) {
  const existing = await prisma.photo.count({ where: { albumId } });
  if (existing + count > GALLERY.maxPhotos) {
    throw Errors.conflict(`An album holds up to ${GALLERY.maxPhotos} photos. This one has ${existing}.`);
  }
  return existing;
}

export async function uploadSignatures(eventId: string, count: number) {
  const { album } = await albumFor(eventId);
  await roomFor(album.id, count);
  return createUploadSignatures(album.id, count);
}

export async function addPhotos(actorId: string, eventId: string, input: PhotosAdd, meta: RequestMeta) {
  const { event, album } = await albumFor(eventId);
  const existing = await roomFor(album.id, input.photos.length);
  const verified = await verifyUploads(
    album.id,
    input.photos.map((p) => p.publicId),
  );
  const alt = new Map(input.photos.map((p) => [p.publicId, p.alt ?? null]));
  // skipDuplicates: a "save" that is sent twice adds each photo once.
  const { count } = await prisma.photo.createMany({
    data: verified.map((photo, i) => ({
      albumId: album.id,
      publicId: photo.publicId,
      url: photo.url,
      width: photo.width,
      height: photo.height,
      alt: alt.get(photo.publicId) ?? null,
      sortOrder: existing + i,
      uploadedById: actorId,
    })),
    skipDuplicates: true,
  });
  await writeAudit({
    actor: user(actorId),
    action: 'gallery.photos.add',
    entityType: 'GalleryAlbum',
    entityId: album.id,
    after: { added: count, event: event.title },
    meta,
  });
  return adminPhotos({ albumId: album.id, publicId: { in: verified.map((photo) => photo.publicId) } });
}

async function photoOrThrow(id: string) {
  const photo = await prisma.photo.findUnique({
    where: { id },
    include: { album: { include: { event: { select: { id: true, slug: true, title: true } } } } },
  });
  if (!photo) throw Errors.notFound('Photo not found');
  return photo;
}

/** The site follows the database at once; the file itself is locked or unlocked by a job. */
async function lockFile(photoId: string) {
  try {
    await enqueue('photo-privacy', { photoId });
  } catch (error) {
    logger.error({ err: error, photoId }, 'could not queue the photo privacy job');
  }
}

async function setHidden(
  tx: Prisma.TransactionClient,
  photo: Pick<Photo, 'id' | 'isHidden'>,
  hidden: boolean,
  why: { reason: string | null; actorId: string | null; contactId?: string | null; meta: RequestMeta },
) {
  await tx.photo.update({
    where: { id: photo.id },
    data: { isHidden: hidden, hiddenReason: hidden ? why.reason : null },
  });
  await writeAudit(
    {
      actor: why.actorId
        ? user(why.actorId)
        : why.contactId
          ? { type: 'CONTACT', contactId: why.contactId }
          : { type: 'SYSTEM' },
      action: hidden ? 'gallery.photo.hide' : 'gallery.photo.show',
      entityType: 'Photo',
      entityId: photo.id,
      before: { isHidden: photo.isHidden },
      after: { isHidden: hidden },
      ...(why.reason ? { reason: why.reason } : {}),
      meta: why.meta,
    },
    tx,
  );
}

export async function updatePhoto(actorId: string, id: string, input: PhotoUpdate, meta: RequestMeta) {
  const photo = await photoOrThrow(id);
  const hide = input.isHidden;
  await prisma.$transaction(async (tx) => {
    if (input.alt !== undefined) await tx.photo.update({ where: { id }, data: { alt: input.alt } });
    if (hide !== undefined && hide !== photo.isHidden) {
      await setHidden(tx, photo, hide, { reason: hide ? 'hidden by staff' : null, actorId, meta });
      // Hiding a photo answers the open requests about it.
      if (hide) await answerRequests(tx, id, 'COMPLETED', actorId);
    }
  });
  if (hide !== undefined && hide !== photo.isHidden) await lockFile(id);
  return adminPhoto(id);
}

function answerRequests(
  tx: Prisma.TransactionClient,
  photoId: string,
  status: 'COMPLETED' | 'REJECTED',
  actorId: string,
) {
  return tx.photoRemovalRequest.updateMany({
    where: { photoId, status: 'PENDING' },
    data: { status, resolvedById: actorId, resolvedAt: new Date() },
  });
}

export async function deletePhoto(actorId: string, id: string, meta: RequestMeta) {
  const photo = await photoOrThrow(id);
  // The file first: if Cloudinary is down nothing is lost and the host can try again.
  await deleteFile(photo.publicId);
  await prisma.$transaction(async (tx) => {
    await tx.photo.delete({ where: { id } });
    await writeAudit(
      {
        actor: user(actorId),
        action: 'gallery.photo.delete',
        entityType: 'Photo',
        entityId: id,
        before: { event: photo.album.event.title, alt: photo.alt },
        meta,
      },
      tx,
    );
  });
}

// ── Admin: tags ──

const wasThere = (eventId: string): Prisma.ContactWhereInput => ({
  anonymisedAt: null,
  ticketsHeld: { some: { eventId, status: { in: ['VALID', 'CHECKED_IN'] } } },
});

/** People who had a ticket for this party, to tag. Numbers stay masked. */
export async function searchGuests(eventId: string, q: string) {
  const digits = q.replace(/\D/g, '');
  const contacts = await prisma.contact.findMany({
    where: {
      ...wasThere(eventId),
      OR: [
        ...q
          .split(/\s+/)
          .slice(0, 3)
          .map((word) => ({
            OR: [
              { firstName: { contains: word, mode: 'insensitive' as const } },
              { lastName: { contains: word, mode: 'insensitive' as const } },
            ],
          })),
        ...(digits.length >= 4 ? [{ phone: { contains: digits.replace(/^0/, '') } }] : []),
      ],
    },
    select: { id: true, firstName: true, lastName: true, phone: true },
    orderBy: [{ firstName: 'asc' }, { lastName: 'asc' }],
    take: 10,
  });
  return contacts.map((c) => ({
    id: c.id,
    name: fullName(c),
    phone: c.phone ? maskPhone(c.phone) : null,
  }));
}

export async function tagGuest(actorId: string, photoId: string, contactId: string, meta: RequestMeta) {
  const photo = await photoOrThrow(photoId);
  const { event } = photo.album;
  const guest = await prisma.contact.findFirst({ where: { id: contactId, ...wasThere(event.id) } });
  if (!guest) throw Errors.badRequest('Only people who had a ticket for this party can be tagged');
  await prisma.photoTag.createMany({
    data: [{ photoId, contactId, source: 'ADMIN' }],
    skipDuplicates: true,
  });
  await writeAudit({
    actor: user(actorId),
    action: 'gallery.photo.tag',
    entityType: 'Photo',
    entityId: photoId,
    after: { contactId },
    meta,
  });
  return adminPhoto(photoId);
}

export async function untagGuest(actorId: string, photoId: string, contactId: string, meta: RequestMeta) {
  const { count } = await prisma.photoTag.deleteMany({ where: { photoId, contactId } });
  if (count > 0) {
    await writeAudit({
      actor: user(actorId),
      action: 'gallery.photo.untag',
      entityType: 'Photo',
      entityId: photoId,
      before: { contactId },
      meta,
    });
  }
  return adminPhoto(photoId);
}

// ── Public gallery ──

const publicAlbum = {
  isPublished: true,
  event: { status: { in: ['PUBLISHED', 'SOLD_OUT', 'PAST'] } },
} satisfies Prisma.GalleryAlbumWhereInput;

function toPublicPhoto(photo: Photo, event: { slug: string; title: string }) {
  return {
    id: photo.id,
    // Short and stable, so two downloads from one party don't overwrite each other.
    ...photoUrls(photo, `${event.slug}-${photo.sortOrder + 1}`),
    width: photo.width,
    height: photo.height,
    alt: photo.alt ?? `Guests at ${event.title}`,
  };
}
export type PublicPhoto = ReturnType<typeof toPublicPhoto>;

export async function listPublicAlbums() {
  const albums = await prisma.galleryAlbum.findMany({
    where: { ...publicAlbum, photos: { some: { isHidden: false } } },
    include: {
      event: { select: { slug: true, title: true, editionLabel: true, theme: true, startsAt: true } },
      photos: { where: { isHidden: false }, orderBy: PHOTO_ORDER, take: 1 },
      _count: { select: { photos: { where: { isHidden: false } } } },
    },
    orderBy: { event: { startsAt: 'desc' } },
    take: 100,
  });
  return albums.map((album) => ({
    slug: album.event.slug,
    title: album.title,
    eventTitle: album.event.title,
    editionLabel: album.event.editionLabel,
    startsAt: album.event.startsAt.toISOString(),
    photoCount: album._count.photos,
    cover: toPublicPhoto(album.photos[0]!, album.event),
  }));
}

async function visibleAlbum(slug: string) {
  const album = await prisma.galleryAlbum.findFirst({
    where: { ...publicAlbum, event: { slug, status: publicAlbum.event.status } },
    include: { event: { select: { id: true, slug: true, title: true, startsAt: true } } },
  });
  if (!album) throw Errors.notFound('There are no photos for this party yet');
  return album;
}

export async function getPublicAlbum(slug: string, page: { cursor?: string | undefined; limit: number }) {
  const album = await visibleAlbum(slug);
  const where = { albumId: album.id, isHidden: false };
  const [photos, total] = await Promise.all([
    prisma.photo.findMany({
      where,
      orderBy: PHOTO_ORDER,
      take: page.limit + 1,
      ...(page.cursor ? { cursor: { id: page.cursor }, skip: 1 } : {}),
    }),
    prisma.photo.count({ where }),
  ]);
  const shown = photos.slice(0, page.limit);
  return {
    slug,
    title: album.title,
    eventTitle: album.event.title,
    startsAt: album.event.startsAt.toISOString(),
    photoCount: total,
    photos: shown.map((photo) => toPublicPhoto(photo, album.event)),
    nextCursor: photos.length > page.limit ? shown[shown.length - 1]!.id : null,
  };
}

/** A photo anyone can see right now, or "not found" (hidden and unpublished look the same). */
async function visiblePhoto(id: string) {
  const photo = await prisma.photo.findFirst({
    where: { id, isHidden: false, album: publicAlbum },
    include: { album: { include: { event: { select: { id: true, slug: true, title: true } } } } },
  });
  if (!photo) throw Errors.notFound('Photo not found');
  return photo;
}

// ── "Find my photos" ──

export async function myPhotos(contactId: string) {
  const [tags, parties] = await Promise.all([
    prisma.photoTag.findMany({
      where: { contactId, photo: { isHidden: false, album: publicAlbum } },
      include: { photo: { include: { album: { include: { event: true } } } } },
      orderBy: [{ photo: { album: { event: { startsAt: 'desc' } } } }, { photo: { sortOrder: 'asc' } }],
      take: 300,
    }),
    prisma.galleryAlbum.findMany({
      where: {
        ...publicAlbum,
        event: {
          status: publicAlbum.event.status,
          tickets: { some: { holderContactId: contactId, status: { in: ['VALID', 'CHECKED_IN'] } } },
        },
      },
      select: { event: { select: { slug: true, title: true } } },
      orderBy: { event: { startsAt: 'desc' } },
      take: 50,
    }),
  ]);
  return {
    photos: tags.map(({ photo }) => ({
      ...toPublicPhoto(photo, photo.album.event),
      party: { slug: photo.album.event.slug, title: photo.album.event.title },
    })),
    /** Parties this person went to: the only galleries where they can tag themselves. */
    parties: parties.map((p) => p.event),
  };
}

export async function tagMyself(contactId: string, photoId: string) {
  const photo = await visiblePhoto(photoId);
  const guest = await prisma.contact.findFirst({
    where: { id: contactId, ...wasThere(photo.album.event.id) },
    select: { id: true },
  });
  if (!guest) throw Errors.forbidden('You can tag yourself in photos of parties you had a ticket for');
  await prisma.photoTag.createMany({
    // They are looking at the photo, so there is nothing to notify them about.
    data: [{ photoId, contactId, source: 'SELF', notifiedAt: new Date() }],
    skipDuplicates: true,
  });
}

/** Works for tags the host added too, and for photos that are no longer visible. */
export async function untagMyself(contactId: string, photoId: string) {
  await prisma.photoTag.deleteMany({ where: { photoId, contactId } });
}

// ── Photo privacy ──

/**
 * "Please take this photo down." The reply is the same whatever happens, so it can't be used to find
 * out who is tagged in a photo.
 */
export async function requestRemoval(
  photoId: string,
  contactId: string | null,
  reason: string | null,
  meta: RequestMeta,
): Promise<void> {
  const photo = await visiblePhoto(photoId);
  const event = photo.album.event;
  // The host said "this is them": no need to wait. (A self-tag proves nothing, or anyone with a
  // ticket could take down every photo.)
  const taggedByHost =
    contactId !== null &&
    (await prisma.photoTag.count({ where: { photoId, contactId, source: 'ADMIN' } })) > 0;
  const open = await prisma.photoRemovalRequest.findFirst({
    where: { photoId, contactId, status: 'PENDING' },
    select: { id: true },
  });
  if (open && !taggedByHost) return;

  await prisma.$transaction(async (tx) => {
    await tx.photoRemovalRequest.create({
      data: {
        photoId,
        contactId,
        reason,
        ...(taggedByHost ? { status: 'COMPLETED', resolvedAt: new Date() } : {}),
      },
    });
    if (taggedByHost) {
      await setHidden(tx, photo, true, {
        reason: 'the person in it asked',
        actorId: null,
        contactId,
        meta,
      });
    }
  });
  if (taggedByHost) await lockFile(photoId);
  await alertHost(
    'PHOTO_REMOVAL',
    taggedByHost
      ? `Someone you tagged asked for their photo from ${event.title} to be taken down. It is hidden already; see Admin → Gallery.`
      : `Someone asked for a photo from ${event.title} to be taken down. Hide it in Admin → Gallery → Removal requests.`,
  );
}

export async function listRemovals(status: 'PENDING' | 'COMPLETED' | 'REJECTED') {
  const requests = await prisma.photoRemovalRequest.findMany({
    where: { status },
    include: {
      contact: { select: { firstName: true, lastName: true, phone: true } },
      photo: { include: { album: { include: { event: { select: { id: true, title: true } } } } } },
    },
    orderBy: { createdAt: status === 'PENDING' ? 'asc' : 'desc' },
    take: 100,
  });
  return requests.map((r) => ({
    id: r.id,
    status: r.status,
    reason: r.reason,
    createdAt: r.createdAt.toISOString(),
    from: r.contact
      ? { name: fullName(r.contact), phone: r.contact.phone ? maskPhone(r.contact.phone) : null }
      : null,
    party: r.photo.album.event,
    photo: { id: r.photo.id, isHidden: r.photo.isHidden, alt: r.photo.alt, ...adminPhotoUrls(r.photo) },
  }));
}

export async function decideRemoval(
  actorId: string,
  id: string,
  decision: RemovalDecision,
  meta: RequestMeta,
) {
  const request = await prisma.photoRemovalRequest.findUnique({ where: { id }, include: { photo: true } });
  if (!request) throw Errors.notFound('Request not found');
  if (request.status !== 'PENDING') throw Errors.conflict('This request was already answered');
  if (decision === 'DELETE') {
    // Deleting the photo deletes its requests with it.
    await deletePhoto(actorId, request.photoId, meta);
    return;
  }
  const hide = decision === 'HIDE';
  await prisma.$transaction(async (tx) => {
    await answerRequests(tx, request.photoId, hide ? 'COMPLETED' : 'REJECTED', actorId);
    if (hide && !request.photo.isHidden) {
      await setHidden(tx, request.photo, true, { reason: 'removal request', actorId, meta });
    }
    if (!hide) {
      await writeAudit(
        {
          actor: user(actorId),
          action: 'gallery.removal.reject',
          entityType: 'PhotoRemovalRequest',
          entityId: id,
          meta,
        },
        tx,
      );
    }
  });
  if (hide) await lockFile(request.photoId);
}
