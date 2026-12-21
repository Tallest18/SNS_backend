# Decisions

> **About this copy.** It covers the whole SNS platform: this API and the website
> ([SNS__Party](https://github.com/Tallest18/SNS__Party)). Paths starting with `backend/` are in this repository
> (`backend/src/…` is `src/…` here); paths starting with `frontend/` are in SNS__Party. Where it mentions "the
> README" (verification tables, WhatsApp template wording), that is the full project guide kept with the complete
> project folder; this repository's [README](README.md) covers setting up and deploying the API.

Choices made where the brief was ambiguous or where a requirement had to be interpreted.
Each entry says what was decided and why. Newest phase at the bottom.

## Phase 1: Foundation

### D-01 · Repository layout
The local folder `SNS/` is the parent folder the brief calls `sns-platform/`; it can be renamed freely.
It holds two independent npm apps, `frontend/` (Next.js) and `backend/` (Express), plus `brand-assets/`,
`e2e/`, `docker/` and the root `docker-compose.yml`. There is no root `package.json` and no workspace tooling.
There was no pre-existing Next.js app to move. (An earlier draft of this phase used a pnpm/Turborepo
monorepo; it was restructured to this layout when the brief was updated, before anything was installed.)

### D-02 · Pinned versions
- **TypeScript 6.0.x**, not 7.x: `typescript-eslint` and `eslint-config-next` support `<6.1`; the TS 7 native
  compiler isn't supported by that tooling yet.
- **Prisma 7.10.1**: npm's `latest` tag currently points at an 8.0 release candidate.
- **ESLint 9**: Next's ESLint plugins don't support ESLint 10 yet.
- **PostgreSQL 17** (Docker and the local fallback), **Node 22.12+** (CI uses Node 24).
- **Next.js 16.5.0**, the latest stable release, as the brief requires.

### D-03 · Prisma 7 conventions
The new `prisma-client` generator writes the client to `backend/src/generated/prisma` (git-ignored,
regenerated on `npm install`). The database URL lives in `backend/prisma.config.ts` and the client connects
through the `@prisma/adapter-pg` driver adapter. Tables keep Prisma's default names (`"TicketTier"`), so raw SQL
quotes identifiers.

### D-04 · IDs, money, time, phones
- IDs are random UUIDv4, which are unguessable and safe in URLs.
- Money is `Int` kobo. A single amount is capped at ₦20,000,000 (`MAX_AMOUNT_KOBO`), well inside 32-bit ints.
  Totals across orders are computed with SQL `SUM`, never stored. Percentages are basis points (integer maths).
- Times are stored in UTC and displayed in `Africa/Lagos`, which is UTC+1 with no daylight saving.
- Phones are E.164. Accepted inputs: `0803…`, `803…`, `234…`, `+234…`, `+234 (0)…`, `00234…`, plus international
  numbers with `+` (for diaspora guests).

### D-05 · Append-only tables have no `updatedAt`
The brief asks for `createdAt`/`updatedAt` on every table. `AuditLog`, `SecurityEvent`, `ConsentRecord`,
`PointsTransaction`, `CheckIn`, `TicketTransfer` and `AnalyticsEvent` are append-only, so their rows never change
and they only have `createdAt`. A database trigger enforces this for `AuditLog`.

### D-06 · Colour contrast adjustments (WCAG AA)
AA needs 4.5:1 for normal text and 3:1 for large text and UI shapes. Measured exactly (by the test, not by eye):

| Pair | Ratio | Result |
|---|---|---|
| Flyer pink `#E5197E` text on black | 4.49:1 | Large text only (just under 4.5) |
| White text on flyer pink | 4.40:1 | **Fails** for normal button text |
| `pink-bright` `#F7449A` text on black / on cards | 5.89 / 5.47:1 | Pass |
| White text on `pink-deep` `#D6146F` | 5.01:1 | Pass; the shape is 3.95:1 against black |
| Blue `#1EA7E8` text on black / black text on blue | 7.30:1 | Pass |
| White text on blue | 2.71:1 | **Fails**, so blue fills use black text |
| Grey `#A1A1AA` on black / surface / raised surface | 7.72 / 7.17 / 6.62:1 | Pass |
| Success / warning / danger on black | 8.69 / 9.22 / 7.15:1 | Pass |

So the flyer pink stays exactly as it is for headlines, glows and accents, and two shades of the same hue were added:
- **`brand-pink-bright` `#F7449A`** for small pink text (prices, inline highlights).
- **`brand-pink-deep` `#D6146F`** for fills behind white text (primary buttons, badges).

Also added: `surface` `#141417`, `surface-raised` `#1C1C21`, `border` `#2A2A31`, and the status colours above.
`frontend/src/lib/brand.test.ts` checks every pair. (An earlier draft of this entry quoted hand-calculated ratios
that were wrong; the figures above are the measured ones.)

### D-07 · Where the brand tokens live
- The hex values are defined once in the frontend, as `--brand-*` CSS variables in `frontend/src/app/globals.css`.
- `frontend/tailwind.config.ts` maps them to utilities (`bg-brand-pink`, `text-brand-grey`…).
- `frontend/src/lib/brand.ts` repeats the hex values for places that can't use CSS variables (OG images, share
  cards), and a test fails if it drifts from `globals.css`.
- `backend/src/config/brand.ts` holds the few colours emails and share cards need. It's kept in sync by hand
  because there's no shared package (by design).

### D-08 · Tailwind v4 with `tailwind.config.ts`
Tailwind v4 is CSS-first, but the brief asks for tokens in `tailwind.config.ts`. The config is loaded with
`@config '../../tailwind.config.ts'` in `globals.css`, so both files exist and stay in their documented roles.

### D-09 · Fonts
- **Headlines: Knewave** (Google Fonts). It's a bold, slanted brush face, the closest free match to the "SNS" and
  "WET & WILD" lettering. Use it for big headlines only.
- **Body/UI: Inter**, chosen for legibility at small sizes on dark backgrounds.

Both are self-hosted by `next/font`, so no requests go to Google at runtime.

### D-10 · Logo
`brand-assets/sns-wordmark.svg` (copied to `frontend/public/brand/`) is a clean SVG recreation: white brush "SNS"
with a pink brush shadow, a pink swoosh and "SUGAR & SECRETS". The small script line and caption on the WhatsApp
badge can't be read at 160px, so they were left out. A **TODO** in the file asks for the original vector/high-res logo.

### D-11 · Content Security Policy on the web app
Next.js App Router injects inline bootstrap scripts, so `script-src` includes `'unsafe-inline'`. A nonce-based CSP
would force every page to render dynamically and rule out ISR for event pages. Everything else is strict:
`frame-ancestors 'none'`, `object-src 'none'`, `base-uri 'self'` and `form-action 'self'`, with connections
allowed only to our API, Turnstile and Paystack. Mitigations: React escaping, an ESLint ban on
`dangerouslySetInnerHTML` (`react/no-danger`), and no tokens in storage (D-12). To be revisited in Phase 8 (nonces
for dynamic-only routes such as admin and checkout). The API sends `default-src 'none'`.

### D-12 · Staff session design
- The access token (JWT HS256, 15 min) is held **in memory** by the web app and sent as a Bearer header.
- The refresh token is an opaque 256-bit value in an **httpOnly, Secure, SameSite=Strict** cookie scoped to
  `/api/v1/auth`. It is stored only as a SHA-256 hash and rotated on every use. Reusing an old token is treated as
  theft: every session is revoked, a CRITICAL security event is recorded and the host is alerted.
- CSRF: the double-submit `sns_csrf` cookie plus `X-CSRF-Token` header on cookie-authenticated endpoints, and a
  global Origin / `Sec-Fetch-Site` guard on every state-changing request.
- **Every request re-checks the session and the user's role in the database.** This costs two indexed lookups, but
  "log out all devices", disabling an account and role changes take effect immediately instead of after 15 minutes.
- The web client makes refreshes single-flight within a tab and serialises them across tabs (Web Locks), so normal
  use never trips reuse detection.

### D-13 · Cross-origin cookies in development and production
Locally the web app (`localhost:3000`) calls the API (`localhost:4000`). Cookies are per host, not per port, so the
SameSite=Strict cookies work and the frontend can read `sns_csrf`. Production recommendation: API on
`api.<domain>` with `COOKIE_DOMAIN=.<domain>`.

### D-14 · Two-factor authentication
- TOTP (RFC 6238) is required for Owner and Admin. Each 30-second code can be used **once**, enforced atomically in
  the database.
- Ten single-use recovery codes are issued at enrolment and stored hashed. Using one alerts the host.
- A password-only login gets a 5-minute challenge token **bound to that device's cookie**. It is never accepted as
  an access token.
- An Owner/Admin without 2FA gets only an enrolment token (15 min), never a session. Promoting someone to Admin
  signs them out, and they must enrol at their next sign-in.
- The seeded Owner is not enrolled, so the first sign-in walks through enrolment, as in real life.

### D-15 · 2FA step-up for sensitive actions
Staff management (invite, role or status change, revoking sessions) needs a TOTP confirmation from the **last
5 minutes**. Completing a 2FA login counts as one. The same guard will protect the Phase 3 manual payment override.

### D-16 · Staff accounts and invites
- `OWNER` cannot be created, edited or disabled through the API. This blocks privilege escalation and accidental
  self-lockout. The Owner comes from the seed / ops runbook.
- New staff get a single-use invite link (72h, stored hashed) that the host shares privately. Real WhatsApp delivery
  of invites arrives with the messaging adapters in Phase 3.
- Creating a Promoter also creates their `Promoter` profile.

### D-17 · Account lockout
Five failed attempts lock the account for 15 minutes. **Wrong 2FA codes count too.** Locking an Owner/Admin account
alerts the host. Trade-off: someone who knows the Owner's email can keep the account locked (a denial of service).
This is mitigated by the per-IP login limit, Cloudflare WAF and the alert. Recorded in SECURITY.md.

### D-18 · Attendee OTP
- Codes are **only sent to numbers or emails that already belong to a Contact** (buyers, waitlisters, imports).
  This is the main defence against SMS/WhatsApp cost-draining.
- The response is identical either way, and the send runs in a background job, so neither the body nor the timing
  reveals whether someone is a contact.
- Turnstile is **always** checked on OTP requests when configured (required in production), rather than only
  "after abuse". In managed mode Turnstile is usually invisible, so it costs nothing in checkout speed and covers
  both wordings in the brief.
- Codes are 6 digits, stored as HMAC(pepper), valid for 5 minutes, and allow 5 attempts. A new code supersedes the
  old one. Limits are 3 sends per 15 minutes and 10 per day per destination, and 10 per hour per IP.

### D-19 · Ticket transfers keep the same ticket row
Section 5 lists a `transferred` ticket status. Section 3A.2 says transfers bump `tokenVersion` so the old QR dies.
A transfer will update the holder and bump `tokenVersion` on the same row, so the status stays `VALID`, and it
records the history in `TicketTransfer`. There is therefore no `TRANSFERRED` status. Implemented in Phase 3.

### D-20 · Audit log and the right to deletion (NDPA)
The audit log is append-only (database triggers block UPDATE, DELETE and TRUNCATE). It stores **ids**, not attendee
PII, so honouring a data-deletion request never requires rewriting history. Secrets (passwords, tokens, hashes,
2FA data) are scrubbed from before/after snapshots automatically.

### D-21 · Background jobs
BullMQ 6 needs `ioredis` as an explicit peer dependency. With Redis, jobs go to the `sns-jobs` queue and
`npm run worker` processes them with retries and backoff. Without Redis (local only) they run inline in the API. In
tests they are recorded so assertions can inspect them. Secret payloads such as OTP codes are AES-GCM sealed before
queueing. Production refuses to start without `REDIS_URL`.

### D-22 · API docs
The OpenAPI 3.1 document is generated from the same Zod schemas the API validates with (`z.toJSONSchema`). It is
served at `/api/docs` and `/api/docs.json`, and **disabled in production by default** (`API_DOCS_ENABLED`) to shrink
the attack surface.

### D-23 · No pre-commit hooks
The brief removes the root `package.json`, which is where Husky/lint-staged would live. Lint and format are
enforced in CI instead (`npm run lint`, `npm run format:check` in both apps).

### D-24 · Postgres without Docker
The development machine has no Docker, so `embedded-postgres` is a backend devDependency and `npm run db:local`
starts PostgreSQL 17 on `127.0.0.1:5432` with the same credentials as `docker-compose.yml`. Docker Compose remains
the documented default.

### D-25 · Seed data
- Dates are relative to "now": SNS 1.0 about four months ago, Wet & Wild on a Saturday at least two weeks out, and
  SNS 3.0 about three months out. (Phase 2 changed this: see D-36.)
- Phone numbers use the obviously synthetic range `+234 803 000 0001–0050`, and contacts are tagged `seed-data`.
- Prices, the venue address and the DJ are **placeholders to confirm with the host**.
- Testimonials are labelled "[Sample testimonial…]" so they can't pass as real reviews.
- The seed refuses to run in production unless `SEED_ALLOW_PRODUCTION=true` and the passwords come from env.
- The seed uses a placeholder Paystack fee formula until the Phase 3 pricing engine replaces it.

### D-26 · Next.js route protection
The brief asks for Next.js middleware on `/admin` and `/scan`. In Next 16, middleware is renamed **`proxy.ts`**.
It arrives in Phase 2 with the admin screens, and only as UX: the backend's RBAC is the security boundary.

## Phase 1: decisions made during verification

### D-27 · Phone numbers must be real mobile numbers
Both apps use libphonenumber's **`mobile`** metadata. The default "min" metadata only checks length, so it accepted
`080312345678` (one digit too many) as `+23480312345678`, and tickets and login codes would have gone nowhere. WhatsApp
numbers are mobiles, so the stricter check is correct. Nigerian, UK and US mobiles still pass.

### D-28 · Local Postgres is UTF-8
`npm run db:local` initialises the cluster with `--encoding=UTF8 --locale=C`. On Windows the default is WIN1252, which
rejected a character in a migration comment and would also mangle ₦, emoji and non-Latin names. Docker, Neon and
Supabase are UTF-8 already. Migration SQL files are kept ASCII-only as a second safeguard.

### D-29 · Test database reset
Tests empty every table before each test with one `DELETE` per table, inside a single `DO` block with
`SET LOCAL session_replication_role = replica`. `TRUNCATE` created new files for ~45 tables and their indexes on
every test, about 6 seconds each on Windows. An interactive transaction could also hit Prisma's 5-second timeout.
The full suite went from about 10.5 minutes to about 4.

### D-30 · npm install scripts are explicitly approved
npm 11 now asks for review of dependencies' install scripts. `backend/package.json` → `allowScripts` approves
`prisma`, `@prisma/engines`, `esbuild` and `@embedded-postgres/windows-x64`. It denies:
- `@scarf/scarf`: install-time telemetry.
- `msgpackr-extract`: an optional native accelerator for BullMQ whose script is `node-gyp rebuild`, which needs C++
  build tools; BullMQ falls back to pure JavaScript.

Approvals are pinned to exact versions, so a dependency upgrade asks for review again. The frontend has nothing to review.

### D-31 · `effect` override (GHSA-7589-6fvf-x4pw)
`npm audit` reported 3 high-severity findings, all one ReDoS in `effect` ≤ 3.22.0. `effect` is pulled in by the
Prisma CLI's config loader (dev tooling, not the API runtime), and `@prisma/config` pins it to exactly 3.20.0.
`npm audit fix --force` would have downgraded Prisma to 6.12. Instead, `overrides` sets `effect` to 3.22.6, the same
major version, and the Prisma CLI was re-verified (generate, migrate status, migrate deploy). **Remove the override**
once a Prisma release depends on a fixed `effect`.

### D-32 · Sentry 11 privacy settings
Sentry 11 removed `sendDefaultPii`. `instrument.ts` uses the new `dataCollection` option to turn off user info,
cookies, headers, request/response bodies and query strings. `beforeSend` still strips cookies and auth headers as a
second layer.

### D-33 · Frontend is an ES-module package
`frontend/package.json` has `"type": "module"`, so Node loads `tailwind.config.ts` (via `@config`) without the
"typeless package" warning and reparse on every build.

### D-34 · `upgrade-insecure-requests` only over HTTPS
The web CSP adds `upgrade-insecure-requests` only when `NEXT_PUBLIC_SITE_URL` is https. Adding it to every production
build broke `npm start` on `http://localhost`: browsers rewrote asset and API requests to https.

### D-35 · `AGENTS.md` in `frontend/`
`next dev` (16.5) writes and keeps re-creating `frontend/AGENTS.md`, which tells AI coding tools to read the Next 16 docs
bundled in `node_modules/next/dist/docs/`. Its own text recommends committing it, so it stays.

## Phase 2: events and public site

### D-36 · The seed follows the host's real calendar
Section 8 of the brief has Wet & Wild as the upcoming edition. By the time Phase 2 was built, Wet & Wild had
happened and the host shared the real next event, so the seed now has:
- **SNS 1.0** and **SNS 2.0 "Wet & Wild"**: past editions with demo orders, tickets and check-ins.
- **SNS Mainland Christmas House Party** (on sale): originally Sat 19 Dec 2026, 9 PM, Ikeja (now 19 January, D-46). Girls ₦5,000, Regular ₦10,000,
  VIP ₦50,000, as on the flyer. It's a real event, so it gets **no fake orders** and its date is fixed, not
  relative to "now".
- **SNS 3.0**: coming soon, waitlist only.

Assumptions to confirm with the host:
- Edition label "Christmas" and sort order 3 (between 2.0 and 3.0).
- No event-wide age limit: the flyer marks only VIP as 18+.
- Capacities (150 / 150 / 40) and per-order limits (6 / 6 / 4).
- The venue name and address are placeholders. The address is only shown to ticket holders.

The seed refuses to touch an existing SNS series, so a database seeded before Phase 2 keeps the old data until
`npm run db:reset` (see D-45).

### D-37 · Tickets are sold over WhatsApp until checkout ships
Online checkout (Paystack) is Phase 3, but the Christmas party is on sale now. Until then, **Get tickets** opens a
WhatsApp chat with the official number, with the tier, quantity and total already typed. The host confirms and takes
payment by hand. This creates no order, so ticket counts on the site don't go down: when a tier fills, lower its
capacity or pause sales in the admin.

The number comes from admin **Settings → Brand**, falling back to `NEXT_PUBLIC_WHATSAPP_NUMBER`. Because the host may
take bank transfers in this period, the anti-scam notice says "only buy from the site or our official WhatsApp" and
makes **no** "we never ask you to pay into a personal account" promise. Phase 3 replaces the button with checkout
as soon as Paystack keys are set (D-47); without keys the site keeps this WhatsApp button.

### D-38 · About page copy is a placeholder
The About page has short neutral copy marked `TODO(host)`. The brand story should be in the host's own words.

### D-39 · Cloudinary without the SDK
The API only needs two things from Cloudinary: an upload signature (SHA-1 over the sorted parameters plus the secret)
and one Admin API lookup. Both are a few lines with `fetch` and `node:crypto`. The signature is tested against
Cloudinary's published example. This avoids a large dependency with its own install footprint.

### D-40 · Flyer uploads go straight from the browser to Cloudinary
1. The admin asks the API for a signature, which fixes a random public id in the flyer folder (images only).
2. The browser uploads the file directly to Cloudinary, so the API keeps its 100 kB body limit and never handles files.
3. The API then looks the upload up with the Admin API before saving it. The browser's claims about the file are
   never trusted, and the stored width and height are Cloudinary's.

Flyers keep their natural aspect ratio (the Christmas flyer is portrait, 904×1080) instead of being cropped square.

### D-41 · UI kit: shadcn/ui-style components on native elements
The brief names shadcn/ui. The components in `components/ui/` follow its pattern (copied into the repo, `cva` +
`tailwind-merge`). They use native `<button>`, `<input>`, `<select>` and `<details>` instead of Radix, because Phase 2
has no menus or dialogs that need it. Add the Radix-based shadcn component when one is needed.

### D-42 · WhatsApp green is a brand token
`brand.whatsapp` (#25D366) is used only for WhatsApp actions, so guests recognise them. It's paired with black text
(white on that green fails WCAG AA); the contrast is unit-tested with the other brand pairs.

### D-43 · Admin date fields are Lagos time
`datetime-local` inputs have no time zone. The admin forms always read and write them as Africa/Lagos (UTC+1, no
daylight saving) and send ISO strings with `+01:00`, so an admin whose laptop is set to London still schedules
9 PM Lagos.

### D-44 · Caching on public pages
Public pages and the API data behind them are cached for at most 30 seconds (home, events, event pages) or 5 minutes
(past editions, About).
Ticket availability on the event page is fetched again every 15 seconds, so "sold out" and "sales paused" show up
quickly without making the page dynamic. If the API is down during a build, pages show an empty state and fill in at
the next regeneration.

### D-45 · The development database wasn't reset automatically
Prisma refuses `migrate reset` when an AI agent runs it, unless the user has reviewed and agreed. The Phase 2 seed
was therefore verified in a separate local database, `sns_preview`, and the existing `sns` database was left as it
was (its schema is up to date; it still has the pre-Phase 2 demo events). To load the new seed into `sns`, run
`npm run db:reset` in `backend/` yourself. It wipes the local development database only.

### D-46 · Christmas party moved to 19 January 2027
On 2026-12-08 the host asked to move the party to January, keeping the 19th and 9 PM. The seed now uses
**Tuesday 19 January 2027, 9:00 PM Lagos**. The flyer image still says "Saturday 19 December 2026", so the flyer's
alt text no longer repeats the date; the page shows the real date everywhere else (header, countdown, WhatsApp
messages, search data). Replace the flyer image when a January version exists.

## Phase 3: checkout, payments and tickets

### D-47 · Paystack hosted checkout, switched on by the keys
The API starts the payment with Paystack's Initialize API and the browser is sent to `checkout.paystack.com`; the
inline popup isn't used. Card details never touch SNS pages, no Paystack script runs on our site (simpler CSP), and
it works the same on every phone. The checkout response includes the **public** key only, in case an inline flow is
added later; the secret key never leaves the API. The API refuses any checkout URL that isn't on
`checkout.paystack.com`, and the browser checks again before leaving.

Online checkout is on when both `PAYSTACK_SECRET_KEY` and `PAYSTACK_PUBLIC_KEY` are set. Otherwise
`/public/site` reports `checkout.enabled: false` and the event page keeps the WhatsApp button (D-37). With test
keys, checkout shows a "test mode" banner with Paystack's test card. If Paystack ever refuses the key (rotated in
the dashboard but not on the server), buyers see "try again" and the host gets a WhatsApp alert, at most every 30
minutes.

### D-48 · What makes an order paid
Only a webhook with a valid signature, confirmed by Paystack's verify API, marks an order paid. The webhook body is
only a trigger: amount, currency, reference and status come from verify, and any mismatch flags the order
(SECURITY.md §6). The return page only reads the status and polls it (2 s, then 5 s, for about 3 minutes).

Webhooks can be missed (a deploy, an outage). A sweeper runs every minute: a BullMQ job scheduler with Redis, or a
timer inside the API without it. Before it expires a 15-minute hold it asks verify, so a payment whose webhook
never came is still confirmed, and the host is alerted. Orders that never reached Paystack are released.

### D-49 · Late and odd payments are flagged, not auto-refunded
- **Paid after the hold expired:** if the tickets are still available they're issued as normal.
- **Sold out meanwhile, or the order was cancelled:** the order becomes **FLAGGED**, nothing is issued, and the host
  gets a WhatsApp alert. The host then refunds it, or (Owner only) issues the tickets with a manual override.

Automatic refunds were rejected: a payment that arrives late is often a guest who really wants to come, and
refunds take days to reach Nigerian bank accounts. The host decides.

### D-50 · Payment currency stays NGN-only
The `Payment.currency` column has a CHECK constraint that allows only NGN (Phase 1). A verify result in another
currency is not written to that column: the order is flagged and the real currency is kept in the stored verify
response. The constraint stays as a guarantee that no non-naira payment is ever counted as revenue.

### D-51 · Buyers without an email
Paystack requires an email, but many SNS guests only give a WhatsApp number. The API then sends Paystack a
non-deliverable address made from the order reference, `<reference>@guest.<site domain>` (`example.com` locally).
**Host:** don't set up a mailbox or MX record for the `guest.` subdomain. Paystack's receipt to that address simply
isn't delivered; the real ticket goes to WhatsApp.

### D-52 · Fees
By default the buyer pays the Paystack fee: the price is grossed up so that, after Paystack's local card fee (1.5%
plus ₦100, the ₦100 waived under ₦2,500, capped at ₦2,000), SNS receives exactly the ticket price. The gross-up is
checked against a step-by-step search at every fee-band edge and for hundreds of random amounts. The default can be switched to the host paying the fee
(setting `fees.feeBearer`) and overridden per event (`Event.feeBearer`). Each order stores who paid the fee.

