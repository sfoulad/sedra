# Subscription lifecycle API (contract v1)

Status: new, 2026-12-05, sandbox only. Consumers: the Sedra app (Apple), AI assistants through MCP, Platform Admin.
Core owns the lifecycle; clients never decide a plan, a price or a date. Commercial engine slice B. Packages, prices
and trials come from the [commercial catalogue](commercial-catalogue.md).

## Owner decisions in force

- Apple In-App Purchases are **not** the primary billing model. The engine is provider-independent. **Tap is the primary
  provider**; Apple stays a normalizer/adapter for App Store compliance. Nothing is rebuilt to switch.
- **Production subscription charging is off.** One code constant, `SUBSCRIPTION_CHARGING_LIVE = false`
  (`src/lib/foulad/subscriptions/charging-guard.ts`), with no environment flag, setting or admin switch. Real charging
  starts only after sandbox acceptance is complete, as a reviewed change to that one line. A unit test fails if the value
  changes. While it is false, every path that would take real money (Tap live, Apple production, manual invoicing, a
  live-flagged event) refuses with `403 forbidden`, `details.reason: subscription_charging_not_enabled`, before anything is
  created, changed or recorded. The public catalogue keeps `billing_live: false`. With `SEDRA_BILLING_TAP_MODE=sandbox`
  and a sandbox key the whole flow works end to end with no real money; those accounts, invoices and ledger rows are
  mode `sandbox`.
