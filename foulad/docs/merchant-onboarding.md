# Merchant onboarding, identity and business verification

Status: **deployed to production on 2026-11-29** (commit d4d8deaf32, Railway deployment 62c957e6). Production
acceptance: `tools/e2e/onboarding-prod-acceptance.mjs` 10/10 (test identities only). Full lifecycle, review, expiry and
commercial lock: `tools/e2e/onboarding-acceptance.mjs` 26/26 (local; needs Platform Admin and date changes).
Not operational in production: merchant SMS phone verification (Core-sent SMS, ADR 0018, off until authorized),
automatic Sijilat lookups (manual-only), public registration (invitation-only).

Base URL: `https://api.sedra.one/sedra/app`. The legacy `/foulad/app` paths stay valid. Errors use the usual
envelope `{ ok: false, status: "error", error: { code, message, details: { reason, ... }, user_message } }`.
Apps should branch on `details.reason`. All changes are additive: no existing field changed name, type or meaning.

## Principles

- Core enforces every rule, whatever the channel (Sedra app, websites, API, MCP, POS, devices).
- Sedra owns identity. Firebase only proves control of a phone number and can be replaced (`PhoneVerifier`).
- Four separate things: signing in, verifying a phone number, creating a business, and verifying the business.
- Business verification is free, including manual review.
- Existing businesses are never interrupted silently (see Transition policy).

## 1. Account routing: `GET /me` (additive `routing` object)

`status`, `experience` and every existing field are unchanged. `businesses[]` gains `verification_status`,
`can_transact` and `commercial_reason`.

| `routing.route` | Meaning | App action |
| --- | --- | --- |
| `platform_admin` | Platform Admin | Admin experience |
| `merchant` / `choose_business` | One business / several | Open the business, or the business picker |
| `verify_phone` | A verified mobile is needed (to create a business, or for staff when enforced) | Phone verification screen |
| `pending_invitation` | Team invitations addressed to this email (`pending_invitations[]`) | Accept (sign-in accepts them), or enter a code |
| `onboarding` | Eligible to create a business | Start registration |
| `onboarding_resume` | A saved registration exists (`onboarding`) | Resume the draft |
| `invitation_required` | Registration is invitation-only and no invitation was redeemed | Enter a registration invitation code |
| `application_pending` | Legacy waiting-list application | Show its status |
| `not_eligible` | See `reasons[]` (for example `free_business_limit_reached`) | Explain; never a logout dead end |

Other fields: `phone` (`verified`, `phone_masked`, `country`, `verified_at`, `provider`),
`phone_required { create_business, merchant_access }`, `registration_mode`, `pending_invitations[]`,
`onboarding` (draft), `pending_verification[]`, `incomplete_onboarding`, `reasons[]`, `eligibility`.

## 2. Phone verification and sign-in

| Endpoint | Body | Notes |
| --- | --- | --- |
| `GET /auth/phone/config` | `country?`, `locale?` (query) | Merchant phone `status` (off, test_only, production), countries, reCAPTCHA Enterprise site key, App Check requirement and `app_check.web` (public Firebase web app values for App Check only). No Firebase Auth configuration. Public. |
| `POST /auth/phone/start` | `phone`, `country?`, `locale?`, `recaptcha: { token, assessment_token, version, client }` + header `X-Firebase-AppCheck` | Core sends the 6-digit code (ADR 0018): the same flow, limits and global SMS budget as shopper phone sign-in. Returns `verification_id`. Public. |
| `POST /auth/phone/verify` | `verification_id`, `code`, `device_name?` (+ `X-Firebase-AppCheck`) | Merchant sign-in with the code Core sent. The account that owns this verified number signs in. Otherwise a new account is created with the number already verified. |
| `POST /auth/phone` | `provider: "sedra"` with the `/auth/phone/verify` body; `provider: "dev"` or `"firebase"` for fictional test numbers only | Older form of the same sign-in, kept for existing clients. A Firebase token for a real number gets 409 `phone_flow_required`. |
| `POST /auth/email/start` | `email`, `locale?` | 6-digit email code for merchant accounts. Its code store is separate from shoppers'. |
| `POST /auth/email/verify` | `email`, `code`, `device_name?` | Signs in to the account with this verified email, or creates one. |
| `GET /me/phone` | – | Masked number, history, `required`, `providers`, `test_numbers_only`. |
| `POST /me/phone` | `provider: "sedra"`, `verification_id`, `code` (+ `X-Firebase-AppCheck`) | Verifies a number for the signed-in account (Apple, Google or email). The same call changes the number: only the NEW number is verified. A change signs out the account's other sessions, sends a security notification and is audited. |

