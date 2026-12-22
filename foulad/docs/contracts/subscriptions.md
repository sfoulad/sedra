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
| GET | `/billing/invoices` | owner or manager | invoice history, read only: `?limit` (1-100, default 50), `?cursor` (opaque, from `next_cursor`), `?status=open\|paid\|void`; newest first, drafts never listed. Returns `{ invoices, count, limit, next_cursor }`; each invoice has the same fields as `GET billing` `invoices` (exact decimal strings, no gateway credentials). `GET billing` keeps its 12 newest. AI reads it through `billing.get`'s route row (first page only; see docs/mcp-coverage.md) |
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
`Idempotency-Key` header required (`400 idempotency_key_required`). Body `{ amount?, reason, end_subscription, charge_id? }`; without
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
- **Stray charges reverse the books.** Every automatic refund of a stray charge gets one reversing ledger entry through the same settle path, once per charge (`foulad_billing_refund` keyed `stray:<charge>`); it never
  ends a paid period, and Tap's refund notification for it is a replay. A credit note is issued only when the charge paid the invoice.
  - *Plan not applied* (the charge paid the invoice and was booked): credit note, `kind: refund` entry and `refunded_total`, net zero.
  - *Duplicate payment, or a capture on a void or not-open invoice* (the charge never paid the invoice and was never booked as
    received): **no credit note**, because the invoice still stands, paid by its own charge, and returning an overpayment must not
    reduce the sale or its VAT. The money is an **overpayment** (received, not revenue): the receipt is booked first as a ledger `overpayment` entry (+amount, `reference` = the charge id) and then
    reversed by the `kind: refund` entry (-amount), so the ledger nets to zero and both entries trace to the charge; the
    `foulad_billing_refund` row (`stray:<charge>`, `credit_note_id: null`, `status: succeeded`) is the record. The invoice's own
    payment, `refunded_total` and refundable amount are untouched (only refunds of the charge that paid an invoice hold its amount).
    A later full admin refund of that invoice therefore gives that invoice's one credit note. Credit notes exist only to reduce a valid
    invoice's billed amount, never to return an overpayment.
  - *Returning an overpayment by hand* (the automatic refund failed, or Tap declined it): `POST .../invoices/{id}/refund` with `charge_id` (a
    captured charge whose metadata names this invoice and that is not the charge that paid it). The charge is re-read from Tap; the refund is the
    whole charge (`amount` or `end_subscription: true` with it is `400 charge_return_is_whole`; the paying charge is `409 charge_pays_invoice`;
    a charge that is not captured, unknown or another invoice's is `409 charge_not_refundable`; one already returned or being returned is
    `409 nothing_to_refund`). Tap's `reason` is `duplicate` when the invoice is already paid. The books are the same net-zero pair, no credit
    note, the invoice, its number, amount and `refunded_total` unchanged, no period ended. The automatic path, the daily sweep, the verified Tap
    refund notification, and closing a parked row by hand all book it the same way, once; the automatic path never sends a second Tap refund for
    a charge an admin is returning.
  - *Reports*: cash collected is the signed sum of the ledger; a returned overpayment nets to zero and is not a revenue refund (the platform
    overview's `refunds_and_credits` is the amount given back, net of overpayments).  - Refund after a later renewal: books against the refunded invoice only; it ends the paid period only when that invoice is the latest paid one.
- **Tap's refund `reason`** is one of `duplicate`, `fraudulent`, `requested_by_customer` (https://developers.tap.company/reference/create-a-refund).
  Core sends `requested_by_customer` (`duplicate` for a duplicate payment); the admin's free text goes to `metadata.sedra_reason` and our row.
- **Timeouts and the sweep.** A transport timeout, abort, network failure or 5xx is a `TapTransportError`: the row stays `pending` with
  its amount held (`503 tap_unavailable`). The retry (same Idempotency-Key) or the daily job's sweep (`reconcilePendingRefunds`, run by
  `advanceSubscriptions` and the QA clock) sends the same `reference.idempotent` again, so Tap returns the original refund; a refund
  with a provider id is re-read and settled. Webhook, retry and sweep can run together: settling is idempotent under the business lock,
  one credit note and one ledger entry.