If Paystack changes its fees, update `PAYSTACK_LOCAL_FEES` in the API. International cards cost more; the fee is
then a little under-collected, which the host absorbs.

### D-53 · Refunds
- **Full refunds only** in Phase 3. A partial refund (e.g. one ticket of four) is done by refunding the whole order and
  issuing a new one; the `PARTIALLY_REFUNDED` status is reserved for later.
- Staff refunds need `orders:refund`, a fresh 2FA step-up and a written reason. The API asks Paystack first. If
  Paystack refuses, the tickets stay valid and the admin sees the reason (503).
- Two staff refunding the same order at once: the status change is conditional (`WHERE status = 'PAID'`), so only one
  wins, and Paystack itself won't refund more than was paid.
- The refund record is PENDING until Paystack's `refund.processed` webhook (or FAILED with a host alert on
  `refund.failed`). Refunds made in the Paystack dashboard and chargebacks are picked up from webhooks too.
- Manual-override and comp orders weren't paid through Paystack: refunding them only voids the tickets, and the
  host returns any money by hand.

### D-54 · Manual payment override
There is no "mark as paid" for staff. The Owner can issue tickets for an unpaid, expired, cancelled or flagged order
that has no tickets, before the party ends. It needs a fresh 2FA step-up and a written reason, and it writes an
audit entry and a CRITICAL security event and alerts the host. This covers money that really arrived another way
(a bank transfer during the WhatsApp period, D-37, or a payment Paystack flagged wrongly).