Core-sent SMS (provider `sedra`, ADR 0018). Core checks, in this order:
- the country allowlist (BH, SA, AE, KW, QA, OM);
- App Check (web and iOS app ids);
- its own reCAPTCHA Enterprise assessment;
- per-number and per-IP limits;
- the project's ONE SMS budget, shared with shopper phone sign-in.

Core then asks Firebase to send the code. It checks the code with Firebase and verifies the returned token:
signature, project, a recent confirmation, one-time use, and the number.

Provider `firebase` (an ID token the client obtained from Firebase itself) is accepted for fictional test numbers
only. A real number answers 409 `phone_flow_required`, because a client-side send would skip Core's limits.

Core also enforces:
- at most 5 failed attempts per account in 15 minutes;
- at most 5 number changes per day;
- per-IP rate limits.

Numbers are stored in E.164 (libphonenumber) and are always masked in responses.

Error reasons (plus the phone OTP reasons of ADR 0018 for `sedra`, e.g. `invalid_code`, `code_expired`, `sms_daily_limit_reached`,
`phone_country_not_supported`, `captcha_failed`, `app_check_required`): `provider_not_configured`, `token_required`,
`invalid_token`, `not_phone_token`, `phone_flow_required`,
`verification_too_old`, `token_reused`, `too_many_attempts`, `phone_in_use` (409: the number is verified on
another account), `too_many_changes`, `invalid_phone`, `not_a_mobile_number`, `test_numbers_only`.

Developer provider (`provider: "dev"`, `secret`, `phone`): for automated tests only. It accepts only fictional
numbers `+1 NXX 555-01XX`, in every environment.

Shopper accounts are unchanged. Phone stays optional for customers.

### Existing customer becomes a merchant

`POST /me/customer-account { customer_token }` links the signed-in merchant account to the person's Sedra shopping
account (`/sedra/customer` token). It needs proof of both accounts and links one to one. `GET /me/customer-account`
shows the link. Reasons: `invalid_customer_token`, `customer_already_linked`, `account_already_linked`. Signing in to
the merchant app with the same verified email (Apple, Google or email code) also reaches the same merchant account.

## 3. Self-service registration

| Endpoint | Purpose |
| --- | --- |
| `GET /onboarding/countries` (no sign-in) | Supported countries, licence types (`cr`, `sijili`, `other_licence`), activities, `registration_mode` |
| `GET /onboarding` | `eligibility` (all reasons) and `application` (draft, status, `retryable`, `error`) |
| `POST /onboarding/draft` | Merge into the draft: `personal { first_name, last_name }`, `business { name, name_ar, industry, country, currency_code, timezone, default_locale, activities[], licence_type, registration_number, branch_number }`, `step` |
| `POST /onboarding/draft/abandon` | Discard the draft |
| `POST /onboarding/invitation { code }` | Redeem a merchant registration invitation (`SDR-R-…`) |
| `POST /onboarding/registry-lookup` | `{ country, licence_type, registration_number, branch_number? }` (see 5) |
| `POST /onboarding/provision` | Header `Idempotency-Key` (8-128). Body `{ accept_terms: { version: "2026-11-29", accepted: true }, declarations?: { information_accurate: true }, application_id? }` |