- Falling back from a paid plan (trial end, unpaid grace end, cancellation) lands on the free **Start** package with status
  `complimentary` (not `suspended`), so the business keeps working. Over-limit data is never deleted (see "No data is
  deleted").

## States and transitions

Status values: `trialing`, `active`, `past_due`, `complimentary` (free package), plus the legacy `suspended`/`cancelled`
set by Platform Admin. Accounts whose `provider` is null are legacy, admin-managed accounts: the lifecycle and the daily job
never touch them.

| From | Event | To |
| --- | --- | --- |
| any (no trial used for that plan) | owner chooses a plan with a trial | `trialing` (ends after `offer.trial_days`) |
| `trialing` | trial end | `complimentary` on Start |
| `trialing` / `complimentary` | owner buys (Tap paid) | `active`, period from the purchase |
| `active` | period end, renewal charged | `active`, next period |
| `active` | renewal charge fails / `payment_failed` | `past_due`, `grace_ends_at = now + offer.grace_days` |
| `past_due` | payment succeeds (retry or pay link) | `active` |
| `past_due` | grace ends unpaid | `complimentary` on Start |
| `active` | owner cancels | stays `active` with `cancel_at_period_end`; at period end `complimentary` |
| `active` | upgrade | applies now (prorated charge) |
| `active` | downgrade or cycle change to a cheaper plan | `scheduled_change` applied at period end |

One trial per business per plan code (`trials_used`). Enterprise (`offer.contact_sales`) cannot be self-selected, and a
business already on Enterprise cannot change itself (`contact_sales_required`). Unknown plans are `plan_not_found`;
non-public, retired or unpriced plans are `plan_not_available`. Entitlements change **only** through `assignPlan`; nothing
else writes the plan.

## No data is deleted

Downgrade, cancellation, grace expiry and fall back to Start change entitlements through `assignPlan` and nothing else.
They never delete or soft-delete products, orders, bookings, customers, media or any other row. Over-limit data stays
readable and usable; new creates are refused by the existing limits (`plan_limit_reached`, see
[commercial catalog](../commercial-catalog.md)). Covered by an integration test that downgrades a business holding
data and asserts every row is still there.

## Provider interface

`BillingProvider` (`src/lib/foulad/subscriptions/providers/types.ts`): `id`, `invoicing` (`sedra` or `provider`), `live`,
`startPurchase(account, plan, cycle, opts)` returning an instruction (`applied`, `storekit`, `redirect`, `manual`), and
`normalizeEvent(raw, verifier)` returning a normalized `SubscriptionEvent` (`purchased`, `renewed`, `plan_changed`,
`payment_failed`, `recovered`, `cancel_requested`, `expired`, `refunded`). No provider makes a network call on its own.

| Provider | Role | Notes |
| --- | --- | --- |
| `tap` | primary | hosted first charge, saved-method renewals, webhook; sandbox end to end; live refused by the guard |
| `apple` | compliance adapter | App Store Server Notifications v2 normalizer; JWS verified by an injected `AppleVerifier`; production environment refused by the guard. No public Apple webhook route yet (TODO: add when Apple IAP is finalized; until then nothing receives Apple notifications). `appAccountToken` is a reversible mapping of the business id to a UUID |
| `sandbox` | internal | applies at once, moves no money, auto-renews in sandbox only |
| `manual` | internal | refused by the guard |

`available_providers` lists `tap` first, then `apple`, `sandbox`, `manual`, each with `id`, `invoicing`, `live` (always
false while the guard is off) and `available` (usable right now).

`applySubscriptionEvent` is idempotent on the unique (`provider`, `provider_event_id`) of the append-only
`foulad_billing_subscription_event` table. The business is resolved from the subscription binding first, else from the
provider-signed event's business; a disagreement, or a business bound to a different subscription of that provider, is
refused. The business is never taken from a client request.

## Tap flow (platform billing)

Sedra's own Tap account, separate from merchant gateways. Configuration, names only:
`SEDRA_BILLING_TAP_SECRET_KEY` and `SEDRA_BILLING_TAP_MODE` (`sandbox` | `live`). Every request goes through an injectable
transport; tests use a fake, and nothing contacts Tap in tests. The Tap account manager must enable Save Card.

1. **First purchase** (customer-initiated): Sedra creates an invoice (`kind: initial`, VAT as configured by
   `SEDRA_BILLING_TAX_RATE`, mode per account) and a Tap hosted charge with 3DS and `save_card=true`, metadata
   `{tenant_id, billing_account_id, invoice_id}`, and returns the payment URL. The plan changes only after the charge is
   **re-read from Tap** as CAPTURED with exactly the invoice's amount and currency and this invoice's ids. Sedra stores
   `customer_id`, `card_id` and `payment_agreement_id` (references only) as the saved method.
2. **Renewals** (merchant-initiated). Tap does not schedule renewals; Sedra's daily job (`advance-subscriptions`, 01:25
   UTC, a function of `now`) does. For each due business it creates the renewal invoice via the normal billing code, creates a
   single-use token (5 minute expiry) with `POST /v2/tokens` and `saved_card {card_id, customer_id}`, then charges with
   `source.id=token`, `customer_initiated=false` and `payment_agreement.id`. Success marks the invoice paid with method
   `tap` and `payment_reference` = the charge id.
3. **Failure**: `payment_failed`, status `past_due` with grace (`offer.grace_days`, 7 in the launch packages). Retries on
   days 1, 3 and 6 after the first failure (a 6 hour tolerance so a slightly early job still picks them up); a success
   recovers to `active`; grace end falls back to Start. A network error to Tap does not consume an attempt.
4. **BENEFIT and other non-reusable methods**: no automatic charge. The renewal produces an open invoice with a
   customer-initiated pay link (`open_invoice.payment_url`), the business pays it, and the webhook or the job settles it.
