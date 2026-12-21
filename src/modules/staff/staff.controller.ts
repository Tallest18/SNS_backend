import type { Request, Response } from 'express';
import { Errors } from '../../lib/errors.js';
import { parseInput, requestMeta } from '../../lib/request.js';
import { staffCreateSchema, staffIdParamsSchema, staffUpdateSchema } from './staff.schema.js';
import * as staff from './staff.service.js';

function actorId(req: Request): string {
  if (req.auth?.kind !== 'user') throw Errors.forbidden();
  return req.auth.userId;
}

export async function list(_req: Request, res: Response) {
  res.json({ data: await staff.listStaff() });
}

export async function create(req: Request, res: Response) {
  const input = parseInput(staffCreateSchema, req.body);
  res.status(201).json(await staff.createStaff(actorId(req), input, requestMeta(req)));
}

export async function update(req: Request, res: Response) {
  const { id } = parseInput(staffIdParamsSchema, req.params);
  const input = parseInput(staffUpdateSchema, req.body);
  res.json({ staff: await staff.updateStaff(actorId(req), id, input, requestMeta(req)) });
}

export async function revokeSessions(req: Request, res: Response) {
  const { id } = parseInput(staffIdParamsSchema, req.params);
  res.json(await staff.revokeStaffSessions(actorId(req), id, requestMeta(req)));
}