### D-55 · Free (comp) tickets
Owner/Admin can issue comps from the event page: an audited order with `isComp`, a zero total and a host alert. Each
event has a comp limit (`compTicketLimit`, default 20). Comps are **not** counted as sales: event stats show paid
orders and revenue without them, and `compTickets` separately.

### D-56 · Limits and promo codes at checkout
- The per-buyer limit (`maxTicketsPerBuyer`, default 10) counts **units bought** across the buyer's paid orders and
  unexpired holds for that event. A table of 6 counts as 1 unit, so a buyer can still book one table plus a few tickets.
- Promo codes are applied at checkout now: percentage or fixed, eligible tiers, usage limits and one use per buyer by
  default. The admin screens to create and edit codes come in Phase 5; until then codes are added in the database or
  the seed (`WETWILD10`).
- Code-unlock tiers can be bought through the API with `unlockCode`, but the public checkout has no field for it yet.
  That field comes with the Phase 5 promo work.

### D-57 · Guests get their own tickets
A buyer can name up to 49 friends with their own WhatsApp numbers (one per ticket after the buyer's own). Each
friend gets a separate ticket and QR. The list is stored on the order (`Order.guests`, a migration in this phase)
so tickets can be issued when the payment lands, possibly minutes later. Tickets not given to a friend stay with the
buyer and can be transferred from My tickets until `transferCutoffHours` (default 24) before the party.

### D-58 · QR codes and ticket links
- A ticket QR is an Ed25519-signed token (`S1.` prefix) holding the ticket id, event id, ticket version and a time
  step. The signature stops anyone making tickets; the door check (Phase 4, D-62) still checks the ticket exists, is VALID
  and is for that event. Ed25519 was chosen so offline scanners can carry only the **public** key.
- The QR in WhatsApp and email is static. The QR in My tickets rotates every 30 seconds.
- Ticket links carry an HMAC key tied to the ticket version, so a transfer kills the old link, QR and image.
- Production must set `TICKET_SIGNING_KEY`. Locally, without it, a key is derived from `HASH_PEPPER` so tickets survive
  restarts with no extra setup.
- The web app draws QR codes in the browser with the `qrcode` package, so tokens never go to a QR image service.

### D-59 · How tickets are delivered
- **WhatsApp** (Cloud API) is the main channel. Messages SNS starts outside the 24-hour window must use approved
  templates. The README has the exact template wording and variables. Without a configured template the API sends
  plain text, which only arrives if the person messaged SNS in the last 24 hours, so set templates up before launch.
- **Email** (Resend) is sent when the buyer gives an address. It has the QR as a PNG attachment rather than a PDF
  ticket: smaller, it opens on every phone, and it needs no PDF library.
- **SMS** fallback (Termii) is deferred to Phase 6 with broadcasts. Until then a ticket that can't go out on WhatsApp
  is still in My tickets, and admins can resend it.
- Delivery jobs carry only the order id; each ticket that fails is retried on its own with a delay.

### D-60 · Privacy notice
`/privacy` explains, in plain words and for the NDPA 2023, what checkout collects, why, who processes it (Paystack,
Meta/WhatsApp, Resend, Cloudflare) and how to ask for data to be deleted. **It is a draft and needs the
host's legal review** before launch, including the contact for data requests.

### D-61 · The `frontend/.git` repository
The host's existing repository is inside `frontend/` (remote `Tallest18/SNS__Party`). It tracks `node_modules`,
`.next` and `.env.local`. It was **not** changed during the build. Recommended: one repository at the project root
using the root `.gitignore`, which ignores dependencies, build output and env files, and then rotating anything that was
ever in that `.env.local`. This is the host's call.

## Phase 4: door check-in

### D-62 · The database decides who gets in
Online, the phone never decides: `POST /api/v1/scan/events/:id/check-in` checks the signature, event, token version
and status, then lets the guest in with one conditional `UPDATE … WHERE status = 'VALID' AND tokenVersion = …`.
Two phones scanning the same QR at the same moment get exactly one VALID. Every scan, valid or not, writes a
`CheckIn` row (staff member, phone, time, online/offline), which is the audit trail for the door.

### D-63 · Who can scan, and on which phone
- Door staff scan only the parties they are on (the **Door team** card on the admin event page). Owner and Admin can
  scan any party. Assigning and removing door staff is audited.
- A phone must be registered once as a named scanner ("Door 1"). It is bound to the device the staff member signed
  in on, so "ALREADY USED … by Door 1" tells the team which door let the guest in.
- Scanning opens **12 hours before** the start and closes **3 hours after** the end (`SCANNER` in
  `backend/src/config/constants.ts`). Door staff sessions end 3 hours after their last assigned party (12 hours if
  none is coming), so a lost phone stops working that night.
- Door staff use the same sign-in page as admins (`/admin/login`) and are sent to `/scan`. Door staff don't need
  2FA (Phase 1 decision); the short session and per-party access limit the damage of a stolen password.

### D-64 · Offline mode
- The phone downloads an **offline list** per party: for each ticket, HMAC-SHA256(fresh salt, ticket id) cut to 22
  characters, the token version, used/not used, the tier and **first name + last initial** ("Ada O."). No ticket ids,
  no phone numbers, no full names. Enough to check a QR and compare against ID; little use to anyone who finds the phone.
- A new salt on every download, so old and new lists can't be linked. Each download is audited.
- With no signal, the phone checks the QR exactly as the API would (signature with the public key, party, list,
  version, used), remembers who it let in, and queues those scans. Only admissions are queued: a rejected scan let
  nobody in, so there is nothing to reconcile.
- Sync sends the queue with a `clientScanId` per scan (retries change nothing) and the phone's scan time (clamped
  into the scanning window). A ticket that another phone had already let in is a **conflict**: security event,
  host WhatsApp alert, red notice on the phone. While scans are waiting, the phone sends them before asking the API
  about a new scan, and falls back to its own list if they can't be sent.
