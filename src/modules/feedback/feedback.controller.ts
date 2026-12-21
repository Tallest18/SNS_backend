import type { Request, Response } from 'express';
import { parseInput, requestMeta, staffId } from '../../lib/request.js';
import {
  feedbackSchema,
  feedbackTokenParamsSchema,
  testimonialDecisionSchema,
  testimonialListQuerySchema,
  testimonialParamsSchema,
} from './feedback.schema.js';
import * as feedback from './feedback.service.js';

export async function getForm(req: Request, res: Response) {
  const { token } = parseInput(feedbackTokenParamsSchema, req.params);
  res.set('Cache-Control', 'no-store');
  res.json({ form: await feedback.getFeedbackForm(token) });
}

export async function save(req: Request, res: Response) {
  const { token } = parseInput(feedbackTokenParamsSchema, req.params);
  const input = parseInput(feedbackSchema, req.body);
  res.set('Cache-Control', 'no-store');
  res.json(await feedback.saveFeedback(token, input, requestMeta(req)));
}

export async function publicList(_req: Request, res: Response) {
  res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
  res.json({ data: await feedback.listPublicTestimonials() });
}

export async function list(req: Request, res: Response) {
  res.json(await feedback.listTestimonials(parseInput(testimonialListQuerySchema, req.query)));
}

export async function decide(req: Request, res: Response) {
  const { id } = parseInput(testimonialParamsSchema, req.params);
  const { status } = parseInput(testimonialDecisionSchema, req.body);
  await feedback.decideTestimonial(staffId(req), id, status, requestMeta(req));
  res.status(204).end();
}
