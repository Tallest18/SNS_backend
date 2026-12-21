import type { Request, Response } from 'express';
import { parseInput, requestMeta, staffId } from '../../lib/request.js';
import {
  segmentCreateSchema,
  segmentParamsSchema,
  segmentPreviewSchema,
  segmentUpdateSchema,
} from './segments.schema.js';
import * as segments from './segments.service.js';

export async function list(_req: Request, res: Response) {
  res.json({ segments: await segments.listSegments() });
}

export async function preview(req: Request, res: Response) {
  const { rules } = parseInput(segmentPreviewSchema, req.body);
  res.json({ reach: await segments.segmentReach(rules) });
}

export async function create(req: Request, res: Response) {
  const input = parseInput(segmentCreateSchema, req.body);
  res.status(201).json({ segment: await segments.createSegment(staffId(req), input, requestMeta(req)) });
}

export async function update(req: Request, res: Response) {
  const { id } = parseInput(segmentParamsSchema, req.params);
  const input = parseInput(segmentUpdateSchema, req.body);
  res.json({ segment: await segments.updateSegment(staffId(req), id, input, requestMeta(req)) });
}

export async function remove(req: Request, res: Response) {
  const { id } = parseInput(segmentParamsSchema, req.params);
  await segments.deleteSegment(staffId(req), id, requestMeta(req));
  res.status(204).end();
}
