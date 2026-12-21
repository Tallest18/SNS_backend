/** Event series, e.g. "SNS". Every event is an edition of a series. */
import { writeAudit } from '../../lib/audit.js';
import { Errors } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import type { RequestMeta } from '../../lib/request.js';
import type { SeriesCreateInput } from './series.schema.js';

export async function listSeries() {
  const rows = await prisma.eventSeries.findMany({
    orderBy: { createdAt: 'asc' },
    include: { _count: { select: { events: true } } },
  });
  return rows.map((s) => ({
    id: s.id,
    slug: s.slug,
    name: s.name,
    description: s.description,
    editions: s._count.events,
  }));
}

export async function createSeries(actorId: string, input: SeriesCreateInput, meta: RequestMeta) {
  if (await prisma.eventSeries.findUnique({ where: { slug: input.slug } })) {
    throw Errors.conflict('A series with that web address already exists');
  }
  const series = await prisma.$transaction(async (tx) => {
    const created = await tx.eventSeries.create({
      data: { slug: input.slug, name: input.name, description: input.description ?? null },
    });
    await writeAudit(
      {
        actor: { type: 'USER', userId: actorId },
        action: 'series.create',
        entityType: 'EventSeries',
        entityId: created.id,
        after: { slug: created.slug, name: created.name },
        meta,
      },
      tx,
    );
    return created;
  });
  return {
    id: series.id,
    slug: series.slug,
    name: series.name,
    description: series.description,
    editions: 0,
  };
}