5. **Webhook** `POST /sedra/billing/webhooks/tap` (public, rate limited, not the merchant gateway webhook): the `hashstring`
   header (HMAC-SHA256 with the billing key over Tap's documented field string) is verified, the charge is **re-read** from
   Tap, and the business is taken from OUR stored invoice found through the charge's `metadata.invoice_id`. The payload's
   tenant, the charge's tenant and account, and the invoice's tenant and account must all agree, otherwise `403`
   `tenant_mismatch`. A bad hash is `401 invalid_signature`. Replays are no-ops (`result: replayed`). Refund notifications
   are re-read from Tap and reconciled to our refund record ("Refunds and credit notes"). A lost webhook is covered: the job re-reads pending hosted charges and settles captured ones, and voids unpaid
   purchase invoices after 7 days.
6. **No duplicates**: one invoice per account and period (unique period key), the Tap idempotency reference is
   `sub_<invoiceId>_<attempt>`, every business is handled under one per-business advisory lock (concurrent changes and
   webhooks are serialized), and a paid invoice is never charged again. Running the daily job twice never charges twice.

### Pending charges, stray captures and voids

- **One charge in flight at most.** Before any new attempt for an invoice, Sedra re-reads the invoice's last charge. Captured
  settles the invoice; still pending means no new attempt, no new token and no hosted page (renewals, and an upgrade submitted
  again or concurrently, return `change.action: "payment_pending"` with no instruction); failed and not yet counted is counted
  once. Retry days (1, 3, 6, with the 6 hour tolerance) apply only after a failed charge. A network error to Tap records
  nothing, and the next run repeats the same attempt under the same idempotency reference.
- **A capture that cannot be applied** (the invoice is already paid by another charge, void, or otherwise not open) is never a
  silent success: Sedra writes an alert to the audit log (`billing.subscription.charge_not_applied`, status `failed`, one per
  charge, visible in `operations.failed`) and refunds the whole charge through Tap (`POST /v2/refunds`, idempotent per charge
  id: `sub_refund_<charge_id>`). If Tap refuses the refund a second alert (`billing.subscription.refund_failed`) is written and
  the refund is retried when Tap redelivers the webhook. The webhook answers `result: duplicate_payment | invoice_not_open` with
  `refund: issued | failed`. Sandbox only today: the live path goes through the charging guard.
- **A capture that cannot be applied is refunded.** If a charge is captured after the business fell to Start (a pending charge
  that outlived the grace) and its plan change is not applied, the whole charge is refunded through the stray-refund path with an
  alert (`billing.subscription.charge_not_applied`) and the invoice reports `refunded_total`; webhook answer
  `result: paid, reason: plan_not_applied, refund: issued | failed`. A redelivered webhook never repeats the refund: a recorded
  refund (`billing.subscription.stray_charge_refunded`, once per charge) or Tap answering "already refunded" is success, not
  `refund_failed`.
- **No void under a pending charge.** An invoice is voided (plan switch, the 7 day cleanup of an unpaid hosted page) only after
  its charge is re-read: captured settles it instead; a merchant-initiated charge still pending blocks the void
  (`409 payment_in_progress`). The admin void (`POST /admin/billing/invoices/{id}/void`) goes through the same re-read when the
  invoice has a charge (`409 payment_in_progress`, or `409 invoice_settled` when the charge was captured). An unpaid hosted page may be voided; if it is paid later the capture is refunded as above.
- **Upgrade from `past_due`.** Proration needs an active, paid, unexpired period. A `past_due` business has nothing paid to
  credit, so its upgrade is a new purchase at the full price of the chosen plan and cycle for a new period starting at
  payment (`kind: initial`); the unpaid renewal invoice is voided (subject to the rule above).
- **Renewal invoices** use their own period key, `YYYY-MM-r`, so a legacy calendar-month invoice (`YYYY-MM`) can never
  collide with or block one.
- **Input checks.** Charge ids must match `^chg_[A-Za-z0-9_]+$` before anything is sent to Tap or read from a webhook
  (`400 invalid_charge_id`). `return_url` must be https on `sedra.one` or a subdomain, or on the host of a configured Sedra URL
  (`SEDRA_PUBLIC_API_URL`, `SEDRA_ACCOUNT_URL`); otherwise `400 invalid_return_url`.

### When the guard flips

When `SUBSCRIPTION_CHARGING_LIVE` becomes true (a reviewed code change), the internal sandbox stops being a provider:
`available_providers` lists it as `available: false`; `change` refuses `provider: "sandbox"`, and any requested provider that
is not available, with `403 provider_not_available`; the default provider is Tap and never falls back to the sandbox;
sandbox provider events are refused. Existing sandbox subscriptions end at their current period end: the daily job moves
them to Start (`complimentary`, transition `sandbox_ended`), unless the business has paid through Tap (its provider is `tap`).
No data is removed. Tests flip the guard with an injected override (`setChargingLiveOverrideForTests`) that exists only
under a test runner; there is no environment flag.

### Per-method `auto_renew_supported`

| Method | `auto_renew_supported` |
| --- | --- |
| card | true once Tap returned the saved card, the customer and the payment agreement |
| Apple Pay | **false by default**; true only when Tap returned both a `payment_agreement` id and a saved card id for the Apple Pay charge (`evidence` records which were present, never their values). The first real automatic Apple Pay renewal is **pending Tap sandbox confirmation** |
| BENEFIT | false, always |

When false, a renewal produces an open invoice with a customer-initiated pay link and `auto_renews` is false. The
subscription GET exposes `payment_method.auto_renew_supported`.

### Upgrade and proration

An upgrade applies now. Amount is a day-based proration on the invoice subtotal (VAT is added like every invoice):
`period_days` = whole days of the current paid period; `remaining_days` = whole days left rounded up (a started day counts).
Same cycle: `(new_price - old_price) x remaining_days / period_days`, the period is kept (invoice `kind: proration`).
Different cycle: a new period starts now at the new plan's full price less the unused credit of the old one,
`max(0, new_price - old_price x remaining_days / period_days)` (`kind: upgrade_new_period`). Rounded half up to the
currency's precision, decimal arithmetic only. The charge is made on the saved method at once; without one, or if it fails,
the business gets the hosted page. A zero amount applies at once without a charge. A downgrade is scheduled for the period
end and the next renewal is for the lower plan.

### Fees: estimated and actual

Tap's charge response has no fee or settlement fields, so Sedra does not read a fee from it. Every paid Tap subscription
invoice and its ledger row records `fee_source: "estimated"`, `fee_rate: "0.05"` (`TAP_BILLING_FEE_RATE`, an estimate and
clearly marked as one), `fee_amount` and `net_amount` (exact decimal strings, total minus fee). The actual fee arrives
through the reconciliation input `POST /sedra/app/admin/billing/fees/import` (platform admins, audited)
`{ "fees": [{ "charge_id", "fee_amount" }] }` from Tap's payout report or a manual import; it replaces the estimate keyed
by charge id (`fee_source: "provider"`, `fee_rate: null`). Idempotent: the same fee again changes nothing; unknown charges
are reported per row, not an error. The fee lives only in `foulad_billing_*`; merchant finance tables and merchant gateway
behaviour are untouched. Platform revenue reports show `fee_actual`, `fee_estimated`, `net_amount` and
`fees_are_estimated` per currency.

## App API (additive)

Base `/sedra/app/businesses/{tenant}`; the `/foulad/app/...` alias serves the same implementation. Errors use the standard
envelope with `details.reason` ([API contracts](../api.md)). Every write needs an `Idempotency-Key` header.

| Method | Path | Who | Notes |
| --- | --- | --- | --- |
| GET | `/subscription` | owner or manager | capability `subscription.get` |
| POST | `/subscription/change` | owner only | `{ plan_code, cycle: "monthly"\|"yearly", provider?, payer?: "card"\|"benefit", return_url? }`, capability `subscription.change` |
| POST | `/subscription/cancel` | owner only | `{}`, capability `subscription.cancel` |
| POST | `/sedra/billing/webhooks/tap` | public (hash verified) | described above |
| POST | `/sedra/app/admin/billing/fees/import` | platform admin | described above |

MCP parity: all three capabilities are registered. AI assistants only **propose** `subscription.change` and
`subscription.cancel` (an approval request that the owner decides in the Sedra app; it then runs as that person). Another
business's owner can neither read nor change this business.

### GET subscription

```json
{
  "plan": { "code": "pro", "version": 1, "name": "Pro" },
  "cycle": "monthly",
  "status": "active",
  "mode": "sandbox",
  "trial": { "ends_at": null, "used": { "pro": "2026-12-10T09:00:00.000Z" } },
  "current_period_start": "2026-12-10T09:00:00.000Z",
  "current_period_end": "2027-01-10T09:00:00.000Z",
  "grace_ends_at": null,
  "cancel_at_period_end": false,
  "scheduled_change": null,
  "provider": "tap",
  "payment_method": { "kind": "card", "brand": "VISA", "last4": "4242", "auto_renew_supported": true },
  "auto_renews": true,
  "open_invoice": null,
  "charging_live": false,
  "available_providers": [{ "id": "tap", "invoicing": "sedra", "live": false, "available": true }]
}
```

`scheduled_change` is `{ plan_code, cycle, effective_at }`. `open_invoice` is `{ id, number, kind, total, currency_code,
due_at, payment_url }` when a payment is waiting. `mode` is always `sandbox` while charging is off.

### POST subscription/change

Returns the same body plus `change`: `{ action, effective, instruction?, invoice_id?, replayed? }`.

- `action`: `trial_started`, `switched_to_free`, `scheduled`, `applied`, `resumed`, `noop`, `subscribed`, `upgraded`,
  `purchase_started`, `payment_pending` (a charge is in flight), `payment_settled`. `effective`: `now`, `period_end`, `requires_purchase`, `none`.
- A purchase through Tap returns `purchase_started` with `instruction: { kind: "redirect", url, invoice_id, charge_id }`;
  the app opens `url`. Nothing changes until Tap reports the charge paid. Re-sending the same request returns the same
  invoice; it never creates a second one.
- Replaying the same `Idempotency-Key` returns `change.replayed: true` and changes nothing.

### Reason codes

| `details.reason` | Status | Meaning |
| --- | --- | --- |
| `subscription_charging_not_enabled` | 403 | a real-money path was requested while charging is off |
| `contact_sales_required` | 403 | Enterprise cannot be self-selected or changed by the business |
| `plan_not_found` | 404 | unknown plan code |
| `plan_not_available` | 403/409 | plan is not public, retired, or has no price for that cycle |
| `nothing_to_cancel` | 409 | no paid subscription or trial to cancel |
| `provider_mismatch` | 403 | the event's provider differs from the business's subscription provider |
| `invalid_event` | 400 | a malformed or unsupported provider event |
| `invalid_signature` | 401 | Tap webhook hash does not match |
| `tenant_mismatch` | 403 | Tap webhook charge does not belong to the invoice's business |
| `tap_billing_not_configured`, `tap_billing_misconfigured` | 503 | Tap billing variables missing, or key and mode disagree |
| `tap_unavailable` | 503 | Tap could not be reached; try again |
| `tap_declined` | 409 | Tap declined the request |
| `payment_in_progress` | 409 | a charge for the business's invoice is still pending; try again shortly |
| `provider_not_available` | 403 | the requested provider is not available (the sandbox once charging is live) |
| `invalid_return_url` | 400 | `return_url` is not a Sedra address |
| `invalid_charge_id` | 400 | a malformed Tap charge id |

## Refunds and credit notes

`POST /sedra/app/admin/billing/invoices/{id}/refund` (alias `/foulad/app/...`), platform administrators only, audited,
`Idempotency-Key` header required (`400 idempotency_key_required`). Body `{ amount?, reason, end_subscription }`; without
`amount` the rest of the invoice is refunded. It never exceeds the paid amount less earlier refunds (`409 refund_exceeds_paid`,
`details: { requested, refundable }`; `409 nothing_to_refund`). Same key and body replays the stored result; the same key with
another body is `409 idempotency_conflict`.

- Sandbox: `POST /v2/refunds { charge_id, amount, currency, reason }` through the injectable transport, then the refund is
  re-read (`GET /v2/refunds/{id}`) before anything is recorded; a mismatch of charge, currency or amount keeps it pending with a
  `failure_reason`. The live path is refused by the charging guard (`subscription_charging_not_enabled`). Only Tap invoices are
  refundable (`409 refund_not_supported`); only paid, non-credit-note invoices (`409 invalid_state`).
- **One Tap refund per request.** The Tap call carries `reference.idempotent` = our refund row id, so a retry after a lost answer is
  answered with the original refund; the row is re-read before every create (a verified webhook may have attached the id). The
  transport has no refund list call, so the idempotent reference is the guard. A decline never marks the row failed when the refund
  turns out to exist, and a decline that says the charge is already refunded keeps the row pending (`failure_reason:
  possibly_already_refunded`, amount held) for the verified refund webhook to settle.
- **Stray charges reverse the books.** A capture refunded because its plan was not applied gets a credit note, a reversing ledger
  entry and `refunded_total` through the same settle path, once per charge (`foulad_billing_refund` keyed `stray:<charge>`); it never
  ends a paid period, and Tap's refund notification for it is a replay.
- Records: `foulad_billing_refund`; a **credit note** (an invoice of `kind: credit_note`, `status: paid`, negative subtotal, tax
  and total, `credit_for_invoice_id`, number `SDR-TCN-00001` from one global sequence); a reversing ledger entry (`kind: refund`,
  negative amount). The fee is adjusted only when Tap reports `fee_refunded_amount`. The invoice gains `refunded_total` and
  `refund_status: none | partially_refunded | refunded`.
- Entitlements: a refund of the **full amount of the latest paid period** (cumulative) ends the paid period (event `refunded`,
  fall back to Start, no data deleted) whatever `end_subscription` says. A partial refund follows `end_subscription`; `false`
  leaves entitlements alone.
- **Webhook.** A Tap refund notification (hashstring verified, then re-read) is reconciled idempotently: our pending refund is
  settled, and a refund made in Tap's dashboard is recorded as `source: provider_refund` (same credit note, ledger and
  entitlement rules). A refund whose own metadata names another business is `403 tenant_mismatch`.
