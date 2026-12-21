import type { Request, Response } from 'express';
import { Errors } from '../../lib/errors.js';
import { parseInput, requestMeta } from '../../lib/request.js';
import {
  checkInSchema,
  registerDeviceSchema,
  scanEventParamsSchema,
  searchQuerySchema,
  syncSchema,
} from './scan.schema.js';
import * as scan from './scan.service.js';

function scanner(req: Request): scan.Scanner {
  if (req.auth?.kind !== 'user') throw Errors.forbidden();
  return {
    userId: req.auth.userId,
    role: req.auth.role,
    sessionId: req.auth.sessionId,
    meta: requestMeta(req),
  };
}

/** Scanner answers can contain names: never cache them anywhere. */
function noStore(res: Response) {
  res.set('Cache-Control', 'no-store');
}

export async function events(req: Request, res: Response) {
  noStore(res);
  res.json({ events: await scan.listScannableEvents(scanner(req)) });
}

export async function device(req: Request, res: Response) {
  noStore(res);
  res.json({ device: await scan.deviceStatus(scanner(req)) });
}

export async function registerDevice(req: Request, res: Response) {
  const { label } = parseInput(registerDeviceSchema, req.body);
  res.json({ device: await scan.registerDevice(scanner(req), label) });
}

export async function checkIn(req: Request, res: Response) {
  const { eventId } = parseInput(scanEventParamsSchema, req.params);
  const input = parseInput(checkInSchema, req.body);
  noStore(res);
  res.json({ scan: await scan.checkIn(scanner(req), eventId, input) });
}

export async function search(req: Request, res: Response) {
  const { eventId } = parseInput(scanEventParamsSchema, req.params);
  const { q } = parseInput(searchQuerySchema, req.query);
  noStore(res);
  res.json({ tickets: await scan.searchTickets(scanner(req), eventId, q) });
}

export async function stats(req: Request, res: Response) {
  const { eventId } = parseInput(scanEventParamsSchema, req.params);
  noStore(res);
  res.json({ stats: await scan.scanStats(scanner(req), eventId) });
}

export async function manifest(req: Request, res: Response) {
  const { eventId } = parseInput(scanEventParamsSchema, req.params);
  noStore(res);
  res.json({ manifest: await scan.offlineManifest(scanner(req), eventId) });
}

export async function sync(req: Request, res: Response) {
  const { eventId } = parseInput(scanEventParamsSchema, req.params);
  const input = parseInput(syncSchema, req.body);
  noStore(res);
  res.json(await scan.syncOfflineScans(scanner(req), eventId, input));
}