- **Refunds stuck in review.** `GET /sedra/app/admin/billing/refunds?status&needs_review=true&tenant_id&invoice_id&limit` lists
  refunds (`needs_review` is true for a pending refund with a `failure_reason`, such as `possibly_already_refunded`).
  `POST /sedra/app/admin/billing/refunds/{id}/close { outcome: succeeded | failed, note }` (platform admins, audited
  `admin.billing.refund.close`, no Tap call) closes one after the admin checked Tap's portal: `succeeded` posts the books through the
  settle path (provider status `manual_close: <note>`), `failed` releases the held amount. The same outcome again is a replay;
  another is `409 refund_not_pending`; an unflagged refund is `409 refund_not_in_review`. A row flagged `amount_mismatch`,
  `charge_mismatch`, `currency_mismatch` or `revived_refund_over_limit` (Tap's refund disagrees with our row, or settling would over-refund)
  must be **corrected, not closed as succeeded**: closing it as `succeeded` is `409 needs_correction`; closing it as `failed` is allowed.
- **A refund closed as failed that Tap later reports as done** is never settled blindly. The invoice's refundable amount is re-checked:
  over the limit, the row returns to `pending` with `failure_reason: revived_refund_over_limit`, an alert
  `billing.subscription.revived_refund_over_limit` is written and the webhook answers `result: needs_review`; within it, the row is settled
  and the alert `billing.subscription.failed_refund_revived` records the revival.
- **Sweep order.** The sweep takes pending refunds with no `failure_reason` first, then the ones parked in review, so parked rows cannot crowd it out.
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
- **Chargeback.** See "Chargebacks" below: Tap documents no chargeback status or webhook, so a platform admin records the outcome.
- **AI and merchants.** There is no refund capability: refunds are a platform-administrator operation on the route above
  only. Merchants never refund their own subscription fees, and AI assistants cannot request one.

## Chargebacks

What Tap documents (read 2026-12-05): the charge `status` values are `INITIATED`, `ABANDONED`, `CANCELLED`, `FAILED`, `DECLINED`,
`RESTRICTED`, `CAPTURED`, `VOID`, `TIMEDOUT`, `UNKNOWN` (https://developers.tap.company/reference/charges). There is **no `REVERSED` or
`DISPUTED` status** and **no dispute or chargeback webhook** (https://developers.tap.company/docs/webhook lists charge, authorize and
refund notifications only). Disputes appear only in Tap's payout files (optional sheets `Refund`, `Dispute`, `Dispute_Release`; "disputes
reduce the payment amount", a release increases it: https://developers.tap.company/reference/webhook-api) and in the CSV of
`POST /v2/disputes/download` (https://developers.tap.company/reference/download-disputes; its status values and lifecycle are not defined).
Tap's test cards page (https://developers.tap.company/reference/testing-cards) has no dispute simulation.

Consequences in Core:

- `TAP_CHARGE_REVERSAL_STATUSES` is empty: no charge status is ever read as a chargeback (a `REVERSED` or `DISPUTED` word is just a failed
  verification). `VOID` is an authorization void, not a dispute.
- A **paid** invoice whose charge now reads `ABANDONED`, `CANCELLED`, `FAILED`, `DECLINED`, `RESTRICTED`, `VOID` or `TIMEDOUT` is flagged:
  alert `billing.subscription.paid_charge_not_captured` (audit log, `failed`, once per charge and status), webhook answer `result:
  needs_review`. Nothing is booked automatically.
- **Lost dispute**: `POST /sedra/app/admin/billing/chargebacks { charge_id, outcome: "lost" }` (platform admins, audited
  `admin.billing.chargeback.record`, no Tap call, idempotent per charge) records `source: chargeback` for the remaining amount: one credit
  note, one reversing ledger entry, the paid period ends when it is the latest. The admin takes the charge id from Tap's payout file or dispute download.
- **Dispute won** (Tap's `Dispute_Release`): `outcome: "won"` returns the funds: one ledger `adjustment` (+amount, `reference`
  `dispute_release:<charge>`), the chargeback's credit note is voided, `refunded_total` is recomputed, the refund row's `provider_status`
  becomes `DISPUTE_RELEASED` (its amount no longer holds the invoice). It does **not** reinstate the plan: an admin does that on purpose.
- Open point for the Tap sandbox run (acceptance step k): whether Tap can simulate a dispute at all and where it would show it. Until
  that evidence exists the chargeback path is a documented manual process.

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

`tools/e2e/subscription-tap-sandbox-acceptance.mjs` runs steps a-k serially on **qa-shop only** (never Foulad Store, Midad Store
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

### Run

Preconditions (see "What the owner must provide" below): the target backend has a Tap **sandbox** key and `SEDRA_BILLING_TAP_MODE=sandbox`;
`SUBSCRIPTION_CHARGING_LIVE` stays false (the script refuses otherwise); the Tap webhook URL is registered; Save Card is enabled by Tap.

1. Check the script offline (no network, no secrets): `cd foulad/tools/e2e && node --test subscription-tap-sandbox-acceptance.test.mjs` and
   `node subscription-tap-sandbox-acceptance.mjs --dry-run`.
2. Check the target: `GET /sedra/app/businesses/qa-shop/subscription` must show `charging_live: false`, `mode: sandbox` and the Tap provider
   `available: true, live: false`. The script stops with exit 2 and a message otherwise.
3. Export the run environment (names only; `SEDRA_BILLING_TAP_MODE=sandbox` is required, the script exits 2 without it; values come from the owner's secret store, never a file in the repo):
   `TARGET_URL`, `ALLOW_DEMO_MUTATIONS=1` (any non-local host), `DEV_AUTH_SECRET` or `QA_AUTH_SECRET_FILE`, `QA_EMAIL`, `SECRETS` (seeded
   platform-admin session file, steps f and k), `TAP_TEST_CARD`, `TAP_TEST_EXPIRY`, `TAP_TEST_CVC` (a card from Tap's testing page),
   optional `TAP_DECLINE_CARD`, `TAP_RENEWAL_DECLINE_CARD`, `RETURN_URL`, `EVIDENCE_DIR`.
4. Run, from `foulad/tools/e2e`, serially and once per target:
   `node subscription-tap-sandbox-acceptance.mjs` (all steps, order a c d b f g h e i j k). Add `--manual-payment` when the Tap hosted page
   cannot be driven (a person pays with the Tap test card; the script waits). Add a second run with `--steps=e --grace-expiry` once a
   renewal-decline card exists. Exit codes: 0 no FAIL (SKIPs listed), 1 a FAIL, 2 refused or misconfigured, 3 blocked (manual action).
5. Evidence (all under `EVIDENCE_DIR`, default `qa/evidence`, no secrets or payment links):
   - `subscription-tap-sandbox-<step>-<run>.json` per step: a creation, c upgrade, d downgrade, b renewal, f refund (including three concurrent
     requests with one key giving one refund and at most one credit note, and the over-refund, missing-key and owner-refused checks),
     g duplicate protection, h cancellation, e failed payment and recovery, i invoices;
   - step `j`: a **duplicated charge request** and a **duplicated refund request** with one `reference.idempotent` are sent to Tap's sandbox
     (the QA probe `POST .../subscription/qa/idempotency-probe`; run `--steps=f,j` so the refund half has a refund to repeat) and the ids Tap
     returns are recorded per request as `same_id` (Tap answered with the first object, as its docs say) or `new_id` (Tap created another: a
     FAIL, and Core raises the alert `tap_ignored_idempotent_reference`). Without the refund of step f the step is BLOCKED, never a PASS. The
     summary carries `idempotency_verdicts: { charge, refund }`; reference values and keys are never printed;
   - step `k`: how Tap reported a chargeback. It needs the operator's observation (`TAP_CHARGEBACK_CHARGE_ID`, `TAP_CHARGEBACK_OUTCOME`,
     `TAP_CHARGEBACK_SIGNAL`); without them it SKIPs and prints the manual steps (ask the Tap account manager whether a sandbox dispute can be
     simulated, where it shows, and the exact status word);
   - `subscription-tap-sandbox-summary-<run>.json`: per piece of evidence, `PASS | FAIL | SKIP | BLOCKED | NOT_RUN`, plus
     `journeys_and_idempotency_pass` and `chargeback_pending_manual`.
6. Hand the evidence directory to the gate reviewer. Flipping charging live is a separate owner decision and is not part of this run.

### What the owner must provide or switch on

No value is ever put in the repository, a ticket or a chat; secrets go into the target's secret store.

| What | Where it is set | Who sets it |
| --- | --- | --- |
| Tap **sandbox** secret key (`sk_test_...`) as `SEDRA_BILLING_TAP_SECRET_KEY` on the target backend | the target's secret environment (Core deployment secrets) | owner (key from the Tap dashboard, test mode) |
| `SEDRA_BILLING_TAP_MODE=sandbox` | the target's environment | owner or Core operator |
| Save Card / payment agreement enabled on Sedra's Tap merchant account (needed for saved cards, merchant-initiated renewals and upgrades) | Tap's side | Tap account manager, requested by the owner |
| Webhook URL registered for charge and refund notifications: `https://<target>/sedra/billing/webhooks/tap` (Core also sends it as `post.url` on each charge and refund) | Tap dashboard (and nothing in Core) | owner |
| Tap test card number, expiry and CVC for success (from Tap's testing page) as `TAP_TEST_CARD`, `TAP_TEST_EXPIRY`, `TAP_TEST_CVC` | the environment of the person or CI job running the script | owner or QA runner |
| Tap declining test card as `TAP_DECLINE_CARD` (failed payment and recovery) | same | owner or QA runner |
| A card that saves but declines merchant-initiated charges as `TAP_RENEWAL_DECLINE_CARD` (expired grace run) | same; the card comes from the Tap account manager | Tap account manager, then the QA runner |
| QA sign-in: `DEV_AUTH_SECRET` (or `QA_AUTH_SECRET_FILE`) enabled on the target, `QA_EMAIL` of the identity that owns qa-shop | the target's environment and the runner's environment | Core operator and QA runner |
| Seeded platform-admin session file as `SECRETS` (steps f and k) | the runner's environment | Core operator |
| `ALLOW_DEMO_MUTATIONS=1` for a non-local target | the runner's environment | QA runner |
| Playwright with Chromium for the hosted page (otherwise `--manual-payment`) | the runner's machine | QA runner |
| Chargeback evidence: whether the Tap sandbox can simulate a dispute and how it shows (`TAP_CHARGEBACK_CHARGE_ID`, `TAP_CHARGEBACK_OUTCOME`, `TAP_CHARGEBACK_SIGNAL`) | Tap's side, then the runner's environment | Tap account manager, then the owner |
| Tap payout file access (Dispute and Dispute_Release sheets) for live chargeback handling | Tap dashboard | owner |
| `SUBSCRIPTION_CHARGING_LIVE` and a live key: **not part of this run**; flipping them is the owner's separate decision after the evidence is accepted | Core code constant and live secrets | owner |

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
| `refund_not_pending` / `refund_not_in_review` / `refund_not_found` | 409 / 409 / 404 | closing a refund: already settled or failed, not flagged for review, unknown id |
| `needs_correction` | 409 | closing as succeeded a refund flagged `amount_mismatch`, `charge_mismatch`, `currency_mismatch` or `revived_refund_over_limit` |
| `chargeback_not_recorded` / `charge_not_found` | 409 / 404 | recording a won dispute without a recorded loss, or no paid Tap invoice for the charge |
| `charge_pays_invoice` | 409 | `charge_id` is the charge that paid the invoice: refund the invoice instead |
| `charge_not_refundable` | 409 | `charge_id` is unknown to Tap, not captured, or not a charge of this invoice |
| `charge_return_is_whole` | 400 | an overpayment return refunds the whole charge and never ends the subscription |
| `probe_refund_invalid` | 409 | the QA idempotency probe needs a succeeded admin refund of this business |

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
