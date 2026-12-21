import type { Request, Response } from 'express';
import { Errors } from '../../lib/errors.js';
import { parseInput, requestMeta } from '../../lib/request.js';
import {
  ticketIdParamsSchema,
  ticketLinkQuerySchema,
  transferSchema,
  verifyQuerySchema,
} from './tickets.schema.js';
import * as tickets from './tickets.service.js';

function contactId(req: Request): string {
  if (req.auth?.kind !== 'contact') throw Errors.unauthenticated();
  return req.auth.contactId;
}

function privateNoStore(res: Response) {
  res.set('Cache-Control', 'private, no-store');
  res.set('Referrer-Policy', 'no-referrer');
}

// ── Ticket links ──

export async function byLink(req: Request, res: Response) {
  const { id } = parseInput(ticketIdParamsSchema, req.params);
  const { k } = parseInput(ticketLinkQuerySchema, req.query);
  privateNoStore(res);
  res.json({ ticket: await tickets.getTicketByLink(id, k) });
}

export async function qrPng(req: Request, res: Response) {
  const { id } = parseInput(ticketIdParamsSchema, req.params);
  const { k } = parseInput(ticketLinkQuerySchema, req.query);
  const png = await tickets.ticketQrPng(id, k);
  privateNoStore(res);
  res.type('png').send(png);
}

// ── Public verify ──

export async function verify(req: Request, res: Response) {
  const { code } = parseInput(verifyQuerySchema, req.query);
  res.set('Cache-Control', 'no-store');
  res.json({ verification: await tickets.verifyTicketCode(code) });
}

// ── My tickets ──

export async function listMine(req: Request, res: Response) {
  privateNoStore(res);
  res.json({ data: await tickets.listMyTickets(contactId(req)) });
}

export async function myQr(req: Request, res: Response) {
  const { id } = parseInput(ticketIdParamsSchema, req.params);
  privateNoStore(res);
  res.json(await tickets.rotatingQr(contactId(req), id));
}

export async function transfer(req: Request, res: Response) {
  const { id } = parseInput(ticketIdParamsSchema, req.params);
  const to = parseInput(transferSchema, req.body);
  res.json({ ticket: await tickets.transferTicket(contactId(req), id, to, requestMeta(req)) });
}

export async function resend(req: Request, res: Response) {
  const { id } = parseInput(ticketIdParamsSchema, req.params);
  res.status(202).json(await tickets.resendMyTicket(contactId(req), id));
}
