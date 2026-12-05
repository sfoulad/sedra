# Sedra production capability registry

This is the one authoritative record of what Sedra can do in production today and what keeps each capability
off. Where another document gives a different production status, this page wins; correct the other document.

- **Source:** the code on `foulad/main` at `c527c61878`, the `sedra-backend` Railway variables and the Cloudflare
  Worker settings, all read on 2026-12-03. Database settings (platform settings, policies, plans, per-business
  activations) were not read; rows that depend on them say so.
- **Update it** in the same pull request as any change to a switch, gate or default it describes, and after the owner
  changes a production switch.
- **Activation:** ON (serving real businesses) · OFF · QA-only (test businesses and QA contexts only) ·
  Sandbox-only · Per-business (a database setting or plan per business).
- **Safe now:** non-financial, no missing credential, no spend, not public merchant registration and no pending owner
  validation step in the code's own runbook.
- Paths are relative to `foulad/apps/backend/src/lib/foulad/` unless they name another app.

## 1. Customer authentication

Owner requirement (2026-12-03): mobile number with a one-time code, Google and Apple are the production customer
sign-in methods on every storefront, the marketplace, custom domains, account pages and checkout. They are not
QA-only features. Guest checkout is a per-merchant preference; sign-in is required by default under v2.

| Capability | Built | Production | Gate (file:line) | Credentials | Spend | Safe now |
| --- | --- | --- | --- | --- | --- | --- |
| Customer authentication v2 (one sign-in experience, ADR 0019) | yes | **QA-only** (`SEDRA_CUSTOMER_AUTH_V2=qa`) | `customer-auth-v2.ts:39,57,66`. `1` = everywhere; `qa` = test businesses and QA contexts; anything else = off | none | none | **No.** With `1` and no live method, every sign-in-required checkout closes (`checkout-policy.ts:49,165`). Switch to `1` after a method is live and the G1 guest-checkout review is done (section 11) |
| Google sign-in | yes | **Not in production** (`awaiting_validation`); works in QA contexts | `customer-auth-status.ts:54,64`: `SEDRA_GOOGLE_PRODUCTION` unset | client id, secret, `GOOGLE_AUDIENCES`: set | none | No: one real sign-in by a person first (`owner-auth-setup-checklist.md` §1, §5), then the owner sets the switch |
| Apple sign-in | yes | **Not in production** (`awaiting_validation`); works in QA contexts | `customer-auth-status.ts:53,63`: `SEDRA_APPLE_PRODUCTION` unset | services id, key, key id, team id, `APPLE_AUDIENCES`: set | none | No: as Google (§2, §5) |
| Mobile number with a one-time code (shoppers) | yes | **Firebase test numbers only** | `customer-auth-status.ts:67`, `shopper-phone/flow.ts:63-78,145-148`. Needs all of: `SEDRA_PHONE_PRODUCTION=1` (unset), `SEDRA_STOREFRONT_IP_SECRET` 32+ chars (unset), platform setting `shopper_phone_sms.sms_enabled` (default off, `settings.ts:88,124-139`), key lockdown `locked` (`shopper-phone/key-probe.ts:49-57`) | server key, web reCAPTCHA key, App Check ids: set. `SEDRA_PHONE_RECAPTCHA_IOS_SITE_KEY`, `FIREBASE_IOS_API_KEY`: unset | SMS (Firebase Blaze), capped 25/day, 500/month | No: Blaze, a real-device test and the owner switch |
| Signed shopper IP from the storefront Workers | yes | OFF | `apps/storefront/src/client-ip.ts:18`; backend `client-ip.ts:51,118`. Without it every shopper shares the Worker's IP for rate limits | `SEDRA_STOREFRONT_IP_SECRET` on Railway and 4 Workers: unset | none | **Yes**, owner generates and sets it (section 11, step 1) |
| Customer email codes | yes | OFF (`not_configured`); retired under v2 | `email.ts:33-38,100`; `customer-auth-v2.ts:114` | no email provider | email | No |
| Phone counted as a sign-in method for non-v2 checkout | partial | never for real businesses | code constant `PHONE_SIGN_IN_ON_WEB = false` (`checkout-policy.ts:58`) | none | none | Obsolete once v2 is `1` (v2 ignores it); no separate change needed |
| Customer sessions (30/90-day), account claim | yes | QA-only (follow v2) | `customer-session.ts:20`; `customer-claim.ts:51,125` | none | none | With v2 |
| Inactive-account lifecycle job | yes | inert | `jobs/customer-lifecycle.ts:14`; `customer-lifecycle.ts:104,106` (needs v2 `1` and email) | email provider | email | No |
| Account linking, central account and saved addresses | yes | ON | `customer-auth.ts:93`; `address/core.ts:323` | `COOKIE_SECRET`: set | none | already on |
| Checkout sign-in panel on every theme (PR #201) | yes | not yet deployed; shows only under v2 | `apps/storefront/src/index.tsx` (`CheckoutSignIn`) | none | none | Ships with #201; visible to real businesses when v2 is `1` |

## 2. Storefronts, publishing and domains

| Capability | Built | Production | Gate | Credentials | Spend | Safe now |
| --- | --- | --- | --- | --- | --- | --- |
| Storefront Workers (`sedra-sites`, `foulad-os-store-foulad`, `-market`, `-midad`) | yes | ON | Separate deploy: `.github/workflows/foulad-storefront-deploy.yml`, manual dispatch with reviewer | Worker vars set; `SEDRA_STOREFRONT_IP_SECRET` missing (section 1) | none | already on |
| sedra.one/&lt;address&gt; website addresses | yes | ON | `api/foulad/sites/resolve/route.ts:25-30`; site Worker → `sedra-sites` | none | none | already on |
| Draft, preview, publish, rollback, scheduled publish, themes | yes | Per-business | plan entitlement `features.website_publishing` (`website.ts:251-257`; `theme-store.ts:136`); the `development` default plan grants it | none | none | already available |
| Published-theme status (`published_theme_id`, PR #199) | yes | merging | `capabilities/intelligence.ts` | none | none | Ships with #199 |
| Custom domains | partial | **OFF** (ownership check only) | `edge.ts:11`, `website.ts:455,535-538`: `CLOUDFLARE_SAAS_ZONE_ID`, `CLOUDFLARE_SAAS_API_TOKEN` unset | Cloudflare zone id and API token (SSL, Workers Routes, DNS edit) | free to 100 hostnames | No: missing credentials |
| `name.sedra.one` via `domains.add` | yes | effectively OFF (marked verified, never served) | `website.ts:485-505` | none | none | No: contradicts the 2026-11-29 decision (paths for merchants); to be closed |
| "Demonstration store with sample data" footer | yes | Per-business | `apps/storefront/src/views.tsx:370` unless `settings.demo_data === false` | none | none | Shown live on market.sedra.one; owner to confirm whether that store is still demonstration data |
| Storefront edge health probe | yes | OFF | `apps/storefront/src/edge-probe.ts:67,94`; cron and KV commented out in `wrangler.jsonc` | KV namespace, Worker secret | small | No: awaits owner confirmation |
| Merchant legal page templates | partial | documentation only | `docs/merchant/legal-templates/*.json`, applied by no code | none | none | n/a |

## 3. Checkout, orders, VAT and inventory

| Capability | Built | Production | Gate | Spend | Safe now |
| --- | --- | --- | --- | --- | --- |
| Cart, checkout, completion guards, commercial lock | yes | ON | `workflows/hooks/complete-cart-guards.ts:25-63`; policy `verification_enforcement` default `new_businesses` (`onboarding/policy.ts:94`) | none | already on |
| Guest checkout policy | yes | guest allowed by default; merchant-configurable under v2 (PR #202) | `checkout-policy.ts:60-62,208`; `SEDRA_SIGN_IN_REQUIRED_DEFAULT` unset | none | already on |
| Delivery address enforcement | yes | `warn` | policy `delivery_address_enforcement` (`onboarding/policy.ts:111`) | none | No: stays `warn` until clients send structured addresses |
| Orders, preparation states, manual orders, customer cancel and return requests | yes | ON | `order-preparation.ts`; `capabilities/orders-manage.ts:52`; `customer-requests.ts` | none | already on |
| VAT (`tp_sedra_vat`) | yes | Per-business, default not registered | `vat.ts:33-38`; owner-only VAT route | none | already available. Stale-tax correction ships with PR #200 |
| Inventory, stock, promotions | yes | ON | module `commerce.physical` | none | already on |
| Catalog image sizes | yes | ON | `catalog-images.ts:182-183` | small R2 | already on |

## 4. Payments and money

| Capability | Built | Production | Gate | Spend | Safe now |
| --- | --- | --- | --- | --- | --- |
| Offline payments (cash, bank transfer, card terminal: record, refund, reverse, receipts) | yes | Per-business | `settings.offline_payments.<method>.enabled` (`offline-payments.ts:57-60`) | no money through Sedra | already available; the only way a real business takes orders today |
| Sedra sandbox provider | yes | **Sandbox-only, test businesses** (permanent) | `sandbox-only.ts:27-42,63-66`; `onboarding/commercial-gate.ts:67-76` | none | by design |
| Live gateway charges (D18) | yes | **OFF** | `SEDRA_LIVE_PAYMENTS_ENABLED=1`, tenant id in `SEDRA_LIVE_PAYMENTS_BUSINESSES`, `SEDRA_LIVE_PAYMENT_MAX` (all unset; `live-payments.ts:20-69`); BHD only; platform-admin account activation (`merchant-payments.ts:183-186`) | real money | **No.** Also gated on the payment amount mismatch correction (V2) |
| Tap, CrediMax | partial (pending verification) | sandbox on test businesses; live OFF | `payment-providers.ts:57-70,95-108` | real money | No |
| BENEFIT | partial (inquiry unconfirmed, refunds unsupported) | sandbox on test businesses; live closed in code | `gateways/benefit.ts:104-106,123` (`live: false`) | real money | No |
| Refunds | yes | ON with approval | `capabilities/orders.ts:237-265` | only on live | already on |
| Reconciliation | yes (read-only) | ON | `reconciliation.ts:14-16` | none | already on |
| Vendor payout recording | yes | OFF | `SEDRA_PAYOUTS_ENABLED` unset (`api/foulad/app/admin/marketplace/vendor-orders/[id]/settle/route.ts:13`) | financial | No: owner decision 2026-11-29 |
| Sedra platform billing | partial (no billing provider) | Sandbox-only | `BILLING_MODE = "sandbox"` (`billing.ts:20`) | yes | No |

## 5. Reservations

| Capability | Built | Production | Gate | Spend | Safe now |
| --- | --- | --- | --- | --- | --- |
| Services, staff, schedules, holds, bookings, check-in, reports | yes | ON | none | none | already on |
| Online booking deposits | yes | effectively OFF for real businesses | `booking/engine.ts:197` refuses the sandbox; no live gateway | real money | No (financial). Offline recording works |
| Booking payment sign-in | yes | QA-only (follows v2) | `booking/payment-sign-in.ts:30-31` | none | With v2 |

## 6. Workforce, Living Office, workspace and AI

| Capability | Built | Production | Gate | Spend | Safe now |
| --- | --- | --- | --- | --- | --- |
| Business Workspace (memory, brief, assignments, reviews) | yes | ON | `SEDRA_BUSINESS_WORKSPACE=1` (`feature-flags.ts:18-19`) | none | already on. AI connections made before it was on need re-consent for `memory:*` |
| Campaigns and Commerce Calendar | yes | ON | `SEDRA_CAMPAIGNS=1` (`feature-flags.ts:84-85`) | none | already on |
| Living Workforce (7 deterministic skills) | yes | **OFF** | `SEDRA_LIVING_WORKFORCE=0` (`capabilities/workforce.ts:20`; `jobs/living-workforce.ts:13`; `workforce/engine.ts:428,461,495`) | **none**: no model call by default (`ai_assist` off, `skills/daily-briefing.ts:30`), and any AI step is blocked by the native-AI gates | Technically yes, but **owner approval required**: switched off after the 2026-12-02 qa-shop validation, re-enabling needs separate owner approval. New businesses then get all 7 skills on (`provision.ts:184-185`); existing businesses through the admin Workforce tab |
| Living Office (feed, assignments, AI run start) | yes | ON, **per business** | `SEDRA_LIVING_OFFICE=1`; build gate on the deployed SHA (`native-ai/control.ts:86-106`); per-business activation with Sedra-Apple build confirmation (min build 11, `control.ts:51-59`) and owner approval (`native-ai/admin.ts:127-158`) | none | Per business, owner approval |
| Native AI (Sedra product intelligence on Claude) | yes | **OFF** | `SEDRA_NATIVE_AI` unset (`control.ts:161`); database switch, allow-list, office activation and verified credits (`control.ts:196-206`); `ANTHROPIC_API_KEY` unset (`providers/claude.ts:58-62`) | Claude tokens | No: paid AI |
| Native AI owner controls | yes | ON | `SEDRA_OWNER_ACTOR_IDS` set (`native-ai/admin.ts:126`) | none | already on |
| On-device Apple Foundation Models routing | yes | ON (always on-device today) | `capabilities/apple-fm.ts:80-90` | none | already on |

## 7. Notifications

| Capability | Built | Production | Gate | Spend | Safe now |
| --- | --- | --- | --- | --- | --- |
| Push (APNs) and in-app inbox, merchants and staff | yes | ON | all four `APNS_*` set (`push.ts:42-44`); test-business events reach QA users only | none | already on |
| Email (sign-in codes, recovery, lifecycle notices) | yes | **OFF** | no provider: `RESEND_API_KEY` / `CLOUDFLARE_EMAIL_*` unset (`email.ts:33-38,100`); production also needs `SEDRA_EMAIL_PRODUCTION` | email | No: missing credential |
| Shopper order and booking emails, SMS notifications | **not built** | n/a | `jobs/booking-reminders.ts:9` | n/a | n/a |

## 8. Customers, marketplace and merchant administration

| Capability | Built | Production | Gate | Spend | Safe now |
| --- | --- | --- | --- | --- | --- |
| Customer list, notes, search | yes | ON | none | none | already on |
| Marketplace, vendors, participation listings | yes | Per-business | entitlements `modules.marketplace`, `features.marketplace_participation`; test and real never mix (`participation.ts:46,48`) | none | already available |
| Team members, invitations, roles | yes | ON | `limits.staff`; no invitation email is sent (`capabilities/marketplace.ts:183-218`) | none | already on |
| Platform admin and Medusa admin at `/app` | yes | ON | `platformAdminGuard` (`api/middlewares.ts:257`) | none | already on |
| Approvals, audit, human-only operations, MCP gateway and AI connections | yes | ON | `pipeline.ts:109`; gateway Worker `foulad-os-mcp` | none | already on. Email-code sign-in on the authorize page fails (no email provider) |
| Public merchant registration | yes | **CLOSED** | database policies: `registration_mode` default `invitation_only`, `phone_requirement` default `onboarding_only`, `free_plan_code` default null (`onboarding/policy.ts:86-92,174-180`); `SEDRA_PHONE_VERIFICATION` unset (`onboarding/phone.ts:52,98`) | SMS | **No**: public registration needs owner authorization. Today a real business is created only by a super admin approving a waiting-list application |
| Business verification, Edge registry lookups | yes | ON for reviewers within the budget | `onboarding/business-registry.ts:111,203-206,266-268`; `EDGE_API_KEY` set; policy `registry_providers.bh_sijilat` limits | paid Edge credits | No widening without the owner |
| Official BH address locator | yes | OFF | `SEDRA_BH_LOCATOR`, `BH_LOCATOR_TOKEN` unset (`address/core.ts:152`) | government token | No |
| Devices and vending | partial (simulated) | Per-business (preview) | `devices.ts:164` always records `pp_sedra_sandbox` | depends on terminal | No: no hardware validation, and real vending sales would be reported as sandbox |

## 9. Reporting and platform

| Capability | Built | Production | Gate | Safe now |
| --- | --- | --- | --- | --- |
| Sales, finance, expenses, inventory, booking reports | yes | ON | `SEDRA_REPORT_MAX_ORDERS` (default 20,000) is a performance limit | already on |
| Media library and uploads | yes | ON | `MEDIA_INGEST_URL`, `MEDIA_INGEST_TOKEN` set; `limits.media_storage_mb` default 500 | already on |
| Nightly encrypted backups | yes | ON | `BACKUP_*` set (`backup.ts:10-12`) | already on |

## 10. Permanent controls (never "test mode" to remove)

- Test-business isolation: sandbox payments only for test businesses, live payments never for them, test and real
  marketplace participation never mixed, test-business events only to QA users, QA links verified by Core.
- QA identities and the QA auth secret (`SEDRA_QA_AUTH_SECRET_SHA256`), `SEDRA_TEST_REGISTRY` off in production.
- Live money: BHD only, business allow-list, per-charge cap, platform-admin account activation, an audit row before
  each charge.
- AI as proposer for money and sensitive actions; human-only operations; owner-only widening of AI spend.

## 11. Owner actions to reach full production

In order. None of these can be done by an engineering session.

1. **Signed shopper IP.** Generate one random value of 32+ characters and set it as `SEDRA_STOREFRONT_IP_SECRET` on
   Railway (`sedra-backend`) and as a secret on the Workers `sedra-sites`, `foulad-os-store-foulad`,
   `foulad-os-store-market` and `foulad-os-store-midad`. No spend.
2. **Google and Apple.** One real sign-in each by a person on a QA business, then set `SEDRA_GOOGLE_PRODUCTION=1` and
   `SEDRA_APPLE_PRODUCTION=1` on Railway (`owner-auth-setup-checklist.md` §1, §2, §5). No spend.
3. **G1 guest-checkout review.** Confirm, for every business with guest checkout enabled, that it is the merchant's
   intended policy.
4. **Customer authentication v2 everywhere.** After steps 2 and 3, set `SEDRA_CUSTOMER_AUTH_V2=1`.
5. **Mobile number.** Firebase Blaze with a budget alert, SMS region Bahrain only, remove the Identity Toolkit API
   from every client key and add `FIREBASE_IOS_API_KEY` and `SEDRA_PHONE_RECAPTCHA_IOS_SITE_KEY`, a real-device test,
   then `SEDRA_PHONE_PRODUCTION=1` and platform SMS activation (`docs/owner-auth-setup-checklist-firebase.md`).
   Spends SMS, capped by Core.
6. **Living Workforce.** Decide whether to set `SEDRA_LIVING_WORKFORCE=1` (no spend), then apply the defaults to
   existing businesses in the admin Workforce tab.
7. **Living Office.** Sedra-Apple build confirmation and per-business owner approval.
8. **Email provider.** Cloudflare Email or Resend credentials, then `SEDRA_EMAIL_PRODUCTION`. Spends within the plan
   allowance.
9. **Custom domains.** `CLOUDFLARE_SAAS_ZONE_ID` and `CLOUDFLARE_SAAS_API_TOKEN`.
10. **Live payments.** Merchant gateway accounts and keys, the V2 amount-mismatch correction, then the D18 switches.
11. **Native AI.** A Claude Console workspace, `ANTHROPIC_API_KEY`, verified credits, `SEDRA_NATIVE_AI=enabled`.
12. **Public merchant registration.** Only after step 5 and the owner's authorization.

## Known technical limitations

- Merchant (non-platform) users cannot use the core Medusa Admin screens; they use the Sedra app and API.
- Backend rate limiting is per process; it needs Redis before scaling out to more instances.
- Marketplace commission is calculated on line value before order-level discounts; payouts are reported, not
  transferred.
- Multi-step Sedra writes (product, tenant link, inventory) run sequentially after the core workflow and fail closed.
- ACP and UCP are not implemented (see `agentic-commerce.md`).
