/**
 * Turning a message template into the text one person gets.
 *
 * - Only four placeholders exist: {{first_name}}, {{event}}, {{date}} and {{link}}.
 * - Links in the text may only point at our own site (Section 3A.3 "Every message ... uses that
 *   domain"), so even a hijacked admin account can't send SNS fans to a fake ticket page.
 * - Every message ends with a way out: "Reply STOP" on WhatsApp, an unsubscribe link on email and
 *   SMS. The footer is added here, so a template can't leave it out.
 */
import { config, env } from '../../config/env.js';
import { formatLagosShort } from '../../lib/dates.js';
import { greetingName } from '../../lib/names.js';
import { shortId } from '../../lib/short-id.js';
import { unsubscribeLink, type MarketingChannel } from '../contacts/consent.service.js';

export const TEMPLATE_VARIABLES = ['first_name', 'event', 'date', 'link'] as const;
export type TemplateVariable = (typeof TEMPLATE_VARIABLES)[number];

const PLACEHOLDER = /\{\{\s*([a-z_]+)\s*\}\}/g;

/** The placeholders a text uses, in order of first appearance (Meta numbers them {{1}}, {{2}}...). */
export function extractVariables(text: string): TemplateVariable[] {
  const names = [...text.matchAll(PLACEHOLDER)].map((m) => m[1] as TemplateVariable);
  return [...new Set(names)].filter((name) => TEMPLATE_VARIABLES.includes(name));
}

/** Anything in double curly brackets that isn't one of ours (typos would reach guests as "{{nmae}}"). */
export function unknownPlaceholders(text: string): string[] {
  const rest = text.replace(PLACEHOLDER, (whole, name: string) =>
    (TEMPLATE_VARIABLES as readonly string[]).includes(name) ? '' : whole,
  );
  return rest.match(/\{\{.*?\}\}|\{\{|\}\}/g) ?? [];
}

export type TemplateValues = Record<TemplateVariable, string>;

export function renderTemplate(text: string, values: TemplateValues): string {
  return text.replace(PLACEHOLDER, (whole, name: string) => values[name as TemplateVariable] ?? whole);
}

/** WhatsApp refuses template values with line breaks or long runs of spaces. */
export function whatsappParams(body: string, values: TemplateValues): string[] {
  return extractVariables(body).map((name) => values[name].replace(/\s+/g, ' ').trim().slice(0, 500));
}

// ── Links ──

/** Link-looking text: with a scheme, with www., or a bare domain on a common ending. */
const LINK =
  /(?:https?:\/\/|www\.)[^\s<>"']+|\b(?:[a-z0-9-]+\.)+(?:com|ng|net|org|io|co|me|ly|gl|link|info|xyz|shop|store|app|to|gg|live|vip|party|biz|site|online|africa|events|tickets)\b(?:\/[^\s<>"']*)?/gi;

/** Links in `text` that don't go to our own site. */
export function foreignLinks(text: string, brandDomain: string | null): string[] {
  const own = new Set(
    [new URL(env.WEB_BASE_URL).hostname, ...config.redirectAllowedHosts, brandDomain ?? '']
      .filter(Boolean)
      .map((host) => host.toLowerCase().replace(/^www\./, '')),
  );
  return (text.match(LINK) ?? []).filter((link) => {
    try {
      const url = new URL(/^https?:\/\//i.test(link) ? link : `https://${link}`);
      // "https://sns.ng@evil.com" opens evil.com.
      if (url.username || url.password) return true;
      return !own.has(url.hostname.toLowerCase().replace(/^www\./, ''));
    } catch {
      return true;
    }
  });
}

/**
 * The link in someone's own copy of a broadcast. `m` is that message's short id: the page reports it
 * back as a click, so there is no redirect in between (nothing to abuse, nothing to wait for).
 */
export function trackedLink(path: string, messageLogId: string): string {
  const url = new URL(path, env.WEB_BASE_URL);
  url.searchParams.set('m', shortId(messageLogId));
  return url.toString();
}

// ── Opt-out footers ──

const WHATSAPP_FOOTER = '\n\nReply STOP to stop these messages.';

export function optOutFooter(channel: MarketingChannel, contactId: string): string {
  if (channel === 'WHATSAPP') return WHATSAPP_FOOTER;
  if (channel === 'SMS') return `\nStop: ${unsubscribeLink(contactId, 'SMS')}`;
  return (
    "\n\n--\nYou're getting this because you said yes to SNS party news.\n" +
    `Unsubscribe: ${unsubscribeLink(contactId, 'EMAIL')}`
  );
}

// ── What to fill in ──

export interface BroadcastContext {
  event: { title: string; startsAt: Date; slug: string } | null;
  linkPath: string | null;
}

/** Where {{link}} goes: the page the host chose, else the party, else the events page. */
export function pathFor(context: BroadcastContext): string {
  return context.linkPath ?? (context.event ? `/e/${context.event.slug}` : '/events');
}

export function valuesFor(context: BroadcastContext, firstName: string | null, link: string): TemplateValues {
  return {
    first_name: greetingName(firstName),
    event: context.event?.title ?? 'our next party',
    date: context.event ? formatLagosShort(context.event.startsAt) : 'soon',
    link,
  };
}

/** The text to paste into WhatsApp Manager when asking Meta to approve this message. */
export function metaVersion(body: string): { text: string; samples: string[] } {
  const order = extractVariables(body);
  const samples: TemplateValues = {
    first_name: 'Ada',
    event: 'SNS Mainland Christmas House Party',
    date: 'Sat 19 Dec, 9:00 pm',
    link: new URL('/events', env.WEB_BASE_URL).toString(),
  };
  const numbered = body.replace(
    PLACEHOLDER,
    (_whole, name: string) => `{{${order.indexOf(name as TemplateVariable) + 1}}}`,
  );
  return { text: numbered + WHATSAPP_FOOTER, samples: order.map((name) => samples[name]) };
}
