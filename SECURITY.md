# Security

> **About this copy.** It covers the whole SNS platform: this API and the website
> ([SNS__Party](https://github.com/Tallest18/SNS__Party)). Paths starting with `backend/` are in this repository
> (`backend/src/…` is `src/…` here); paths starting with `frontend/` are in SNS__Party. Where it mentions "the
> README" (verification tables, WhatsApp template wording), that is the full project guide kept with the complete
> project folder; this repository's [README](README.md) covers setting up and deploying the API.

Security is a feature of every phase. This file maps each threat to **how it is blocked** and **which automated
test proves it**. Test paths are relative to `backend/src/` or `frontend/src/`.

> **Reporting a vulnerability:** contact the SNS host privately (`[security contact: confirm with host]`).
> Please don't open a public issue.

## Status by phase

| Phase | Area | Status |
|---|---|---|
| 1 | Auth, 2FA, sessions, RBAC, OTP, rate limits, headers, CSRF, audit log, DB integrity, secrets, CI | **In place; all tests passing** (143 backend, 39 frontend; 2026-12-07) |
| 2 | Public data minimisation, hidden venue, event/tier RBAC, mass assignment, signed flyer uploads, sales kill switch, admin redirect guard, JSON-LD escaping | **In place; all tests passing** (273 backend, 91 frontend; 2026-12-08) |
| 3 | Payment bypass, webhooks, price tampering, overselling, QR signing, ticket IDOR, transfers, refunds, manual override, comp tickets, callback redirects | **In place; all tests passing** (375 backend, 104 frontend; 2026-12-08) |
| 4 | Scanner access, device registration, single-use check-in, offline mode (hashed list, conflicts), scan-fraud alerts, door-team RBAC | **In place; all tests passing** (394 backend, 136 frontend, 1 end-to-end; 2026-12-09) |
| 5 | Promo and access-code guessing, referral fraud (shared card/device/number/email, door-confirmed rewards, host review), promoter isolation, leaderboard opt-in, share-card keys, flyer fetch limits, waitlist enumeration | **In place; all tests passing** (422 backend, 180 frontend; 2026-12-09) |
| 6 | Masked CRM, audited reveal and export (2FA), consent proof and STOP, import rules, own-domain links, broadcast step-up and no double sends, WhatsApp/Resend webhook signatures, data deletion | **In place; all tests passing** (see README "Phase 6–8 verification") |
| 7 | Gallery uploads (signed, watermarked, metadata gone before storage), hidden photos unreachable, tagging limited to guests of that party, removal requests, feedback links, testimonials consent, enquiry form, loyalty points and perks | **In place; all tests passing** (see README "Phase 7 and 8 verification") |
| 8 | Visit counting without personal data, server-written funnel steps, dashboard and guest-list access, look/sponsor/fee settings, staff screen (2FA step-up), read-only activity log, OWASP ZAP baseline workflow | **In place; tests passing**. ZAP runs in CI against staging (not run locally: no staging yet). Independent penetration test: recommended before launch (§6f) |

---

## 1. Authentication & sessions (staff)

| Threat | Defence | Test |
|---|---|---|
| Password guessing / credential stuffing | argon2id hashes (m=19 MiB, t=2). Per-IP limit of 20 attempts / 15 min. **Lockout after 5 failures (15 min)**, counting wrong 2FA codes. Host alerted when an Owner/Admin account is locked. | `modules/auth/auth.test.ts` › *locks the account after 5 failures…*, *rate-limits login attempts per IP* |
| Account enumeration | Same 401 body for an unknown email and a wrong password. A dummy argon2 verify equalises timing. | `auth.test.ts` › *gives the same answer for a wrong password and an unknown email* |
| Stolen Owner/Admin password | **TOTP 2FA required.** A password alone yields only a short-lived challenge token, never a session. | `auth.test.ts` › *a correct password alone gives NO tokens to an Owner* |
| Admin who never set up 2FA | Gets an enrolment token only. A session is issued after enrolment is confirmed. Promotion to Admin signs the person out and forces enrolment. | `auth.test.ts` › *an Admin without 2FA must enrol…* · `modules/staff/staff.test.ts` › *promotion to Admin forces 2FA enrolment* |
| TOTP code replay | Each 30-second step is accepted once per user, enforced with an atomic conditional update. | `auth.test.ts` › *the same code can never be used again (replay)* |
| 2FA challenge stolen and used elsewhere | Challenge token bound to the device cookie that entered the password (5 min TTL). | `auth.test.ts` › *the 2FA challenge only works on the device that entered the password* |
| Challenge/enrolment tokens used as access tokens | Distinct `typ` claim; `authenticate` only accepts `typ=access`. | `auth.test.ts` › *2FA challenge tokens can never be used as access tokens*; enrolment case in *an Admin without 2FA…* |
| Recovery code reuse | 10 single-use codes, stored hashed, consumed atomically. Use alerts the host. | `auth.test.ts` › *recovery codes work exactly once…* |
| JWT forgery (edited claims, `alg: none`, wrong key, expired) | `jose` with the algorithm pinned to HS256 plus issuer, audience and expiry checks. The role is read from the DB, not trusted from the token. | `auth.test.ts` › *rejects garbage, edited payloads, "alg: none", wrong keys and expired tokens* |
| Revoked session still usable for 15 min | The session row is checked on every request. | `auth.test.ts` › *rejects a valid token whose session was revoked (logout-all)* |
| Refresh-token theft | Rotation on every use. **Reuse of an old token revokes every session**, records a CRITICAL event and alerts the host. | `auth.test.ts` › *reusing an old refresh token signs the user out everywhere…* |
| Database leak exposes refresh tokens | Only SHA-256 hashes stored. | `auth.test.ts` › *stores only a hash of the refresh token* |
| XSS steals tokens | Access token in memory only (never localStorage). Refresh cookie `httpOnly; Secure; SameSite=Strict; Path=/api/v1/auth`. | `auth.test.ts` › cookie flags in *door staff… gets an access token…* · `lib/api.test.ts` (frontend) › *keeps the access token in memory only* |
| Two tabs refreshing at once trigger theft detection | Single-flight refresh per tab plus Web Locks across tabs. | `lib/api.test.ts` (frontend) › *concurrent 401s share ONE refresh* |
| "Log out all devices" | `POST /auth/logout-all` revokes every session immediately. | `auth.test.ts` › *logout revokes this session; logout-all revokes every session* |
| Password change leaves an attacker signed in | Changing the password revokes every other session. | `auth.test.ts` › *changing the password signs out every other device* |
| Invite link reused or leaked later | Single-use, stored hashed, expires after 72h. | `auth.test.ts` › *an invite link sets the password exactly once and expires* |
| New admin device (account takeover signal) | New device on an Owner/Admin account → security event + WhatsApp alert to the host. | `auth.test.ts` › *alerts the host when an Owner signs in from a device never seen before* |

Known trade-off: the lockout can be abused to keep a known account locked (denial of service). Mitigations are the
per-IP limit, Cloudflare WAF, Turnstile on public forms, and the host alert. See DECISIONS.md D-17.

## 2. Access control (RBAC / IDOR)

| Threat | Defence | Test |
|---|---|---|
| Non-owner manages staff | `requirePermission('staff:manage')` (Owner only) in backend middleware. Every denial is logged as `ACCESS_DENIED`. | `staff.test.ts` › *refuses ADMIN / DOOR_STAFF / PROMOTER (403)*, *refuses anonymous callers (401)* |
| Attendee token reaches staff APIs | Token `kind` checked; staff permissions require a staff user. | `modules/auth/otp.test.ts` › *an attendee session can never reach staff endpoints* |
| Privilege escalation to Owner | `OWNER` isn't an assignable role; Owner accounts can't be edited via the API. | `staff.test.ts` › *can never create another Owner*, *the Owner account cannot be edited or disabled* |
| Stolen access token used for sensitive changes | **2FA step-up within 5 minutes** required. | `staff.test.ts` › *a token without a fresh 2FA confirmation cannot invite staff*, *a step-up expires after 5 minutes* |
| Disabled or demoted staff keep access | Sessions revoked on disable/role change; the role is read from the DB on every request. | `staff.test.ts` › *disabling a staff member signs them out immediately…*, *a role change signs the person out…* |
| Guessable IDs in URLs (IDOR) | Random UUIDv4 everywhere; ids validated (400) and checked (404/403). Attendees only reach their own tickets; ticket links and order pages need a per-item key (§6). | `staff.test.ts` › *validates ids* · `tickets.test.ts` › *refuses another person’s ticket with 403 and logs it (no IDOR)* |
| Role map drift | Single permission map with unit tests (Admin = Owner minus billing, staff and payment overrides). | `config/roles.test.ts` |

## 3. Attendee one-time passwords (WhatsApp / SMS / email)

| Threat | Defence | Test |
|---|---|---|
| Brute-forcing the 6 digits | Max **5 attempts** per code (atomic counter), then the code is burned. Per-IP verify limit. | `otp.test.ts` › *locks the code after 5 wrong guesses…* |
| Replaying a used code | Consumed atomically on success. | `otp.test.ts` › *a code works only once* |
| Old or expired codes | 5-minute expiry; a new request invalidates older codes. | `otp.test.ts` › *rejects expired codes*, *requesting a new code invalidates the previous one* |
| **SMS/WhatsApp cost draining** | Codes only sent to existing contacts. **3 sends / 15 min and 10 / day per destination**, 10 / hour per IP, Turnstile. | `otp.test.ts` › *queues a WhatsApp code for a known contact…*, *limits sends per number*, *limits OTP requests per IP*, *requires a valid Turnstile token* |
| Learning who has an account | Identical 202 response; sending happens in a background job so timing doesn't leak. | `otp.test.ts` › *answers identically for unknown numbers* |
| Code leak via DB or queue | Code stored as HMAC(pepper); destination stored as HMAC; queued payload AES-256-GCM sealed. | `otp.test.ts` › *never stores the code or the phone number in plain text* · `lib/crypto.test.ts` |
| Guessed code for a non-contact creates an account | Verification refuses numbers that aren't contacts. | `otp.test.ts` › *a guessed code for a number that is not a contact never creates a session* |

## 4. Web platform

| Threat | Defence | Test |
|---|---|---|
| Clickjacking | API: `X-Frame-Options: DENY` + `frame-ancestors 'none'`. Web: same headers in `next.config.ts`. | `app.test.ts` › *sets HSTS, frame-deny, nosniff, a strict CSP and no X-Powered-By* |
| Protocol downgrade | HSTS (2 years, includeSubDomains, preload) on API and web; production refuses non-https URLs. | `app.test.ts` (headers) · `config/env.test.ts` |
| CSRF | SameSite=Strict cookies, double-submit CSRF token on cookie endpoints, global Origin / `Sec-Fetch-Site` guard. A mismatch is a security event. A signed-out visitor with no cookies and no token is refused without one, so My tickets page views don't flood the security log. | `app.test.ts` › *CSRF origin guard* · `auth.test.ts` › *requires the CSRF header to match the CSRF cookie*, *refuses a signed-out visitor quietly…* |
| Cross-origin reads | CORS allowlist (web origin only, credentials). | `app.test.ts` › *CORS* |
| XSS | React escaping, strict API CSP (`default-src 'none'`), ESLint `react/no-danger`, no tokens in storage. Web CSP trade-off: DECISIONS.md D-11. The only reviewed `no-danger` exception is the event page's JSON-LD, which escapes every `<` so event text can never close the `<script>` tag. The API stores event text as plain text. | lint rule (CI) · `app.test.ts` · `lib/events.test.ts` (frontend) › *escapes "<" so event text can never close the script tag* · `events.test.ts` › *stores text as text* |
| Information leaks | Generic 500s (no stack traces), no `X-Powered-By`, `/health` reveals only up/down, API docs off in production. | `app.test.ts` › *malformed JSON returns 400 without stack traces*, *unknown routes…* |
| Large-body DoS | 100 kB JSON limit; global per-IP rate limit (300/min). | `app.test.ts` › *rejects bodies over 100kb* |
| Log injection via request id | Incoming `X-Request-Id` accepted only if it matches `[A-Za-z0-9-]{8,64}`. | `app.test.ts` › *gives every response a request id…* |
| Open redirects | API: `safeRelativePath` / `isAllowedRedirectUrl` allowlist helpers; the Paystack callback URL is built on the server and checked against the allowlist (§6). Web: after sign-in, `?next=` is only followed to `/admin…` (staff) or `/account…` (attendees) paths on the same site (no `//`, backslashes, control characters or `..` escapes). | `lib/redirect.test.ts` (backend) · `lib/redirect.test.ts` (frontend) › *falls back to /admin for…*, *only returns to attendee pages* |
| SQL injection | Prisma only. ESLint bans `$queryRawUnsafe` / `$executeRawUnsafe`; raw SQL uses `$queryRaw` tagged templates. | lint rule (CI) |
| PII in logs | pino redaction (phones, emails, passwords, codes, tokens, auth headers); request logs omit query strings and bodies; MessageLog stores hashed + masked destinations; staff views mask phones (`+234 803 *** 4521`). | `lib/logger.test.ts` · `lib/phone.test.ts` · `staff.test.ts` › *phone numbers masked* |
| Unsafe production configuration | The API **refuses to start** in production without Redis, Turnstile, host-alert phone or https URLs, with insecure cookies, or with placeholder secrets. | `config/env.test.ts` |

## 5. Events, public site & uploads (Phase 2)

| Threat | Defence | Test |
|---|---|---|
| Drafts or unlisted tiers leak before launch | Public API returns only published events and only public, active tiers. Drafts and unknown slugs get the same 404; malformed slugs get 400. Hidden, code-unlock and inactive tiers never affect the "from" price. | `modules/events/events-public.test.ts` › *returns 404 for drafts and unknown events…*, *shows only public, active tiers…*, *ignores hidden, code-unlock and inactive tiers for the "from" price* |
| Internal data in public responses (capacity, sales, unlock codes, notes) | A dedicated public projection (allow-list of fields, not a filtered DB row). Exact stock is shown only when it is low. | `events-public.test.ts` › *never exposes internal fields*, *shows exact stock only when it is low* |
| Party address leaks before the host wants it public | The venue name, address and map link stay server-side until the reveal rule says so (after purchase, N hours before, or public). The JSON-LD for search engines only has the area. | `events-public.test.ts` › *keeps the exact venue secret when it is only for ticket holders*, *reveals the venue a set number of hours before the party* · `lib/events.test.ts` (frontend) › *describes the event without the hidden address* |
| Non-admins create, edit or publish events | `requirePermission('events:write')` (Owner/Admin) on every admin route. Door staff and promoters get 403 and an `ACCESS_DENIED` security event. Venues, series, tiers and brand settings use the same guard. | `modules/events/events.test.ts` › *refuses DOOR_STAFF (403) and records the attempt*, *refuses anonymous callers (401)* · `tiers.test.ts` › *is for Owner/Admin only* · `settings.test.ts` › *is refused for door staff and anonymous callers* · `venues.test.ts` › *is refused for promoters* |
| Mass assignment (client sets `quantitySold`, `status`, `publishedAt`…) | Strict Zod schemas list the fields a client may send; server-owned fields are ignored. | `events.test.ts` › *ignores server-owned fields sent by the client* · `tiers.test.ts` › *ignores sold/held counters sent by the client*, *ignores attempts to edit the sold counter* |
| Overselling by shrinking capacity | Capacity can never drop below sold + held (API check plus the DB CHECK constraint). Table sizes are fixed once tables are sold. | `tiers.test.ts` › *never lets capacity drop below what has been sold or held* |
| Breaking sold events (unpublish, delete, change link) | Status changes follow a fixed state machine. Events with sold tickets can't be unpublished or cancelled through this route. Only drafts can be deleted or change their web address. | `events.test.ts` › *blocks impossible transitions (409)*, *will not unpublish or cancel an event that has sold tickets*, *keeps published events (409)*, *only lets the web address change while the event is a draft* |
| Unlock codes leak from the DB | Stored only as a hash, never returned by any endpoint. | `tiers.test.ts` › *stores unlock codes only as a hash and never returns them* |
| Malicious or fake flyer uploads | The API signs each upload (one random public id in the flyer folder, images only, short-lived). It never trusts the browser's word: it re-checks the upload with Cloudinary's Admin API and stores the real size. Delivery URLs strip metadata (EXIF/GPS). The Cloudinary secret stays on the API. | `lib/cloudinary.test.ts` (all) · `events.test.ts` › *re-checks an uploaded flyer with Cloudinary…*, *refuses an upload Cloudinary does not have*, *hands out upload signatures only to admins* |
| Flyer URL pointing at an attacker's site (tracking, phishing image) | Flyers are served only from SNS's Cloudinary folder or the site's own `/brand/` files; anything else is dropped from public responses. The web CSP only loads remote images from Cloudinary (`img-src`). | `lib/flyer.test.ts` · `events-public.test.ts` › *only serves flyers from SNS-controlled locations* |
| Payment problem or fraud mid-sale | **Sales kill switch**: `POST /api/v1/admin/events/:id/pause-sales` (or the admin "Pause sales" button) stops sales instantly. It needs a reason, has no 2FA step-up (so it's never slowed down), is audited and alerts the host on WhatsApp. The public page shows "paused" without the private reason. | `events.test.ts` › *pauses sales instantly, audits the reason and alerts the host on WhatsApp*, *needs a reason*, *resumes sales with an audit entry and an alert* · `events-public.test.ts` › *shows paused sales (kill switch) without the private reason* |
| Fake sellers / scam ticket links | Every page footer says tickets are only sold on the site or the official WhatsApp number (from admin settings). The interim WhatsApp ticket button only ever links to that number (DECISIONS.md D-37). | `settings.test.ts` › *shows the host WhatsApp number and hides unconfirmed placeholders* · `lib/events.test.ts` (frontend) › *names the event, Lagos date/time, tier, quantity and total* |
| Admin pages visible without a session | `proxy.ts` redirects to sign-in when there's no session cookie. This is **only UX**: every admin API call is checked by the backend. Admin pages are `noindex` and disallowed in `robots.txt`. | `proxy.test.ts` (frontend) |
| Changes nobody can trace | Every create, update, status change, pause/resume, flyer change and delete writes an audit entry with before/after. | `events.test.ts` › *creates a draft… and audits it*, *updates fields and audits before/after* · `tiers.test.ts` › *audits price changes with before and after* · `venues.test.ts` |

## 6. Checkout, payments & tickets (Phase 3)

Payments use Paystack's hosted checkout: the browser is sent to `checkout.paystack.com`, so card details never touch
SNS. The only Paystack key the browser ever sees is the **public** key (in the checkout response); the secret key
stays on the API. An order becomes paid in exactly one way: a signed webhook that Paystack's verify API confirms.

### Payments

| Threat | Defence | Test |
|---|---|---|
| **Payment bypass** (fake "paid" callback, edited return URL, forged webhook) | Orders become PAID only in the webhook handler, after (1) an HMAC-SHA512 check of the **exact raw body** with the Paystack secret key and (2) a server-side call to Paystack's verify API. The return page and `GET /api/v1/checkout/orders/:reference` are read-only. Bad signatures are logged as security events and change nothing. | `webhooks.test.ts` › *rejects a forged or missing signature, logs it, and changes nothing* · `lib/paystack.test.ts` › *accepts only an HMAC-SHA512 of the exact raw body with our secret key*, *rejects a missing, malformed, wrong-key or re-serialised signature* · `checkout.test.ts` › *never marks an order paid, and shows tickets only with the access key* |
| Webhook body lies about the amount | The body is only a trigger. Amount, currency, reference and status come from the verify API. | `webhooks.test.ts` › *ignores what the webhook body claims: the verify API is the source of truth* |
| Underpaid, overpaid, wrong currency or wrong reference | Any mismatch → order **FLAGGED** (no tickets), CRITICAL `PAYMENT_MISMATCH` security event, WhatsApp alert to the host. | `webhooks.test.ts` › *flags the order (no tickets, CRITICAL event, host alert) when Paystack reports underpaid / a different currency / a different reference / overpaid* |
| One real payment replayed for a second order | Paystack transaction ids are unique across payments; a replay flags the second order. | `webhooks.test.ts` › *flags a Paystack transaction that is replayed for a second order* |
| Redelivered webhooks issue tickets twice | Each webhook event is stored under a unique key, and orders change status only with conditional updates (`WHERE status = 'PENDING'`). | `webhooks.test.ts` › *a redelivered webhook is acknowledged but never issues tickets twice* |
| Webhooks from somewhere other than Paystack | Optional IP allowlist (`PAYSTACK_WEBHOOK_IPS`) on top of the signature. 100 kB body limit; malformed JSON rejected; payments for references SNS never issued are logged and ignored. | `webhooks.test.ts` › *optionally only accepts Paystack’s IP addresses*, *rejects malformed JSON and oversized bodies even when signed*, *logs and ignores payments for references we never issued* |
| Paid, but the webhook never arrives | The handler answers 500 when Paystack can't be reached, so Paystack retries. A sweeper runs every minute and asks the verify API before it expires any hold; a payment it finds is confirmed the same way, and the host is alerted. | `webhooks.test.ts` › *answers 500 when Paystack can’t be reached, so Paystack retries, and succeeds on the retry* · `checkout.test.ts` › *the sweeper catches a payment whose webhook never arrived (and alerts the host)* |
| Payment lands after the hold expired, the tier sold out, or the order was cancelled | Tickets are issued if stock allows. Otherwise the order is FLAGGED for a refund and the host is alerted. Money is never silently accepted without tickets. | `webhooks.test.ts` › *a payment after the hold expired still gets tickets if they are available*, *flags a late payment when the tickets sold out meanwhile (refund needed)*, *flags money that arrives for a cancelled order* |
| **Price tampering** | The browser sends only tier ids, quantities and an optional promo code. Strict schemas reject price, total and status fields. Prices are worked out on the server from the database, in integer kobo. The fee gross-up is proven by brute force. | `checkout.test.ts` › *rejects any attempt to send a price, total or status (strict schema)*, *prices on the server from the database (buyer pays the Paystack fee by default)* · `pricing.test.ts` › *always covers the fee and is never more than needed (brute force)* |
| **Overselling race** | A hold is one conditional `UPDATE … WHERE quantitySold + quantityHeld + n <= capacity` in a transaction, backed by the DB CHECK. Unpaid holds go back on sale after 15 minutes. | `checkout.test.ts` › *50 buyers racing for the last 5 tickets: exactly 5 get a hold*, *an unpaid hold expires and the tickets go back on sale* |
| Double tap or retry creates two orders | `Idempotency-Key` header required; the same key returns the same order. The web app makes one key per distinct basket. | `checkout.test.ts` › *requires an Idempotency-Key, and a retry with the same key never creates a second order* · `lib/checkout.test.ts` (frontend) › *makes idempotency keys the API accepts, different every time* |
| Hidden or code-locked tiers found by guessing | Hidden tiers and code-locked tiers without the right code get the same answer. | `checkout.test.ts` › *hides hidden tiers and code-locked tiers without the right code (same answer for both)* |
| Buying for paused, ended, cancelled or draft events | Refused when quoting and at checkout. | `checkout.test.ts` › *refuses paused, ended, cancelled and draft events, and tiers from another event* |
| Scalpers and bots | Per-order and per-buyer limits (counted across orders), Turnstile, and 20 checkouts per 15 minutes per IP (a security event when exceeded). | `checkout.test.ts` › *enforces per-order limits and tier sales windows*, *enforces the per-buyer limit across orders (anti-scalping)*, *requires a valid Turnstile token when bot protection is on*, *rate-limits checkout attempts per IP* |
| Phishing through the payment redirect | The callback URL is built on the server from `WEB_BASE_URL` and checked against the allowlist. The API refuses any checkout URL from Paystack that isn't on `checkout.paystack.com` or has a different reference, and the browser checks the same thing before leaving. | `lib/paystack.test.ts` › *refuses a checkout URL that is not on checkout.paystack.com, or a different reference* · `lib/checkout.test.ts` (frontend) › *only redirects to Paystack’s own https checkout page* |
| Paystack down mid-checkout | The hold is released at once and the buyer gets a 503 ("try again"). | `checkout.test.ts` › *releases the hold and answers 503 when Paystack is down* |
| Checkout silently broken (key rotated or revoked in Paystack) | When Paystack refuses SNS's own key, the buyer sees "try again" and the host gets a WhatsApp alert (at most every 30 minutes) to fix the key or pause sales. | `checkout.test.ts` › *alerts the host once when Paystack rejects our API key (every checkout would fail)* |
| Personal data sent to Paystack | Paystack metadata holds ids only. A buyer without an email gets a non-deliverable address made from the order reference. | `lib/paystack.test.ts` › *initialises with the secret key, NGN, our reference and ids-only metadata* |
| Test keys or fake messaging in production | The API refuses to start in production with Paystack test keys (unless `PAYSTACK_ALLOW_TEST_KEYS` is set for staging), half-set or mixed keys, no ticket signing key, or console messaging. | `config/env.test.ts` › *refuses Paystack test keys in production unless staging explicitly allows them*, *rejects half-set, malformed or mixed Paystack keys and a bad ticket key*, *refuses production without Redis, Turnstile, host alerts, a ticket key or live messaging…* |

### Tickets

| Threat | Defence | Test |
|---|---|---|
| **Fake or edited QR codes** | Each QR holds an Ed25519-signed token (ticket id, event, version). The private key exists only on the API (`TICKET_SIGNING_KEY`); offline scanners get only the public key (section 6b). The QR has no name, phone or email. | `lib/ticket-token.test.ts` › *rejects a token whose payload was edited…*, *rejects a token signed with any other key (nobody can mint tickets)*, *round-trips a static token without any personal data*, *publishes a 32-byte public key for offline scanners* · `tickets.test.ts` › *rejects forged, wrong-event, used and void tickets* |
| Screenshot of someone's QR | The My tickets QR rotates every 30 seconds (accepted for ±1 step). The WhatsApp/email QR is static; single-use check-in (section 6b) stops it working twice. | `ticket-token.test.ts` › *rotating tokens expire after about a minute, so screenshots stop working* · `tickets.test.ts` › *gives a rotating QR that the door check accepts* · `scan.test.ts` › *lets one person in, with name and tier; the next scan says ALREADY USED, when and by which door* |
| Seeing someone else's ticket (IDOR) | My tickets lists only the signed-in attendee's tickets. Another person's ticket id → 403 and a security event. Staff tokens and anonymous calls are refused. | `tickets.test.ts` › *lists only my tickets, without a static QR*, *refuses another person’s ticket with 403 and logs it (no IDOR)*, *needs an attendee sign-in (staff tokens and anonymous calls are refused)* |
| Forwarded or guessed ticket link | Each link carries a per-ticket HMAC key. A wrong key, another ticket's key and an unknown ticket all get the same 404. Ticket pages are `no-store`, `no-referrer` and `noindex`. | `tickets.test.ts` › *gives the same 404 for a wrong key, another ticket’s key or an unknown ticket*, *opens with the right key, shows the QR and address, and is never cached* |
| Order page opened by someone else | The return page shows tickets only with the order's access key, which stays in the buyer's tab (sessionStorage), never in the URL Paystack sees. | `checkout.test.ts` › *never marks an order paid, and shows tickets only with the access key* · `lib/checkout.test.ts` (frontend) › *keeps the order access key in session storage only, per order* |
| The old holder keeps using a transferred ticket | A transfer bumps the ticket version, so the old QR, link and rotating QR all stop working. Transfers close `transferCutoffHours` before the party and are limited to 10 per hour. | `tickets.test.ts` › *transfer: the new holder gets the ticket and the old QR and link stop working*, *closes transfers before the party and refuses a transfer to the current holder* · `ticket-token.test.ts` › *a ticket link key stops working when the ticket is transferred (version bump)* |
| `/verify` used to find out who holds a ticket, or to guess codes | Answers only valid / used / invalid and the event. 20 checks per 15 minutes per IP, with a security event. | `tickets.test.ts` › *shows only valid / used / invalid and the event, never who holds it*, *is rate limited against code guessing* |
| The secret venue leaks through a ticket | The address shows on tickets only from the reveal time the host chose. | `tickets.test.ts` › *keeps the address hidden until the reveal time when the host chose that* |
| Tickets sent to the wrong person, or void tickets resent | Each holder gets only their own ticket. Void and refunded tickets are never sent. Resend only works for paid orders. | `tickets.delivery.test.ts` › *sends each holder only their own ticket (WhatsApp template + email with the QR)*, *never sends a void or refunded ticket* · `orders.test.ts` › *queues the tickets again for a paid order only* |
| Ticket tokens shared with a third-party QR service | The web app draws QR codes in the browser (`qrcode` package). Email QR images are made on the API. Delivery jobs carry the order id, not phone numbers. | `tickets.delivery.test.ts` › *the QR in the email encodes the signed ticket token (nothing else)* |

### Staff actions on orders

| Threat | Defence | Test |
|---|---|---|
| Staff "mark as paid" | There is no such button or endpoint. The only path is the **Owner-only manual override**: the `payments:override` permission (Admins don't have it), a fresh 2FA step-up, a written reason (10+ characters), an audit entry, a CRITICAL security event and a WhatsApp alert to the host. It only works on unpaid or flagged orders with no tickets, before the party ends. | `orders.test.ts` › *is refused for Admins even with 2FA, and for an Owner without a fresh step-up*, *issues the tickets with the reason recorded, a CRITICAL security event and a host alert* · `config/roles.test.ts` |
| Refund abuse | `orders:refund` (Owner/Admin), a fresh step-up and a written reason. The refund goes through Paystack first; tickets are voided only when Paystack accepts it. The host is alerted. Refunds made in the Paystack dashboard, and chargebacks, void the tickets through the webhook. | `orders.test.ts` › *need a fresh 2FA step-up and a written reason*, *refunds through Paystack, voids the tickets at once, frees the seats and alerts the host*, *keeps the tickets valid when Paystack refuses the refund* · `webhooks.test.ts` › *a refund made in the Paystack dashboard voids the tickets and frees the seats*, *a chargeback voids the tickets, flags the order and the buyer, and alerts the host* |
| Free tickets handed out quietly | Comp tickets need `orders:comp` (Owner/Admin), respect a per-event limit, are audited, alert the host and are counted separately from sales. | `orders.test.ts` › *issues audited, separately counted free tickets and alerts the host*, *enforces the per-event comp limit*, *is not available to door staff or promoters* · `events.test.ts` › *shows sales figures to admins, with free (comp) orders counted separately* |
| Buyer data visible to the wrong staff | Orders need `orders:read` (Owner/Admin); phone numbers and emails are masked in lists. | `orders.test.ts` › *refuses anonymous callers, door staff and promoters*, *lists and searches orders with phone numbers and emails masked* |

## 6b. Door check-in & scanner (Phase 4)

The door scanner is a PWA at `/scan` (`frontend/src/components/scan/`, `frontend/src/lib/scanner/`) backed by
`/api/v1/scan/*` (`backend/src/modules/scan/`). **The database decides who gets in.** Online, every scan is one atomic
`UPDATE … WHERE status = 'VALID' AND tokenVersion = …`; the phone only shows the answer. Every scan (valid or not,
online or synced later) writes a `CheckIn` row with the staff member, the phone and the time.

### Who can scan

| Threat | Defence | Test |
|---|---|---|
| Anyone with a link (or a promoter) scanning tickets | Every scanner route needs the `checkin:scan` permission (Owner, Admin, Door staff). `/scan` itself redirects visitors without a session to sign in. | `scan.test.ts` › *refuses anonymous callers and promoters* · `proxy.test.ts` (frontend) |
| Door staff scanning (or reading guest names for) parties they don't work | Door staff see and scan **only the parties they are assigned to** (the "Door team" card on the admin event page). Other parties → 403 and an `ACCESS_DENIED` security event. Removing someone takes effect on their next scan. Owner/Admin can scan any party. | `scan.test.ts` › *door staff only see and scan the parties they are assigned to, and refusals are logged*, *an Admin can scan any party*, *admins add and remove door staff (door staff accounts only), and every change is audited* |
| A random phone used as a scanner | A phone must be **registered** first ("Door 1"), bound to the device the staff member signed in on. Unregistered phones get 409 on every scan, list download and sync. Registration is audited. | `scan.test.ts` › *a phone must be registered as a scanner first, and registering it is audited* |
| Scanning long before or after the party | Scanning opens 12 hours before the start and closes 3 hours after the end (offline scans can still be synced for 24 hours more). The phone also stops admitting offline at the same time. | `scan.test.ts` › *scanning opens 12 hours before the party and closes 3 hours after it* · `lib/scanner/offline.test.ts` (frontend) › *admits offline only while the door is open…* |
| A lost or stolen scanner phone | Door staff sessions end 3 hours after their last assigned party (12 hours if none is coming), not after 30 days. Signing out deletes the offline list and queue from the phone. | `scan.test.ts` › *door staff sessions end a few hours after their party (a lost scanner phone stops working)* |
| Open redirect via `/admin/login?next=` to the scanner | `next` may only point at `/admin…` or `/scan…` on our own origin. | `lib/redirect.test.ts` (frontend) |

### Tickets at the door

| Threat | Defence | Test |
|---|---|---|
| **The same QR used twice** (screenshot, forwarded WhatsApp) | Single-use: only one conditional update can move a ticket from VALID to CHECKED_IN. The next scan says **ALREADY USED**, with the time and which door. | `scan.test.ts` › *lets one person in, with name and tier; the next scan says ALREADY USED, when and by which door* · e2e › *a guest buys a ticket online and door staff scan it at the door* |
| Two phones scanning the same QR at the same moment | The atomic update lets exactly one in. | `scan.test.ts` › *the same QR on two phones at the same moment gets exactly one person in* (10 parallel scans) |
| Forged, edited, other-party, transferred, refunded or expired QR codes | Ed25519 signature, event match, token version (bumped on transfer), ticket status and, for rotating QRs, the 30-second step. Rejections show no name, are logged as `TICKET_TOKEN_INVALID` and kept in `CheckIn`. | `scan.test.ts` › *rejects fake, cross-event, transferred, refunded and expired QR codes, without names, and logs every scan* · `lib/scanner/token.test.ts` (frontend) |
| Door staff reading out buyers' phone numbers | Manual search shows names, tier, code and status, with **masked** phone numbers; results are capped at 20 and never cached (`Cache-Control: no-store`). Search and counts need a connection. | `scan.test.ts` › *manual search by name, phone, order reference or ticket code, with masked phones* |
| Scanner hammering / guessing | Per-user rate limits: 120 scans and 60 look-ups per minute. | `scan.routes.ts` (shared limiter, tested in Phase 1) |

### Offline mode

| Threat | Defence | Test |
|---|---|---|
| A guest list on a lost phone | The offline list holds **no ticket ids** (only HMAC-SHA256(fresh salt, id), cut to 22 characters), no phone numbers and only "first name + initial". A new salt on every download; the list is deleted after the party (`validUntil`) and on sign-out. Every download is audited. | `scan.test.ts` › *the offline list has hashed ids, statuses, versions and short names, no phone numbers, and is audited* · `lib/scanner/offline.test.ts` (frontend) › *deletes expired lists and their unsendable scans…* |
| Fake QR accepted while offline | The phone verifies the Ed25519 signature with the **public** key only (it can check, never mint), then the event, the hashed list, the token version and the step: the same rules as the API. The browser code is tested against Node's own Ed25519 and HMAC. | `lib/scanner/token.test.ts` (frontend) › *rejects a QR signed with someone else’s key (a forgery)*, *matches the API’s HMAC-SHA256…* · `lib/scanner/offline.test.ts` › *rejects forged, other-party, unknown (refunded) and pre-transfer QR codes* |
| The same ticket let in twice offline | The phone remembers who it let in (also across reloads); a second scan says ALREADY USED. | `lib/scanner/offline.test.ts` › *says ALREADY USED for a ticket used before the download, or already let in on this phone* |
| The same ticket let in on two phones while one was offline | Offline scans sync with a `clientScanId` (unique per phone, so retries change nothing) and the phone's scan time. A ticket the other phone had already let in comes back as a **conflict**: a `SCAN_DUPLICATE_DEVICES` security event, a WhatsApp alert to the host, and a red notice on the phone. While scans are waiting, the phone sends them before asking the API about any new scan. | `scan.test.ts` › *offline scans are applied once with the phone’s scan time; a retried sync changes nothing*, *a ticket let in on two phones while offline is flagged and the host is alerted* · `lib/scanner/offline.test.ts` › *remembers offline admissions, sends them, empties the queue and reports two-phone conflicts* |
| A phone with a wrong clock or a huge batch | Scan times are clamped into the scanning window; batches over 500 or malformed are refused (the phone sends in batches of 500). | `scan.test.ts` › *refuses oversized or malformed sync batches* · `lib/scanner/offline.test.ts` › *sends at most 500 scans per request* |
| Cached guest data | The service worker (`/scan-sw.js`, scope `/scan`) caches only the scanner page and versioned build files, never API answers. | Code review (`frontend/public/scan-sw.js`) |

### Fraud alerts

| Threat | Defence | Test |
|---|---|---|
| Someone trying fake QR codes at the door | 10 or more invalid scans at one party within 5 minutes → `SCAN_FRAUD_SUSPECTED` event and a WhatsApp alert (at most once per 15 minutes). | `scan.test.ts` › *a burst of invalid scans alerts the host once* |
| A shared screenshot doing the rounds | The same used ticket shown 3 or more times within 30 minutes → event and alert (once per 15 minutes per ticket). | `scan.test.ts` › *the same used ticket shown again and again alerts the host once* |

## 6c. Growth: promo codes, referrals, share cards, waitlist (Phase 5)

Promo codes live in `backend/src/modules/promo/` (the code guard is `code-guard.ts`), referrals, rewards, promoters,
the leaderboard and share-card data in `backend/src/modules/referrals/`, and the waitlist in
`backend/src/modules/waitlist/`. The card images are drawn by the web app (`frontend/src/app/share-card/`,
`frontend/src/app/status-pack/`).

### Promo and access codes (Section 3A.1)

| Threat | Defence | Test |
|---|---|---|
| Guessing a promo code | Generated codes are `SNS-` + 10 random characters (≈ 8 × 10^14); custom codes need 6+ characters. Codes have total and per-buyer use limits (default 1 per WhatsApp number), start and end dates and an off switch. | `modules/promo/promo.test.ts` › *generates long random codes, or takes a custom one of 6+ characters (unique)*, *applies at checkout within its limits, and a switched-off code stops working at once* |
| Brute-forcing codes from one place | Every wrong code is logged (`PROMO_CODE_REJECTED`) with the IP and a peppered hash of the WhatsApp number. In 30 minutes: 3 wrong → Turnstile needed for each further code; 10 wrong → no code is checked (429, `Retry-After`) and a `PROMO_BRUTE_FORCE` event is logged. Counts are in the database, so they hold across servers and restarts. Route rate limits apply on top. | `promo.test.ts` › *needs a bot check after 3 wrong codes, then blocks for 30 minutes after 10* |
| Getting round the block by changing network | At checkout the count is also kept per WhatsApp number. | `promo.test.ts` › *counts per WhatsApp number at checkout, so changing IP does not help, and lifts after the window* |
| Guessing access codes to see hidden tiers | Hidden tiers never appear in public answers. Wrong access codes go through the same guard. | `promo.test.ts` › *unlocks the right tier, never shows hidden tiers publicly, and counts wrong codes* |
| A discount bigger than the price, or a code for the wrong party | Validated on create (1–100 %, amount ≤ ₦1,000,000, tiers must belong to the party, dates in order); the code, party and discount can't be changed later; DB CHECK constraints (§7). | `promo.test.ts` › *rejects impossible discounts, tiers from another party and dates in the wrong order* |
| Promoters or door staff creating codes | `promo:manage` (Owner/Admin) only; every change audited. | `promo.test.ts` › *is for Owner/Admin only* |
| A confusing error hiding the bot check | The web app shows the API's own message for code guessing (wait time, bot check) and asks for Turnstile only then. | `lib/error-message.test.ts` (frontend) |

### Referral links and rewards (Section 3A.1)

| Threat | Defence | Test |
|---|---|---|
| Changing the price, party or payment through a referral link | The link carries only a short code (`?ref=ABC1234`) that the server looks up when the order is paid. It is never used for pricing. Anything that isn't 4–16 letters and digits is dropped by the web app. | `modules/referrals/referrals.test.ts` › *credits the referrer when the order is paid, and the code never changes the price* · `lib/referral.test.ts` (frontend) › *ignores anything that cannot be a code…* |
| A bad code blocking a sale, or self-referral | Unknown, switched-off, other-party, malformed and own codes are ignored without an error. | `referrals.test.ts` › *ignores unknown, inactive, other-party, malformed and self-referral codes without blocking the sale* |
| **Buying with your own second number to earn rewards** | A referral is **flagged** (it doesn't count) when the buyer shares a card fingerprint, device, WhatsApp number or email with the referrer, or a card or device with another order referred by the same code. The host clears or rejects each flag, with a note (audited). | `referrals.test.ts` › *flags referrals that share a card, phone/browser or email with the referrer or each other*, *the host can clear a flagged referral (it then counts) or reject it* |
| Rewards for guests who never came | A referral counts only after the guest's ticket is **scanned in at the door**. Every reward waits for the host's review. | `referrals.test.ts` › *count only guests scanned in at the door, then wait for the host to review them* |
| Buy, earn the reward, then refund | A refund or chargeback rejects the referral and withdraws a reward still waiting for review. | `referrals.test.ts` › *a refund withdraws a reward still waiting for review* |
| A reward paid twice, or by the wrong person | Approve and "mark as given" happen once each, are audited, and need `referrals:manage` (Owner/Admin). | `referrals.test.ts` › *the host approves and pays rewards once each, with an audit trail; nobody else can* |
| Reading someone else's referral link or progress | `/me/referral` only answers for the signed-in guest. | `referrals.test.ts` › *shows a signed-in guest their link and progress, and nobody else* |
| Testing which referral codes exist | The click counter answers 204 for every code. | `referrals.test.ts` › *counts link clicks without revealing whether a code exists* |
| A forwarded link silently passing on the code | The code is kept in a first-party 7-day cookie and removed from the address bar. | `lib/referral.test.ts` (frontend) › *lasts 7 days…*, *removes ?ref from the address bar…*, *reads the code back and drops a tampered value* |
| Promising a reward before the host has checked | Guests see "friends count once they're scanned in" and the reward's review state. | `lib/referral.test.ts` (frontend) › *never promises it before the host has checked* |

### Promoters

| Threat | Defence | Test |
|---|---|---|
| A promoter seeing other promoters' sales or buyers | `/promoter/me` has `promoter:self` and only returns the caller's own figures; no buyer names or numbers. Every other admin page and API is closed to the role. | `referrals.test.ts` › *see only their own sales; commission is pending until the guest is scanned in* · `config/roles.test.ts` |
| A promoter raising their own commission | Commission is set by Owner/Admin only (0–50 %), audited. | `referrals.test.ts` › *commission is set by the host, audited, and promoters cannot change it* |

### Leaderboard privacy

| Threat | Defence | Test |
|---|---|---|
| Showing guests publicly without asking | Opt-in only, under a name the guest chooses (2–24 characters: letters, numbers, spaces, `.` `'` `-`) or, if they don't choose one, their first name and last initial. It shows that name and a count, never codes, numbers or emails; flagged and refunded sales don't count. | `referrals.test.ts` › *lists only referrers who opted in, by name and count: no codes, numbers or flagged sales* |

### Share cards and status pack

| Threat | Defence | Test |
|---|---|---|
| A shared card image link opening the ticket | Cards use a separate **share key** (HMAC, 24 characters ≈ 144 bits), never the ticket's view key. It opens only the card (party, date, optional first name, referral link). A transfer bumps the token version and kills old share links. | `referrals.test.ts` › *open with the share key only, never the ticket, and die on transfer* · `lib/share-card.test.ts` (frontend) › *carries the share key (never the ticket key)…* |
| Guessing share keys | The key is ~144 bits, compared in constant time; a wrong key is a 404. The route is also rate-limited (600 per 15 minutes, generous because the web server draws every card from one address) and hitting the limit is logged. | `referrals.test.ts` › *open with the share key only…* · `referrals.routes.ts` (shared limiter, tested in Phase 1) |
| A guest's name on a public image without asking | The first name appears only if the guest ticks the box (unticked by default). Share-card images are `Cache-Control: private`, `noindex`, `no-referrer`. | `lib/share-card.test.ts` (frontend) › *…and the optional first name* |
| Server-side request forgery through the flyer URL | The image routes read only our own `public/brand` files or `https://res.cloudinary.com` (no credentials, ports or other hosts), with a 5-second timeout, no redirects, JPEG/PNG only and a 6 MB cap. | `lib/share-card.test.ts` (frontend) › *only reads our own /brand files*, *turns a Cloudinary flyer into a sized JPEG and refuses other hosts* |
| Odd input in the image URLs | Ticket id, size, key, party slug, card kind and `?days=` (0–60) are validated before any API call; a bad value is a 404. | `lib/share-card.test.ts` (frontend) › *validates every path part before calling the API*, *accepts only 0–60 for ?days=* |
| Script or markup injected through the headline | The headline is 5–80 characters, allows only `{event}` and `{theme}`, is set by `settings:write` only and audited. Cards are drawn as images (no HTML reaches a browser). | `referrals.test.ts` › *uses the headline the host sets in settings (validated, audited)* |
| The status pack leaking private details | It shows only what the public event page shows (no hidden venue); past and cancelled parties are refused. | `status-pack` route (uses the public event API, tested in Phase 2) |

### Waitlist

| Threat | Defence | Test |
|---|---|---|
| Checking whether someone is on a party's list | The answer is the same for new and existing numbers. | `modules/waitlist/waitlist.test.ts` › *gives the same answer for new and existing numbers, and never ticks marketing for you* |
| Bots filling the waitlist | Turnstile and 10 joins per IP per hour; drafts, past and cancelled parties and closed waitlists are refused. | `waitlist.test.ts` › *needs Turnstile when bot protection is on, and is rate-limited per IP*, *refuses drafts, past and cancelled parties, closed waitlists and bad input* |
| Marketing consent assumed | The waitlist message was asked for; news is a separate unticked box, stored with its wording (NDPA 2023). | `waitlist.test.ts` › *…never ticks marketing for you* |
| Spamming the list, or messaging it twice | Only Owner/Admin, only while tickets are on sale, at most once every 10 minutes per party. Each entry is claimed before sending, so retries never double-send. | `waitlist.test.ts` › *only when tickets are on sale, at most every 10 minutes, and only for Owner/Admin*, *messages each waiting person once; a failed send is retried next time, never a sent one* |
| Staff reading buyers' numbers | Phone numbers are masked in the admin list. | `waitlist.test.ts` › *marks people who then buy as converted, and the host can remove someone* |

## 6d. Audience: contacts, consent, broadcasts, privacy (Phase 6)

Contacts, consent, import/export and data deletion live in `backend/src/modules/contacts/`, segments in
`modules/segments/`, broadcasts and saved messages in `modules/broadcasts/`, reminders in `modules/notifications/`, and
the WhatsApp and Resend webhooks in `modules/webhooks/messaging-webhooks.*`.

### Personal data (Section 3A.4)

| Threat | Defence | Test |
|---|---|---|
| Staff browsing or copying guests' numbers | Numbers and emails are masked in every list and profile. Showing one needs `audience:export`, is limited to 30 an hour and is audited. Search finds an exact number or email only, so nobody can page through them. | `modules/contacts/contacts.test.ts` › *masks numbers and emails in lists and profiles; a reveal is audited*, *finds people by name, exact number or exact email…* |
| Door staff or promoters opening the CRM | Every route needs an `audience:*` or `broadcasts:send` permission (Owner/Admin). | `contacts.test.ts` › *refuses anonymous callers, door staff and promoters on every audience route* |
| The whole audience leaving in one click | Export needs `audience:export` **and** a 2FA code from the last 5 minutes, is limited to 5 an hour, audited, and the host gets a WhatsApp alert. | `contacts.test.ts` › *needs a fresh 2FA check, is audited, alerts the host and is safe to open in Excel* |
| A guest's "name" running as a formula in Excel | Cells starting with `=`, `+`, `-`, `@` or a tab get a leading apostrophe. | `lib/csv.test.ts` · `contacts.test.ts` (same test) |
| A deletion request ignored, or done by a thief | Guests ask while signed in with a one-time code. Completing needs 2FA, is final and audited, and wipes every table that names the person. | `contacts.test.ts` › *wipes every personal detail, signs them out, and keeps the accounts*, *waits while the person still holds a ticket…* |
| Personal data in logs, alerts or the audit log | Message logs store a peppered hash and a masked number. Alerts give counts, not names. The audit log records which fields changed, not their values. | `contacts.test.ts` (both tests above) · `broadcasts.test.ts` › *goes once to each person who agreed…* |

### Consent and messages (NDPA 2023)

| Threat | Defence | Test |
|---|---|---|
| Messaging people who never agreed | Opt-ins are unticked by default, stored with wording, time and source. Broadcasts choose people by consent and check it **again** just before each message. | `modules/broadcasts/broadcasts.test.ts` › *goes once to each person who agreed…*, *checks consent again for each person…* |
| Bringing back someone who said STOP | Forms and imports can't undo a no. Staff can only switch marketing off. A suppression list (hashes) covers numbers that aren't contacts. | `contacts.test.ts` › *can't re-subscribe someone who said STOP…*, *never brings back someone who said STOP…*, *staff can switch marketing off but never on* |
| Importing a bought list | Consent needs a clear yes in the file and the host's confirmation, recorded in the audit log. | `contacts.test.ts` › *only takes consent from a clear yes AND when the host confirms it* |
| Unsubscribing somebody else | The link carries an HMAC of the contact id; a changed one is a 404. Opening the link changes nothing: it needs a tap or the mail app's one-click POST. | `contacts.test.ts` › *stop one channel without a login…*, *supports one-click unsubscribe…* |
| **Phishing SNS fans from a stolen admin login** | Messages may link only to our own domain (checked when saved and again before sending). Sending needs a fresh 2FA code and alerts the host. Link paths can't be `//host`, a full URL or contain a backslash (API and DB CHECK). | `broadcasts.test.ts` › *only allow our four placeholders and links to our own site*, *needs a fresh 2FA check, and can only be sent once*, *refuses links off our site…* |
| The same message twice (retry, crash, two workers) | One row per person per broadcast (unique index), claimed before sending. Reminders and thank-yous use one-time keys. | `broadcasts.test.ts` › *…nobody is messaged twice*, *a message claimed by a worker that died…* · `modules/notifications/notifications.test.ts` |
| A broadcast about a cancelled party | Checked again when a scheduled broadcast starts. | `broadcasts.test.ts` › *a scheduled one waits for its time and is stopped if the party is cancelled meanwhile* |
| A secret address leaking in a reminder | The 24-hour reminder follows the party's "reveal" setting; internal venue notes are never included. | `notifications.test.ts` › *keeps a "reveal 5 hours before" address secret at 24h…* |
| SQL injection through segments or search | Rules are a strict schema turned into parameterised fragments; unknown rules are refused. `%` and `_` in a search are plain characters. | `broadcasts.test.ts` › *refuses unknown rules, empty ones and anything that looks like SQL…* · `contacts.test.ts` › *finds people by name…* |

### Messaging webhooks

| Threat | Defence | Test |
|---|---|---|
| Forged WhatsApp calls (unsubscribing or subscribing people) | `X-Hub-Signature-256` HMAC over the raw body with the app secret, compared in constant time; failures are 401 and logged. The app secret is required in production. | `modules/webhooks/messaging-webhooks.test.ts` › *refuses missing, wrong and foreign signatures…* |
| Hijacking the webhook setup | The verify token is compared in constant time; only a numeric challenge is echoed, as plain text. | `messaging-webhooks.test.ts` › *only echoes the setup challenge for the right verify token…* |
| Forged or replayed Resend calls | Svix signature over id + time + raw body, 5-minute window. | `messaging-webhooks.test.ts` › *refuses wrong secrets and old (replayed) calls* |
| Receipts out of order or repeated | A message's status only moves forward; each incoming reply is handled once. | `messaging-webhooks.test.ts` › *move a message forward and never back…*, *…even if Meta repeats it* |

## 6e. Recognition: gallery, feedback, enquiries, loyalty (Phase 7)

Photos live in `backend/src/modules/gallery/` (Cloudinary details in `gallery-images.ts`), feedback and testimonials
in `modules/feedback/`, the partner form in `modules/enquiries/`, and loyalty in `modules/loyalty/`.

### Photos (Section 3A.4 uploads)

| Threat | Defence | Test |
|---|---|---|
| Uploading something other than a photo, or to another album | Owner/Admin only. One signature per file fixes its name (in this album's folder), the formats and the transformation; the API then asks Cloudinary what really arrived before saving it. | `modules/gallery/gallery.test.ts` › *signs each file for this album only…*, *is for Owner and Admin only*, *saves photos only after asking Cloudinary…*, *refuses a URL or anything else it did not ask for* |
| A guest's home location in a photo's GPS data | The transformation runs before Cloudinary stores the image: resized, watermarked and saved as a new JPG, so the original with its EXIF/GPS data is never kept. | `gallery.test.ts` › *signs each file … with the watermark and a fresh JPG forced* |
| A hidden photo still reachable through an old link | Hiding moves the file to Cloudinary's authenticated type; only signed links (admins) open it. | `gallery.test.ts` › *one tap hides a photo on the site, then locks the file…* |
| Names next to photos (stalking) | Public albums never say who is in a photo; tags only power "Photos of me". | `gallery.test.ts` › *shows published albums without hidden photos, and never says who is in a photo* |
| Tagging strangers, or tagging yourself into a party you weren't at | Guests tag only themselves (signed in), only for a party they had a ticket for; the host tags guests of that party, with numbers masked. | `gallery.test.ts` › *guests tag themselves only in photos of a party they had a ticket for*, *the host can tag guests of that party…* |
| A takedown request ignored, or abused to hide other people's photos | Someone the host tagged gets the photo hidden at once; anyone else goes to the host (one alert each). Turnstile and a limit per address stop floods. | `gallery.test.ts` › *someone the host tagged: hidden at once*, *anyone else (a self-tag proves nothing)…*, *needs a Turnstile check when that is switched on* |

### Feedback, testimonials and enquiries

| Threat | Defence | Test |
|---|---|---|
| Guessed or borrowed feedback links (fake reviews, points farming) | The link is an HMAC of the ticket; one answer per person per party; only people who came; 60 days. | `modules/feedback/feedback.test.ts` › *a guessed, edited or borrowed link does not work*, *only for people who came…*, *saves one answer per person per party and gives points once* |
| A guest's words or number on the home page without permission | Shown only with the guest's tick **and** the host's approval; first name and party only. Reviewing is Owner/Admin only. | `feedback.test.ts` › *need the guest's permission AND the host's approval*, *never show the guest's number, full name or contact id*, *are reviewed by Owner and Admin only* |
| Bots filling the partner form, or enquiries leaking | Turnstile and a per-address limit; strict schema; the host alert holds no personal details; reading and deleting is Owner/Admin only. | `modules/enquiries/enquiries.test.ts` (all four tests) |

### Loyalty (points and perks)

| Threat | Defence | Test |
|---|---|---|
| Points for nothing (self-awarded, double-counted, kept after a refund) | No route lets a guest add points. Each source pays once (unique keys); refunds and chargebacks take back everything the order earned; free tickets earn nothing; referral points only after the door scan and never while flagged. | `modules/loyalty/loyalty.test.ts` › *no route lets a guest give themselves points*, *a refund or chargeback takes back everything…*, *a referral earns points only when it is confirmed at the door…*, *free tickets, deleted guests and a switched-off programme earn nothing* |
| Lending a member price, or stacking discounts | Needs a signed-in member and an order on their own number; never stacks with a promo code; flagged guests pay the normal price. | `loyalty.test.ts` › *needs a signed-in member, and an order on their own number*, *does not stack with a promo code…*, *a flagged guest and a tier without a discount pay the normal price* |
| Buying early-access tickets early without the tier | Checked on the server at checkout, by tier and start time. | `loyalty.test.ts` › *opens for that loyalty tier and above, and for nobody else*, *not before it opens* |
| A staff member quietly changing a balance | Corrections need a reason, are audited and never go below zero; Owner/Admin only. | `loyalty.test.ts` › *a correction needs a reason, is audited, and never goes below zero*, *Owner and Admin only, with sane limits* |

## 6f. Analytics, settings, staff and activity (Phase 8)

Visit counting and reports live in `backend/src/modules/analytics/`, the guest list in
`modules/events/guest-list.service.ts`, the look, sponsors and fees in `modules/settings/`, the colour checks in
`lib/colour.ts`.

### Analytics privacy (Section 3A.4)

| Threat | Defence | Test |
|---|---|---|
| Visit counting turning into tracking | A random per-tab id, stored only as a peppered hash; no cookies, no IP address, no advertising trackers; Do Not Track / Global Privacy Control and robots are ignored; data deleted after 760 days. | `modules/analytics/analytics.test.ts` › *counts a page view without keeping the visit id or anything personal*, *ignores robots, browsers that ask not to be tracked…* · `frontend/src/lib/visit.test.ts` › *respects Do Not Track and Global Privacy Control* |
| Secret keys (ticket, share-card, feedback links) reaching the analytics table | Only known public pages are accepted, never an address with a key, on the API and in the browser; strict schema. | `analytics.test.ts` › *refuses pages whose address holds a key, and anything it does not expect* · `visit.test.ts` › *reports public pages only, never one whose address holds a key* |
| Fake "paid" steps inflating a source, or a bad value blocking a sale | "Checkout started" and "paid" are written by the API (paid only after Paystack verification); a bad visit value is dropped, never an error. | `analytics.test.ts` › *links the three steps to one visit and keeps the source on the order*, *never lets a bad visit value stop a sale* |
| Flooding the counter | 600 calls per 5 minutes per address; 204 for everything, so it tells an attacker nothing. | `analytics.test.ts` (validation tests) |

### Reports and exports

| Threat | Defence | Test |
|---|---|---|
| Door staff or promoters reading money and guest numbers | Dashboard routes need `analytics:read`; the guest list needs `orders:read` (Owner/Admin). | `analytics.test.ts` › *is for the Owner and Admins only*, *is refused to door staff and promoters* |
| A guest list leaking (lost printout, forwarded file) | Masked numbers, only the last 4 characters of each code, CSV-injection-safe cells, 30 an hour, audited. | `analytics.test.ts` › *masks numbers, shows only the end of each ticket code, is safe in Excel and is audited* |
| Free tickets mixed into revenue (Section 3A.1) | Comps are counted separately and never in money; refunds and Paystack fees are subtracted for net. | `analytics.test.ts` › *adds up gross, Paystack fees, refunds and net, and counts free tickets apart* |

### Settings, staff and activity

| Threat | Defence | Test |
|---|---|---|
| CSS injection or an unreadable site through the colour setting | Only `#RRGGBB` accepted (API **and** again in the browser before it reaches a style); colours that can't be read on black are refused; readable shades are derived. | `lib/colour.test.ts` · `modules/settings/settings.test.ts` › *keeps picked colours readable…* · `frontend/src/lib/theme.test.ts` › *only ever lets plain #RRGGBB colours into the style* |
| A logo or sponsor image from anywhere, or a `javascript:` sponsor link | Signed, admin-only upload to `sns/brand`, checked with Cloudinary before saving; sponsor links must be `https://`. | `settings.test.ts` › *only accepts a logo that was uploaded to our folder…*, *lists sponsors on the public site, with https links only*, *is refused for door staff* |
| An Admin changing who pays the card fee | `settings:billing` is Owner-only, audited. | `settings.test.ts` › *lets only the Owner change who pays the card fee…* |
| Keys shown in the admin | *Connected services* returns booleans and modes only; the alert number is masked. | `settings.test.ts` › *says what is connected without ever showing a key* |
| A stolen Admin session adding staff or taking over accounts | Staff screen is Owner-only; every change needs a 2FA code from the last 5 minutes; no route creates another Owner or edits the Owner; disabling and role changes sign the person out. | `modules/staff/staff.test.ts` › *a token without a fresh 2FA confirmation cannot invite staff*, *can never create another Owner*, *the Owner account cannot be edited or disabled through the API*, *disabling a staff member signs them out immediately…* |
| Demo data or a default password in production | `npm run db:seed` refuses production unless forced; production's first account comes from `npm run owner:create`, which makes only the Owner, needs a 12+ character password from the environment, is audited and refuses a second Owner. | `modules/staff/staff.test.ts` › *creates only the Owner, audited, and never a second one*, *refuses a short or repetitive password and a bad email* |
| Covering tracks in the activity log | No API to change or delete entries; the database rejects UPDATE, DELETE and TRUNCATE; Admins can read, door staff and promoters can't. | `modules/audit/audit.test.ts` › *has no API for changing or deleting entries*, *rejects UPDATE, DELETE and TRUNCATE on AuditLog*, *Admins can read it; door staff and promoters cannot* |

### Scanning and review (Section 3A.6)

- **OWASP ZAP:** a passive baseline scan against staging, weekly and on demand: the website from the SNS__Party
  repository (variable `STAGING_SITE_URL`) and the API docs page from the SNS_backend repository (variable
  `STAGING_API_URL`), each with `.github/workflows/zap.yml`. `.zap/rules.tsv` fails the run on missing security
  headers, insecure cookies, CORS misconfiguration, error disclosure and PII disclosure. Set the variables once
  staging exists.
- **Manual review against Section 3A (2026-12-21):** every 3A item maps to a defence and an automated test in this
  file (sections 1–6f). Open items, none blocking: the CSP still allows inline styles (Next.js and Swagger need them,
  D-11); per-IP limits can bite guests behind one mobile-carrier address (tunable, D-69); the privacy notice needs a
  legal review; the host account checklist (§9) must be done before launch.
- **Penetration test:** recommended before the first big sale, against staging, by an independent tester (active
  scans, payment and QR abuse, admin takeover).

## 7. Data integrity & audit

| Threat | Defence | Test |
|---|---|---|
| Rewriting history | `AuditLog` is append-only: DB triggers reject UPDATE, DELETE and TRUNCATE; there is no API to edit it. Entries record who, what, when, IP, device and before/after. | `modules/audit/audit.test.ts` › *rejects UPDATE, DELETE and TRUNCATE on AuditLog*, *has no API for changing or deleting entries* |
| Secrets leaking into the audit log | Snapshots scrubbed of passwords, tokens, hashes and 2FA data. | `audit.test.ts` › *removes passwords, tokens, hashes and 2FA secrets* · `staff.test.ts` (invite token absent) |
| Overselling (even with a bug) | DB CHECK: `quantitySold + quantityHeld <= capacity`, under the conditional hold in §6. | `db-constraints.test.ts` › *can never sell or hold more than capacity* · `checkout.test.ts` › *50 buyers racing for the last 5 tickets: exactly 5 get a hold* |
| Negative or invalid money, invalid promos | CHECK constraints on amounts, NGN-only currency, percent 1–100, usage ≤ limit. | `db-constraints.test.ts` |
| Float rounding on money | Integer kobo helpers; basis points; decimal-string parsing. | `lib/money.test.ts` · `lib/utils.test.ts` (frontend) |

## 8. Secrets & supply chain

- Secrets only in `backend/.env` (git-ignored) locally, and in the host's secret store in production. Every variable
  is documented in `backend/.env.example` / `frontend/.env.example`. The frontend holds **no** secrets.
- **gitleaks** runs in CI on the full git history.
- `npm audit --audit-level=high` runs for both apps in CI; both currently report **0 vulnerabilities**. A transitive
  ReDoS in `effect` (Prisma CLI tooling, GHSA-7589-6fvf-x4pw) is fixed with an npm `overrides` entry; remove it
  once Prisma ships a fixed dependency (DECISIONS.md D-31). **Dependabot** covers `backend/`, `frontend/` and GitHub
  Actions. Lockfiles (`package-lock.json`) are committed in each app.
- Dependency **install scripts are allow-listed** (`allowScripts` in `backend/package.json`). Only Prisma, esbuild
  and the embedded-Postgres binaries may run theirs; install-time telemetry is denied. Upgrades ask for review again
  (DECISIONS.md D-30).
- Review every new dependency in its PR.

### Rotating secrets

| Secret | How to rotate | Effect |
|---|---|---|
| `JWT_ACCESS_SECRET` | Set a new value and redeploy | All access tokens are invalid; clients silently refresh (refresh cookies still work) |
| `HASH_PEPPER` | Set a new value and redeploy | Pending OTP codes stop working (ask guests to request a new code); message-log lookups restart |
| `DATA_ENCRYPTION_KEY` | **Plan first**: TOTP secrets are encrypted with it. Re-encrypt with a migration script, or ask Owner/Admins to re-enrol 2FA | Without re-encryption, staff 2FA stops working |
| Refresh tokens | `POST /api/v1/auth/logout-all` (self) or staff → revoke sessions (Owner) | Immediate sign-out |
| Database password | Rotate at Neon/Supabase, update `DATABASE_URL` | Brief restart |
| `CLOUDINARY_API_SECRET` | Regenerate in the Cloudinary console, update the API env and redeploy | Upload signatures issued with the old secret stop working (admins retry the upload) |
| `PAYSTACK_SECRET_KEY` / `PAYSTACK_PUBLIC_KEY` | Paystack dashboard → Settings → API Keys & Webhooks → generate new keys; update the API env and redeploy | Webhooks are signed with the new key from then on; checkouts started before the switch still complete |
| `TICKET_SIGNING_KEY` | **Plan first**: every issued QR is signed with it. Only rotate if it leaked, then resend all tickets for upcoming events (admin → order → Resend) | QRs signed with the old key stop scanning |
| `WHATSAPP_ACCESS_TOKEN` | Meta Business → System users → generate a new token; update the API env | Messages fail (and retry) until the new token is set |
| `RESEND_API_KEY` | Resend dashboard → API keys → create a new key, delete the old one | Same as above, for email |
| `WHATSAPP_APP_SECRET` | Meta for Developers → app → App settings → Basic → Reset; update the API env | Receipts and STOP replies are refused until the new secret is set (Meta retries for days) |
| `WHATSAPP_VERIFY_TOKEN` | Set a new random value and save the webhook again in Meta | None for messages already flowing |
| `RESEND_WEBHOOK_SECRET` | Resend → Webhooks → roll the signing secret; update the API env | Receipts are refused until then (Resend retries) |
| `TERMII_API_KEY` | Termii dashboard → API settings → regenerate; update the API env | SMS fail until then |

## 9. Infrastructure checklist (production)

- [ ] **Least-privilege database user** for the app. It must **not** be a superuser or table owner (the audit-log
      guard relies on this). Run migrations with a separate owner role. Example:
      ```sql
      CREATE ROLE sns_app LOGIN PASSWORD '…';
      GRANT CONNECT ON DATABASE sns TO sns_app;
      GRANT USAGE ON SCHEMA public TO sns_app;
      GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO sns_app;
      GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO sns_app;
      REVOKE UPDATE, DELETE, TRUNCATE ON "AuditLog" FROM sns_app;   -- belt and braces with the trigger
      ```
- [ ] Database and Redis not publicly reachable (private networking / IP allowlist). Docker binds to 127.0.0.1 locally.
- [ ] Cloudflare in front of the domain (WAF + DDoS); `TRUST_PROXY` set to the number of proxies.
- [ ] Encrypted daily database backups, and a **tested restore** (record the date of the last test here: `____`).
- [ ] Sentry DSN configured. No PII is sent: `dataCollection` turns off user info, cookies, headers, bodies and
      query strings, and `beforeSend` strips cookies and auth headers.
- [ ] `HOST_ALERT_PHONE` set to the host's WhatsApp number.
- [ ] SPF, DKIM and DMARC (`p=reject`) on the sending domain (Resend shows the DNS records to add).
- [ ] Paystack webhook URL set to `https://<api domain>/api/v1/webhooks/paystack` (live **and** test mode), and
      `PAYSTACK_WEBHOOK_IPS` set to Paystack's published IPs if nothing in front of the API rewrites the client IP.
- [ ] WhatsApp webhook set to `https://<api domain>/api/v1/webhooks/whatsapp` (field **messages**) and Resend webhook to
      `https://<api domain>/api/v1/webhooks/resend`. Send STOP from a test phone and check it in Admin → Audience.
- [ ] A real `TICKET_SIGNING_KEY` (command in `backend/.env.example`) kept only in the host's secret store.

### Host account checklist (Section 3A.3)
Most real "hacks" are someone stealing the host's own logins.
- [ ] Turn on 2FA for the host's **WhatsApp, Instagram, email, Paystack, Vercel, Render/Railway, Cloudinary, Neon/Supabase and domain registrar** accounts.
- [ ] Verify the WhatsApp Business account. Add "SNS only sells tickets on [yourdomain.com] or this WhatsApp number" to the WhatsApp profile (the site footer already says this). Once all sales go through online checkout and the host stops taking bank transfers, also add "we never ask you to pay into a personal account" (DECISIONS.md D-37).
- [ ] In Paystack, turn on 2FA for every team member and give staff the lowest Paystack role they need.
- [ ] Register common look-alike domains if affordable.
- [ ] Keep the 2FA recovery codes from the SNS admin somewhere offline.

## 10. Incident checklist

1. **Contain:** pause sales for the affected event (admin → event → **Pause sales**, or
   `POST /api/v1/admin/events/:id/pause-sales`); revoke sessions (Owner → staff →
   revoke sessions, or `logout-all`); disable compromised staff accounts.
2. **Rotate** affected secrets (table above), plus Paystack and WhatsApp keys if exposed.
   For payment problems, open admin → Orders → status **Flagged** and check each one against the Paystack dashboard.
3. **Investigate:** export the audit log and security events (`GET /api/v1/audit`, `/api/v1/audit/security-events`);
   check Sentry.
4. **Notify** affected buyers and, where personal data is involved, the Nigeria Data Protection Commission as the
   NDPA 2023 requires (within 72 hours of becoming aware of a breach that's likely to risk people's rights).
5. **Fix and verify**: add a regression test for the hole, then record the incident and lessons here.
