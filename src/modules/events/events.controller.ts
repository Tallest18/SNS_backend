import type { Request, Response } from 'express';
import { Errors } from '../../lib/errors.js';
import { parseInput, requestMeta } from '../../lib/request.js';
import * as publicEvents from './events-public.service.js';
import {
  assignStaffSchema,
  eventCreateSchema,
  eventIdParamsSchema,
  eventStaffParamsSchema,
  eventSlugParamsSchema,
  eventStatusSchema,
  eventUpdateSchema,
  pauseSalesSchema,
  publicEventsQuerySchema,
} from './events.schema.js';
import * as events from './events.service.js';
import * as eventStaff from './event-staff.service.js';
import { guestList as buildGuestList } from './guest-list.service.js';
import { guestListQuerySchema } from '../analytics/analytics.schema.js';

function actorId(req: Request): string {
  if (req.auth?.kind !== 'user') throw Errors.forbidden();
  return req.auth.userId;
}

/** Public data may be cached briefly by browsers and CDNs. */
function cachePublic(res: Response, seconds: number) {
  res.set('Cache-Control', `public, max-age=${seconds}, stale-while-revalidate=${seconds * 4}`);
}

// ── Public ──

export async function listPublic(req: Request, res: Response) {
  const { scope } = parseInput(publicEventsQuerySchema, req.query);
  cachePublic(res, 30);
  res.json({ data: await publicEvents.listPublicEvents(scope) });
}

export async function getPublic(req: Request, res: Response) {
  const { slug } = parseInput(eventSlugParamsSchema, req.params);
  cachePublic(res, 30);
  res.json({ event: await publicEvents.getPublicEvent(slug) });
}

export async function availability(req: Request, res: Response) {
  const { slug } = parseInput(eventSlugParamsSchema, req.params);
  cachePublic(res, 10);
  res.json(await publicEvents.getPublicAvailability(slug));
}

// ── Admin ──

export async function listAdmin(_req: Request, res: Response) {
  res.json({ data: await events.listAdminEvents() });
}

export async function getAdmin(req: Request, res: Response) {
  const { id } = parseInput(eventIdParamsSchema, req.params);
  res.json({ event: await events.getAdminEvent(id) });
}

export async function create(req: Request, res: Response) {
  const input = parseInput(eventCreateSchema, req.body);
  res.status(201).json({ event: await events.createEvent(actorId(req), input, requestMeta(req)) });
}

export async function update(req: Request, res: Response) {
  const { id } = parseInput(eventIdParamsSchema, req.params);
  const input = parseInput(eventUpdateSchema, req.body);
  res.json({ event: await events.updateEvent(actorId(req), id, input, requestMeta(req)) });
}

export async function setStatus(req: Request, res: Response) {
  const { id } = parseInput(eventIdParamsSchema, req.params);
  const { status } = parseInput(eventStatusSchema, req.body);
  res.json({ event: await events.setEventStatus(actorId(req), id, status, requestMeta(req)) });
}

export async function pause(req: Request, res: Response) {
  const { id } = parseInput(eventIdParamsSchema, req.params);
  const { reason } = parseInput(pauseSalesSchema, req.body);
  res.json({ event: await events.pauseSales(actorId(req), id, reason, requestMeta(req)) });
}

export async function resume(req: Request, res: Response) {
  const { id } = parseInput(eventIdParamsSchema, req.params);
  res.json({ event: await events.resumeSales(actorId(req), id, requestMeta(req)) });
}

export async function remove(req: Request, res: Response) {
  const { id } = parseInput(eventIdParamsSchema, req.params);
  await events.deleteEvent(actorId(req), id, requestMeta(req));
  res.status(204).end();
}

// ── Door team ──

export async function listStaff(req: Request, res: Response) {
  const { id } = parseInput(eventIdParamsSchema, req.params);
  res.json({ staff: await eventStaff.listEventStaff(id) });
}

export async function assignStaff(req: Request, res: Response) {
  const { id } = parseInput(eventIdParamsSchema, req.params);
  const { userId } = parseInput(assignStaffSchema, req.body);
  res.json({ staff: await eventStaff.assignStaff(id, userId, actorId(req), requestMeta(req)) });
}

export async function unassignStaff(req: Request, res: Response) {
  const { id, userId } = parseInput(eventStaffParamsSchema, req.params);
  res.json({ staff: await eventStaff.unassignStaff(id, userId, actorId(req), requestMeta(req)) });
}

/** GET /admin/events/:id/guest-list?format=json|csv */
export async function guestList(req: Request, res: Response) {
  const { id } = parseInput(eventIdParamsSchema, req.params);
  const { format } = parseInput(guestListQuerySchema, req.query);
  const list = await buildGuestList(id, actorId(req), format, requestMeta(req));
  res.set('Cache-Control', 'no-store');
  if ('csv' in list) {
    res.set('Content-Type', 'text/csv; charset=utf-8');
    res.set('Content-Disposition', `attachment; filename="${list.filename}"`);
    res.send(list.csv);
    return;
  }
  res.json({ guestList: list });
}