- **Chargeback.** A charge Tap reports with status `REVERSED` (`TAP_CHARGE_REVERSAL_STATUSES`; assumed from Tap's status words,
  confirm against the Tap sandbox) is treated as a full refund of that invoice (`source: chargeback`, no Tap call).
- **AI and merchants.** There is no refund capability: refunds are a platform-administrator operation on the route above
  only. Merchants never refund their own subscription fees, and AI assistants cannot request one.

## Provider-specific pricing

The package offer gains optional `provider_prices: { apple: { monthly, yearly, product_ids: { monthly, yearly } } }`. The default
price stays the Tap/web price. A provider's price is published (public catalogue and `available_providers[].prices` on the
subscription GET) only while that provider is enabled; Apple is disabled (`SEDRA_BILLING_APPLE_ENABLED` unset) and is neither
listed nor priced until enabled. The Apple adapter maps `product_ids` from the published offers, never a code table. Invoices
and the ledger record the provider and the price actually charged (`lines[].price_provider`); Apple invoicing stays `provider`.
Platform revenue gains `by_provider`.

## QA time control

`POST /sedra/app/businesses/{tenant}/subscription/qa/advance { now }` (alias `/foulad/app/...`) runs the daily job for that one
business at `now` (hosted-charge reconciliation, the Tap renewal step, the lifecycle). Allowed only for a QA test business
(`test_business` and a permanent QA fixture or QA-created), with account mode `sandbox`, and a caller who is that business's
owner in a QA session or a platform administrator; anything else is `403 qa_only`. It never touches another business. Not an MCP
operation (documented exemption).

