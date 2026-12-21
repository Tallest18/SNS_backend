import type { Request, Response } from 'express';
import { Errors } from '../../lib/errors.js';
import { parseInput, requestMeta } from '../../lib/request.js';
import {
  entryParamsSchema,
  eventParamsSchema,
  slugParamsSchema,
  waitlistJoinSchema,
  waitlistNotifySchema,
} from './waitlist.schema.js';
import * as waitlist from './waitlist.service.js';

function actorId(req: Request): string {
  if (req.auth?.kind !== 'user') throw Errors.forbidden();
  return req.auth.userId;
}

/** POST /public/waitlist/:slug: same answer whether or not the number was already on the list. */
export async function join(req: Request, res: Response) {
  const { slug } = parseInput(slugParamsSchema, req.params);
  const input = parseInput(waitlistJoinSchema, req.body);
  res.set('Cache-Control', 'no-store');
  res.status(201).json(await waitlist.joinWaitlist(slug, input, requestMeta(req)));
}

export async function list(req: Request, res: Response) {
  const { eventId } = parseInput(eventParamsSchema, req.params);
  res.json({ waitlist: await waitlist.waitlistForEvent(eventId) });
}

export async function notify(req: Request, res: Response) {
  const { eventId } = parseInput(eventParamsSchema, req.params);
  const { message } = parseInput(waitlistNotifySchema, req.body);
  res.status(202).json(await waitlist.notifyWaitlist(actorId(req), eventId, message, requestMeta(req)));
}

export async function remove(req: Request, res: Response) {
  const { eventId, entryId } = parseInput(entryParamsSchema, req.params);
  await waitlist.removeEntry(actorId(req), eventId, entryId, requestMeta(req));
  res.status(204).end();
}
