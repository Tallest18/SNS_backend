/** Live messaging providers (WhatsApp Cloud API, Resend), against a fake network. */
import { afterEach, describe, expect, it } from 'vitest';
import {
  LiveMessagingProvider,
  ResendEmailProvider,
  setMessagingFetch,
  WhatsAppCloudProvider,
  type OutboundMessage,
} from './messaging.js';

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function captureFetch(response: { status?: number; body: unknown } = { body: {} }): Sent[] {
  const sent: Sent[] = [];
  setMessagingFetch((url, init) => {
    sent.push({
      url,
      headers: init?.headers as Record<string, string>,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return Promise.resolve(new Response(JSON.stringify(response.body), { status: response.status ?? 200 }));
  });
  return sent;
}

afterEach(() => setMessagingFetch((input, init) => fetch(input, init)));

const ticketMessage: OutboundMessage = {
  channel: 'WHATSAPP',
  to: '+2348031234567',
  purpose: 'TICKET',
  text: 'You are in!',
  template: {
    kind: 'ticket',
    params: ['Ada', 'SNS Christmas', 'Tue 19 Jan, 9:00 pm', 'https://sns.ng/t/1?k=x'],
    headerImageUrl: 'https://api.sns.ng/api/v1/tickets/1/qr.png?k=x',
  },
};

describe('WhatsApp Cloud API', () => {
  it('sends an approved template with the QR as the header image', async () => {
    const sent = captureFetch({ body: { messages: [{ id: 'wamid.1' }] } });
    const provider = new WhatsAppCloudProvider('token-123', '1098765', 'en', { ticket: 'sns_ticket' });
    expect(await provider.send(ticketMessage)).toEqual({ providerMessageId: 'wamid.1' });
    expect(sent[0]!.url).toBe('https://graph.facebook.com/v21.0/1098765/messages');
    expect(sent[0]!.headers.Authorization).toBe('Bearer token-123');
    expect(sent[0]!.body).toMatchObject({
      messaging_product: 'whatsapp',
      to: '2348031234567',
      type: 'template',
      template: { name: 'sns_ticket', language: { code: 'en' } },
    });
    const components = (sent[0]!.body.template as { components: { type: string }[] }).components;
    expect(components.map((c) => c.type)).toEqual(['header', 'body']);
  });

  it('adds the copy-code button for login codes', async () => {
    const sent = captureFetch({ body: { messages: [{ id: 'wamid.2' }] } });
    const provider = new WhatsAppCloudProvider('t', '1', 'en', { otp: 'sns_login_code' });
    await provider.send({
      channel: 'WHATSAPP',
      to: '+2348031234567',
      purpose: 'OTP',
      text: 'Your code is 123456',
      template: { kind: 'otp', params: ['123456'] },
    });
    const components = (sent[0]!.body.template as { components: Record<string, unknown>[] }).components;
    expect(components.at(-1)).toMatchObject({
      type: 'button',
      sub_type: 'url',
      parameters: [{ text: '123456' }],
    });
  });

  it('falls back to plain text when no template is configured', async () => {
    const sent = captureFetch({ body: { messages: [{ id: 'wamid.3' }] } });
    await new WhatsAppCloudProvider('t', '1', 'en', {}).send(ticketMessage);
    expect(sent[0]!.body).toMatchObject({ type: 'text', text: { body: 'You are in!' } });
  });

  it('throws on an error response so the job is retried', async () => {
    captureFetch({ status: 401, body: { error: { message: 'Invalid OAuth access token' } } });
    await expect(new WhatsAppCloudProvider('bad', '1', 'en', {}).send(ticketMessage)).rejects.toThrow(
      /401: Invalid OAuth/,
    );
  });
});

describe('Resend email', () => {
  it('sends the ticket QR as a PNG attachment', async () => {
    const sent = captureFetch({ body: { id: 'email-1' } });
    const provider = new ResendEmailProvider('re_key', 'SNS Tickets <tickets@sns.ng>');
    const result = await provider.send({
      channel: 'EMAIL',
      to: 'ada@example.com',
      purpose: 'TICKET',
      subject: 'Your ticket',
      text: 'You are in!',
      attachments: [{ filename: 'ticket.png', contentType: 'image/png', content: Buffer.from('png-bytes') }],
    });
    expect(result).toEqual({ providerMessageId: 'email-1' });
    expect(sent[0]!.url).toBe('https://api.resend.com/emails');
    expect(sent[0]!.body).toMatchObject({
      from: 'SNS Tickets <tickets@sns.ng>',
      to: ['ada@example.com'],
      subject: 'Your ticket',
      attachments: [{ filename: 'ticket.png', content: Buffer.from('png-bytes').toString('base64') }],
    });
  });
});

describe('live routing', () => {
  it('routes by channel and refuses channels that are not set up', async () => {
    const calls: string[] = [];
    const fake = (name: string) => ({
      name,
      send: () => {
        calls.push(name);
        return Promise.resolve({});
      },
    });
    const live = new LiveMessagingProvider(fake('wa'), null);
    await live.send(ticketMessage);
    expect(calls).toEqual(['wa']);
    await expect(live.send({ ...ticketMessage, channel: 'EMAIL', to: 'a@b.co' })).rejects.toThrow(/email/);
    await expect(live.send({ ...ticketMessage, channel: 'SMS' })).rejects.toThrow(/SMS/);
  });
});