Eligibility reasons: `phone_verification_required`, `email_verification_required`, `registration_invitation_required` (invitation_only mode only),
`free_business_limit_reached`, `free_plan_not_configured`, `free_plan_not_free`, `registration_unavailable`.
`eligibility.free_businesses { used, limit }` and `free_plan { code, name, card_required: false }` come from the
subscription catalog.

The provision response is one of:
- `{ status: "provisioned", replayed, application, business { tenant_id, handle, name, currency_code, timezone, website_url, role, is_test_business, publishable_key } }`
- `{ status: "provisioning" }`: another attempt is running. Poll `GET /onboarding`. After 2 minutes the attempt shows `status: "failed"`, `error.code: "provisioning_timeout"`, `retryable: true`, and the client retries with the same key.

Other errors: `idempotency_key_required`, `idempotency_conflict` (same key, different request), `terms_not_accepted`,
`no_draft`, `draft_incomplete` (`missing[]`), `draft_abandoned`, and 403 with `reasons[]` when not eligible.

Provisioning is idempotent and recoverable step by step. It creates:
- the business and tenant
- the storefront sales channel and publishable key
- the stock location and Bahrain shipping
- owner membership
- the free plan (`settings.plan_code`) and a complimentary billing account with no card
- the modules for the chosen activities, plus every available module the plan includes (marketplace operation only when chosen)
- cash on delivery, on by default when the business sells physical products; bank transfer stays off until the owner enters bank details
- the `sedra.one/<address>` website address
- the verification record, prefilled from the registry when a CR was entered
- the setup checklist

Businesses created by test identities (reserved test emails, fictional numbers) are marked as test businesses.

Rules:
- Existing owners of a real business may register more businesses in invitation-only mode, within the free limit.
- One identity can own several businesses. Each has its own subscription, verification, finances, inventory and permissions.

## 4. Country configuration (Platform Admin)

`GET /admin/onboarding/policy` returns the current policy, the phone provider status and the change history.
`POST /admin/onboarding/policy { key, value, reason }` changes one setting:

| key | Default | Meaning |
| --- | --- | --- |
| `registration_mode` | `public` | Public self-service registration (owner decision 2026-12-05). `invitation_only` needs a registration invitation. |
| `free_business_limit` | 1 | Free businesses per verified account |
| `free_plan_code` | `start` | The free Start package. Must be an active commercial plan without prices. It is never silently paid. |
| `phone_requirement` | `onboarding_only` | `off`, `onboarding_only` or `enforced` (all merchant staff). Applies only while real phone numbers can be verified (`phone_production_ready` and a production provider); until then a proven sign-in email (Apple, Google or email) is required instead (`email_verification_required`). |
| `verification_enforcement` | `new_businesses` | `off`, `new_businesses` (self-service registrations) or `all` |
| `legacy_verification_deadline` | null | Grace date for existing businesses when enforcement is `all` |
| `phone_production_ready` | false | Owner confirms real SMS verification works. Needs a production provider. |
| `countries` | Bahrain | Licence types (number pattern, branch, registry), activities (modules, documents, registry keywords), documents (formats, retention), authority documents per role, `expiry_grace_days` (0 unless the law permits more), `expiry_notice_days`, currency, timezone, locale |

Adding a GCC country is configuration only.

## 5. Sedra Business Registry

`POST /onboarding/registry-lookup` returns `outcome`, `records[]`, `source { provider, name, url, mode }`,
`fetched_at`, `cached` and `message`. Each record has `registration_number`, `branch_number`, `name_en`,
`name_ar`, `status`, `registered_at`, `expires_at`, `legal_entity_type`, `activities[]`, `address` and
`official_reference`.

| outcome | Meaning |
| --- | --- |
| `found` | One record per branch (several when no branch was given) |
| `not_found` | Not in the official registry |
| `unavailable` | Registry error. Retry later, or continue with manual review. |
| `manual_only` | No authorized automated access. The Sedra team checks the documents. `source.url` links to the official site. |

Lookups are on demand, cached (found 24 h, not found 1 h, errors 5 min), limited to 30 per account per hour, and
attributed to their source. Sedra never copies the registry.

