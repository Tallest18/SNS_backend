import type { Request, Response } from 'express';
import { Errors } from '../../lib/errors.js';
import { parseInput, requestMeta } from '../../lib/request.js';
import {
  promoCreateSchema,
  promoIdParamsSchema,
  promoListQuerySchema,
  promoUpdateSchema,
} from './promo.schema.js';
import * as promos from './promo.service.js';

function actorId(req: Request): string {
  if (req.auth?.kind !== 'user') throw Errors.forbidden();
  return req.auth.userId;
}

export async function list(req: Request, res: Response) {
  const filter = parseInput(promoListQuerySchema, req.query);
  res.json({ promoCodes: await promos.listPromoCodes(filter), promoters: await promos.promoterOptions() });
}

export async function get(req: Request, res: Response) {
  const { id } = parseInput(promoIdParamsSchema, req.params);
  res.json({ promoCode: await promos.getPromoCode(id) });
}

export async function create(req: Request, res: Response) {
  const input = parseInput(promoCreateSchema, req.body);
  res.status(201).json({ promoCode: await promos.createPromoCode(actorId(req), input, requestMeta(req)) });
}

export async function update(req: Request, res: Response) {
  const { id } = parseInput(promoIdParamsSchema, req.params);
  const input = parseInput(promoUpdateSchema, req.body);
  res.json({ promoCode: await promos.updatePromoCode(actorId(req), id, input, requestMeta(req)) });
}

export async function remove(req: Request, res: Response) {
  const { id } = parseInput(promoIdParamsSchema, req.params);
  await promos.deletePromoCode(actorId(req), id, requestMeta(req));
  res.status(204).end();
}
