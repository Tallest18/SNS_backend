import type { Request, Response } from 'express';
import { Errors } from '../../lib/errors.js';
import { parseInput, requestMeta } from '../../lib/request.js';
import { venueCreateSchema, venueIdParamsSchema, venueUpdateSchema } from './venues.schema.js';
import * as venues from './venues.service.js';

function actorId(req: Request): string {
  if (req.auth?.kind !== 'user') throw Errors.forbidden();
  return req.auth.userId;
}

export async function list(_req: Request, res: Response) {
  res.json({ data: await venues.listVenues() });
}

export async function create(req: Request, res: Response) {
  const input = parseInput(venueCreateSchema, req.body);
  res.status(201).json({ venue: await venues.createVenue(actorId(req), input, requestMeta(req)) });
}

export async function update(req: Request, res: Response) {
  const { id } = parseInput(venueIdParamsSchema, req.params);
  const input = parseInput(venueUpdateSchema, req.body);
  res.json({ venue: await venues.updateVenue(actorId(req), id, input, requestMeta(req)) });
}
