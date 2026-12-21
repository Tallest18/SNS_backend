import type { Request, Response } from 'express';
import { Errors } from '../../lib/errors.js';
import { clientIp, contactId, parseInput, requestMeta, staffId } from '../../lib/request.js';
import { unsubscribe as unsubscribeByToken } from './consent.service.js';
import {
  contactListQuerySchema,
  contactParamsSchema,
  contactUpdateSchema,
  deletionDecisionSchema,
  deletionListQuerySchema,
  deletionRequestSchema,
  exportSchema,
  importQuerySchema,
  myConsentsSchema,
  oneClickQuerySchema,
  staffOptOutSchema,
  subscribeSchema,
  unsubscribeSchema,
} from './contacts.schema.js';
import * as contacts from './contacts.service.js';
import { exportContacts, importContacts } from './import-export.service.js';
import * as privacy from './privacy.service.js';

// ── Admin: audience ──

export async function list(req: Request, res: Response) {
  res.json(await contacts.listContacts(parseInput(contactListQuerySchema, req.query)));
}

export async function detail(req: Request, res: Response) {
  const { id } = parseInput(contactParamsSchema, req.params);
  res.json({ contact: await contacts.getContact(id) });
}

export async function update(req: Request, res: Response) {
  const { id } = parseInput(contactParamsSchema, req.params);
  const input = parseInput(contactUpdateSchema, req.body);
  res.json({ contact: await contacts.updateContact(staffId(req), id, input, requestMeta(req)) });
}

export async function optOut(req: Request, res: Response) {
  const { id } = parseInput(contactParamsSchema, req.params);
  const { channels } = parseInput(staffOptOutSchema, req.body);
  res.json({ contact: await contacts.staffOptOut(staffId(req), id, channels, requestMeta(req)) });
}

export async function reveal(req: Request, res: Response) {
  const { id } = parseInput(contactParamsSchema, req.params);
  res.set('Cache-Control', 'no-store');
  res.json(await contacts.revealContact(staffId(req), id, requestMeta(req)));
}

/** The body is the CSV file itself (text/csv), parsed by express.text on this route only. */
export async function importCsv(req: Request, res: Response) {
  const options = parseInput(importQuerySchema, req.query);
  if (typeof req.body !== 'string' || req.body.trim() === '') {
    throw Errors.badRequest('Send the CSV file as text/csv');
  }
  res.json({ result: await importContacts(staffId(req), req.body, options, requestMeta(req)) });
}

export async function exportCsv(req: Request, res: Response) {
  const { segmentId } = parseInput(exportSchema, req.body ?? {});
  const { csv } = await exportContacts(staffId(req), segmentId, requestMeta(req));
  const day = new Date().toISOString().slice(0, 10);
  res.set({
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="sns-audience-${day}.csv"`,
    'Cache-Control': 'no-store',
  });
  res.send(csv);
}

// ── Admin: data deletion requests ──

export async function requestDeletionForContact(req: Request, res: Response) {
  const { id } = parseInput(contactParamsSchema, req.params);
  res.status(201).json(await privacy.requestDeletionForContact(staffId(req), id, requestMeta(req)));
}

export async function listDeletions(req: Request, res: Response) {
  const { status } = parseInput(deletionListQuerySchema, req.query);
  res.json({ requests: await privacy.listDeletionRequests(status) });
}

export async function decideDeletion(req: Request, res: Response) {
  const { id } = parseInput(contactParamsSchema, req.params);
  const input = parseInput(deletionDecisionSchema, req.body);
  await privacy.decideDeletion(staffId(req), id, input, requestMeta(req));
  res.status(204).end();
}

// ── Public ──

export async function subscribe(req: Request, res: Response) {
  const input = parseInput(subscribeSchema, req.body);
  res.set('Cache-Control', 'no-store');
  res.status(201).json(await contacts.subscribe(input, requestMeta(req)));
}

/** The person pressed the button on the unsubscribe page. */
export async function unsubscribe(req: Request, res: Response) {
  const { token, channel } = parseInput(unsubscribeSchema, req.body);
  if (!(await unsubscribeByToken(token, channel, 'unsubscribe-link', clientIp(req)))) {
    throw Errors.notFound('This unsubscribe link does not work');
  }
  res.json({ unsubscribed: true });
}

/** Gmail / Yahoo / Apple Mail press this for the person (RFC 8058). Always email. */
export async function oneClickUnsubscribe(req: Request, res: Response) {
  const { t } = parseInput(oneClickQuerySchema, req.query);
  await unsubscribeByToken(t, 'EMAIL', 'email-one-click', clientIp(req));
  res.status(200).type('text/plain').send('You are unsubscribed.');
}

// ── My account ──

export async function myPrivacy(req: Request, res: Response) {
  res.set('Cache-Control', 'no-store');
  res.json({ privacy: await privacy.getMyPrivacy(contactId(req)) });
}

export async function updateMyConsents(req: Request, res: Response) {
  const input = parseInput(myConsentsSchema, req.body);
  res.json({ privacy: await privacy.updateMyConsents(contactId(req), input, requestMeta(req)) });
}

export async function requestMyDeletion(req: Request, res: Response) {
  const { reason } = parseInput(deletionRequestSchema, req.body ?? {});
  res.status(201).json({ privacy: await privacy.requestDeletion(contactId(req), reason, requestMeta(req)) });
}

export async function cancelMyDeletion(req: Request, res: Response) {
  res.json({ privacy: await privacy.cancelDeletion(contactId(req), requestMeta(req)) });
}
