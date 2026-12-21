/**
 * Starter content that can be added to a database that already has data: each item is created only if
 * it is missing, and nothing that exists is changed. `npm run db:seed` always runs this, so a
 * database from an earlier phase gets the new samples without being wiped.
 */
import { prisma } from '../src/lib/prisma.js';
import { extractVariables } from '../src/modules/broadcasts/render.js';
import { ensureSystemSegments, SYSTEM_SEGMENTS } from '../src/modules/segments/segments.service.js';

/** Waiting for approval in WhatsApp Manager, so `waApproved` is off until the host says otherwise. */
const TEMPLATES = [
  {
    name: 'New party on sale',
    category: 'MARKETING' as const,
    subject: '{{event}} is on sale',
    body: 'Hey {{first_name}}! {{event}} is happening on {{date}}. Tickets just dropped and you are hearing it first: {{link}} See you there?',
    waTemplateName: 'sns_new_party',
  },
  {
    name: 'Last tickets',
    category: 'MARKETING' as const,
    subject: 'Last tickets for {{event}}',
    body: 'Hey {{first_name}}, {{event}} on {{date}} is nearly sold out. Grab yours here: {{link}} before the gate list closes.',
    waTemplateName: 'sns_last_tickets',
  },
  {
    name: 'We miss you',
    category: 'MARKETING' as const,
    subject: 'It has been a while',
    body: "Hey {{first_name}}, it's been a while! The next SNS is {{event}} on {{date}}. Come and see what you have been missing: {{link}} We saved you a spot on the dance floor.",
    waTemplateName: 'sns_we_miss_you',
  },
];

export async function seedSamples(): Promise<string[]> {
  const added: string[] = [];
  await ensureSystemSegments();

  for (const template of TEMPLATES) {
    if (await prisma.messageTemplate.findUnique({ where: { name: template.name } })) continue;
    await prisma.messageTemplate.create({
      data: { ...template, channel: 'WHATSAPP', variables: extractVariables(template.body) },
    });
    added.push(`message "${template.name}"`);
  }

  // One example draft, so the Broadcasts page isn't empty. A draft never sends by itself.
  const party = await prisma.event.findUnique({ where: { slug: 'sns-mainland-christmas-house-party' } });
  if (party && (await prisma.broadcast.count()) === 0) {
    const template = await prisma.messageTemplate.findUniqueOrThrow({ where: { name: TEMPLATES[0]!.name } });
    await prisma.broadcast.create({
      data: {
        name: 'Christmas house party: tickets out',
        segmentId: SYSTEM_SEGMENTS[0]!.id,
        templateId: template.id,
        channels: ['WHATSAPP', 'EMAIL'],
        eventId: party.id,
        stats: {},
      },
    });
    added.push('an example draft broadcast');
  }
  return added;
}