- Offline admissions stop when scanning closes; the list is kept **24 hours** more so late scans can still sync, then
  deleted. Signing out deletes it at once (after a warning if scans haven't been sent).
- A transferred ticket's old QR is reported as `STALE_TOKEN` in the `CheckIn` log (no new enum value was needed);
  the screen says "Old QR: this ticket was transferred".
- Manual search and live counts need a connection: they show data the offline list deliberately doesn't hold.

### D-65 · Scan-fraud alerts
- 10+ invalid scans at one party within 5 minutes → `SCAN_FRAUD_SUSPECTED` and a WhatsApp alert.
- The same used ticket shown 3+ times within 30 minutes → the same.
- Each alert repeats at most every 15 minutes per party / per ticket, so a busy door doesn't flood the host.

### D-66 · Scanner app technology
- A page of the main site (`/scan`), installable as a PWA with its own manifest (`/scan.webmanifest`, scope
  `/scan`), so there is no app store and no second codebase.
- QR decoding: the browser's built-in `BarcodeDetector` where it exists (Android Chrome), otherwise **jsQR**
  (iPhone, desktop), loaded only when needed.
- Offline signature checks: **@noble/ed25519** (small, audited, no dependencies; strict RFC 8032 checks to match
  the API). Tested against Node's own Ed25519 so the two implementations can't drift apart.
- Storage: IndexedDB (offline list + queue). A service worker (`public/scan-sw.js`) caches only the scanner page
  and versioned build files, never API answers; it is registered in production builds only.
- Feedback: full-screen green / amber / red, a beep or double buzz, and vibration. Green clears itself after 2.5 s;
  amber and red stay until "Next guest". A QR left in front of the camera after a green screen is not re-scanned
  until it has been out of view for 4 seconds, so staff don't see a confusing "ALREADY USED".

### D-67 · End-to-end test
- `e2e/` (Playwright 1.62, its own `package.json`) runs the whole journey: browse → checkout → pay → ticket →
  door staff sign in on a phone → register it → camera scan → VALID → ALREADY USED → counts → search.
- Payment uses a **fake Paystack** (`e2e/support/fake-paystack.mjs`) that the API reaches through
  `PAYSTACK_API_BASE_URL`; the browser's trip to `checkout.paystack.com` is intercepted by Playwright. The fake
  sends a correctly signed `charge.success` webhook, so the real verify-then-issue path runs. Production refuses
  any `PAYSTACK_API_BASE_URL` other than Paystack's own API.
- The door phone's camera is Chrome's fake camera fed with a video of the guest's real QR, so the scanner reads it
  through `getUserMedia` like a real phone.
- It uses its own database (`sns_e2e`, dropped and re-created every run), its own ports (3100 / 4100 / 4110), and
  the normal demo seed with the Christmas party moved to "starts in 2 hours".

## Phase 5: growth

### D-68 · Promo codes and access codes
- Generated codes are `SNS-` + 10 characters from the human alphabet (≈ 8 × 10^14 possibilities). The host can also
  type a custom code that is easy to say on WhatsApp (`WETWILD10`); custom codes need **at least 6 characters**,
  and the code guard (D-69), usage limits and end dates stop guessing.
- A code can be for one party or every party, for some tiers or all, a % off (1–100) or a naira amount off, with
  an optional start, end and total-use limit, and a per-buyer limit (default 1 per WhatsApp number). A use is
  reserved with the ticket hold (Phase 3), so a limited code can't be oversold by people paying at the same time.
- The code, its party and its discount are **fixed once created**, so sales reports always match what buyers got.
  Only the on/off switch, dates and limits can change. A code that has been used can't be deleted (orders point
  at it): switch it off instead. Every change is audited.
