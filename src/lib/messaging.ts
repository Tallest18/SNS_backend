/**
 * Outbound messaging: WhatsApp first (that's where the SNS audience lives), SMS as the fallback,
 * email for receipts.
 *
 * Everything goes through the `MessagingProvider` interface:
 * - `console` (development): prints messages in the API terminal.
 * - `live`: WhatsApp Cloud API for WhatsApp (approved templates for business-initiated messages,
 *   see README), Resend for email and Termii for SMS (both optional).
 *
 * Every send is recorded in MessageLog with a peppered hash and a masked copy of the destination,
 * never the raw phone number or email.
 */
import { randomUUID } from 'node:crypto';
import { config, env } from '../config/env.js';
import { pepperedHash } from './crypto.js';
import { logger } from './logger.js';
import { maskEmail, maskPhone } from './phone.js';
import { prisma } from './prisma.js';

export type Channel = 'WHATSAPP' | 'SMS' | 'EMAIL';
export type Purpose = 'OTP' | 'TICKET' | 'REMINDER' | 'BROADCAST' | 'HOST_ALERT' | 'TRANSACTIONAL';

export type TemplateKind =
  | 'ticket'
  | 'otp'
  | 'alert'
  | 'waitlist'
  | 'reminder'
  | 'thanks'
  | 'early'
  | 'photos'
  /** Broadcasts name their own approved template (MessageTemplate.waTemplateName). */
  | 'broadcast';

export interface OutboundMessage {
  channel: Channel;
  /** E.164 phone number, or an email address for EMAIL. */
  to: string;
  purpose: Purpose;
  text: string;
  subject?: string;
  contactId?: string;
  /**
   * WhatsApp template to use outside the 24-hour customer-service window. Without a configured
   * template the plain `text` is sent (only delivered if the person messaged SNS in the last 24h).
   */
  template?: {
    kind: TemplateKind;
    params: string[];
    headerImageUrl?: string;
    /** Overrides the template from the environment (broadcasts). */
    name?: string;
    language?: string;
  };
  /** One-click unsubscribe URL for email (RFC 8058: List-Unsubscribe headers). */
  unsubscribeUrl?: string;
  attachments?: { filename: string; contentType: string; content: Buffer }[];
}

export interface SendResult {
  providerMessageId?: string;
}

export interface MessagingProvider {
  readonly name: string;
  send(message: OutboundMessage): Promise<SendResult>;
}

function maskDestination(channel: Channel, to: string): string {
  return channel === 'EMAIL' ? maskEmail(to) : maskPhone(to);
}

/**
 * Development provider: prints messages to the API console instead of sending them.
 * In development the full text is shown (so you can read OTP codes); anywhere else the body is
 * hidden and the destination masked, so secrets and PII never reach production logs.
 */
export class ConsoleMessagingProvider implements MessagingProvider {
  readonly name = 'console';

  async send(message: OutboundMessage): Promise<SendResult> {
    const to = maskDestination(message.channel, message.to);
    if (config.isDevelopment) {
      const subject = message.subject ? `${message.subject}\n` : '';
      console.log(`\n📨 [${message.channel} → ${to}] (${message.purpose})\n${subject}${message.text}\n`);
    } else {
      logger.info(
        { channel: message.channel, to, purpose: message.purpose },
        'console provider: message suppressed',
      );
    }
    return { providerMessageId: `console-${randomUUID()}` };
  }
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
let fetchImpl: FetchLike = (input, init) => fetch(input, init);

/** Tests replace the network with a fake WhatsApp / Resend. */
export function setMessagingFetch(next: FetchLike): void {
  fetchImpl = next;
}

/** The provider answered with an error. `retryable` = try again later (rate limit, outage). */
export class ProviderError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
  get retryable(): boolean {
    return this.status === 429 || this.status >= 500;
  }
}

async function postJson(url: string, token: string | null, body: unknown): Promise<Record<string, unknown>> {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
  });
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) {
    const error = (json.error ?? {}) as { message?: string };
    throw new ProviderError(
      response.status,
      `provider responded ${response.status}: ${String(error.message ?? json.message ?? '').slice(0, 200)}`,
    );
  }
  return json;
}

export type TemplateNames = Partial<Record<TemplateKind, string>>;

