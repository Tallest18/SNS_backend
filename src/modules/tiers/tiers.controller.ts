import type { Request, Response } from 'express';
import { Errors } from '../../lib/errors.js';
import { parseInput, requestMeta } from '../../lib/request.js';
import {
  eventIdParamsSchema,
  tierCreateSchema,
  tierIdParamsSchema,
  tierUpdateSchema,
} from './tiers.schema.js';
import * as tiers from './tiers.service.js';

function actorId(req: Request): string {
  if (req.auth?.kind !== 'user') throw Errors.forbidden();
  return req.auth.userId;
}

export async function create(req: Request, res: Response) {
  const { eventId } = parseInput(eventIdParamsSchema, req.params);
  const input = parseInput(tierCreateSchema, req.body);
  res.status(201).json({ tier: await tiers.createTier(actorId(req), eventId, input, requestMeta(req)) });
}

export async function update(req: Request, res: Response) {
  const { id } = parseInput(tierIdParamsSchema, req.params);
  const input = parseInput(tierUpdateSchema, req.body);
  res.json({ tier: await tiers.updateTier(actorId(req), id, input, requestMeta(req)) });
}

export async function remove(req: Request, res: Response) {
  const { id } = parseInput(tierIdParamsSchema, req.params);
  await tiers.deleteTier(actorId(req), id, requestMeta(req));
  res.status(204).end();
}
