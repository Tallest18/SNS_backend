import type { Request, Response } from 'express';
import { Errors } from '../../lib/errors.js';
import { parseInput, requestMeta } from '../../lib/request.js';
import {
  compSchema,
  orderIdParamsSchema,
  orderListQuerySchema,
  overrideSchema,
  refundSchema,
} from './orders.schema.js';
import * as orders from './orders.service.js';

function actorId(req: Request): string {
  if (req.auth?.kind !== 'user') throw Errors.forbidden();
  return req.auth.userId;
}

export async function list(req: Request, res: Response) {
  res.json(await orders.listOrders(parseInput(orderListQuerySchema, req.query)));
}

export async function get(req: Request, res: Response) {
  const { id } = parseInput(orderIdParamsSchema, req.params);
  res.json({ order: await orders.getOrder(id) });
}

export async function resend(req: Request, res: Response) {
  const { id } = parseInput(orderIdParamsSchema, req.params);
  res.status(202).json(await orders.resendOrder(id, actorId(req), requestMeta(req)));
}

export async function refund(req: Request, res: Response) {
  const { id } = parseInput(orderIdParamsSchema, req.params);
  const { reason } = parseInput(refundSchema, req.body);
  res.json({ order: await orders.refundOrder(id, actorId(req), reason, requestMeta(req)) });
}

export async function override(req: Request, res: Response) {
  const { id } = parseInput(orderIdParamsSchema, req.params);
  const { reason } = parseInput(overrideSchema, req.body);
  res.json({ order: await orders.overridePayment(id, actorId(req), reason, requestMeta(req)) });
}

export async function comp(req: Request, res: Response) {
  const input = parseInput(compSchema, req.body);
  res.status(201).json({ order: await orders.issueComps(input, actorId(req), requestMeta(req)) });
}
