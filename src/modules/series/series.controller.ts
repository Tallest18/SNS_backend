import type { Request, Response } from 'express';
import { Errors } from '../../lib/errors.js';
import { parseInput, requestMeta } from '../../lib/request.js';
import { seriesCreateSchema } from './series.schema.js';
import * as series from './series.service.js';

export async function list(_req: Request, res: Response) {
  res.json({ data: await series.listSeries() });
}

export async function create(req: Request, res: Response) {
  if (req.auth?.kind !== 'user') throw Errors.forbidden();
  const input = parseInput(seriesCreateSchema, req.body);
  res.status(201).json({ series: await series.createSeries(req.auth.userId, input, requestMeta(req)) });
}