**Bahrain (Sijilat) status: `manual_only`.** Research on 2026-11-29 found no official Sijilat API, no CR open dataset
on data.gov.bh, and no published third-party integration programme. The Sijilat public search is a website for
people. The only automated route seen is the website's private backend, reverse-engineered by a third-party
prototype. That is not authorized access, and Sedra does not use it. Sijilat.io and other paid aggregators are not
used (owner decision). Business verification for Bahrain runs on documents with free manual review.
Approved read-only lookup reference (owner): **CR 138139, Foulad Trading W.L.L**. No branch is assumed. Edge's API defaults to branch 1 and lists any other branches.
Edge result on 2026-11-29 (QA, within the free allowance; nothing was approved from it):
- **138139:** "FOULAD TRADING W.L.L" / "فولاد للتجارة ذ.م.م", With Limited Liability Company, branch 1 only, registered 2020-05-06, **expiry 2026-05-06, status "Deactivated for Not Renewing the CR"** (normalized: expired).
  Activities: 107-1 Manufacture of other food products (workshop), 8292-2 Packaging of food, 469-1 General trade, 461 Trading on a fee or contract basis or auctions, 4791 Retail sale via Internet.
  Under the current rules, this registration would fail the `registration_active` check until it is renewed.
  **Owner confirmed on 2026-11-29 that the CR is deactivated.** Edge's status matched reality: the first
  owner-verified accuracy check of the provider.

Earlier lookups that used wrong reference numbers (different companies, not Edge errors):
- 136137: "FAAZ DESIGN LINES W.L.L", deactivated, expired 15/01/2023.
- 136138: "BARCELONA CUSTOMS CLEARANCE", cancelled.
Edge returns dates as DD/MM/YYYY; Core converts them to ISO dates and never guesses a date it cannot parse.
Unblocking needs the owner to ask MOIC/iGA (see Owner setup). Once access is granted, set
`SEDRA_REGISTRY_BH_SIJILAT=authorized` and implement `fetchRegistration`. Nothing else changes.

Fixture numbers `9900001`-`9900099` resolve to fictional data (test registry). This works only outside production,
or with `SEDRA_TEST_REGISTRY=1`, and never verifies a real business.

### Registry providers (2026-11-29 assessment; owner decision pending)

Providers are chosen per registry, in order, by policy `registry_providers`. The default is
`{ bh_sijilat: { providers: ["sijilat_direct","edge_bh","manual"], daily_limit: 0, monthly_unit_budget: 0 } }`.
With a zero budget, every lookup is `manual_only`. A provider is used only when it is enabled (keys plus owner
approval) and within the daily limit of live calls and the monthly unit budget. Cached results don't count against
either. When a limit is reached, the response carries `limited_by` and falls back to manual review. Nothing buys
credits or subscriptions automatically. Usage is shown at `GET /sedra/app/admin/registry/usage`: calls today and
this month, units used, and the provider balance where it is free to check.

| Provider | Free allowance | Paid | API | Terms that matter | Status |
| --- | --- | --- | --- | --- | --- |
| Direct Sijilat (MOIC) | n/a | n/a | No published API for third parties | Unofficial wrappers on GitHub copy the website's anonymous client (embedded HMAC key, hard-coded AES passphrase); not authorized | Slot ready (`SEDRA_REGISTRY_BH_SIJILAT=authorized`) once MOIC/iGA grant access |
| Edge (edge.bh) | 500 credits, one time, no card (the homepage also says "50") | $8 per 1,000 credits; CR lookup costs 10 credits (about $0.80); plans $39/month or $348/year for 10k credits/month, with overage | `GET https://api.edge.bh/api/v1/services/cr/bh/lookup/{cr}?branch=&lang=`, Bearer key; free `/credits/balance`. Returns names, status, dates, activities (ISIC4), address, shareholders, authorized signatories, branches | s.7 forbids providing access to third parties without Edge's **written consent**; s.9 no accuracy guarantee; s.14 excludes liability for reliance on its data; no stated MOIC partnership; the blog's sample API differs from the official docs | Adapter implemented and tested with a mock; **off** (`SEDRA_REGISTRY_EDGE=enabled` + `EDGE_API_KEY` + a budget) |
| Sijilat.io | None found | From $79/month billed yearly (250 queries/day); API access on the $299/month plan (public pricing) | Not public | Terms not readable (site TLS error to our fetcher) | Slot registered; **cannot be enabled** until a subscription is approved and its API and terms are reviewed |
| Manual review | Always | Free | – | – | Active |

