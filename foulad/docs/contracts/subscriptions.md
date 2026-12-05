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
   are ignored. A lost webhook is covered: the job re-reads pending hosted charges and settles captured ones, and voids unpaid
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
- **No void under a pending charge.** An invoice is voided (plan switch, the 7 day cleanup of an unpaid hosted page) only after
  its charge is re-read: captured settles it instead; a merchant-initiated charge still pending blocks the void
  (`409 payment_in_progress`). An unpaid hosted page may be voided; if it is paid later the capture is refunded as above.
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

## Data

`foulad_billing_account` gains `provider`, `provider_subscription_id`, `grace_ends_at`, `cancel_at_period_end`,
`scheduled_plan_code`, `scheduled_cycle`, `trials_used`, `payment_method` (provider references and display only: brand,
last4, ids; never card numbers). `foulad_billing_invoice` gains `provider`, `kind`
(`initial`, `renewal`, `proration`, `upgrade_new_period`), fee fields, `attempts`, `next_attempt_at`, `first_failed_at`,
`provider_charge_id`, `payment_url`. `foulad_billing_ledger` gains `provider` and fee fields. New append-only
`foulad_billing_subscription_event` with unique (`provider`, `provider_event_id`). All new columns are nullable or
defaulted, so existing rows and responses are unchanged; the migration was generated with the module script.

## Compatibility

Additive only: new routes, capabilities and response fields; no existing field changed meaning. `GET billing` invoices
gain `provider`, `kind`, `fee_*` and `payment_url`; platform revenue gains `fee_actual`, `fee_estimated`, `net_amount`,
`fees_are_estimated`. Regression: capability, MCP coverage, jobs-registered and qa-isolation unit suites pass.
