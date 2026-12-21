# SNS Backend: the engine behind the SNS ticket website

This is the **backend** of the SNS (Sugar & Secrets) platform: the part of the system that runs on a server,
out of sight. Guests never open it directly. The website ([SNS__Party](https://github.com/Tallest18/SNS__Party))
talks to it for everything: showing parties, selling tickets, checking people in at the door, sending WhatsApp
messages and producing the host's reports.

> **Not technical?** Read the first half ("What it does" to "Words you might see"). It explains everything in plain
> language. The second half, "For developers", is for whoever installs and runs it.

---

## Contents

1. [What SNS is](#what-sns-is)
2. [What this backend does](#what-this-backend-does)
3. [How the two projects fit together](#how-the-two-projects-fit-together)
4. [A ticket's journey, step by step](#a-tickets-journey-step-by-step)
5. [Who can do what](#who-can-do-what)
6. [How it keeps people and money safe](#how-it-keeps-people-and-money-safe)
7. [The services it connects to](#the-services-it-connects-to)
8. [Words you might see](#words-you-might-see)
9. [For developers](#for-developers)

---

## What SNS is

**SNS (Sugar & Secrets)** is a brand of themed, adults-only house parties in Lagos. Most guests find a party
through a WhatsApp status or Instagram, tap a link and want their ticket fast. This platform lets them buy on the
official SNS website and get a QR ticket on WhatsApp within a minute, and gives the host one place to run
everything from her phone.

## What this backend does

Think of a restaurant. The **website** is the dining room: what guests see and touch. The **backend** is the
kitchen: it does the real work and keeps the records, and nobody can walk into it.

This backend:

| Area | What it does, in plain words |
|---|---|
| **Parties** | Keeps the list of parties (date, venue, flyer, theme), their ticket types (e.g. Girls, Regular, VIP) and how many are left. Can hide the venue until shortly before the party. |
| **Selling tickets** | Holds tickets for 15 minutes while someone pays, works out the price (including promo codes and member discounts), sends them to Paystack to pay, and **only creates tickets after Paystack confirms the money arrived**. |
| **Tickets** | Makes a unique, tamper-proof QR code for each guest and sends it on WhatsApp (and email if given). Guests can pass a ticket to a friend properly instead of forwarding a screenshot. |
| **The door** | Door staff scan QR codes on their phones. Each ticket gets in **once**; a second scan shows "ALREADY USED" with when and at which door. Works even if the venue's internet drops. |
| **Guests (audience)** | Remembers past guests, with proof of what they agreed to receive. Sends WhatsApp, email or SMS messages to chosen groups, with an easy way to stop them (reply STOP). |
| **Growth** | Promo codes, secret ticket types unlocked by a code, "invite your friends" links with rewards, promoter sales tracking, share cards, and a waitlist when a party sells out. |
| **Recognition** | Party photo gallery (watermarked), photo tagging, "take this photo down" requests, feedback after the party, testimonials, a partner/booking form and a loyalty programme (points, tiers, member prices, early access). |
| **Reports** | Money in (gross, Paystack fees, refunds, net), tickets sold, check-in rate, where buyers came from (WhatsApp, Instagram, friends' links…), comparison between editions, and a guest list to print. |
| **Staff and records** | Staff accounts with roles and two-step login, and an activity log of everything staff changed that nobody can edit or delete. |

## How the two projects fit together

```
   Guest's phone                     Host / staff phone
        │                                    │
        ▼                                    ▼
 ┌──────────────────────────────────────────────────┐
 │  WEBSITE  (SNS__Party repository)                │  what people see: pages, forms,
 │  public site · my tickets · admin · door scanner │  buttons, the scanner camera
 └──────────────────────────────────────────────────┘
                        │  asks / tells (secure internet requests)
                        ▼
 ┌──────────────────────────────────────────────────┐
 │  BACKEND  (this repository)                      │  the rules, the records,
 │  checks everything, stores everything            │  the secret keys
 └──────────────────────────────────────────────────┘
        │            │            │           │
     Database     Paystack    WhatsApp     Cloudinary …
   (the records) (payments)  (messages)   (photos)
```

The website never holds secret keys and never reads the database itself. It always asks the backend, and the
backend checks every request again, even if the website already checked it.

## A ticket's journey, step by step

1. **A guest taps a link** on a WhatsApp status. The website shows the party, with prices and tickets left, from
   this backend.
2. **They choose tickets and enter their name and WhatsApp number.** The backend holds those tickets for
   15 minutes so nobody else can take them meanwhile, and works out the exact price itself. A price changed in the
   browser is ignored.
3. **They pay on Paystack** (card, bank transfer or USSD).
4. **Paystack tells the backend the payment arrived.** The backend checks the message is genuinely from Paystack
   and asks Paystack again to confirm the exact amount and currency. Only then does it create the tickets.
   If the money is wrong or missing, no ticket is created.
5. **The QR ticket is sent on WhatsApp** (and email), usually within seconds.
6. **At the door**, staff scan it. The backend (or the scanner phone, if offline) checks the QR's digital
   signature. First scan: **VALID**, the guest goes in. Any later scan: **ALREADY USED**.
7. **After the party**, the guest gets a thank-you, a link to the photos and a short feedback form, and earns
   loyalty points.

## Who can do what

| Role | Who | Can |
|---|---|---|
| **Owner** | The host | Everything, including staff accounts, who pays card fees, and payment overrides. Must use two-step login. |
| **Admin** | Trusted team | Run parties, orders, refunds, messages, gallery and reports. Cannot manage staff or fees. Must use two-step login. |
| **Door staff** | Bouncers / door team | Only scan tickets, only at the parties they are assigned to, and only around party time. |
| **Promoter** | Partners who sell | See only their own link, codes, sales and commission. |
| **Guest** | Anyone | Buy tickets, see their own tickets and points, tag themselves in photos, manage their privacy. Sign-in is a 6-digit code sent to their WhatsApp; no password. |

Sensitive actions (refunds, exporting the guest list of numbers, sending a broadcast, changing staff) ask for a
fresh code from the staff member's authenticator app, even if they're already signed in.

## How it keeps people and money safe

- **No ticket without real payment.** Tickets are created only after Paystack's signed message is verified and the
  amount is double-checked with Paystack. The same payment can never be used twice.
- **No getting in twice.** Each QR code is digitally signed (it can't be faked or edited) and can be checked in only
  once, even if ten phones scan it at the same moment.
- **Never oversold.** Ticket counts are protected inside the database, so two people can't buy the last ticket.
- **Guests' privacy.** Phone numbers are masked for staff (`+234 803 *** 4521`). Marketing messages go only to people
  who ticked the box (never ticked for them), and every message has a way to stop. Guests can ask for their data to
  be deleted. Visit counting uses no cookies and stores no IP address.
- **Strong staff logins.** Passwords plus an authenticator app, lockout after repeated wrong passwords, and
  automatic sign-out when someone's account is switched off.
- **Bots and scalpers.** Cloudflare's "are you human?" check on checkout, sign-in codes and forms, plus limits on
  how often anything can be tried.
- **A permanent record.** Every staff action (refunds, overrides, exports, settings) is written to an activity log
  that the database itself refuses to edit or delete.
- **Secrets stay secret.** Keys live only in the server's settings (`.env`), never in the code and never in the
  website.

Every one of these is backed by automated tests that try the attack and check it fails. The full list of threats,
defences and the test that proves each one is in [SECURITY.md](SECURITY.md); every judgement call made while
building the platform, and why, is in [DECISIONS.md](DECISIONS.md).

## The services it connects to

| Service | What for | Needed? |
|---|---|---|
| **PostgreSQL** database | Stores everything: parties, orders, tickets, guests, logs | Yes |
| **Paystack** | Card, bank transfer and USSD payments | Yes, to sell online |
| **WhatsApp Cloud API** (Meta) | Tickets, sign-in codes, reminders, messages | Yes, in production |
| **Resend** | Emails (tickets, receipts) | Optional |
| **Termii** | SMS backup | Optional |
| **Cloudinary** | Flyers, logos and party photos | Optional (uploads are off without it) |
| **Cloudflare Turnstile** | Bot check on forms | Yes, in production |
| **Redis** (e.g. Upstash) | Background jobs and shared rate limits | Yes, in production |
| **Sentry** | Error alerts for the developer (no personal data sent) | Optional |

Without the optional ones the platform still works: for example, without Paystack keys the site shows "book on
WhatsApp" instead of online checkout, and in development messages are printed in the terminal instead of sent.

## Words you might see

| Word | Meaning |
|---|---|
| **API** | The set of "doors" the website uses to ask the backend for things (e.g. "list parties", "create order"). |
| **Endpoint / route** | One of those doors, like `/api/v1/public/events`. |
| **Database** | Where all records are kept, like a very strict, very fast spreadsheet. |
| **Migration** | A recorded change to the database's structure (e.g. "add a column for photos"), applied in order. |
| **Seed / seed data** | Sample data for trying the system on a computer. Never used on the live site. |
| **Webhook** | A message another service (Paystack, WhatsApp) sends to the backend when something happens, e.g. "payment received". |
| **Environment variables / `.env`** | The server's private settings file: keys, passwords, addresses. Never shared or uploaded. |
| **2FA / authenticator app** | Two-step login: a password plus a 6-digit code from an app like Google Authenticator. |
| **QR signature** | A digital seal on each ticket that proves SNS made it; any change breaks the seal. |
| **Kobo** | All money is stored in kobo (₦1 = 100 kobo) to avoid rounding mistakes. |
| **Worker** | A second program that does slow jobs in the background (sending messages, reminders). |
| **Staging / production** | A practice copy of the live system / the real live system. |

---

## For developers

### Built with

Node.js (22.12+, 24 recommended) · TypeScript · Express 5 · Prisma 7 with PostgreSQL 17 · Zod (input checks) ·
BullMQ + Redis (jobs) · Vitest + Supertest (tests) · npm.

### Folder map

```
backend/
├── src/
│   ├── server.ts            starts the API (port 4000)
│   ├── worker.ts            starts the background worker (needs REDIS_URL)
│   ├── create-owner.ts      creates the first Owner on a new database (npm run owner:create)
│   ├── app.ts               assembles the app: security headers, CORS, limits, auth, all routes
│   ├── config/              environment checks, constants, roles and permissions, brand colours
│   ├── lib/                 shared helpers (money, phone, crypto, Paystack, messaging, Cloudinary, CSV, audit…)
│   ├── middleware/          authentication, permissions, CSRF, rate limits, Turnstile, errors
│   ├── modules/<feature>/   one folder per feature (see below)
│   ├── jobs/                background jobs (expire orders, reminders, cleanup…)
│   ├── docs/                the OpenAPI description shown at /api/docs
│   └── test/                test helpers and fakes (fake Paystack, fake Cloudinary)
├── prisma/
│   ├── schema.prisma        the database structure
│   ├── migrations/          every change to it, in order
│   ├── seed.ts              development sample data
│   └── seed-samples.ts      sample content added to existing databases
├── scripts/local-postgres.mjs   runs PostgreSQL without Docker (npm run db:local)
├── assets/watermark.png     the gallery watermark (uploaded to Cloudinary on first use)
└── .env.example             every setting, documented
```

Features (`src/modules/`): `auth`, `staff`, `audit`, `events`, `tiers`, `venues`, `series`, `settings`, `media`,
`checkout`, `payments`, `orders`, `tickets`, `webhooks`, `scan`, `promo`, `referrals`, `waitlist`, `contacts`,
`segments`, `broadcasts`, `notifications`, `gallery`, `feedback`, `enquiries`, `loyalty`, `analytics`, `health`.

Each feature follows the same shape, always **routes → controller → service → Prisma**:
`<feature>.routes.ts` (URLs and permissions) → `.controller.ts` (reads the request, no business logic) →
`.service.ts` (the rules; never touches `req`/`res`) → Prisma (database). Input is checked by Zod schemas in
`.schema.ts`, and every feature has a `.test.ts`.

### Run it on your computer

You need Node.js 22.12+ and npm. PostgreSQL is optional: `npm run db:local` starts one for you.

```bash
# 1. Install
npm install

# 2. Settings: copy the template, then fill in the three secrets
cp .env.example .env
node -e "console.log(require('crypto').randomBytes(48).toString('base64'))"   # JWT_ACCESS_SECRET, HASH_PEPPER
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"   # DATA_ENCRYPTION_KEY

# 3. Database (in its own terminal; Ctrl+C or `npm run db:local:stop` to stop it)
npm run db:local          # PostgreSQL 17 on 127.0.0.1:5432, creates the `sns` and `sns_test` databases

# 4. Create the tables and sample data
npm run db:migrate:deploy
npm run db:seed           # prints the sample staff logins at the end

# 5. Start the API
npm run dev               # http://localhost:4000 · interactive API docs at http://localhost:4000/api/docs
```

Then start the website (SNS__Party repository) with `npm run dev`; it expects the API at `http://localhost:4000`.

Leave `REDIS_URL` empty locally: rate limits are kept in memory and background jobs run inside the API. Messages
(sign-in codes, tickets) are printed in the API terminal (`MESSAGING_PROVIDER=console`).

**Sample logins** (development only; created by `npm run db:seed`):

| Role | Email | Password |
|---|---|---|
| Owner | `owner@sns.local` | `sns-owner-dev-password` |
| Door staff | `door@sns.local` | `sns-door-dev-password` |
| Promoter | `promoter@sns.local` | `sns-promoter-dev-password` |

Sign in at `http://localhost:3000/admin/login`. The Owner must set up two-step login (scan the QR with an
authenticator app) on first sign-in and save the 10 recovery codes.

### Commands

| Command | What it does |
|---|---|
| `npm run dev` | API with automatic reload (port 4000) |
| `npm run worker` | Background worker (only when `REDIS_URL` is set) |
| `npm run db:local` / `npm run db:local:stop` | Start / stop PostgreSQL without Docker |
| `npm run db:migrate` | Create a new migration after changing `schema.prisma` (development) |
| `npm run db:migrate:deploy` | Apply migrations (fresh setup, staging, production) |
| `npm run db:seed` | Add sample data (safe to re-run: it only adds what's missing; refuses production) |
| `npm run db:reset` | **Wipe** the local database, then migrate and seed |
| `npm run lint` · `npm run format:check` · `npm run typecheck` | Code checks |
| `npm test` | All tests (uses the `sns_test` database, which it empties) |
| `npm run build` · `npm start` · `npm run start:worker` | Production build and run |
| `npm run owner:create` | After a build: create the first Owner on a new database, with no sample data |

### Tests

```bash
npm test                                   # everything (about 15–20 minutes)
npx vitest run src/modules/checkout        # one feature
```

Tests run against a real PostgreSQL test database (`TEST_DATABASE_URL`, default `sns_test`); the suite creates it,
applies migrations and empties it before each test. It refuses any database whose name doesn't contain `test`.
Paystack, WhatsApp, Resend and Cloudinary are replaced by fakes, so no keys or internet are needed. The tests
include the attacks from the security brief: forged payments, replayed webhooks, price tampering, 50 buyers racing
for the last 5 tickets, forged and reused QR codes, 10 phones scanning one QR at once, login brute force, 2FA bypass,
CSRF, staff seeing what their role forbids, and more.

On Windows, run Vitest from PowerShell or cmd (Git Bash can make it fail with "Vitest failed to find the runner").

### Settings (environment variables)

Every setting is explained in [`.env.example`](.env.example). The main groups:

| Group | Variables |
|---|---|
| Addresses | `API_BASE_URL`, `WEB_BASE_URL`, `CORS_ORIGINS`, `REDIRECT_ALLOWED_HOSTS`, `TRUST_PROXY`, `COOKIE_DOMAIN`, `COOKIE_SECURE` |
| Database and jobs | `DATABASE_URL`, `MIGRATION_DATABASE_URL` (production), `TEST_DATABASE_URL`, `REDIS_URL` |
| Secrets | `JWT_ACCESS_SECRET`, `DATA_ENCRYPTION_KEY`, `HASH_PEPPER`, `TICKET_SIGNING_KEY` |
| Payments | `PAYSTACK_SECRET_KEY`, `PAYSTACK_PUBLIC_KEY`, `PAYSTACK_WEBHOOK_IPS` |
| Messages | `MESSAGING_PROVIDER`, `WHATSAPP_*` (token, number id, 8 template names, webhook secrets), `RESEND_*`, `EMAIL_FROM`, `TERMII_*`, `HOST_ALERT_PHONE` |
| Other services | `TURNSTILE_SECRET_KEY`, `CLOUDINARY_*`, `SENTRY_DSN` |
| First Owner / samples | `SEED_OWNER_EMAIL`, `SEED_OWNER_NAME`, `SEED_OWNER_PASSWORD`, … |

The API checks its settings when it starts and **refuses to start in production** if something required is
missing or unsafe (for example test Paystack keys, non-https addresses or a placeholder secret), and says which.
Never commit `.env`; it is ignored by git.

### Connecting the real services

- **Paystack:** Dashboard → Settings → API Keys & Webhooks. Put the keys in `PAYSTACK_SECRET_KEY` /
  `PAYSTACK_PUBLIC_KEY`, and set the webhook URL to `https://<api domain>/api/v1/webhooks/paystack`.
- **WhatsApp Cloud API:** a Meta Business account with a WhatsApp number. Set `WHATSAPP_ACCESS_TOKEN` (permanent
  system-user token) and `WHATSAPP_PHONE_NUMBER_ID`, create the message templates listed in `.env.example` (ticket,
  sign-in code, alert, waitlist, reminder, thanks, early access, photos) and put their names in the `WHATSAPP_*_TEMPLATE`
  variables. Webhook: `https://<api domain>/api/v1/webhooks/whatsapp` (field `messages`), with `WHATSAPP_APP_SECRET`
  and `WHATSAPP_VERIFY_TOKEN`.
- **Resend:** verify the sending domain (SPF, DKIM, DMARC), set `RESEND_API_KEY`, `EMAIL_FROM`, and the webhook
  `https://<api domain>/api/v1/webhooks/resend` with `RESEND_WEBHOOK_SECRET`.
- **Cloudinary:** `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` (Dashboard).
- **Turnstile:** Cloudflare → Turnstile → add the site; the secret key goes here, the site key in the website.
- **Ticket signing key:** generate with the command at the top of `.env.example` and keep it only in the server's
  secret settings.

Once deployed, **Admin → Settings → Connected services** shows which of these are set up (never the keys).

### Automatic checks on GitHub

Every push to `master` and every pull request runs these checks (*Actions* tab); a red cross means something needs
fixing before it goes live:

| Check | What it does | File |
|---|---|---|
| **CI** | Code style, type checks, every automated test (with a real PostgreSQL), a scan of the libraries for known security holes (`npm audit`), and a production build | `.github/workflows/ci.yml` |
| **Secret scanning** | Looks through every commit for passwords or keys committed by mistake (gitleaks) | `.github/workflows/ci.yml`, `.gitleaks.toml` |
| **Dependabot** | Opens a pull request each week when a library has an update | `.github/dependabot.yml` |
| **OWASP ZAP** | Every Monday (or on demand) looks at the staging API for missing security headers, unsafe cookies and leaks. Set the repository variable `STAGING_API_URL` first | `.github/workflows/zap.yml`, `.zap/rules.tsv` |

The website has the same checks in its own repository. The full journey test (buy a ticket in a browser, scan it at
the door) needs both projects side by side, so it runs on a developer's computer rather than here.

### Putting it online

Suggested setup: **Render** (or Railway) for the API and the worker, **Neon** or **Supabase** for PostgreSQL,
**Upstash** for Redis, **Cloudflare** in front of the domain.

| Service | Settings |
|---|---|
| API (web service) | Build `npm ci && npm run build` · Pre-deploy `npm run db:migrate:deploy` · Start `npm start` · Health check `/health` |
| Worker (background worker) | Same build and settings · Start `npm run start:worker` |

1. Create the database (with a least-privilege app user for `DATABASE_URL` and the owner user for
   `MIGRATION_DATABASE_URL`) and Redis (`rediss://…`).
2. Generate the four secrets on your own computer; staging and production get different ones.
3. Set the production settings: `NODE_ENV=production`, `API_BASE_URL=https://api.<domain>`,
   `WEB_BASE_URL=https://<domain>`, `COOKIE_DOMAIN=.<domain>`, `COOKIE_SECURE=true`, `TRUST_PROXY=2` (Cloudflare +
   Render), plus the services above.
4. Deploy, then create the first Owner once, from the API's shell:
   `SEED_OWNER_EMAIL=you@example.com SEED_OWNER_PASSWORD='a long passphrase' npm run owner:create`.
   Don't run `npm run db:seed` on production: it adds sample parties and orders.
5. Sign in on the website's `/admin/login`, set up two-step login and save the recovery codes.
6. Test end to end: buy the cheapest ticket with a real card, check it arrives on WhatsApp, scan it twice
   (VALID, then ALREADY USED), refund it.

Updates: push to `master` and redeploy; the pre-deploy step applies new migrations first. Migrations only
add things, so rolling back to the previous deploy is safe.

### API at a glance

Interactive documentation is at `/api/docs` (on by default outside production). Every error looks like
`{ "error": { "code", "message", "details" } }`, and every amount is an integer in **kobo**.

| Area | Base path |
|---|---|
| Health check | `GET /health` |
| Public site (no login) | `/api/v1/public/…` (events, availability, site settings, gallery, testimonials, verify a ticket, waitlist, analytics) |
| Checkout | `/api/v1/checkout/…` (quote, create order with an `Idempotency-Key`, order status) |
| Guests (signed in) | `/api/v1/me/…` (tickets, transfers, referral link, privacy, photos, loyalty) |
| Staff sign-in | `/api/v1/auth/…` (login, 2FA, step-up, sessions, invite) |
| Door scanner | `/api/v1/scan/…` |
| Admin | `/api/v1/admin/…` (events, tiers, orders, audience, broadcasts, promo codes, referrals, gallery, loyalty, analytics, settings) |
| Staff and activity log | `/api/v1/staff`, `/api/v1/audit` |
| Webhooks | `/api/v1/webhooks/paystack`, `/whatsapp`, `/resend` (signed; never called by browsers) |

### Rules for anyone changing the code

- Never hard-code a secret; every setting goes in `.env` and is documented in `.env.example`.
- Keep the **routes → controller → service → Prisma** flow. Controllers hold no business logic; services never
  touch `req`/`res`.
- Database access only through Prisma. If raw SQL is ever needed, use parameterised `$queryRaw` tagged templates,
  never string-built SQL.
- Money in kobo, times stored in UTC and shown in Lagos time.
- No personal data in logs: the logger redacts phone numbers, emails, tokens and passwords.
- Every new security rule gets an automated test that tries to break it.

### Troubleshooting

| Problem | Fix |
|---|---|
| The API won't start and lists settings | Fill them in `.env` (see `.env.example`). In production it also refuses unsafe values on purpose. |
| `Cannot reach PostgreSQL` | Start it: `npm run db:local` (or your own PostgreSQL on port 5432). |
| Port 5432 already in use | Another PostgreSQL is running; stop it or set `LOCAL_PG_PORT` and update `DATABASE_URL`. |
| Tests fail with "Vitest failed to find the runner" on Windows | Run them from PowerShell or cmd, not Git Bash. |
| Paystack webhooks rejected behind a proxy | Set `TRUST_PROXY` to the number of proxies in front of the API. |
| No WhatsApp message arrives | Check *Connected services* in the admin, the template names, and that the number has messaged SNS in the last 24 hours if templates aren't approved yet. |
