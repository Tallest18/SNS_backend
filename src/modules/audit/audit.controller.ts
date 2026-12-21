import type { Request, Response } from 'express';
import { parseInput } from '../../lib/request.js';
import { auditQuerySchema, securityEventQuerySchema } from './audit.schema.js';
import * as audit from './audit.service.js';

export async function listAudit(req: Request, res: Response) {
  res.json(await audit.listAuditLog(parseInput(auditQuerySchema, req.query)));
}

export async function listSecurityEvents(req: Request, res: Response) {
  res.json(await audit.listSecurityEvents(parseInput(securityEventQuerySchema, req.query)));
}