const TEMPLATE_ENV: TemplateNames = {
  ticket: env.WHATSAPP_TICKET_TEMPLATE,
  otp: env.WHATSAPP_OTP_TEMPLATE,
  alert: env.WHATSAPP_ALERT_TEMPLATE,
  waitlist: env.WHATSAPP_WAITLIST_TEMPLATE,
  reminder: env.WHATSAPP_REMINDER_TEMPLATE,
  thanks: env.WHATSAPP_THANKS_TEMPLATE,
  early: env.WHATSAPP_EARLY_ACCESS_TEMPLATE,
  photos: env.WHATSAPP_PHOTOS_TEMPLATE,
};

/** WhatsApp Cloud API (Meta). https://developers.facebook.com/docs/whatsapp/cloud-api */
export class WhatsAppCloudProvider implements MessagingProvider {
  readonly name = 'whatsapp-cloud';

  constructor(
    private readonly token: string,
    private readonly phoneNumberId: string,
    private readonly language: string,
    private readonly templates: TemplateNames = TEMPLATE_ENV,
  ) {}

  async send(message: OutboundMessage): Promise<SendResult> {
    const to = message.to.replace(/^\+/, '');
    const templateName = message.template
      ? (message.template.name ?? this.templates[message.template.kind])
      : undefined;
    let payload: Record<string, unknown>;
    if (message.template && templateName) {
      const { kind, params, headerImageUrl } = message.template;
      const components: Record<string, unknown>[] = [];
      if (headerImageUrl)
        components.push({ type: 'header', parameters: [{ type: 'image', image: { link: headerImageUrl } }] });
      if (params.length > 0)
        components.push({ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) });
      // Authentication templates carry the code again on their "copy code" button.
      if (kind === 'otp' && params[0]) {
        components.push({
          type: 'button',
          sub_type: 'url',
          index: '0',
          parameters: [{ type: 'text', text: params[0] }],
        });
      }
      payload = {
        messaging_product: 'whatsapp',
        to,
        type: 'template',
        template: {
          name: templateName,
          language: { code: message.template.language ?? this.language },
          components,
        },
      };
    } else {
      if (message.template)
        logger.warn({ kind: message.template.kind }, 'no WhatsApp template configured: sending plain text');
      payload = {
        messaging_product: 'whatsapp',
        to,
        type: 'text',
        text: { body: message.text, preview_url: true },
      };
    }
    const json = await postJson(
      `https://graph.facebook.com/v21.0/${this.phoneNumberId}/messages`,
      this.token,
      payload,
    );
    const messages = json.messages as { id?: string }[] | undefined;
    return messages?.[0]?.id ? { providerMessageId: messages[0].id } : {};
  }
}

/** Resend email API. https://resend.com/docs/api-reference/emails/send-email */
export class ResendEmailProvider implements MessagingProvider {
  readonly name = 'resend';

  constructor(
    private readonly apiKey: string,
    private readonly from: string,
  ) {}

  async send(message: OutboundMessage): Promise<SendResult> {
    const json = await postJson('https://api.resend.com/emails', this.apiKey, {
      from: this.from,
      to: [message.to],
      subject: message.subject ?? 'Sugar & Secrets',
      text: message.text,
      ...(message.unsubscribeUrl
        ? {
            headers: {
              'List-Unsubscribe': `<${message.unsubscribeUrl}>`,
              'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
            },
          }
        : {}),
      ...(message.attachments?.length
        ? {
            attachments: message.attachments.map((a) => ({
              filename: a.filename,
              content: a.content.toString('base64'),
              content_type: a.contentType,
            })),
          }
        : {}),
    });
    return typeof json.id === 'string' ? { providerMessageId: json.id } : {};
  }
}

/** Termii SMS API (Nigeria). https://developers.termii.com/messaging-api */
export class TermiiSmsProvider implements MessagingProvider {
  readonly name = 'termii';

  constructor(
    private readonly apiKey: string,
    private readonly senderId: string,
    private readonly baseUrl: string,
  ) {}

  async send(message: OutboundMessage): Promise<SendResult> {
    const json = await postJson(new URL('/api/sms/send', this.baseUrl).toString(), null, {
      api_key: this.apiKey,
      to: message.to.replace(/^\+/, ''),
      from: this.senderId,
      sms: message.text,
      type: 'plain',
      // "dnd" reaches numbers on the do-not-disturb list, so it is only for login codes and tickets
      // people asked for. Marketing always uses the normal route.
      channel: message.purpose === 'BROADCAST' ? 'generic' : 'dnd',
    });
    const id = json.message_id ?? json.message_id_str;
    return typeof id === 'string' || typeof id === 'number' ? { providerMessageId: String(id) } : {};
  }
}