## Sandbox acceptance

`tools/e2e/subscription-tap-sandbox-acceptance.mjs` runs steps a-i serially on **qa-shop only** (never Foulad Store, Midad Store
or Sedra Marketplace) and refuses unless the subscription GET reports `charging_live: false` and Tap is sandbox. Prerequisites:
the target has `SEDRA_BILLING_TAP_SECRET_KEY` (a Tap sandbox key) and `SEDRA_BILLING_TAP_MODE=sandbox`; Save Card is enabled
on the Tap account by the Tap account manager (otherwise renewal steps skip); a reserved QA identity that owns qa-shop
(`QA_EMAIL`, dev sign-in with `DEV_AUTH_SECRET` or `QA_AUTH_SECRET_FILE`); for step f a seeded platform-admin session (`SECRETS`).

```
TARGET_URL=https://<target> ALLOW_DEMO_MUTATIONS=1 DEV_AUTH_SECRET=... QA_EMAIL=... SECRETS=... \
  node tools/e2e/subscription-tap-sandbox-acceptance.mjs [--dry-run] [--steps=a,c,d,b,f,g,h,i] [--grace-expiry] [--manual-payment]
```

Each check prints PASS, FAIL or SKIP; each step writes `qa/evidence/subscription-tap-sandbox-<step>-<run>.json` (no tokens or
payment links). Step a pays the hosted page with Playwright and Tap's published test card; if the page cannot be automated it
stops (exit 3) and `--manual-payment` lets a person pay by hand. Step e needs a declining test card (`TAP_DECLINE_CARD`, not
assumed) and, for the expired-grace run, `--grace-expiry` with a card that saves but declines merchant charges
(`TAP_RENEWAL_DECLINE_CARD`); otherwise it is skipped, never passed. Step f without a platform admin session is "skipped: needs
platform admin session" (manual: call the refund route and read the credit note in `GET billing`). Only the daily job's clock is
controllable; change requests use the server clock, so prorations after time travel are asserted for shape, not day count.

