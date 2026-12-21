import type { Request, Response } from 'express';
import { Errors } from '../../lib/errors.js';
import { parseInput, requestMeta } from '../../lib/request.js';
import * as growth from './growth-settings.js';
import * as look from './look-settings.js';
import * as platform from './platform-settings.js';
import { brandUpdateSchema } from './settings.schema.js';
import * as settings from './settings.service.js';

export async function publicSite(_req: Request, res: Response) {
  res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
  res.json({ site: await settings.getPublicSite() });
}

export async function getBrand(_req: Request, res: Response) {
  res.json({ brand: await settings.getBrandSettings() });
}

export async function updateBrand(req: Request, res: Response) {
  if (req.auth?.kind !== 'user') throw Errors.forbidden();
  const input = parseInput(brandUpdateSchema, req.body);
  res.json({ brand: await settings.updateBrandSettings(req.auth.userId, input, requestMeta(req)) });
}

export async function getGrowth(_req: Request, res: Response) {
  res.json({ growth: await growth.getGrowthSettings() });
}

export async function updateGrowth(req: Request, res: Response) {
  if (req.auth?.kind !== 'user') throw Errors.forbidden();
  const input = parseInput(growth.growthSettingsSchema, req.body);
  res.json({ growth: await growth.updateGrowthSettings(req.auth.userId, input, requestMeta(req)) });
}

export async function getLook(_req: Request, res: Response) {
  res.json({ look: await look.getLook() });
}

export async function updateLook(req: Request, res: Response) {
  if (req.auth?.kind !== 'user') throw Errors.forbidden();
  const input = parseInput(look.lookUpdateSchema, req.body);
  res.json(await look.updateLook(req.auth.userId, input, requestMeta(req)));
}

export async function getSponsors(_req: Request, res: Response) {
  res.json({ sponsors: await look.getSponsors() });
}

export async function updateSponsors(req: Request, res: Response) {
  if (req.auth?.kind !== 'user') throw Errors.forbidden();
  const input = parseInput(look.sponsorsUpdateSchema, req.body);
  res.json({ sponsors: await look.updateSponsors(req.auth.userId, input, requestMeta(req)) });
}

export async function getFees(_req: Request, res: Response) {
  res.json({ fees: await platform.getFees() });
}

export async function updateFees(req: Request, res: Response) {
  if (req.auth?.kind !== 'user') throw Errors.forbidden();
  const input = parseInput(platform.feesUpdateSchema, req.body);
  res.json({ fees: await platform.updateFees(req.auth.userId, input, requestMeta(req)) });
}

export function integrations(_req: Request, res: Response) {
  res.set('Cache-Control', 'no-store');
  res.json({ integrations: platform.integrationStatus() });
}
