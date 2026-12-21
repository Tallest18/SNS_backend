/** Venues (admin only). Addresses are private until an event's reveal rule says otherwise. */
import type { Venue } from '../../generated/prisma/client.js';
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import type { VenueCreateInput, VenueUpdateInput } from './venues.schema.js';

function toView(v: Venue) {
  return {
    id: v.id,
    name: v.name,
    address: v.address,
    area: v.area,
    city: v.city,
    mapUrl: v.mapUrl,
    notes: v.notes,
  };
}
export type AdminVenue = ReturnType<typeof toView>;

export async function listVenues() {
  return (await prisma.venue.findMany({ orderBy: { name: 'asc' } })).map(toView);
}

export async function createVenue(actorId: string, input: VenueCreateInput, meta: RequestMeta) {
  const venue = await prisma.$transaction(async (tx) => {
    const created = await tx.venue.create({
      data: {
        name: input.name,
        address: input.address,
        area: input.area ?? null,
        ...(input.city ? { city: input.city } : {}),
        mapUrl: input.mapUrl ?? null,
        notes: input.notes ?? null,
      },
    });
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: 'venue.create',
        entityType: 'Venue',
        entityId: created.id,
        after: { name: created.name, area: created.area, city: created.city },
        meta,
      },
      tx,
    );
    return created;
  });
  return toView(venue);
}

export async function updateVenue(actorId: string, id: string, input: VenueUpdateInput, meta: RequestMeta) {
  const before = await prisma.venue.findUnique({ where: { id } });
  if (!before) throw Errors.notFound('Venue not found');
  const venue = await prisma.$transaction(async (tx) => {
    const after = await tx.venue.update({ where: { id }, data: input });
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: 'venue.update',
        entityType: 'Venue',
        entityId: id,
        before: { name: before.name, area: before.area, city: before.city },
        after: { name: after.name, area: after.area, city: after.city },
        meta,
      },
      tx,
    );
    return after;
  });
  return toView(venue);
}