**Who triggers paid live lookups.** Policy `registry_live_lookups` (default `reviewers_only`): live calls to a paid
provider happen only for Platform Admin or QA reviewer decisions and the scheduled expiry recheck. Merchants
(onboarding pre-fill, verification details) get a cached result or `manual_only` with
`limited_by: ["live_lookups:reviewers_only"]`, so self-service registration never spends provider credits. Setting
`everyone` needs owner authorization. Test identities and test businesses never make a paid call, not even for reviewer
decisions or scheduled rechecks: they get a cached result or `manual_only` with
`limited_by: ["test_identity:no_paid_lookups"]` (additive value).

**Test businesses and payments.** A test business can only use sandbox payment accounts, permanently: a live account
is refused with 403 `test_business_sandbox_only` (additive reason; checked before `live_payments_not_authorized`).

**Approval re-checks the registry.** When a licence type has a registry, approving runs a fresh, live,
authoritative lookup:
- If the registry shows the registration expired, deactivated or cancelled, approval fails with 409 `registration_not_active`.
- If the registry has no record of it, approval fails with 409 `registration_not_found`.
- If the provider is unavailable or over budget and the last authoritative record showed it not active, approval
  fails with 409 `renewal_not_evidenced`.
Documents and manual review can never override negative registry evidence. When the registry shows the registration
active, its expiry date takes precedence over a date entered by the reviewer. Renewal is restored automatically only
from authoritative registry data (scheduled recheck).

Accuracy: none of the providers is the official register, and all of them disclaim accuracy. So registry data only
pre-fills details and checks status, expiry and activities. Authority to represent the business is still checked
from documents unless a source proves it.

Owner decisions:
1. Use Edge's 500 free credits for a PoC trial (about 50 lookups)? This first needs Edge's written consent for use
   inside Sedra, and someone creating an Edge account.
2. Set a daily limit and monthly budget before enabling it.
3. Ask MOIC/iGA for authorized direct access.

## 6. Business verification

| Endpoint | Who | Purpose |
| --- | --- | --- |
| `GET /businesses/{t}/verification` | team | `status`, `checks{}`, `requirements[]` (dynamic documents), `missing_documents`, `blocking_checks`, `can_submit`, `editable`, `info_request`, `decision`, `licence_expires_at`, `grace_until`, `documents[]` (metadata), `history[]`, `commercial`, `official_registry_url`, `fee: 0` |
| `POST /businesses/{t}/verification` | owner | `country?`, `licence_type`, `registration_number`, `branch_number?`, `legal_name_en/ar?`, `authority_role` (`owner_or_partner`, `authorized_signatory`, `authorized_representative`), `accept_declaration: true`. Runs a registry lookup to prefill details. |
| `POST /businesses/{t}/verification/documents` | owner | `{ requirement_key, data_base64, filename? }`: PDF, JPEG or PNG, 5 MB. Encrypted at rest (AES-256-GCM). Replaces the previous upload. |
| `POST /businesses/{t}/verification/documents/{id}/link` | owner | 5-minute signed link (`GET /verification-documents/{token}`, private, no-store, sandboxed) |
| `POST /businesses/{t}/verification/submit` | owner | Submit or resubmit. `verification_incomplete` (`blocking_checks`, `missing_documents`). |

Lifecycle:
`not_started → in_progress → submitted → (verified | under_review → verified | info_required | rejected)`, then
`verified → expiring_soon → expired` (with a grace period if configured), and `suspended | revoked → reinstate`.

