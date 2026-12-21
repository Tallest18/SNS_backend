import type { Request, Response } from 'express';
import { checkHealth } from './health.service.js';

/** Liveness + dependency checks for the hosting platform. Reveals no internals. */
export async function health(_req: Request, res: Response) {
  const report = await checkHealth();
  res
    .status(report.healthy ? 200 : 503)
    .json({ status: report.healthy ? 'ok' : 'degraded', checks: report.checks });
}
