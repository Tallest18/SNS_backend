import type { Request, Response } from 'express';
import { contactId, parseInput, requestMeta, staffId } from '../../lib/request.js';
import {
  loyaltyRulesSchema,
  loyaltyTierCreateSchema,
  loyaltyTierParamsSchema,
  loyaltyTierUpdateSchema,
  memberEventParamsSchema,
  memberParamsSchema,
  pointsAdjustSchema,
} from './loyalty.schema.js';
import * as loyalty from './loyalty.service.js';

// ── Admin ──

export async function getProgramme(_req: Request, res: Response) {
  res.json({ programme: await loyalty.getProgramme() });
}

export async function updateRules(req: Request, res: Response) {
  const input = parseInput(loyaltyRulesSchema, req.body);
  res.json({ programme: await loyalty.updateRules(staffId(req), input, requestMeta(req)) });
}

export async function createTier(req: Request, res: Response) {
  const input = parseInput(loyaltyTierCreateSchema, req.body);
  res.status(201).json({ programme: await loyalty.createTier(staffId(req), input, requestMeta(req)) });
}

export async function updateTier(req: Request, res: Response) {
  const { id } = parseInput(loyaltyTierParamsSchema, req.params);
  const input = parseInput(loyaltyTierUpdateSchema, req.body);
  res.json({ programme: await loyalty.updateTier(staffId(req), id, input, requestMeta(req)) });
}

export async function deleteTier(req: Request, res: Response) {
  const { id } = parseInput(loyaltyTierParamsSchema, req.params);
  res.json({ programme: await loyalty.deleteTier(staffId(req), id, requestMeta(req)) });
}

export async function getMember(req: Request, res: Response) {
  const params = parseInput(memberParamsSchema, req.params);
  res.json({ member: await loyalty.getMember(params.contactId) });
}

export async function adjustPoints(req: Request, res: Response) {
  const params = parseInput(memberParamsSchema, req.params);
  const input = parseInput(pointsAdjustSchema, req.body);
  res.json({
    member: await loyalty.adjustPoints(staffId(req), params.contactId, input, requestMeta(req)),
  });
}

// ── Signed-in guests ──

export async function mine(req: Request, res: Response) {
  res.set('Cache-Control', 'no-store');
  res.json({ loyalty: await loyalty.myLoyalty(contactId(req)) });
}

export async function myEventPerks(req: Request, res: Response) {
  const { slug } = parseInput(memberEventParamsSchema, req.params);
  res.set('Cache-Control', 'no-store');
  res.json({ perks: await loyalty.myEventPerks(contactId(req), slug) });
}
