import type { Request, Response } from 'express';
import { z } from 'zod';
import { Errors } from '../../lib/errors.js';
import { parseInput, requestMeta } from '../../lib/request.js';
import {
  attributionDecisionSchema,
  eventReferralRuleSchema,
  idParamsSchema,
  myReferralUpdateSchema,
  promoterUpdateSchema,
  referralClickSchema,
  rewardDecisionSchema,
  rewardListQuerySchema,
  slugParamsSchema,
} from './referrals.schema.js';
import * as referrals from './referrals.service.js';

function userId(req: Request): string {
  if (req.auth?.kind !== 'user') throw Errors.forbidden();
  return req.auth.userId;
}

function contactId(req: Request): string {
  if (req.auth?.kind !== 'contact') throw Errors.unauthenticated();
  return req.auth.contactId;
}

const noStore = (res: Response) => res.set('Cache-Control', 'no-store');

// ── Public ──

/** POST /public/referrals/click: always 204, whatever the code, so codes can't be probed. */
export async function click(req: Request, res: Response) {
  const input = parseInput(referralClickSchema, req.body);
  await referrals.recordClick(input.code, input.eventSlug);
  res.status(204).end();
}

export async function leaderboard(req: Request, res: Response) {
  const { slug } = parseInput(slugParamsSchema, req.params);
  res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
  res.json({ leaderboard: await referrals.leaderboard(slug) });
}

const shareCardQuerySchema = z.object({ k: z.string().regex(/^[A-Za-z0-9_-]{24}$/, 'Share card not found') });

export async function shareCard(req: Request, res: Response) {
  const { id } = parseInput(idParamsSchema, req.params);
  const { k } = parseInput(shareCardQuerySchema, req.query);
  res.set('Cache-Control', 'private, max-age=300');
  res.json({ card: await referrals.getShareCard(id, k) });
}

// ── The signed-in guest ──

export async function mine(req: Request, res: Response) {
  noStore(res);
  res.json({ referral: await referrals.getMyReferral(contactId(req)) });
}

export async function updateMine(req: Request, res: Response) {
  const input = parseInput(myReferralUpdateSchema, req.body);
  noStore(res);
  res.json({ referral: await referrals.updateMyReferral(contactId(req), input) });
}

// ── Promoter ──

export async function promoterMe(req: Request, res: Response) {
  noStore(res);
  res.json({ dashboard: await referrals.myPromoterDashboard(userId(req)) });
}

// ── Admin ──

export async function listRewards(req: Request, res: Response) {
  const { status } = parseInput(rewardListQuerySchema, req.query);
  res.json({ rewards: await referrals.listRewards(status) });
}

export async function decideReward(req: Request, res: Response) {
  const { id } = parseInput(idParamsSchema, req.params);
  const input = parseInput(rewardDecisionSchema, req.body);
  res.json({ reward: await referrals.decideReward(userId(req), id, input, requestMeta(req)) });
}

export async function listFlagged(_req: Request, res: Response) {
  res.json({ referrals: await referrals.listFlaggedReferrals() });
}

export async function decideFlagged(req: Request, res: Response) {
  const { id } = parseInput(idParamsSchema, req.params);
  const input = parseInput(attributionDecisionSchema, req.body);
  res.json({ referral: await referrals.decideFlaggedReferral(userId(req), id, input, requestMeta(req)) });
}

export async function listPromoters(_req: Request, res: Response) {
  res.json({ promoters: await referrals.listPromoters() });
}

export async function updatePromoter(req: Request, res: Response) {
  const { id } = parseInput(idParamsSchema, req.params);
  const input = parseInput(promoterUpdateSchema, req.body);
  res.json({ promoter: await referrals.updatePromoter(userId(req), id, input, requestMeta(req)) });
}

export async function eventSummary(req: Request, res: Response) {
  const { id } = parseInput(idParamsSchema, req.params);
  res.json({ summary: await referrals.eventReferralSummary(id) });
}

export async function setEventRule(req: Request, res: Response) {
  const { id } = parseInput(idParamsSchema, req.params);
  const { rule } = parseInput(eventReferralRuleSchema, req.body);
  res.json({ summary: await referrals.setEventReferralRule(userId(req), id, rule, requestMeta(req)) });
}
