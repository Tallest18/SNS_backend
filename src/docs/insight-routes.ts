/** Phase 8 endpoints: funnel tracking, analytics, the guest list, and the last settings screens. */
import {
  editionsQuerySchema,
  guestListQuerySchema,
  trackSchema,
} from '../modules/analytics/analytics.schema.js';
import { lookUpdateSchema, sponsorsUpdateSchema } from '../modules/settings/look-settings.js';
import { feesUpdateSchema } from '../modules/settings/platform-settings.js';
import type { RouteDoc } from './route-doc.js';

const analytics = { tag: 'Admin: analytics', auth: 'bearer', permission: 'analytics:read' } as const;
const settings = { tag: 'Admin: settings', auth: 'bearer', permission: 'settings:write' } as const;

export const insightRoutes: RouteDoc[] = [
  {
    method: 'post',
    path: '/api/v1/public/analytics',
    tag: 'Analytics (public)',
    auth: 'none',
    summary: 'A page view or share tap from the website',
    description:
      'Only listed public pages (none whose address holds a key). The visit id is random per tab session and ' +
      'stored only as a keyed hash. Ignored for robots and for browsers sending DNT: 1 or Sec-GPC: 1. ' +
      'Checkout, payment, waitlist and referral steps are written by the server, never by this route.',
    body: trackSchema,
    responses: {
      204: 'Counted (or ignored)',
      400: 'Not a tracked page, or unexpected fields',
      429: 'Too many',
    },
  },
  {
    ...analytics,
    method: 'get',
    path: '/api/v1/admin/analytics/overview',
    summary: 'Today, 7 and 30 days, all time: gross, Paystack fees, refunds, net, tickets, free tickets',
    description:
      'Also sales per day (30 days, Lagos time), coming parties, check-ins at the latest party and things ' +
      'waiting for the host.',
    responses: { 200: 'Overview' },
  },
  {
    ...analytics,
    method: 'get',
    path: '/api/v1/admin/analytics/events/{id}',
    summary: 'One party: money, sales over time, by ticket type, promo codes, referrers, sources, funnel',
    description: 'Also returning vs new guests, check-ins and the waitlist. WhatsApp is its own source.',
    pathParams: ['id'],
    responses: { 200: 'Report', 404: 'No such party' },
  },
  {
    ...analytics,
    method: 'get',
    path: '/api/v1/admin/analytics/editions',
    summary: 'Up to 12 editions side by side (oldest first), optionally one series',
    query: editionsQuerySchema,
    responses: { 200: 'Editions and the list of series' },
  },
  {
    method: 'get',
    path: '/api/v1/admin/events/{id}/guest-list',
    tag: 'Admin: events',
    auth: 'bearer',
    permission: 'orders:read',
    summary: 'Guest list as JSON (printable PDF view) or CSV; audited',
    description:
      'Names, ticket type, the last 4 characters of each ticket code, masked phone numbers and check-in times. ' +
      'CSV cells cannot run as formulas in Excel.',
    pathParams: ['id'],
    query: guestListQuerySchema,
    responses: { 200: 'Guest list (JSON or text/csv)', 404: 'No such party', 429: 'Too many downloads' },
  },
  {
    ...settings,
    method: 'get',
    path: '/api/v1/admin/settings/look',
    summary: 'Colours, headline font and logo',
    responses: { 200: 'Look' },
  },
  {
    ...settings,
    method: 'put',
    path: '/api/v1/admin/settings/look',
    summary: 'Change colours (kept readable), headline font or logo (checked with Cloudinary); audited',
    body: lookUpdateSchema,
    responses: { 200: 'Look and the derived palette', 400: 'Unreadable colour or logo not found' },
  },
  {
    ...settings,
    method: 'get',
    path: '/api/v1/admin/settings/sponsors',
    summary: 'Sponsor logos shown on the home page',
    responses: { 200: 'Sponsors' },
  },
  {
    ...settings,
    method: 'put',
    path: '/api/v1/admin/settings/sponsors',
    summary: 'Replace the sponsor list (up to 12, https links only); audited',
    body: sponsorsUpdateSchema,
    responses: { 200: 'Sponsors', 400: 'Bad link or logo' },
  },
  {
    ...settings,
    method: 'post',
    path: '/api/v1/admin/media/brand-signature',
    summary: 'One signed Cloudinary upload for a logo (our folder, PNG/WebP/JPG, 5 MB)',
    responses: { 200: 'Upload signature', 503: 'Cloudinary not set up' },
  },
  {
    ...settings,
    method: 'get',
    path: '/api/v1/admin/settings/fees',
    summary: 'Who pays the card fee by default (a party can override it)',
    responses: { 200: 'Fee rule' },
  },
  {
    ...settings,
    permission: 'settings:billing',
    method: 'put',
    path: '/api/v1/admin/settings/fees',
    summary: 'Change who pays the card fee (Owner only); audited',
    body: feesUpdateSchema,
    responses: { 200: 'Fee rule', 403: 'Not the Owner' },
  },
  {
    ...settings,
    method: 'get',
    path: '/api/v1/admin/settings/integrations',
    summary: 'Which services are connected: on/off and test/live only, never a key',
    responses: { 200: 'Integration status' },
  },
];
