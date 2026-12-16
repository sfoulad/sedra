# Shopper sign-in: production readiness (Google, Apple, email code, phone)

Status: readiness plan, 2026-11-30 (lane AP1, PR #78). Nothing here has been enabled. No secrets in this file.
Owner steps: [owner-auth-setup-checklist.md](owner-auth-setup-checklist.md). Phone OTP is lane PH1
(`feat/shopper-phone-otp`, stacked on #78) and its owner steps are in `owner-auth-setup-checklist-firebase.md`.

Owner decisions (2026-11-30), as they bear on this plan:

1. Cloudflare email sending within the included monthly allowance; DMARC monitor-only first, with SPF and DKIM.
2. Google and Apple shopper sign-in approved; one consolidated owner checklist.
3. Firebase phone sign-in stays disabled in production (Blaze and production SMS only after billing setup and
   end-to-end validation; built in lane PH1).
4. Core reports exactly which methods are operational, test-only or disabled; nobody sees an unavailable method as
   active.
5. Email verification has strong abuse protection, rate limits and a configurable sending limit.
6. Google, Apple and email work on Sedra-hosted storefronts, custom domains and native apps, without losing order
   history. No production activation before each method's security and end-to-end validation passes.

## 1. Production today (read 2026-11-30)

`GET https://api.sedra.one/sedra/customer/auth/providers` returned `{"phone":true,"email":false,"apple":false,"google":false}`
before #78. After #78 it returns all four `false`, with `methods.phone.status = "test_only"`.

Railway `sedra-backend` variable **names** present (values not read): `APPLE_AUDIENCES`, `GOOGLE_AUDIENCES`,
`FIREBASE_PROJECT_ID`, `FIREBASE_WEB_API_KEY`, `FIREBASE_AUTH_DOMAIN`, `CUSTOMER_PHONE_SIGNIN`, `REDIS_URL` (so the
cache and the locking module are Redis-backed, which the limits below rely on). Absent: every `CUSTOMER_GOOGLE_*`,
`CUSTOMER_APPLE_*`, `APPLE_TEAM_ID`, `SEDRA_EMAIL_*`, `CLOUDFLARE_EMAIL_*`, `RESEND_API_KEY`, `SEDRA_PHONE_*`.

DNS of `sedra.one`: SPF `v=spf1 include:_spf.mx.cloudflare.net ~all`, MX on Cloudflare Email Routing, no DMARC
record (CORE-042 A2), no sending DKIM.

## 2. How Core reports availability (decision 4)

`GET /sedra/customer/auth/providers` (also under `/foulad`), public:

- `email`, `apple`, `google`, `phone` (booleans): **offer this method to shoppers.** True only when the method is in
  production. A local development or test process also offers test-only methods so they can be exercised.
- `methods.<method>`: `{ available, production, status, proves, reason? }`.
  - `available`: Core accepts the method (configured). QA validation uses this, by direct URL or API.
  - `production`: email, Google and Apple are production as soon as they are configured (email: a sending provider;
    Google and Apple: the client id is present and listed in the audience). Enable by default (owner directive
    2026-12-05): the former `SEDRA_EMAIL_PRODUCTION`, `SEDRA_GOOGLE_PRODUCTION` and `SEDRA_APPLE_PRODUCTION` switches
    are ignored. Phone keeps `SEDRA_PHONE_PRODUCTION` and the SMS safeguards (ADR 0018).
  - `status`: `production` (operational), `test_only` or `off` (disabled).
  - `reason` when not production: `not_configured` (Apple, Google), `development_log_only` (email without a
    sending provider), `test_numbers_only` and `sms_not_activated` (phone), `monthly_limit_reached`.
    `awaiting_validation` is no longer reported.
  - `proves`: `email` or `phone`.

Phone (lane PH1, ADR 0018): `available` from its configuration; `production` needs `SEDRA_PHONE_PRODUCTION` AND
the server key AND the platform admin's SMS activation with limits above zero (reason `sms_not_activated` otherwise).

| Reader | Reads | Effect |
| --- | --- | --- |
| Storefront (`sedra.one/account`, stores, custom domains) | the booleans (`src/sign-in-methods.ts`) | shows only offered methods; a failed call shows none (the old `{ email: true }` fallback is gone) |
| Checkout policy (Core) | `liveSignInMethods()` = offered methods | a test-only phone no longer makes `sign_in_available` true |
| Merchant sign-in (`GET /sedra/app/auth/providers`) | `email.available` = offered email | email codes hidden from merchants and MCP until switched on |
| Sedra iOS app (`sfoulad/sedra-ios` main `31085c9`) | only `/sedra/app/auth/providers` `providers[]` (Apple, Google) and `/me/phone` `providers` | no shopper sign-in yet (future); never read the shopper booleans, so the `phone` change has no effect there |

## 3. Per method

### 3.1 Email code

Configuration: `SEDRA_EMAIL_PROVIDER=cloudflare`, `CLOUDFLARE_EMAIL_ACCOUNT_ID`, `CLOUDFLARE_EMAIL_API_TOKEN` (secret),
`SEDRA_EMAIL_FROM=Sedra <no-reply@sedra.one>`, email codes are on once configured (no approval switch). (`auth-configuration.md`
in PR #49 uses older names; the code reads these.)

Limits and abuse protection (`lib/foulad/email-code-limits.ts`, `lib/foulad/email-budget.ts`, shared cache and Redis
locks):

| Limit | Default | Variable | On reaching it |
| --- | --- | --- | --- |
| Per IP, all addresses | 20 codes a day | `SEDRA_EMAIL_IP_DAILY_LIMIT` | `429 ip_daily_limit` |
| Per (address, IP) | 5 codes an hour | - | `429 address_hourly_limit` |
| Per address, all IPs | 20 codes a day | - | `429 address_daily_limit`, platform alert |
| Shopper codes per day | 120 | `SEDRA_EMAIL_DAILY_BUDGET` | `429 daily_budget_reached`, platform alert |
| Merchant codes per day (reserved) | 30 | `SEDRA_EMAIL_APP_DAILY_BUDGET` | same |
| All email per month (period starts on `SEDRA_EMAIL_BILLING_DAY`, default 1) | 2,500 | `SEDRA_EMAIL_MONTHLY_BUDGET` | alert at 80%; at the cap `503 email_temporarily_unavailable` and email reported `off` (`monthly_limit_reached`) until next month |
| Attempts per code | 5, counted before comparing, serialized per address | - | code deleted |
| Wrong codes per (address, IP) | 15 a day | - | `429 too_many_attempts` from that IP only |
| Wrong codes per address, all IPs | 30 a day | - | platform alert only (no lockout) |

Also: one code per address per 30 s, and route limits of 10 starts and 20 verifies a minute per IP (per process).
Every lockout is `429 rate_limited` with `reason: too_many_attempts` on both send and verify, and the message says
another method still works. Responses do not reveal whether an address has an account.

Worst case for a distributed guesser: 20 codes x 5 attempts = 100 guesses a day per address (about 1 in 10,000).

IP attribution (`client-ip.ts`): the MCP gateway and the storefront Workers send the person's IP signed (HMAC with
their own secrets, `MCP_GATEWAY_SHARED_SECRET` and `SEDRA_STOREFRONT_IP_SECRET`, 60-second window). Core trusts nothing
unsigned: without a valid signature it uses the address it sees (the right-most `x-forwarded-for` entry), which for a
Worker is its Cloudflare egress address. The same verified IP feeds the per-minute route limits. The storefront secret
is a prerequisite for sending email codes in production (owner checklist 4.1).

Fail closed: when the shared cache (Redis) or its lock fails, sending limits and the monthly budget refuse with
`503 email_temporarily_unavailable` and alert, instead of counting in one process's memory.

Remaining risk: requests from many IPs can fill an address's daily cap (20 codes). The owner can still get codes from
a connection that verified a code for that address in the last 30 days, or use another sign-in method; the platform is
alerted.

### 3.2 Google and 3.3 Apple

The existing web client and Services ID are used: one registration each for every Sedra web surface. Owner steps are
in the checklist. They are on as soon as they are configured; the former production switches are ignored.

### 3.4 Custom store domains

No store domain is ever registered with Google or Apple. Providers return only to `api.sedra.one`, the callback goes
to `sedra.one/account`, and the visitor reaches the store through the store handoff (`sedra.one/account/authorize` →
one-time PKCE code bound to the store host → `<store>/account/sso`). This is the right path: Google forbids
wildcard redirect URIs and Apple allows at most 100 website URLs. Known limit: the customer token a store receives is
valid on every store (not audience-bound).

### 3.5 Phone (Firebase)

Off in production (decision 3); built in lane PH1. Already in #78:

- the Firebase token must have been confirmed within 10 minutes;
- one atomic use per token, shared with merchant `/me/phone`;
- each phone sign-in records `phone_e164`, `phone_verified_at`, `phone_production` and `phone_test_number` on the
  method;
- `customerHasVerifiedPhone` trusts only production verifications of real numbers;
- a read-only deploy audit (`migration-scripts/shopper-phone-identities-audit.ts`) counts existing phone identities.

Lane PH1 (ADR 0018, `adr/0018-shopper-phone-otp.md`): Core sends every shopper SMS itself (`phone/start`,
`phone/verify`) within enforced limits (daily and monthly budget, per number, IP and device, cooldown, circuit
breaker), for the six Gulf countries only, with App Check and reCAPTCHA Enterprise. Platform-admin controls are
under `/admin/sedra/shopper-phone`. A real number's Firebase token is no longer accepted on `id-token`. Owner steps:
`owner-auth-setup-checklist-firebase.md`.

## 4. Cost

| Item | Cost | Source (read 2026-11-30) |
| --- | --- | --- |
| Cloudflare Email Sending | 3,000 emails a month included in Workers Paid (already paid), then $0.35 per 1,000. Sedra caps at 2,500 a month: $0 | [pricing](https://developers.cloudflare.com/email-service/platform/pricing/) |
| Google, Apple sign-in | $0 | - |
| Firebase phone SMS (lane PH1) | Blaze required; per SMS: Bahrain 0.04, UAE 0.09, Oman 0.11, Saudi Arabia 0.18, Qatar 0.19, Kuwait 0.22 USD; "The first ten SMS that you send per day are not billed." | [Identity Platform pricing](https://cloud.google.com/identity-platform/pricing), [Firebase pricing](https://firebase.google.com/pricing), [Auth limits](https://firebase.google.com/docs/auth/limits) (updated 2026-11-20) |

## 5. Validation plan (decision 6), before each production switch

QA identities only:

- reserved test addresses with the QA credential, and dedicated QA Google and Apple accounts owned by Sedra;
- the designated QA test businesses;
- the custom domain of a QA business.

No real shopper data. Each check is pass or fail. All must pass, and be recorded, before Sedra asks the owner for a
switch.

### 5.0 Preconditions

| Id | Check | Pass |
| --- | --- | --- |
| P0 | Storefront IP secret set (owner checklist 4.1) | with a low test `SEDRA_EMAIL_IP_DAILY_LIMIT`, two QA devices on different networks signing in through the same storefront each reach the per-IP limit separately (one does not block the other) |
| P1 | #60 (linking policy), #73 amended for decision 2, #77 (account linking) merged and deployed | merged commits on `foulad/main`, deployed version shows them |
| P2 | Providers endpoint before validation | all booleans false; `methods.<m>.reason = awaiting_validation` for the method under test |
| P3 | Storefront sign-in page, merchant page, checkout policy | method not shown; `sign_in_available` unchanged |

### 5.1 Per method and channel

Run these for each method M in email code, Google and Apple, through its direct URL or API while the switch is off.

| Id | Channel | Check | Pass |
| --- | --- | --- | --- |
| V1 | `sedra.one/account` | new QA identity signs in | account created; English and Arabic pages; email arrives within 60 s, not in spam, headers `spf=pass dkim=pass dmarc=pass` (email) |
| V2 | Sedra-hosted store `sedra.one/<qa-store>` | sign in, then return to the store through the handoff | lands signed in on the store; cart preserved |
| V3 | QA custom domain | same as V2 | lands signed in on the custom domain; nothing registered for that domain at Google or Apple |
| V4 | Native app (API, as the app will call it; the iOS shopper UI is future) | `POST /sedra/customer/auth/id-token` (Google, Apple) or `email/start` and `verify` | customer token; `/store` routes work |
| V5 | Existing customer keeps history | a QA customer with past orders (password account) links M from its account page (#77: recent sign-in, same browser binding) | same `customer_id`, orders still listed, no new account, audit `customer.sign_in_methods.link` |
| V6 | No silent merge | M with an address already held by another account, unproven | `409 link_required` (#60); nothing created or merged |
| V7 | Identity in use | link an M identity that belongs to another QA account | `409 identity_in_use`, audited |
| V8 | Same person, app and web (Google, Apple) | the QA Apple or Google account used in the iOS app signs in on the web | same Sedra customer (same `sub`) |
| V9 | Checkout at a business requiring sign-in | a QA shopper signed in with M checks out | allowed only with a proven email (#73) |
| V10 | Turn off | unset the variable | `false`, `status off`, button gone within one deploy |

### 5.2 Security and abuse

These checks run on email codes.

| Id | Check | Pass |
| --- | --- | --- |
| S1 | Concurrency: 200 parallel wrong codes for one QA address | at most 5 compared; the right code then fails (`code_expired`) |
| S2 | Wrong codes from IP A, then a code requested and used from IP B | B succeeds |
| S3 | Limits: per IP, per address, daily budget (low test values in a QA run) | the documented `429` reasons; platform alert received |
| S4 | Monthly cap (low test value) | alert at 80%; `503 email_temporarily_unavailable`; providers shows email `off`, `monthly_limit_reached` |
| S5 | Enumeration | identical responses and timing class for known and unknown addresses |
| S6 | OAuth state | reused or forged `state`, expired state, wrong provider | sign-in fails, nothing created |
| S7 | Google and Apple nonce | token replay with another nonce | refused |
| S8 | Open redirect | `return_to` outside `*.sedra.one`; handoff host not a known store | ignored or refused |

## 6. Enablement order

1. Email code. DMARC must be at `p=none` first, then two weeks of reports before tightening.
2. Google.
3. Apple.
4. Phone (lane PH1, after Blaze, SMS limits and validation).