/** Routes each message to the provider for its channel. */
export class LiveMessagingProvider implements MessagingProvider {
  readonly name = 'live';

  constructor(
    private readonly whatsapp: MessagingProvider,
    private readonly email: MessagingProvider | null,
    private readonly sms: MessagingProvider | null = null,
  ) {}

  async send(message: OutboundMessage): Promise<SendResult> {
    if (message.channel === 'WHATSAPP') return this.whatsapp.send(message);
    if (message.channel === 'EMAIL') {
      if (!this.email) throw new Error('email is not configured (RESEND_API_KEY / EMAIL_FROM)');
      return this.email.send(message);
    }
    if (!this.sms) throw new Error('SMS is not configured (TERMII_API_KEY / TERMII_SENDER_ID)');
    return this.sms.send(message);
  }
}

function createProvider(): MessagingProvider {
  switch (env.MESSAGING_PROVIDER) {
    case 'console':
      return new ConsoleMessagingProvider();
    case 'live':
      return new LiveMessagingProvider(
        new WhatsAppCloudProvider(
          env.WHATSAPP_ACCESS_TOKEN ?? '',
          env.WHATSAPP_PHONE_NUMBER_ID ?? '',
          env.WHATSAPP_TEMPLATE_LANGUAGE,
        ),
        env.RESEND_API_KEY && env.EMAIL_FROM
          ? new ResendEmailProvider(env.RESEND_API_KEY, env.EMAIL_FROM)
          : null,
        env.TERMII_API_KEY && env.TERMII_SENDER_ID
          ? new TermiiSmsProvider(env.TERMII_API_KEY, env.TERMII_SENDER_ID, env.TERMII_API_BASE_URL)
          : null,
      );
  }
}

let provider: MessagingProvider = createProvider();

/** Tests can swap in a fake provider. */
export function setMessagingProvider(next: MessagingProvider): void {
  provider = next;
}

/** Stable, non-reversible lookup key for a phone number or email. */
export function destinationHash(channel: Channel, to: string): string {
  return pepperedHash(`${channel === 'EMAIL' ? 'email' : 'phone'}:${to.toLowerCase()}`);
}

/** Which channels can really deliver right now (the console provider "delivers" all of them). */
export function channelReady(channel: Channel): boolean {
  if (env.MESSAGING_PROVIDER === 'console') return true;
  if (channel === 'WHATSAPP') return Boolean(env.WHATSAPP_ACCESS_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID);
  if (channel === 'EMAIL') return Boolean(env.RESEND_API_KEY && env.EMAIL_FROM);
  return Boolean(env.TERMII_API_KEY && env.TERMII_SENDER_ID);
}

/** The MessageLog columns that describe where a message goes, without the raw number or address. */
export function logDestination(channel: Channel, to: string) {
  return { toHash: destinationHash(channel, to), toMasked: maskDestination(channel, to) };
}

export async function sendMessage(message: OutboundMessage): Promise<void> {
  const log = await prisma.messageLog.create({
    data: {
      channel: message.channel,
      purpose: message.purpose,
      contactId: message.contactId ?? null,
      ...logDestination(message.channel, message.to),
      provider: provider.name,
    },
  });
  await deliverLogged(log.id, message);
}

/** Sends a message that already has its MessageLog row (broadcasts create theirs up front). */
export async function deliverLogged(logId: string, message: OutboundMessage): Promise<void> {
  const log = { id: logId };
  try {
    const result = await provider.send(message);
    await prisma.messageLog.update({
      where: { id: log.id },
      data: {
        status: 'SENT',
        sentAt: new Date(),
        providerMessageId: result.providerMessageId ?? null,
        provider: provider.name,
      },
    });
  } catch (error) {
    await prisma.messageLog.update({
      where: { id: log.id },
      data: {
        status: 'FAILED',
        error: error instanceof Error ? error.message.slice(0, 500) : 'unknown error',
      },
    });
    logger.error({ err: error, messageLogId: log.id }, 'message send failed');
    // Rethrow so the job is retried by BullMQ.
    throw error;
  }
}
