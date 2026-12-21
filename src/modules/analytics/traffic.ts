/**
 * Where a visit came from (Section 4.9: "traffic source (UTM parameters + referral, with WhatsApp
 * broken out separately)").
 *
 * Order of evidence, strongest first:
 *  1. The host's own tags (`?utm_source=whatsapp`): she put them on the link, so they say exactly where it was shared.
 *  2. A friend's referral link (`?ref=`).
 *  3. The app or site the browser says the visit came from (WhatsApp on Android reports
 *     `android-app://com.whatsapp`; Instagram, X and Facebook open links through their own hosts).
 *  4. Anything else with a tag or an outside site → OTHER; nothing at all → DIRECT.
 *
 * WhatsApp often sends no referrer at all (iPhone, desktop), so links the host shares should carry
 * `utm_source=whatsapp`. The status pack and broadcast links already do.
 */
import type { TrafficSource } from '../../generated/prisma/client.js';

type Rule = [RegExp, TrafficSource];

const BY_TAG: Rule[] = [
  [/^(whatsapp|wa|whatsapp[-_ ]?(status|broadcast|group)|status)$/, 'WHATSAPP'],
  [/^(instagram|ig|insta)$/, 'INSTAGRAM'],
  [/^(x|twitter)$/, 'X'],
  [/^(facebook|fb|meta|messenger)$/, 'FACEBOOK'],
  [/^(tiktok|tt)$/, 'TIKTOK'],
  [/^(email|e-mail|newsletter|mail)$/, 'EMAIL'],
];

const BY_HOST: Rule[] = [
  [/(^|\.)(whatsapp\.com|whatsapp\.net|wa\.me)$|^com\.whatsapp(\.w4b)?$/, 'WHATSAPP'],
  [/(^|\.)(instagram\.com|ig\.me)$|^com\.instagram\.android$/, 'INSTAGRAM'],
  [/(^|\.)(x\.com|twitter\.com|t\.co)$|^com\.twitter\.android$/, 'X'],
  [/(^|\.)(facebook\.com|fb\.com|fb\.me|messenger\.com)$|^com\.facebook\.(katana|orca)$/, 'FACEBOOK'],
  [/(^|\.)(tiktok\.com)$|^com\.zhiliaoapp\.musically$/, 'TIKTOK'],
  [/(^|\.)(mail\.google\.com|outlook\.live\.com|outlook\.office\.com|mail\.yahoo\.com)$/, 'EMAIL'],
];

const match = (rules: Rule[], value: string | null | undefined): TrafficSource | null => {
  const text = value?.trim().toLowerCase();
  if (!text) return null;
  return rules.find(([pattern]) => pattern.test(text))?.[1] ?? null;
};

export interface TrafficEvidence {
  utmSource?: string | null;
  utmMedium?: string | null;
  referrerHost?: string | null;
  referralCode?: string | null;
  /** Our own site's host: moving between our pages is not a source. */
  ownHost?: string;
}

export function classifyTraffic(evidence: TrafficEvidence): TrafficSource {
  const tagged = match(BY_TAG, evidence.utmSource) ?? match(BY_TAG, evidence.utmMedium);
  if (tagged) return tagged;
  if (evidence.referralCode) return 'REFERRAL';
  const host = evidence.referrerHost?.trim().toLowerCase() || null;
  const outside = host && host !== evidence.ownHost?.toLowerCase() ? host : null;
  const fromHost = match(BY_HOST, outside);
  if (fromHost) return fromHost;
  return evidence.utmSource || outside ? 'OTHER' : 'DIRECT';
}

/** Human labels, in the order the dashboard lists them. */
export const TRAFFIC_LABELS: Record<TrafficSource, string> = {
  WHATSAPP: 'WhatsApp',
  INSTAGRAM: 'Instagram',
  REFERRAL: "Friends' links",
  X: 'X (Twitter)',
  FACEBOOK: 'Facebook',
  TIKTOK: 'TikTok',
  EMAIL: 'Email',
  OTHER: 'Other sites',
  DIRECT: 'Direct / unknown',
};
