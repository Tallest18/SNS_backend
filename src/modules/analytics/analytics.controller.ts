import type { Request, Response } from 'express';
import { parseInput } from '../../lib/request.js';
import { editionsQuerySchema, eventIdParamsSchema, trackSchema } from './analytics.schema.js';
import * as reports from './reports.service.js';
import * as tracking from './tracking.service.js';

/** POST /public/analytics: always 204, so the site never waits on it or learns anything from it. */
export async function track(req: Request, res: Response) {
  const input = parseInput(trackSchema, req.body);
  await tracking.trackVisit(input, {
    userAgent: req.get('user-agent'),
    optedOut: req.get('dnt') === '1' || req.get('sec-gpc') === '1',
  });
  res.status(204).end();
}

export async function overview(_req: Request, res: Response) {
  res.set('Cache-Control', 'no-store');
  res.json({ overview: await reports.overview() });
}

export async function eventReport(req: Request, res: Response) {
  const { id } = parseInput(eventIdParamsSchema, req.params);
  res.set('Cache-Control', 'no-store');
  res.json({ report: await reports.eventAnalytics(id) });
}

export async function editions(req: Request, res: Response) {
  const { seriesId } = parseInput(editionsQuerySchema, req.query);
  res.set('Cache-Control', 'no-store');
  res.json(await reports.editions(seriesId));
}