### Refund and QA reason codes

| `details.reason` | Status | Meaning |
| --- | --- | --- |
| `idempotency_key_required` | 400 | the refund needs an Idempotency-Key header |
| `idempotency_conflict` | 409 | the key was used for a different refund |
| `refund_exceeds_paid` / `nothing_to_refund` | 409 | more than the paid amount less earlier refunds, or nothing left |
| `refund_not_supported` | 409 | only Tap invoices are refundable |
| `platform_admin_required` | 403 | the refund capability ran without a platform administrator |
| `qa_only` | 403 | QA time control outside a sandbox QA business or without owner-in-QA or platform admin |
| `invoice_settled` | 409 | admin void: the charge was captured, the invoice was settled instead |

## Data

`foulad_billing_account` gains `provider`, `provider_subscription_id`, `grace_ends_at`, `cancel_at_period_end`,
`scheduled_plan_code`, `scheduled_cycle`, `trials_used`, `payment_method` (provider references and display only: brand,
last4, ids; never card numbers). `foulad_billing_invoice` gains `provider`, `kind`
(`initial`, `renewal`, `proration`, `upgrade_new_period`), fee fields, `attempts`, `next_attempt_at`, `first_failed_at`,
`provider_charge_id`, `payment_url`. `foulad_billing_ledger` gains `provider` and fee fields. New append-only
`foulad_billing_subscription_event` with unique (`provider`, `provider_event_id`). `foulad_billing_refund` (one row per refund or chargeback, unique `idempotency_key` and (`provider`, `provider_refund_id`)) is new;
`foulad_billing_invoice` also gains `credit_for_invoice_id` and `refunded_total` (default "0"). All new columns are nullable or
defaulted, so existing rows and responses are unchanged; the migration was generated with the module script.

## Compatibility

Additive only: new routes, capabilities and response fields; no existing field changed meaning. `GET billing` invoices
gain `provider`, `kind`, `fee_*` and `payment_url`; platform revenue gains `fee_actual`, `fee_estimated`, `net_amount`,
`fees_are_estimated`; invoices gain `credit_for_invoice_id`, `refunded_total`, `refund_status`; offers gain optional
`provider_prices`; `available_providers` omits a disabled Apple and gains `prices`. Regression: capability, MCP coverage, jobs-registered and qa-isolation unit suites pass.
