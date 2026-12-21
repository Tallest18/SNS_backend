/** Platform-wide constants used by the API (the frontend keeps its own copies of what it needs). */

/** All times are stored in UTC and displayed in Lagos time. */
export const APP_TIMEZONE = 'Africa/Lagos';

/** All money is NGN, stored as integer kobo. */
export const CURRENCY = 'NGN';

/** Default country for parsing local phone numbers such as 0803... */
export const DEFAULT_PHONE_COUNTRY = 'NG';

/** Checkout inventory hold. */
export const RESERVATION_HOLD_MINUTES = 15;

/** SNS events are adults-only by default (configurable per event). */
export const DEFAULT_MIN_AGE = 18;

/** Attendee one-time password rules (Section 3A.4). */
export const OTP_RULES = {
  length: 6,
  ttlSeconds: 5 * 60,
  maxAttempts: 5,
  /** Max OTP sends to one phone/email in the short window. */
  maxSendsPerDestinationShort: 3,
  shortWindowSeconds: 15 * 60,
  /** Max OTP sends to one phone/email per day. */
  maxSendsPerDestinationDaily: 10,
} as const;

/** Staff login lockout (Section 3A.4). */
export const LOGIN_LOCKOUT = {
  maxFailedAttempts: 5,
  lockMinutes: 15,
} as const;

/** How long a fresh 2FA confirmation ("step-up") stays valid for sensitive actions. */
export const STEP_UP_WINDOW_SECONDS = 5 * 60;

/** The "My tickets" QR rotates this often (anti-screenshot, Phase 3). */
export const ROTATING_QR_SECONDS = 30;

/** Door scanner (Section 3A.2, Phase 4). */
export const SCANNER = {
  /** Scanning (and the offline ticket list) opens this long before the party starts... */
  opensHoursBefore: 12,
  /** ...and closes this long after it ends. */
  closesHoursAfter: 3,
  /** Door staff sessions end this long after the last party they're assigned to. */
  sessionGraceHours: 3,
  /** Door staff with no party coming up get a short session (enough to set up a phone). */
  idleSessionHours: 12,
  /** Offline scans accepted per sync request. */
  syncBatch: 500,
  /** Fraud alerts to the host (WhatsApp). */
  fraud: {
    /** This many invalid scans at one event... */
    invalidBurst: 10,
    /** ...within this many minutes. */
    invalidWindowMinutes: 5,
    /** The same used ticket shown this many times... */
    repeatAttempts: 3,
    /** ...within this many minutes. */
    repeatWindowMinutes: 30,
    /** At most one alert of each kind per event (or ticket) this often. */
    alertEveryMinutes: 15,
  },
} as const;

/**
 * Promo and access-code guessing (Section 3A.1). Wrong codes are counted per IP and per WhatsApp
 * number over a sliding window: first a bot check is needed, then codes are refused for a while.
 */
export const CODE_GUESSING = {
  windowMinutes: 30,
  /** After this many wrong codes, a Turnstile check is needed for every further code. */
  turnstileAfter: 3,
  /** After this many, no code is checked until the window has passed. */
  blockAfter: 10,
} as const;

/** Referral links and rewards (Section 4.3, Phase 5). */
export const REFERRALS = {
  /** Random part of a referral code (`?ref=`), from the human code alphabet: 31^7 ≈ 2.7 × 10^10. */
  codeLength: 7,
  /** Top referrers shown on a party's public leaderboard. */
  leaderboardSize: 10,
  /** The site-wide reward rule until the host sets one (Setting "referral"). */
  defaultRule: {
    enabled: true,
    friendsNeeded: 3,
    reward: 'DRINK_VOUCHER' as const,
    label: 'a free drink at the bar',
  },
} as const;

/** Waitlist messages (Phase 5). */
export const WAITLIST = {
  /** "Tickets are on sale" can be sent to a party's waitlist at most this often. */
  notifyEveryMinutes: 10,
  /** Messages sent per batch by the worker. */
  batchSize: 100,
} as const;

/** Broadcasts (Section 4.6, Phase 6). About 20 messages a second, well under WhatsApp's limit of 80. */
export const BROADCASTS = {
  batchSize: 40,
  batchEveryMs: 2_000,
  /** Pause when a provider says "too many requests". */
  backoffMs: 60_000,
  /** A message claimed this long ago belongs to a crashed worker. */
  staleMinutes: 10,
  maxScheduleDays: 90,
} as const;

/** Automated messages (Section 4.10, Phase 6). Sent by a sweep that runs every minute. */
export const AUTOMATIONS = {
  /** Reminders go out between `hoursBefore` and `untilHoursBefore` before the start. */
  reminders: [
    { kind: '24h', hoursBefore: 24, untilHoursBefore: 12 },
    { kind: '3h', hoursBefore: 3, untilHoursBefore: 0.5 },
  ],
  /** The thank-you: this long after the party ends, and never later than `untilHoursAfter`. */
  thanks: { hoursAfter: 12, untilHoursAfter: 72 },
  /** Messages per sweep, so a big party is spread over a few minutes. */
  perSweep: 60,
  /** Tries per message before giving up on a number. */
  maxTries: 3,
  /** Host alerts when this share of all tickets is sold. */
  salesMilestones: [50, 90],
} as const;

/** Party photos (Section 4.7, Phase 7). */
export const GALLERY = {
  maxPhotos: 600,
  /** "Your photos are up" waits this long after the last tag, so one message covers them all. */
  noticeDelayMinutes: 10,
} as const;

/** Feedback after a party (Section 4.7, Phase 7). */
export const FEEDBACK = {
  /** The link from the thank-you message works this long after the party. */
  openDays: 60,
  /** Approved comments shown on the home page. */
  homePageCount: 6,
} as const;

/** Loyalty (Section 4.8, Phase 7). Points and tiers are set by the host in Admin → Loyalty. */
export const LOYALTY = {
  /** Used until the host saves their own rules (Setting "loyalty"). */
  defaultRules: {
    enabled: true,
    /** Ticket money (kobo, without fees) that earns one point: ₦100. */
    koboPerPoint: 10_000,
    checkInPoints: 50,
    referralPoints: 100,
    feedbackPoints: 20,
  },
  maxTiers: 6,
  /** The safety net looks for paid orders without points this far back. */
  catchUpDays: 7,
} as const;

/** Analytics (Section 4.9, Phase 8). Visits are counted per browser tab session, never per person. */
export const ANALYTICS = {
  /** Raw visit events are deleted after this long (two years of editions to compare). */
  keepDays: 760,
  /** Days shown in the overview's sales chart. */
  overviewDays: 30,
  /** Longest sales chart for one party (days before it). */
  maxEventDays: 120,
  /** Editions compared side by side. */
  editions: 12,
  /** Top promo codes and referrers shown per party. */
  topCount: 10,
} as const;

/** Cookie names used by the API. */
export const COOKIE_NAMES = {
  refreshToken: 'sns_rt',
  csrf: 'sns_csrf',
  device: 'sns_did',
} as const;

/** Header the web app sends the CSRF token in (double-submit cookie pattern). */
export const CSRF_HEADER = 'x-csrf-token';
