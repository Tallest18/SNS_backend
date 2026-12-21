import type { Request, Response } from 'express';
import { parseInput, requestMeta, staffId } from '../../lib/request.js';
import {
  enquiryListQuerySchema,
  enquiryParamsSchema,
  enquirySchema,
  enquiryUpdateSchema,
} from './enquiries.schema.js';
import * as enquiries from './enquiries.service.js';

export async function create(req: Request, res: Response) {
  await enquiries.createEnquiry(parseInput(enquirySchema, req.body));
  res.status(201).json({ ok: true });
}

export async function list(req: Request, res: Response) {
  res.json(await enquiries.listEnquiries(parseInput(enquiryListQuerySchema, req.query)));
}

export async function update(req: Request, res: Response) {
  const { id } = parseInput(enquiryParamsSchema, req.params);
  const input = parseInput(enquiryUpdateSchema, req.body);
  res.json({ enquiry: await enquiries.updateEnquiry(staffId(req), id, input, requestMeta(req)) });
}

export async function remove(req: Request, res: Response) {
  const { id } = parseInput(enquiryParamsSchema, req.params);
  await enquiries.deleteEnquiry(staffId(req), id, requestMeta(req));
  res.status(204).end();
}