- A code can be linked to a promoter, so its sales count towards that promoter (D-72).
- **Access codes** open hidden tiers (the tier's `unlockCode`): checkout has a "Have an access code?" box, the
  public event page links to it with `?access=1`, and hidden tiers never appear in public answers until unlocked.
  Wrong access codes count towards the same guard as wrong promo codes (D-69).

### D-69 · Guessing promo and access codes
- Every wrong promo or access code is stored as a `PROMO_CODE_REJECTED` security event with the caller's IP and,
  at checkout, a peppered hash of the WhatsApp number. The counts live in the database, so they hold across API
  servers and restarts.
- In any 30 minutes: **3 wrong codes** from an IP or a number → a Turnstile check is needed for each further code
  (403 `TURNSTILE_FAILED`, reason `CODE_GUESSING`); **10 wrong codes** → no code is checked at all (429 with
  `Retry-After`), and one `PROMO_BRUTE_FORCE` event is logged. Counting by number too means changing networks
  doesn't help.
- The web app shows the bot check only when the API asks for it, and sends each Turnstile token once.
- Trade-off: many Nigerian mobile users share one IP (carrier NAT). Ten wrong codes in 30 minutes from one IP is
  still far more than honest typos, and the limits are constants (`CODE_GUESSING` in
  `backend/src/config/constants.ts`) if a busy party needs them raised.

### D-70 · Referral links
- Every buyer (and every promoter) gets **one site-wide code**: 7 characters from the human alphabet
  (≈ 2.7 × 10^10), used as `/e/<party>?ref=CODE`. The code only says who sent the buyer. The server looks it up;
  it can't change a price, a party or a payment detail.
- The web app keeps the **last** code clicked in a first-party `sns_ref` cookie for **7 days** (SameSite=Lax,
  Secure on https) and removes `?ref` from the address bar, so a link the buyer copies from their own browser
  doesn't pass the code on.
- A code that is unknown, switched off, for another party, malformed or the buyer's own is **ignored**, never an
  error: a referral problem must never block a sale.
- The referral is written only when the order is **paid**, inside the payment transaction (one per order).
- Link clicks are counted for the referrer (once per code, party and browser session). The click endpoint answers
  204 for every code, so it can't be used to test which codes exist.

### D-71 · Referral rewards and fraud checks
- Section 3A.1: rewards count only referrals whose guest was **scanned in at the door**. A paid referral is
  "pending"; a door scan **confirms** it; a refund or chargeback **rejects** it and withdraws a reward still waiting
  for review.
- A referral is **flagged** (and doesn't count) when the buyer shares a card fingerprint, a phone or browser
  (device hash), a WhatsApp number or an email with the referrer, or a card or device with another order referred
  by the same code (one person buying "friends" on spare numbers). Admin → Referrals → **Flagged referrals** lets
  the host count it after all or reject it, with a note; both are audited.
- Every reward waits for the host: **Approve** → **Mark as given**, or **Reject**. Each step happens once and is
  audited. Nobody but Owner/Admin can do it.
- Rewards: a free drink voucher or a ticket refund. The site-wide rule (default: **3 friends scanned in → a free
  drink at the bar**) is set in Admin → Settings → Growth; each party can use it, have its own rule, or have none.
- Guests see their link and progress in **My tickets → Invite friends**, worded so nothing is promised before the
  host has checked.

### D-72 · Promoters
- Promoters (the `PROMOTER` role, Phase 1) sign in to the admin and see **only "My sales"**: their link, their
  promo codes, paid orders, guests scanned in and commission, per party. Every other admin page sends them back
  there, and the API only ever returns their own figures.
- Commission is a % of the ticket money they bring in (through their link or one of their codes), set by the host
  (0–50 %, audited); promoters can't change it. Paid orders are "pending"; orders with a guest scanned in are
  "owed". It is worked out live from the same rules as referrals, so there is no second ledger to drift.
- The host can pause a promoter: their link stops counting and they earn no commission while paused.
- Promoter accounts are created through the staff API (`POST /api/v1/admin/staff`, Owner, with step-up). A staff
  screen in the admin comes in a later phase.

### D-73 · Referral leaderboard
- Public, per party, top 10, on the event page while the party is upcoming. **Opt-in only**: a guest ticks the
  box in Invite friends and chooses the name shown (2–24 characters). It shows that name and a count of paid
  referrals (refunded and flagged ones don't count), never codes, numbers or emails. Hidden when nobody has opted in.
- It counts paid referrals, not only scanned-in ones, so it moves while tickets are selling; rewards still need
  the door scan (D-71).

### D-74 · Share cards ("I'm pulling up")
- After buying (order page, ticket link, My tickets), a guest can share a card to their WhatsApp status: tall
  (1080×1920) or square (1080×1080), with the flyer, the SNS wordmark, the pink/blue accents, the headline, the date,
  their referral link and a QR code for it.
- Their **first name** appears only if they tick "Put my first name on it" (unticked by default).
- **Share to WhatsApp** uses the Web Share API with the image file (Android Chrome, iPhone Safari). Where files
  can't be shared, it opens WhatsApp with the text and link and tells the guest to post the downloaded image.
  **Download** and **Copy link** are always there.
- The card is opened with a separate **share key** (HMAC of the ticket id and token version, 24 characters,
  ≈ 144 bits), never the ticket's view key, so a copied image link can't show or open the ticket. A transfer
  bumps the token version, which kills old share links.
- The headline is set in Admin → Settings → Growth (default "I'm pulling up to {event}"; only `{event}` and
  `{theme}` are allowed; audited).

### D-75 · Drawing the cards
- Cards are PNGs drawn on the **web server** with Next's `ImageResponse` (Satori), at `/share-card/<ticket>/<size>`
  and `/status-pack/<party>/<kind>/<size>`. The browser gets a ready image it can share or save; no canvas code on
  phones.
- Satori supports flexbox only, so the layout is built from boxes. Cards use the default font (Geist); adding the
  brand fonts later means bundling their files with the image routes.
- The flyer comes only from our own `public/brand` files or from Cloudinary (resized to a JPEG on Cloudinary's
  side), fetched with a 5-second timeout, no redirects and a 6 MB cap. Any other URL is ignored and the card uses
  the dark brand background. The QR is drawn as SVG on the server.
- When the tall card has no callout, it shows the **whole** flyer (not cropped), since the flyer is the point.
- Every path part is validated before the API is called; a bad one is a 404. Share cards are `private` cache,
  `noindex` and `no-referrer`.

### D-76 · Promo status pack (admin)
- Admin → event → **Status pack** (published, upcoming parties): flyer, countdown ("3 days to go", "Tomorrow
  night", "Tonight") and "Tickets almost gone" cards, in status and square sizes, ready to download and post.
- The countdown uses calendar days in Lagos time. The host can type the number of days (0–60) to prepare cards in
  advance.
- These images contain only what the public event page shows, so the route is public (cached 5 minutes) and
  refuses past and cancelled parties.

### D-77 · Waitlist
- "Notify me" appears for parties that are announced but not on sale yet and for sold-out ones (when the host has
  turned the waitlist on): name, WhatsApp number, optional email and tier, Turnstile, 10 joins per IP per hour.
- The answer is the same whether or not the number was already on the list, so it can't be used to check who is
  going. The waitlist message was asked for; marketing news is a separate, **unticked** box stored with its
  wording, as at checkout (NDPA 2023).
- The host sends "Tickets are on sale" (or "More tickets just opened") from Admin → event → Waitlist, at most
  **once every 10 minutes** per party and only while tickets are on sale. The worker claims each entry before sending, so a retry never messages anyone
  twice; a failed send is retried next time. Buying a ticket marks the entry as converted.
- Outside WhatsApp's 24-hour window, messages need an approved template: `WHATSAPP_WAITLIST_TEMPLATE`
  (`{{1}}` party name, `{{2}}` link). Phone numbers are masked in the admin list; the host can remove someone.

## Phase 6: Audience

### D-78 · Consent is a record, and the database keeps the current answer
- Every yes or no is a `ConsentRecord` row (channel, answer, where, exact wording, time, IP). Rows are never edited.
  A database trigger copies the **newest** answer per channel onto the contact (`marketingWhatsapp/Email/Sms`), so a
  list query can't disagree with the proof, even for rows written by a script.
- A checkbox on an open form proves nothing about who owns the number, so forms (home page, waitlist, checkout) and
  CSV imports can turn marketing **on for new people only**. They can't undo a STOP. Only the person can: signed in
  with a one-time code, or by sending START from their own WhatsApp.
- Staff can switch marketing off for someone who asks, never on.

### D-79 · One message per person
- A broadcast has channels in a fixed order (WhatsApp, email, SMS). Each person gets **one** message, on the first
  chosen channel they agreed to and can be reached on. Three copies of the same news is how people end up pressing
  "spam".
- The list is written first (one `MessageLog` row per person, unique per broadcast), each row is claimed before it
  goes to the provider, and consent is checked again at that moment. A crash can skip someone; it can never message
  anyone twice. A claim older than 10 minutes is marked failed, not retried.
- 40 messages every 2 seconds; when a provider says "slow down" (429) the whole broadcast waits a minute. **Cancel**
  works half-way through. Sending or scheduling needs a fresh 2FA code and alerts the host.

### D-80 · Links in messages go to our own site, with no redirect
- Templates may only link to the SNS domain, so a stolen admin login can't send fans to a fake ticket page.
- Clicks are counted without a redirect service: the link carries `?m=<message id>`, the page reports it, removes it
  from the address and remembers the campaign until checkout. There is nothing to abuse as an open redirect and the
  guest isn't slowed down.

### D-81 · WhatsApp approval belongs to the exact words
- WhatsApp only delivers marketing that Meta approved word for word. The host ticks "Approved" after WhatsApp Manager
  says so; changing the text later clears the tick. With live messaging, a broadcast with an unapproved message is
  refused with the reason.
- The admin shows the exact text to paste into WhatsApp Manager, numbered variables and sample values included.

### D-82 · Ways out
- WhatsApp: reply STOP (also "unsubscribe", "opt out", "please stop"; not "don't stop the party"). It stops WhatsApp
  **and** SMS, because the person asked their phone to go quiet.
- Email and SMS: a signed link (HMAC of the contact id) that works without signing in. The page waits for one tap,
  because mail apps open links by themselves. Gmail and Yahoo also get the one-click header (RFC 8058).
- SMS uses the link because a sender **name** ("SNS") can't receive replies.
- A hard bounce or a spam complaint switches marketing email off for good. A number that says STOP and isn't a
  contact is remembered as a peppered hash only.

### D-83 · Reminders and thank-yous
- Reminders go out 24 hours and 3 hours before to everyone holding a valid ticket. They are part of the service the
  guest paid for, so they don't need marketing consent. The thank-you the day after isn't essential, so people who
  opted out of WhatsApp news don't get it.
- The 24-hour reminder respects "reveal the address N hours before" (it says when the address comes); the 3-hour one
  always has the address.
- A guest with several tickets gets one message. Nobody gets a reminder right after buying (the ticket message has
  the same details). Each message is tried 3 times, then left.

### D-84 · Segments are rules, not SQL
- A segment is a strict list of known rules (came to N parties, inactive N days, bought VIP, has / has no ticket for a
  party, waitlist, tags, spend...). All must match. Saved rules are checked again when read: one this version doesn't
  know stops the segment instead of matching everyone.
- The four built-in segments from the brief are created by the app when first needed, with fixed ids, so they exist
  in every database and can't be edited.

### D-85 · Import and export
- Import: CSV, 5,000 rows and 2 MB at most, checked first (nothing saved). Blank details are filled in; what a person
  told us is never overwritten. Consent is taken only from a clear "yes" in the file **and** the host confirming those
  people really agreed (stored as the wording).
- Export needs `audience:export`, a fresh 2FA code, is audited and alerts the host. Numbers are written as
  "+234 803 123 4567" so Excel keeps them; cells that start with `=`, `+`, `-` or `@` are made safe ("CSV injection").
  Our own export can be imported again without changing anyone.

### D-86 · Deleting someone's data (NDPA 2023)
- The guest asks in *My account → Messages & privacy*, or staff record a request made by message. The host completes
  it with a 2FA code (or turns it down with a reason the person receives), within 30 days.
- Deleted: name, number, email, tags, notes, messages, sign-ins, points, photo tags, and their details inside friends'
  orders. Kept: orders and payments with amounts but no personal details (accounting law).
- It waits while the person holds a ticket for an upcoming party: they need it at the door.
- A peppered hash of the number and email stays, only so an old contact list imported later can't bring them back.

### D-87 · SMS provider
- Termii (Nigerian routes and sender names), optional. Without its keys, SMS can't be chosen and SMS login codes are
  off. The API address must be on `termii.com` over https.

## Phase 7: Recognition

### D-88 · Gallery photos: watermarked on the way in, originals never kept
- Admins upload straight to Cloudinary with one signature per file. The signature fixes the file name (in the
  album's folder), the formats and a transformation that runs **before** Cloudinary stores the image: resized to
  2,400 px at most, the SNS watermark added, saved as a new JPG. So the original, with its EXIF and GPS data, never
  exists on our side. The browser shrinks big photos first, so a phone upload on mobile data stays quick.
- The API saves a photo only after asking Cloudinary what was really uploaded (type, size, dimensions). A URL or a
  file it didn't sign is refused.
- Hiding a photo moves it to Cloudinary's "authenticated" type, so links people copied earlier stop working too.
  Admins still see it through a signed link. Deleting removes the file first and then the photo; if Cloudinary is
  down, nothing is deleted and the host can try again.

### D-89 · Tagging and "your photos are up"
- Guests can tag only themselves, and only in photos of a party they had a ticket for (signed in with a one-time
  code). The host can tag guests of that party, found by name with numbers masked.
- Names are never shown next to photos on the public site. A tag only powers "Photos of me" and the message.
- Only guests the host tagged get "your photos are up": one message per person per album, 10 minutes after the last
  tag (so tagging 30 photos sends one message). It's a service message about the party they came to (legitimate
  interest, as the privacy notice says), so it doesn't need marketing consent, but nobody who said STOP gets it.
  Template: `WHATSAPP_PHOTOS_TEMPLATE`.

### D-90 · "Please take this photo down"
- Anyone can ask, with no account and no reason (Turnstile when it's switched on, and a limit per address).
- If the host tagged the person asking (matched by their signed-in number), the photo is hidden at once: it is
  clearly them. Otherwise (a self-tag proves nothing, anyone could add one) the host decides, and gets one alert per
  request. Either way the host sees the request in *Gallery → Removal requests*.

### D-91 · Feedback and testimonials
- The thank-you message links to a personal feedback page. The link is an HMAC of the ticket, so it can't be guessed
  or edited, and it works for 60 days after the party, only for people who came. One answer per person per party;
  the first one earns feedback points.
- A comment goes on the home page only if the guest ticked "you can show this" **and** the host approves it. It shows
  the first name and the party, never the number, full name or contact id.
- Seeded sample testimonials are marked as samples and are never shown on the public site.

### D-92 · Partner and booking enquiries
- The form (`/partner`) asks what it needs to answer: kind of enquiry, name, company, phone or email, date, budget
  and message. Turnstile and a limit per address keep bots out.
- The enquiry inbox shows full contact details on purpose (the person asked to be contacted). Only Owner and Admin
  can read or delete enquiries. The host alert says "new enquiry" with the kind, not the person's details.

### D-93 · Loyalty points
- Points come from: ticket money (₦100 = 1 point by default, fees not counted), coming to a party (once per person
  per party, however many tickets they hold), a referral confirmed at the door (never while flagged), and the first
  feedback per party. The host sets the numbers in *Admin → Loyalty*.
- Refunds and chargebacks take back everything the order earned, once. Free tickets earn nothing. An hourly check
  catches paid orders whose points job was lost.
- Points can't be spent in this version: they decide the tier, and the tier gives the perks. There is no route that
  lets a guest add points; staff corrections need a reason, are audited and never go below zero.

### D-94 · Member prices and early access
- A tier can give a member price (up to 50 % off) and early access on chosen ticket types. Both need a signed-in guest, and the order must be on their own number, so perks can't be lent.
- A member price doesn't stack with a promo code: the buyer gets the better one, and an unused code isn't spent.
- Early access is set on a ticket type (lowest loyalty tier + how many hours before general sale). Everyone sees that
  it exists; only members of that tier and above can buy before general sale. When it opens, those members who
  agreed to WhatsApp news get one message automatically (`WHATSAPP_EARLY_ACCESS_TEMPLATE`), once per party.
- Someone flagged for a chargeback or referral abuse keeps their points but loses perks until the host clears the flag.

### D-95 · Admin menu and sign-out
- The admin menu is grouped (Dashboard, Parties, People, Setup) and shows only what the role can use.
- Signing out clears the browser's query cache, so the next person on a shared phone sees nothing from the last.

## Phase 8: Analytics and polish

### D-96 · What "a visit" is, and what is stored
- A visit is one browser tab: the site makes a random id in `sessionStorage` (forgotten when the tab closes). No
  cookie, no IP address, no advertising tracker. The API stores only a peppered hash of the id.
- Browsers that send Do Not Track or Global Privacy Control are not counted at all. Known robots are ignored.
- Only public pages are counted, and never an address that holds a key (ticket, share-card and feedback links).
- Visit counts are deleted after 760 days (two years and a bit, so this year's party can be compared with the same
  party two years ago). The privacy notice says so.

### D-97 · The funnel: page view → checkout started → paid
- The browser sends page views. "Checkout started" and "paid" are written by the **API** (when the order is created
  and when Paystack's payment is verified), so they can't be faked or blocked by an ad blocker. They carry the visit
  hash, which links the three steps.
- Each step counts distinct visits. A bad or missing visit value never stops a sale: the order simply isn't linked.

### D-98 · Where a visit came from (traffic source)
- Order of precedence: the host's own UTM tags first (`utm_source=whatsapp`, `status`, `instagram`, `ig`, `x`,
  `twitter`, `facebook`, `tiktok`, `email`…), then a friend's referral link, then the app or site the link was opened
  from (`com.whatsapp`, `l.instagram.com`, `t.co`…), then "Other" for any other site or tag, else "Direct / unknown".
- WhatsApp is its own source (the brief asks for it broken out). WhatsApp often sends no referrer, so the host
  should tag the links she posts (`?utm_source=status`); the waitlist message's links are tagged already.
- The source is stored on the order, so reports don't depend on the visit counts surviving.

### D-99 · Money in reports
- Gross = what guests paid on paid orders (including later refunded ones), by the time they paid. Paystack fees =
  the fee Paystack reported for each order. Refunds = refunds pending or processed. **Net = gross − fees − refunds.**
- Tickets sold = valid or checked-in paid tickets. Free (comp) tickets are counted separately and never in money
  (Section 3A.1). Returning guest = someone checked in at an earlier party.
- Days are Lagos days (UTC+1).

### D-100 · Comparison across editions
- One measure at a time (tickets, gross, net, share sold, check-in rate, returning guests, average ticket, visits that
  bought) for up to the last 12 parties, oldest first, optionally one series. The latest is highlighted. A table
  below has every measure. Never two scales on one chart.

### D-101 · Charts without a chart library
- The dashboard's charts are plain HTML and CSS (`components/admin/charts.tsx`): nothing extra to download on a
  phone. One series = brand blue; emphasis = one item blue, the rest grey; every chart has a keyboard and touch
  readout and a "Show as a table" view. The blue/pink pair was checked for colour-blind separation on the dark
  surface.

### D-102 · Guest list export (CSV and PDF)
- The guest list (name, ticket type, last 4 characters of the code, masked number, free or paid, checked in, buyer)
  is a print-friendly page: *Print / save as PDF* uses the phone's own print dialog, so no PDF library is needed.
- CSV download for Excel, with the same columns and CSV-injection protection. Both need `orders:read` (Owner/Admin),
  are limited to 30 an hour and are audited. Door staff use the scanner's search instead.
- A lost printout can't get anyone in: it has no full codes and no full numbers.

### D-103 · The host's look (Settings → Look)
- The host picks a main and a second colour. The API refuses a main colour that can't be seen on black (contrast
  under 3:1) and works out the lighter text shade and the deeper button shade so text stays readable (WCAG AA).
  The default colours give exactly the hand-tuned SNS palette.
- Three headline fonts: Knewave (default), Permanent Marker and Bangers. The two extras aren't preloaded, so a
  browser only downloads the one in use.
- A logo can replace the SNS wordmark in the header (signed, admin-only upload to `sns/brand`, PNG/WebP/JPG up to
  5 MB, checked with Cloudinary before it's saved).
- The look applies to the public site only. The admin keeps the default look (always readable), and emails, tickets
  and share cards keep the SNS look (their colours are fixed in `backend/src/config/brand.ts`).

### D-104 · Sponsors
- Up to 12 sponsors with a logo and an optional `https://` link, shown at the bottom of the home page. Links carry
  `rel="sponsored noopener noreferrer"`.

### D-105 · Who pays the card fee, and connected services
- The site-wide "who pays Paystack's fee" setting can only be changed by the Owner (`settings:billing`); Admins see
  it read-only. It is audited.
- *Connected services* shows only "set up / not set up" (and test or live mode) for Paystack, WhatsApp, email, SMS,
  Cloudinary, Turnstile, Sentry, Redis and the ticket signing key. No key, token or secret ever leaves the server;
  the host alert number is masked.

### D-106 · Staff screen and activity log
- *Admin → Staff* (Owner only) uses the existing staff API: invite (the link is shown once, to copy or send on
  WhatsApp), change role, switch off, sign out everywhere. Every change needs a fresh 2FA code. The Owner account
  can't be changed there.
- *Admin → Activity* shows the audit log in plain words with who did it, filtered by area, and the security events
  by severity. It is read-only (the database refuses changes).

### D-107 · OWASP ZAP baseline
- ZAP's **passive** baseline scan runs against staging weekly and on demand: the website from SNS__Party
  (`STAGING_SITE_URL`) and the API's docs page from SNS_backend (`STAGING_API_URL`), each repository with its own
  `.github/workflows/zap.yml`. Passive means it can't create orders or send messages. The rules that fail the run are
  in `.zap/rules.tsv` (missing security headers, insecure cookies, CORS, error and PII leaks); the rest are warnings
  in the report.
- It wasn't run from this machine (no Docker, no staging yet). An active scan belongs to the independent pentest.

### D-108 · Production's first account, and migrations as the database owner
- `npm run db:seed` adds demo parties, orders and contacts, so it must never run on production. `npm run owner:create`
  (built to `dist/create-owner.js`, so it works on the server without dev tools) creates only the Owner from
  `SEED_OWNER_EMAIL` / `SEED_OWNER_NAME` / `SEED_OWNER_PASSWORD`, is audited (`staff.owner_created`) and refuses if an
  Owner exists. Remove the password from the environment afterwards. The Owner then sets up 2FA on first sign-in.
- The Prisma CLI uses `MIGRATION_DATABASE_URL` when it's set, so migrations run as the database owner while the app
  connects as a least-privilege user (the audit-log guard depends on that). Tests and the end-to-end run clear the
  variable so a value in a local `.env` can never send migrations to another database.

### D-109 · Two repositories
- The code is published as two GitHub repositories: **SNS_backend** (`backend/`) and **SNS__Party** (`frontend/`),
  branch `master`. Each has its own `.gitignore`, `.gitattributes` (LF line endings, so Prettier and Prisma's
  migration checksums behave the same on Windows), CI, Dependabot, secret scanning (gitleaks) and ZAP workflow.
  `SECURITY.md` and `DECISIONS.md` are published in SNS_backend (they cover both apps).
- CI in each repository: lint, format, typecheck, tests, `npm audit` (high and critical fail) and the production
  build, on every push to `master` and every pull request. The backend's tests get a PostgreSQL 17 service.
- The end-to-end journey (`e2e/`) needs both apps side by side, so it runs locally (see `e2e/README.md`), not in
  either repository's CI. The parent folder (`README.md`, `docker-compose.yml`, `e2e/`, `brand-assets/`) isn't
  published.
- Markdown files are left out of Prettier's check: the docs are hand-formatted with wide tables.