Checks: `licence_details`, `licence_valid`, `registration_active`, `activities_licensed`, `authority`,
`declaration`. Each is `pass`, `fail`, `manual` or `pending`.

Automatic approval needs every check to pass on AUTHORIZED registry data. Authority passes only when the registry
lists the applicant's verified mobile as an owner, partner or signatory. A lookup alone never proves authority.

Documents are requested only for checks that did not pass automatically:
- the licence certificate
- authority documents for the declared role
- documents required by the chosen activities
- anything a reviewer requests

A registration that another business already holds or is verifying (same country, number and branch) always goes to
manual review, with `claimed_by_other_business` recorded in the evidence. Documents are never available to
storefronts or MCP.

## 7. Commercial readiness and the commercial lock

Paid-cart exemption: the lock (and suspension) applies to starting payments and orders, not to finishing one already paid. A cart whose payment session is `captured`, or `authorized` on an online gateway (not the offline or system-default provider), still completes into an order at `/complete`; unpaid carts and every other entry point stay refused (see `storefront.md`).

`GET /businesses/{t}/setup` returns `items[]`, each with `key`, `title`, `state` (`done`, `todo`,
`not_applicable` or `blocked`), `required`, `detail` and `target { screen, capability? }`. It also returns
`ready_to_transact`, `commercial`, `next_actions[]`, `completed` and `applicable`. There is no stored percentage.
Item keys:
- `business_created`
- `products_configured`
- `services_configured`
- `website_customized`
- `delivery_locations`
- `booking_locations`
- `payment_methods`
- `business_verification`
- `website_published`
- `ready_to_transact`

