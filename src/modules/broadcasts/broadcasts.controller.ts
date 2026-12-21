import type { Request, Response } from 'express';
import { parseInput, requestMeta, staffId } from '../../lib/request.js';
import {
  broadcastCreateSchema,
  broadcastUpdateSchema,
  clickParamsSchema,
  idParamsSchema,
  sendSchema,
  templateCreateSchema,
  testSendSchema,
} from './broadcasts.schema.js';
import * as broadcasts from './broadcasts.service.js';

const idOf = (req: Request) => parseInput(idParamsSchema, req.params).id;

// ── Messages (templates) ──

export async function listTemplates(_req: Request, res: Response) {
  res.json({ templates: await broadcasts.listTemplates() });
}

export async function createTemplate(req: Request, res: Response) {
  const input = parseInput(templateCreateSchema, req.body);
  const template = await broadcasts.createTemplate(staffId(req), input, requestMeta(req));
  res.status(201).json({ template });
}

export async function updateTemplate(req: Request, res: Response) {
  const input = parseInput(templateCreateSchema, req.body);
  res.json({
    template: await broadcasts.updateTemplate(staffId(req), idOf(req), input, requestMeta(req)),
  });
}

export async function deleteTemplate(req: Request, res: Response) {
  await broadcasts.deleteTemplate(staffId(req), idOf(req), requestMeta(req));
  res.status(204).end();
}

// ── Broadcasts ──

export async function list(_req: Request, res: Response) {
  res.json({ broadcasts: await broadcasts.listBroadcasts() });
}

export async function detail(req: Request, res: Response) {
  res.json({ broadcast: await broadcasts.getBroadcast(idOf(req)) });
}

export async function create(req: Request, res: Response) {
  const input = parseInput(broadcastCreateSchema, req.body);
  const broadcast = await broadcasts.createBroadcast(staffId(req), input, requestMeta(req));
  res.status(201).json({ broadcast });
}

export async function update(req: Request, res: Response) {
  const input = parseInput(broadcastUpdateSchema, req.body);
  res.json({
    broadcast: await broadcasts.updateBroadcast(staffId(req), idOf(req), input, requestMeta(req)),
  });
}

export async function remove(req: Request, res: Response) {
  await broadcasts.deleteBroadcast(staffId(req), idOf(req), requestMeta(req));
  res.status(204).end();
}

export async function test(req: Request, res: Response) {
  const input = parseInput(testSendSchema, req.body);
  res.json(await broadcasts.sendTest(staffId(req), idOf(req), input, requestMeta(req)));
}

export async function send(req: Request, res: Response) {
  const { scheduledAt } = parseInput(sendSchema, req.body ?? {});
  const when = scheduledAt ? new Date(scheduledAt) : null;
  const broadcast = await broadcasts.sendBroadcast(staffId(req), idOf(req), when, requestMeta(req));
  res.status(202).json({ broadcast });
}

export async function cancel(req: Request, res: Response) {
  res.json({ broadcast: await broadcasts.cancelBroadcast(staffId(req), idOf(req), requestMeta(req)) });
}

// ── Public ──

/** A guest opened the link in their message. */
export async function click(req: Request, res: Response) {
  const { token } = parseInput(clickParamsSchema, req.params);
  res.set('Cache-Control', 'no-store');
  res.json(await broadcasts.recordClick(token));
}