`commercial` (also in `/me` and in the verification response) is
`{ can_transact, reason, verification_status, grace_until, enforcement }`. `reason` is one of: `verified`,
`licence_grace_period`, `business_not_verified`, `licence_expired`, `verification_suspended`,
`verification_revoked`, `test_business`, `enforcement_off`, `existing_business_transition`, and (additive, 2026-12-16) `business_suspended` (the business's `tenant.status` is not `active`; checked first, whatever the verification says).

When `can_transact` is false, the platform refuses with 403 `reason: business_not_verified` (or the specific
reason) and `code: business_not_commercially_active`. This applies to:
- store cart completion and payment-session creation (own website and marketplace, checking every merchant in a marketplace cart)
- manual, API and MCP orders (`orders.create`)
- booking holds (website and marketplace)
- vending devices

Everything else keeps working: catalog, website editing and publishing, settings, existing orders, fulfilment,
refunds, customers and reports.

QA: a preview test checkout completes only when every payment session is a sandbox provider. The client-set marker
alone is not enough. Test businesses are exempt unless `settings.verification_gate_test` is true (set automatically
for businesses created by test identities).

## 8. Invitations

Team invitations are unchanged: email auto-accept on sign-in, or `POST /invitations/redeem { code }`. They now
return reasons: `invalid_code`, `invitation_expired`, `invitation_revoked`, `invitation_used`,
`invitation_already_redeemed`. Codes can be redeemed by any signed-in account, which is needed for Apple "Hide my
email", so "wrong account" applies only to registration invitations.

Registration invitations (Platform Admin):
- `GET` / `POST /admin/onboarding/invitations { email?, phone_e164?, note?, days? }`. The code is shown once.
- `POST /admin/onboarding/invitations/{id}/revoke`.

## 9. Platform Admin review

| Endpoint | Purpose |
| --- | --- |
| `GET /admin/verifications?status=a,b&country&q&limit&offset` | Queue (default: submitted, under_review, info_required), with `counts` per status |
| `GET /admin/verifications/{t}` | Everything, including evidence, superseded documents and reviewer ids |
| `POST /admin/verifications/{t}/decide` | `decision`: `start_review`, `approve` (needs `licence_expires_at` unless known), `reject` (needs `reason`), `request_info` (`documents[]`, `message`), `suspend`, `revoke` (needs `reason`), `reinstate`. Optional `document_reviews[]`. |
| `POST /admin/verifications/{t}/documents/{id}/link` | Reviewer document link (5 minutes) |
| `POST /admin/onboarding/expiry/run` | Run expiry processing now (it also runs daily at 06:00 Bahrain time) |
| `GET /admin/onboarding/compatibility` | Read-only audit of existing businesses and staff against the new rules |

Every decision records the reviewer, time, reason and evidence in the verification history and the audit log, and
notifies the owner and managers.

## 10. Notifications

`type: "business_verification"`, with data:
- `tenant_id`
- `status`
- `deep_link: "sedra://business/{tenant}/verification"`
- `route: "business.verification"`
- `days_left?`, `grace_until?`

Statuses that notify: verified, info_required, rejected, expiring_soon, expired, suspended, revoked, under_review.
Reviewers receive `type: "verification_review"` (`sedra://admin/verifications/{tenant}`). Owners receive
`type: "onboarding"` (`sedra://business/{tenant}/setup`) when a business is created, and
`type: "account_security"` when a phone number changes.

## 11. Public badge

- `GET /store/sedra/verification` (publishable key)
- `GET /sedra/sites/verification/{address}`

Both return `{ verification: { verified, status, badge { label { en, ar } }, legal_name { en, ar }, licence { type, reference }, country, last_verified_at, official_registry_url, storefront_name } }`.

The badge is computed live, so themes and AI customization cannot change it. The storefront name can differ from
the legal name. No documents, people, contacts or notes are returned.

## 12. AI and MCP

- `business.setup.status` (read): the setup checklist and readiness.
- `business.verification.status` (read): status, checks and needed document types. It never returns document contents, links or file names.

Human-only, documented in `mcp-coverage.ts` (`HUMAN_ONLY_ONBOARDING` and route exemptions):
- phone verification
- identity and authority proof
- documents
- legal declarations and terms
- verification submission and decisions
- registration policy

## Transition policy (existing businesses)

- `verification_enforcement = new_businesses` (default): existing businesses keep selling. Only self-service
  registrations need verification before their first sale.
- `phone_requirement = onboarding_only` (default): staff are not blocked until the app ships phone verification.
- To include existing businesses later:
  1. Run `GET /admin/onboarding/compatibility`.
  2. Notify the businesses.
  3. Set `legacy_verification_deadline` at least 30 days ahead.
  4. Set `verification_enforcement = all`.

  Before the deadline nothing changes. After it, unverified businesses pause new sales only.
- Set `phone_requirement = enforced` only after the audit shows no real staff without a verified phone.

## Owner setup (exact)

1. **Firebase (Spark, free).**
   - Create (or reuse) the Firebase project and enable the Phone sign-in provider.
   - Add the iOS app (bundle id) and the APNs auth key for silent verification.
   - Add test phone numbers under Authentication > Sign-in method > Phone > "Phone numbers for testing". Give them to Sedra-Apple privately, never in chat.
   - Set Railway variables: `FIREBASE_PROJECT_ID=<project id>` and `SEDRA_PHONE_VERIFICATION=1`.
   - Do not upgrade to Blaze or enable paid SMS without approval.
2. **Production phone verification** (optional for registration since 2026-12-05): once real SMS delivery is approved
   and tested, set `SEDRA_PHONE_PRODUCTION=1`, then `phone_production_ready = true`. From then on the phone requirement
   applies; before that, registration uses a proven sign-in email. Registration is public by default.
3. **Free plan:** make sure the catalog has an active default plan without prices (or set `free_plan_code`).
4. **Licence grace period:** keep `expiry_grace_days = 0` unless Bahraini law permits trading after CR expiry. Confirm with counsel.
5. **Sijilat access:** ask MOIC (Sijilat) and/or iGA whether an authorized integration for CR verification by
   third-party platforms exists (eGovernment API/GSX). Until then verification is manual and free.
6. **Merchant terms:** publish the merchant terms that `accept_terms.version = "2026-11-29"` refers to.
