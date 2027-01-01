# ERP gateway contract (Core side)

Mirrors sfoulad/sedra-erp as published in its open PRs #9 (foundation: signed endpoint, business binding, actor
attribution), #10 (provisioner, merchant profile, customer and product sync, reconcile), #11 (credit notes, refunds,
deposits) and #12 (PSP clearing, `payout.settled`, `chargeback.opened`), read on 2026-12-04 (#12 head d7a0ee7). The ERP
repository is authoritative; this page records what Core sends. Decision: ADR 0021. Everything here is behind
`SEDRA_ERP_SYNC` and limited to eligible businesses (accounting-setup.md) and test businesses. Real merchant activation was approved by the owner on 2026-12-05 (automatic, background).

## Transport

- Private network only (`SEDRA_ERP_GATEWAY_URL`). Core never calls ERPNext and exposes no ERP endpoint; ERP capabilities
  stay in the MCP gateway (`accounting.sync_status`, `accounting.retry_failed` with approval).
- Paths: `POST /v1/provision`, `POST /api/method/sedra_erp.api.feed_events`, `GET /v1/provision_status`, `POST /api/method/sedra_erp.api.apply_event`,
  `GET /api/method/sedra_erp.api.status`, `POST /api/method/sedra_erp.api.reconcile`, `GET /api/method/ping` (public).
- Redirects are never followed. Body at most 256 KiB for events (1 MiB for provisioning).

## Signed headers

| Header | Value |
| --- | --- |
| `X-Sedra-Key-Id` | `SEDRA_ERP_KEY_ID` |
| `X-Sedra-Timestamp` | Unix seconds (window 120 s) |
| `X-Sedra-Nonce` | 32 hex characters, fresh for every attempt |
| `X-Sedra-Business` | `"sb"` + 30 hex of sha256(tenant id), stored once per tenant |
| `X-Sedra-Signature` | hex HMAC-SHA256(`SEDRA_ERP_SIGNING_SECRET`, `METHOD\nPATH\nBUSINESS\nTIMESTAMP\nNONCE\nsha256hex(body)`) |

`X-Sedra-Request-Id` is sent unsigned for tracing. `erp-client.unit.spec.ts` reproduces the Python signing byte for byte.

## apply_event envelope (PR #9)

```json
{ "event": { "type": "order.invoiced", "event_id": "ord_<order id>:invoiced", "...": "..." },
  "actor": { "user_id": "<sedra user id | system>", "role": "<owner|manager|staff|ai|system>" },
  "correlation_id": "<request id, else the event id>" }
```

- The originating Sedra user goes in `actor` and is kept in the ERP audit trail. Core's outbox keeps the same actor.
- Idempotency: ERP keys on `event_id`. A retry is a new signed request (new nonce) with the same body. A replay answers
  `duplicate: true` and counts as applied.
- Core's own figures (`core`) are kept in `foulad_erp_outbox.meta` and are never sent.

## Responses and Core's handling

Frappe wraps the answer: `{"message": {"ok": true, "document": "<name>", "duplicate": false}}`.

| Answer | Core |
| --- | --- |
| 200 with `ok` and a document | applied, document stored, `duplicate` recorded |
| network error, timeout, 408, 423 (business suspended), 425, 429, 500, 502, 503 | retried with exponential backoff, same `event_id`, then dead letter after 30 attempts (about a day) |
| 503 with code `migration_not_ready` (any event type; the site is not migrated, nothing was posted) | retried with backoff under the same `event_id`, reason `erp_not_ready`, bounded at 7 days, then dead letter `retries_exhausted:erp_not_ready_7d` |
| 401 | retried (clock or key rotation) |
| 403, 422, other 4xx | dead letter, reason `http_<status>:<word>` plus `:<code>` when ERP sends a machine `code` on a 422 `rejected` (for example `bank_clear_reconciled`, `bank_clear_before_posting`, `bank_clear_voucher_cancelled`); no ERP free text is stored; audited as `accounting.erp_delivery` |
| 404 without the gateway body (site not created) | waits |
| a replay ERP answers as `duplicate` | applied |

Before any call Core mirrors ERP's validator (`erpContractViolation`); an event ERP would refuse with 422 is kept as a
dead letter `contract:<field>`. `fixtures/erp-contract-events.json` holds one event per type validated with ERP's own
`events.py` (PR #12 head).

## Provisioning (PR #10)

`requested` -> `POST /v1/provision {profile}` -> `GET /v1/provision_status` (`requested`, `db_ready`, `registered`,
`configured`, `active`) -> `sedra_erp.api.status` must report the same business id -> `ready`, then master data is
seeded. One step per business per job pass; failures back off (60 s doubling to 30 min) and after 8 failures the business
is `failed` until `accounting.retry_failed` asks again. Trigger: the first financial fact of a test business, or
`settings.erp_profile.auto_provision` on a test business. A profile without commercial registration number or city is
not sent (`profile_incomplete:<fields>` in `accounting.sync_status`); a test business supplies them in
`settings.erp_profile`. Only Bahrain and BHD. No delivery happens before `ready`.

## Events: Core source to ERP

| ERP event | `event_id` | Core source and mapping |
| --- | --- | --- |
| `profile.updated` | `prof_<erp biz>:v<n>` (first v2) | business profile, VAT registration, tenant; change detected by content hash |
| `product.upserted` | `prd_<variant id>:v<n>` | one item per variant: sku, names, uom, `tax_class`, category, `is_stock_item` from `manage_inventory` |
| `product.upserted` (delivery) | `prd_delivery:v<n>` | service item `SEDRA-DELIVERY` for shipping charges |
| `customer.upserted` | `cus_<customer id>:v<n>` | name, type, VAT number, default billing address; never email or phone |
| `order.invoiced` | `ord_<order id>:invoiced` | order placed or completed; lines at net unit price, rounding residue as a second line of the same sku, shipping as a delivery line; optional per-line `tax_class` and `rate` behind `SEDRA_ERP_LINE_TAX_CLASS` (see below); depends on customer and item events |
| `payment.captured` | `pay_<payment id>:captured` (first capture), `pay_<payment id>:captured:<capture id>` (each later capture) | one event per capture of a payment of an order, each with its own amount (the event carries no payment id, so ERP posts every event id once; several per payment and order are normal); depends on the invoice; provider from the payment provider (cash, bank_transfer, other for offline) |
| `deposit.received` | `pay_<payment id>:deposit` | captured payment collection of a booking (no invoice needed) |
| `order.cancelled` | `ord_<order id>:cancelled` | `order.canceled`; credit note; depends on the invoice |
| `order.returned` | `ret_<return id>:returned` | `order.return_received`; credit note for received lines |
| `payment.refunded` | `ref_<refund id>:refunded` | one per refund row (never for a reversal of a mistaken offline receipt: that is `payment.reversed`), delayed 90 s; waits for open credit notes of the order so VAT is reversed first |
| `payment.reversed` | `rev_<reversal record id>:reversed` (at most 90 characters) | one per reversal of an offline payment on an order (`payments.reverse`); see "payment.reversed" below; booking reversals are not ledger facts and send nothing |
| `payout.settled` | `psp_<provider>_<ref>:settled` | builder ready; Core has no PSP settlement source yet, nothing is emitted |
| `chargeback.opened` | `cb_<id>:opened` | builder ready; Core has no chargeback source yet, nothing is emitted |

### `order.invoiced` per-line tax treatment (additive, OFF, held until ERP confirms)

Behind `SEDRA_ERP_LINE_TAX_CLASS` (off; nothing changes while it is off, the invoice is byte-identical to before). Proposal v1 of
contracts issue 39. Each `order.invoiced` line MAY carry two more optional fields, together or not at all:

```json
{ "sku": "SYN-WIDGET", "qty": 2, "price": 5, "tax_class": "standard", "rate": "10.00" }
```

- `tax_class`: `standard`, `zero` or `exempt`. `rate`: percent decimal string, 2 places (`/^\d+\.\d{2}$/`). `standard` needs a rate above
  `0.00`; `zero` and `exempt` need `0.00`. The ERP accepts exactly `10.00` for `standard` (`tax_treatment_mismatch` otherwise): Core's
  contract mirror refuses anything else before sending, and an order taxed at another standard rate is held (below).
- Source: the order's PERSISTED Medusa tax lines for that line (what the customer was actually charged), never current product data.
  Total rate of the tax lines above 0 gives `standard` with that rate; tax lines present with every rate 0 give `exempt` when a tax
  line's code, name or description says "exempt" (case-insensitive), otherwise `zero`. A line with NO persisted tax line (a business
  that is not VAT registered, or a line Core added no tax to) carries neither field: Core never states a class it did not apply.
- Both lines of a rounding-residue split of one sku carry the same class. The delivery line (`SEDRA-DELIVERY`) follows the shipping
  tax lines of the methods that carry a charge: ONE delivery line per invoice with the summed shipping net when they share one
  treatment (a free method adds nothing and decides nothing).
- `prices_include_tax: false` travels on the invoice whenever a line states its class. Line prices are always NET of VAT (Medusa's
  `subtotal` after discounts, whatever the region or price list says), so the flag pins the ERP to exclusive pricing whatever the
  business preference is. Core does not use the ERP gross-price mode.

#### Holds (Core keeps the invoice, nothing is sent)

An invoice Core knows the ERP would refuse for good is kept as a `held` outbox row with a reason (no event body, never a dead letter,
never retried) and a person decides. Its payment and credit-note rows wait behind it. Core never invents a VAT figure, never guesses
one class for a group that has several, and never rewrites a rate. Only with `SEDRA_ERP_LINE_TAX_CLASS` on.

| Held reason | When | Why (ERP) |
| --- | --- | --- |
| `held_mixed_delivery_tax` | the shipping methods with a charge carry different treatments, or a classed one beside one with none | ERP `_one_class_per_sku`: one sku, one class (`line_tax_class_conflict`). Distinct delivery skus are not used: every refund and credit basis in Core posts delivery under `SEDRA-DELIVERY`, and a new sku would need its own master data and refund mapping |
| `held_sku_tax_conflict` | one item sku on several lines with different (or missing) treatments | same rule |
| `held_unsupported_tax_rate` | a line is standard-rated at a persisted rate other than `10.00` | ERP accepts only 10.00 as the standard rate (`tax_treatment_mismatch`) |
| `held_total_drift` | every line states a class and the total the ERP computes (net prices, VAT 10.00 percent of the standard nets rounded once) differs from what the customer was charged | a fil of difference leaves a receipt unallocated or makes a full refund exceed the ERP invoice total (`refund_exceeds_invoice`). Seen only on tax-inclusive prices (the net of a line is an irrational share of the gross); exclusive prices never drift |

The accepted standard rate is an ERP capability mirror (`ERP_ACCEPTED_STANDARD_RATE` in `erp/line-tax-treatment.ts`), used only to
hold. The rate on the wire is always the one persisted on the order by the Sedra VAT provider (`modules/tax-sedra`, `lib/foulad/vat.ts`),
never a constant. When the ERP accepts more standard rates, change that one constant. Holds are released by a person (there is no
automatic release: the same event id would carry the same figures).

Permanent answers: a 422 with `tax_treatment_mismatch`, `line_tax_incomplete`, `line_tax_class_conflict`, `cancel_amount_incomplete`,
`cancel_amount_invalid` or `refund_credit_note_required` is permanent: the row is dead-lettered at once with reason
`http_422:<error>:<code>`, never retried (every 422 is, with its code kept; the list is `ERP_TAX_TREATMENT_PERMANENT_CODES`).
`credit_note_open` is the one exception (below).

#### `credit_note_open`: a recoverable hold (owner directive 2026-12-22)

ERP answers `credit_note_open` (422) to an amount-aware `order.cancelled` while the order has a credit note with a balance still to refund. Its
published contract (sedra-erp `docs/core-contracts/erp-held-event-release.md`) says the event is held and sent again under the SAME event id after the
`payment.refunded` that pays the credit note. Core therefore:

- moves the row `sent -> held` with reason `erp_credit_note_open` (catalogue entry, type `order.cancelled` only) instead of the dead letter. The stored
  payload and event id are never written (byte-identical; tested by md5). `meta.erp_hold` records the code, the episode, `original_event_id`, the
  blocking dependency (`kind: related_refund`, order id, `named_by_erp: false`: ERP names no document, Core derives it from its own outbox, same tenant
  and order) and the refunds applied or waiting at hold time;
- revalidates inside the existing sweep (tenant-scoped, display and audit only): eligible means a related `payment.refunded` of the same order was applied
  after the hold opened and none is still pending, sent, held or dead-lettered. A dead-lettered related refund keeps the hold;
- never releases by itself. Release stays `accounting.release_held`: allowlist `erp_credit_note_open:order.cancelled` (default OFF), the previewed
  `event_ids` and digest (the digest binds the refunds that resolved the hold) and a person's approval. Eligibility is recomputed from live state in the preview and again under the
  row locks at release; a stored flag alone never releases anything. Two concurrent releases: one wins, the other is refused (`release_set_changed`);
- sends the released row under the same event id (ERP replays are `duplicate: true`), so a release plus a retry cannot create a second event or posting;
- if ERP answers `credit_note_open` again after a release (a partial refund left a balance), the row is held again with `episode` + 1, eligibility
  reset and a new approval needed. It never dead-letters and never loops by itself.

`refund_credit_note_required` stays dead-lettered: its resolution is a refund carrying `invoice_ref` and `tax_lines`, that is a changed payload, and an event id is never reused with
changed financial content. ERP returns no machine-readable "resolvable by" field (its body is `error`, `code`, free-text `detail`, `event_id`), so the hold
is decided on 422 + code + event type; see "ERP confirmation still needed" below. Reachability: the Core `order.cancelled` event of this base has no amount
fields, so ERP raises `credit_note_open` only once Core emits the amount-aware cancellation (not in this change).

A cancellation after a standalone refund whose invoice carried no tax data (`tax_lines: []`, only its amount known) cannot be computed per sku: Core builds no event and holds the
`order.cancelled` row with `held_cancel_prior_credit_unplaced` for a person, instead of a full credit note on top of the refund (invoice 10.000, refund 4.000, full cancellation 10.000 would credit 14.000).
The reason is outside the release catalogue: it is never released automatically.

#### `period_closed`: stays blocked, resolved only by a new audited event

A 422 `period_closed` keeps the ORIGINAL event as the dead letter (`failed_permanent`, `meta.erp_code: period_closed`); Core never changes an accounting
date to get past a closed period, and `accounting.retry_failed` requeues the same bytes (ERP refuses them again). Where Core itself skipped a fact dated inside a VAT period it filed, the row stays `skipped` / `closed_period`.
Both shapes are visible in the `bank_reconciliation` report (`period_blocked_items`: event id, type, origin, date, the closed window when Core knows it
else `null`, `superseded_by`, `correction_required`) and in `accounting.sync_status` (`dead_period_closed`, `held_closed_period`).

#### `negative_stock`: record the stock, then send the same event again

ERP posts stock out with the sales invoice, so an order with stock-tracked items is refused (422 `negative_stock`, nothing posted) while the ledger holds less
stock than the order on its date. This includes every business whose stock was never recorded in accounting while `SEDRA_ERP_INVENTORY_EMITTER` is off.
The invoice stays a dead letter (`http_422:rejected:negative_stock`); its payment, return and refund wait. `accounting.sync_status` counts it in
`dead_negative_stock`. Recovery: record the real stock in accounting, dated on or before the order date (a supplier bill with the items and their actual cost,
`finance.purchases.invoice`, without a purchase order), then `accounting.retry_failed` (or requeue). The same event id posts once. Core never invents a
quantity or a cost. Stock held before the books started needs an opening count, which requires the inventory emitter to be enabled by the owner.

**Temporarily unavailable.** `accounting.supersede_blocked` is refused for every caller, dry run included, with `unavailable` / `supersede_blocked_unavailable`
until the correction is made crash-safe and verified. Nothing is changed; blocked events stay as they are. The rules below describe the action once it is available again.

The only resolution is `accounting.supersede_blocked` (people only: `humanOnly`, so API clients, AI, devices and system actors are refused before anything runs and the capability is
exempt from MCP; manager with `vat.manage`; tenant-scoped; audited; `dry_run` available). No approval step is added because no machine can reach it. It creates a NEW
outbox event with a NEW deterministic event id (`<original>:corr<hash of original id and new date>`) and the stored original content with only `date` changed. Rules, all re-read
INSIDE the per-order credit lock at dry run and again at execute:

- **Closed periods.** The caller supplies the corrected date; Core never adjusts it. Refused with `superseding_date_in_closed_period` when the date is the blocked date, is inside the
  window recorded on the blocked event, inside a VAT period Core filed (`vat.period_closed`), or inside a period ERP reports closed (`closed_periods`, `from <= date <= to`). If ERP's
  list cannot be read the call is refused (`superseding_period_check_unavailable`, fail closed). ERP's list is read before the transaction (no network call under the lock); the blocked event, the periods Core filed and the cap are
  revalidated inside it, and a period filed while it was writing rolls the whole correction back.
- **Amount cap.** Only `payment.refunded` and `payment.captured` can be superseded (`supersede_type_not_supported` otherwise). The replacement carries the original amount and must fit
  `remaining = invoice total (the order.invoiced row's meta.core.expected_invoice_total) - every other live row of the same type on the order` (pending, sent, held or applied, including earlier
  replacements; dead letters and skipped rows never; no rounding tolerance). Over it: `superseding_amount_exceeds_remaining`. Unknown invoice total, or a live return or cancellation (credit amounts are not stored):
  `superseding_amount_basis_unknown`.
- **Lock and transaction.** One database transaction holds the per-order credit lock (`withOrderCreditLock`, the same key every credit path takes) and the original's row lock, and writes the
  claim, the replacement row and both audit rows. An interruption, a failed statement, a failed audit write or a lost connection keeps nothing; the call can simply be made again.
- **Duplicates and recovery.** At most one replacement per original, enforced by a unique index on the outbox column `supersedes`; `already` is answered only when that row exists. A claim
  (`meta.superseded_by`) that names no existing replacement does not count: the item stays `correction_required` and the next correction takes it over (`correction.recovered_claim`). A replacement
  whose claim was lost gets the claim restored, and a different date is refused (`already_superseded`). Only a dead letter with `meta.erp_code = period_closed` qualifies (an applied row is
  `not_period_blocked`). `retry_failed` requeues in one guarded statement, so it never requeues an original that has, or has just received, a correction.
- **Integrity check (read-only).** `supersedeIntegrity` (`erp/supersede-integrity.ts`) lists supersessions that are not whole: `claim_without_replacement`, `replacement_without_claim`, `link_missing` (the unique `supersedes` column is empty) and `audit_missing`. The ERP sweep logs the counts; it changes nothing. The next correction of the same original restores a lost claim or link and never makes a second replacement.
- **Audit.** Two audit rows (`accounting.supersede_blocked`): `role: original` with `superseded_by`, and `role: replacement` with `supersedes`, each with actor, reason, old and new date and the amount; no payload and no secret. They are part of the
  correction's transaction. The replacement row's `meta` holds `supersedes`, `corrects_event_id` and `correction` (kind, dates, amount, remaining before, reason, by, at); the original's `meta` gains `superseded_by`, `superseded_at`, `superseded_by_actor`, `supersede_reason`; its payload is byte-identical.

A row Core skipped for a filed period stores only ids and cannot be superseded yet (`payload_not_stored`). A different amount or payload needs a Core-built event and is not offered. `enqueueErpEvent` refuses
(`event_id_reused_with_different_payload`, nothing written) any event under the id of a sent, applied, dead-lettered or held row whose financial content differs.

**ERP acceptance of the supersession contract: NOT confirmed.** Nothing in sedra-erp (main, PRs #119, #120, #124, `docs/core-contracts/*`) defines `supersedes` or `corrects_event_id`, and ERP refuses unknown fields
with 422 on its events. So the reference lives ONLY in Core's outbox `meta`; nothing extra is sent to ERP. The replacement is an ordinary new event under a new event id that ERP validates itself
(period, caps, `event_id_reused`). ERP's published rule for a `period_closed` event is: send it again only after a person reopens the period, or send it under a NEW event id with a date outside the period
(`erp-held-event-release.md`); that is the shape used here.

#### ERP confirmation still needed (contracts issue 39)

1. A machine-readable resolvable-by field on `credit_note_open` (for example `resolvable_by: "payment.refunded"`) and, ideally, the blocking credit note id and its outstanding amount, so Core does not infer the dependency or the "enough was refunded" condition.
2. Whether an additive reference field (`supersedes` / `corrects_event_id`) will be accepted on the apply_event envelope (today ERP rejects unknown fields); until then it lives in Core's `meta` only, and the question stays open.
5. Whether ERP wants the replacement of a blocked event to be linked to the original in its own audit trail, and in which field.
3. Whether ERP raises `credit_note_open` for any event other than the amount-aware `order.cancelled`, and the amount-aware cancellation fields Core must send.
4. Whether ERP can return the closed Accounting Period window with `period_closed`.

Refund basis: Core's refundable basis (per-line rounding of net and tax) can sit a few fils either side of the ERP invoice total, on
exclusive and inclusive orders alike. A refund above the basis is refused in Core as `invalid_amount`; a refund of the full charge can
therefore be refused when the basis is below it. Not changed here (reported to the owner).
- ERP is asked to post a line with the given class regardless of the item master, to check the rate against its template (mismatch:
  422 `tax_treatment_mismatch`, no invoice), and to credit each refunded line with the class of the ORIGINAL invoice line. The
  `tax_lines[].rate` of a refund (below) always equals the `rate` the invoice line carried (`0.00` for zero and exempt).
- `product.upserted` keeps `tax_class: "standard"`: Core has no product tax class yet (roadmap TXR-21), so the item master cannot say
  more than the invoice line does. Until ERP confirms the fields, a zero-rated or exempt sale is only posted correctly if the item
  master happens to hold that class.
- Not sent to an ERP that has not confirmed the fields: keep the flag off. The flag loads the order's tax line code, description and
  rate (items and shipping) only when on.

### `payment.refunded` for a refund recorded outside Sedra (additive)

A refund the merchant completed at the provider's own portal (`payments.refund_record_external`, confirmed) is not a
return or a cancellation, so Core issues no credit note for it. Its `payment.refunded` event therefore carries three
additional fields. Gateway and offline refunds are unchanged (the five base fields only). The three fields come together
or not at all (ERP needs the contract change that accepts them before a business receives such an event).

```json
{
  "type": "payment.refunded",
  "event_id": "ref_<refund id>:refunded",
  "order_id": "order_...",
  "date": "2026-12-20",
  "amount": 4.4,
  "invoice_ref": "ord_<order id>:invoiced",
  "tax_lines": [
    { "sku": "SYN-WIDGET", "rate": "10.00", "taxable_amount": "2.500", "tax_amount": "0.250" },
    { "sku": "SEDRA-DELIVERY", "rate": "10.00", "taxable_amount": "0.250", "tax_amount": "0.025" }
  ],
  "external_refund": {
    "provider": "benefit",
    "provider_refund_reference": "BNF-RF-1001",
    "confirmed_at": "2026-12-20T09:00:00.000Z",
    "confirmation_source": "person_confirmed"
  }
}
```

- Credit-note rule: ERP issues the credit note from `invoice_ref` + `tax_lines`. Core does not issue one.
- `invoice_ref`: the id of the order's `order.invoiced` event, the invoice to reverse.
- `tax_lines`: the refund's share of each invoiced line (items by sku, delivery as `SEDRA-DELIVERY`), net of discounts.
  `rate` is a percent string (2 decimals); `taxable_amount` and `tax_amount` are BHD decimal strings (3 decimals), never
  floats. Split: each line is multiplied by refund / invoice total and rounded half away from zero; the rounding difference
  (fils) goes to the largest line's `taxable_amount`, so all `taxable_amount` + `tax_amount` add up to exactly `amount`. A full
  refund equals the invoice's own figures. When the order carries no tax data the list is explicitly empty (`[]`).
- Original invoice basis (owner decision 2026-12-22; this replaces the split above whenever the invoice is recorded with
  exact totals): the figures are those of the `order.invoiced` row (or, before it exists, of the invoice as it will be
  built), less the `tax_lines` of earlier refunds. The refund is spread over what remains of every line's net and tax in whole
  fils, largest remainder first, never above a part, so refunds never credit more than a line and a refund of the rest closes
  the invoice exactly. A refund above what remains is `invalid_amount`. Every recorded figure is read exactly (whole fils, never rounded; see `refund-basis.md`). A recorded line that the order no longer matches is
  held as `invoice_amended`; tax or an earlier credit that cannot be placed exactly is held as `invoice_unverified`.
- `external_refund.confirmation_source`: `provider_verified` (the provider confirmed the reference and amount) or
  `person_confirmed` (a person with the confirm permission checked the portal or statement).
- Emitted only after the refund is confirmed (never while `pending_reconciliation`), once per refund (same deterministic
  `event_id`, replay safe), under the existing ERP flags (nothing is sent while they are off). VAT effective-date logic is
  not touched. For an order placed before the books started, `invoice_ref` points at an invoice that is not in the ledger;
  ERP posts such a refund against opening balances as for any pre-ledger refund.

### `payment.refunded` for a standalone offline or gateway refund (owner decision, contracts issue 39)

A refund that is not a return, a cancellation or a receipt reversal (no `order.returned` / `order.cancelled` for the order, none received or cancelled in
Medusa) carries `invoice_ref` and the same exact `tax_lines`, **without** `external_refund`; ERP issues the money-only credit note and pays it. Cumulative
standalone refunds above the invoice total are refused by Core before anything is enqueued. Pre-ledger orders and refunds that follow a return or
cancellation keep the five base fields. Id `ref_<refund id>:refunded` and the stored payload are unchanged on re-send. A standalone refund moves no stock and
emits no inventory event.

**Status: gated OFF; the ERP change is pending.** ERP main currently requires all three of `invoice_ref`, `tax_lines` and `external_refund` on
`payment.refunded`, so the pair-only shape is rejected today. The ERP-side pair-only change (`external_refund` optional; `external_refund` alone
still invalid) is not merged or deployed. Until it is, the standalone path is closed by the fail-closed flag `SEDRA_ERP_STANDALONE_REFUND` (default
OFF): a standalone refund is recorded in the outbox as `held` with reason `erp_not_deployed` (the event as built, inspectable, counted against the
invoice cap, never delivered). Setting the flag after ERP deploys releases those rows in place under the same event id. Also held, never sent: a
refund whose order was amended after invoicing (`invoice_amended`, the posted invoice no longer matches the order, so `invoice_ref`/`tax_lines`
would not reverse it) and a standalone refund whose posted invoice cannot be verified (`invoice_unverified`). The cap is cumulative over every
payment and stored refund row of the order, and one refund id is one event id (`ref_<refund id>:refunded`), so a second credit note for the same
refund cannot be created. Refunds recorded outside Sedra (all three fields) are not affected.

### payment.reversed (additive, same gates as `payment.refunded`)

A reversal corrects a receipt that was recorded by mistake. Unlike `payment.refunded` (which follows a credit note and lowers the
order value), it cancels the receipt only. Event fields (all immutable once emitted; tenant and ERP business travel in the envelope,
never in the event):

| Field | Value |
| --- | --- |
| `type` | `payment.reversed` |
| `event_id` | `rev_<reversal record id>:reversed`, deterministic, at most 90 characters; never reused with changed content |
| `order_id` | the order |
| `payment_id` | Core's payment record id of the receipt being reversed |
| `original_event_id` | event id of the receipt being reversed (`pay_<payment id>:captured`, the per-capture id, or the advance id) |
| `reversal_reference` | the reversal record id |
| `amount` | positive exact decimal string with the currency's digits (BHD: `"4.995"`, never a float); never above the original receipt |
| `currency` | `BHD` |
| `date` | business-local date the reversal was recorded (`YYYY-MM-DD`), not the receipt date |
| `reason` | sanitized, at most 140 characters |
| `authorized_by_role` | `owner` (reversal is owner-only and person-only) |

Delivery: `depends_on = [original_event_id]`, so it is held until the receipt applied; when the receipt was skipped as pre-ledger the
reversal is skipped the same way (`pre_ledger`), never sent. A replay of the same reversal (emitter, rebuild, sweep, concurrent retry)
returns the existing outbox row; re-enqueueing with different content never changes the stored payload. A reversal that Core rejects
(`already_reversed`, a partly refunded payment, wrong record) emits nothing. Core stops emitting `payment.refunded` for the refund row
Medusa writes for a reversal (recognised by its note `Reversal of <record id>: ...`).

Expected accounting (ERP owns the ledger): the receipt posting is reversed by a NEW reversing entry dated `date` (Dr receivable or
advance, Cr bank or cash for `amount`); original documents are never deleted or amended; the invoice is outstanding again; order
value unchanged; NO credit note and NO VAT change. ERP rejects (422) a reversal exceeding the original receipt net of earlier
reversals; a replay of the same event id is `duplicate: true`; the same id with a different payload is 422 `event_id_reused`.
Status: final on the Core side (owner decision); ERP confirms on contracts issue 39 before any activation; Core's mirror (`erpContractViolation`) validates every field.

Bahrain VAT is taken from Core's tax lines (net prices, never recomputed); Core's expected invoice total is in `meta`.
Delivery order is enforced in SQL (`depends_on` must be applied). A dead-lettered invoice keeps its payment waiting and
visible in `accounting.sync_status` (`blocked_by_dead_letter`).

Dead letters Core creates itself, without a call: `contract:<field>` (Core's mirror of ERP's validator),
`marketplace_unsupported` (an invoice of an order with an item of another business than the order's, so marketplace
orders are not posted and nothing is written to the vendor's outbox; open question 3), `retries_exhausted:<reason>` (30
attempts, also when the site does not exist yet). A fact Core could not build (`unsupported_currency`, `invalid_input`...)
is stored without an event; the sweep and `accounting.retry_failed` rebuild it from its source in place (same event id)
once it can be built, and `retry_failed` reports the ones that still cannot as `still_unbuildable` instead of requeueing
them. Customer names are cut to 140 characters. `SEDRA_ERP_GATEWAY_URL` must be https with no path or credentials (plain
http only for loopback, private-network IPs or a Railway private host `*.railway.internal`, which is how the
production gateway is reached, e.g. `http://sedra-erp-gateway.railway.internal:8080`); otherwise the gateway counts as not configured.

### One-fil discrepancies and `accounting.resolve_rounding` (additive, Core only, nothing sent)

Where a difference of 0.001 (one fil, BHD has 3 decimals) between Core's figure and the ledger's can show up today: `reconcileBusiness`
(`erp/sweep.ts`) asks ERP for the amount of every applied document and stores `erp_amount`, `core_amount` and `status` in the row's
`meta.reconcile`. Core's basis is `meta.core.expected_invoice_total` for `order.invoiced`, amount less `psp_fee` for `payment.captured`, and
`amount` for refunds and deposits. The tolerance is 0.002 for an invoice (so one or two fils read `matched`: ERP posts Core's figure with
`disable_rounded_total` and the whole-document rounding can differ) and 0.0005 for the other types (one fil reads `mismatch`, is audited once as
`reconcile_mismatch` and counted in `accounting.sync_status.reconcile.mismatch`). The other places a fil can arise (per-line tax rounding, the
refund largest-remainder split, Core's refund basis against the invoice total, `held_total_drift`) end in the same comparison or in a hold, and are
not changed here.

`accounting.resolve_rounding` (people only, MCP-exempt like `accounting.supersede_blocked`; manager role plus `vat.manage`; refused while an
administrator acts as the business; tenant-scoped) lets an authorised person acknowledge and close such a difference.

- Input: `event_id` (an applied `order.invoiced`, `payment.captured` or `payment.refunded`), `reason` (3 to 300 characters), optional `dry_run`.
  The pipeline's `dry_run` and an idempotency key apply. Amounts are never input: both figures come from stored data and are compared in integer
  fils (BigInt, strict 3-decimal parse, never floats).
- Caps: the difference (ledger minus Core) must be exactly 0.001 or -0.001. Zero is `nothing_to_resolve`; 0.002 or more is
  `discrepancy_exceeds_one_fil`; a figure that is not an exact 3-decimal amount is `discrepancy_figures_unreadable`; no recorded ledger figure is
  `no_ledger_figure`. One resolution per document: the same reason returns the same result (`already: true`), another reason is `already_resolved`.
  A dead-lettered document is `document_dead_lettered`, one not applied is `document_not_applied`, another type is `rounding_type_not_supported`, an
  unknown or other business's document is 404 `rounding_document_not_found`. A document dated inside a VAT period Core filed or a period ERP reports
  closed is `rounding_period_closed` (never re-dated); if ERP's `closed_periods` cannot be read the call fails closed with
  `rounding_period_check_unavailable`. All checks run inside the per-order credit lock (`withOrderCreditLock`) at dry run and at execute.
- What is stored: one guarded update adds `meta.rounding_resolution` to the original outbox row (id, actor, role, reason, `before` and `after`
  figures as decimal strings, time, request id, `state: "resolved_rounding"`) plus one audit entry. The payload, event id, status, `meta.reconcile` and
  every amount are not modified. No outbox event is created and nothing is sent to ERP; no entry is posted by Core.
- Where it shows: `accounting.sync_status` `reconcile.resolved_rounding` (a resolved row no longer counts in `reconcile.mismatch`) and the additive
  `reconcile_discrepancies` list (`state`: `open_discrepancy`, `within_tolerance` for an invoice one fil off, or `resolved_rounding`; figures; `resolvable`).
  The sweep no longer re-compares a resolved row, and its writes touch only `meta.reconcile`, so a resolution made while ERP is being asked is never lost.
- ERP today: the ledger posts Core's figure; the owner's brief says ERP closes the fil with `result.adjustment`. That field is not in this repository
  or in sedra-erp at c7cfad1, so it is treated as unconfirmed and Core does not rely on it. Questions for ERP are in the PR.

## Feed: ERP to Core

`POST /api/method/sedra_erp.api.feed_events` `{after?, limit: 100}` -> `{ok, events, next, has_more}`, signed like every
other call, called by the `sedra-erp-sweep` job for every `ready` test business (at most 10 pages a pass). Events
(`invoice.issued`, `credit_note.issued`, `depreciation.posted`) are stored read-only in `foulad_erp_inbound`.
- Rows are unique by business and `event_id`, never by `event_id` alone, because each ERP site names its own documents; and the cursor is stored in the same transaction as its page.
- An event whose entity version is not newer than one Core holds is `ignored_stale`.
- A page with a foreign `business_id`, a non-`erp` origin, an unknown type, a missing field or `data` over 64 KiB is
  refused whole, and its cursor is kept.
- Reason codes: `feed_contract:<field>`, `feed_http_<status>`, `feed_feed_malformed`.
- Corrections: `invoice.cancelled`, `credit_note.cancelled`, `depreciation.cancelled` are version 2 of the issued entity
  (event id `...:v2`) and must carry `data.cancels_event_id` (`feed_contract:cancels_event_id` otherwise). An amendment
  is a new issue event with `data.amended_from`. All timestamps are UTC with an explicit `Z`.
- Inbound reconciliation: after each pull the sweep sends the ids of rows not yet `matched` (at most 500) to
  `sedra_erp.api.reconcile`, which also accepts feed ids and returns `found[id] = {amount, cancelled, type, amended_from,
  currency}` plus `totals.feed[kind] = {published, published_amount, cancelled, cancelled_amount}`. Each row becomes
  `matched` (same amount; a cancellation also needs `cancelled: true`), `mismatch` or `erp_missing`. Totals per kind:
  `matched`, `behind` (Core holds fewer, it has not pulled yet) or `mismatch` (audited, `inbound_reconcile_disagreement`).
  Holding fewer right after a pull that reached the end of the feed is a `mismatch` (`totals_unreachable`). Audits are
  written on change only. `cancels_event_id` must be the v1 id of the same entity, and `data.total` (`data.amount` for
  depreciation) must be a finite number (`feed_contract:data.total` / `data.amount`).
- Status: `accounting.sync_status.inbound`. Decision: ADR 0021 addendum.

## Durability and catch-up

Outbox row first (unique deterministic `event_id`), then delivery with retry. The `sedra-erp-sweep` job (every 10 min)
re-enqueues invoices, captures (every capture without an event), refunds and cancellations of the last 14 days that have no outbox row because the
subscriber failed, requests ledgers for opted-in test businesses and repeats master data seeding. It then calls
`sedra_erp.api.reconcile` (at most 500 event ids): matching amounts (within rounding) are recorded, documents ERP lacks
are re-enqueued, a mismatch is audited. No fact is lost silently and none is duplicated.

## Recovery of failed or waiting events (per event, audited)

Additive 2026-12-23. Nothing here is bulk, automatic or silent, and no flag is added.

**Report (read-only).** `accounting.recovery_report` (manager, one business, MCP-readable), `GET /sedra/app/admin/accounting/recovery-report[?tenant_id=]`
(platform admins) and `npx medusa exec ./src/scripts/accounting-recovery-report.ts [ten_...]` (prints one `RECOVERY_REPORT_JSON {...}` line; optional tenant id) return the same JSON: every non-applied row grouped by status and reason, cause (owner, by design or defect, retryable,
release path, which counter shows it), event type with its ledger and VAT effect, age, tenant and tenant class (`synthetic_qa`: `qa-` handle or
`settings.test_business`; `demo`: `settings.demo_data`; `real`), with exact decimal amounts per currency (never summed across currencies;
BHD 3 decimals). SELECTs only; payload text is never read, so no customer data leaves the database.

**Requeue.** `accounting.requeue_event` re-queues dead-lettered (`failed_permanent`) events one by one; `accounting.acknowledge_unrecoverable`
records that a non-retryable one cannot be recovered. Both: people only (never API clients, devices, system actors or an administrator acting as
the business), role manager or owner AND the `invoices.issue` permission, not offered over MCP. Dry run is the default (`dry_run: true`) and returns,
per event, its amount, cause, attempts and ERP posting status plus a `digest`; executing needs that digest and a reason of at least 10 characters
and is refused with `recovery_set_changed` if anything differs. At most 25 events per call and 50 recovery actions per business per rolling day.
`tenant_kind` (`real` or `test`) must equal the business's class: a QA business is recovered only when typed `test`, a real one never as `test`.

Refused per event: not `failed_permanent`; cause not retryable (a 422 or other 4xx rejection, `business_mismatch`, `payload_mismatch`, an event
Core never built, a business that was not eligible, flag off or ERP not deployed: those are `held` and use `accounting.release_held`); payload no longer
passes the contract mirror; erp_sync off or business not eligible or not `ready`; the posting date inside a filed VAT period (`closed_period`);
a row already superseded by `accounting.supersede_blocked`: a LIVE replacement that names it (`supersedes` column or `meta.supersedes`, even when the original's `meta.superseded_by` claim was lost) is `superseded_by_correction`; a skipped replacement is never sent and does not count; a claim with no live replacement is `superseded_replacement_missing`, reported as its own cause: re-run the correction (a person chooses the date) which restores the claim or creates the single replacement, and recovery keeps refusing the row meanwhile; a dependency that is not pending, sent or applied; a refund that with the other open refunds exceeds the invoice total (checked inside the order
credit lock, exact BHD units). Retryable causes: `retries_exhausted:erp_not_ready_7d`, `retries_exhausted:erp_site_missing`, and every other
`retries_exhausted:<reason>` (network, 5xx, 401, 423, 429).

**No duplicate documents.** Before a requeue the ledger is asked read-only, by deterministic event id, through `sedra_erp.api.reconcile`.
Found: the row is marked `meta.recovery.posted_at_erp` (document reference stored, status unchanged) and is NOT re-sent. Not found is trusted only for
`order.invoiced`, `order.returned`, `order.cancelled`, `payment.captured`, `payment.refunded`, `deposit.received`, `payout.settled`,
`chargeback.opened`, `purchase.invoiced`, `purchase.paid` and `expense.recorded` (their ledger document carries `sedra_event_id`). Any other type, a
failed lookup, an unconfigured gateway or an id missing from the answer is refused as `posting_status_unknown` (fail closed). The lookup runs before the
database transaction and its answer is part of the digest.

**`accounting.retry_failed`** (manager, approval) applies the same protections without the ledger lookup (the ledger keys on `event_id`, so a replay never posts twice).
It leaves, and lists in `excluded`: acknowledged or `posted_at_erp` rows, booking events (`booking_held`; a booking row is stored and healed as `held`, never
dead-lettered for a contract violation), `business_mismatch`, events that fail the contract (`payload_invalid`), dates inside a filed VAT period
(`closed_period`; the ledger's own `period_closed` refusals stay retryable) and refunds above the invoice (checked under the order credit lock). Other ledger
refusals (422) stay retryable once their cause is fixed. Each requeue appends to `meta.recovery.retries` (actor, role, request id, before state) and an audit log row.

**Evidence is never overwritten.** The event id and `payload` are never written. `attempts`, `last_error_reason`, `last_http_status`, `created_at`
and every earlier `meta` key are kept; a requeue moves only `status` (to `pending`) and `next_attempt_at` (to now), and clears
`meta.erp_not_ready_since` (its old value is in the history). Each action appends to `meta.recovery.history` (time, mode, action, actor, role,
reason, request id, digest, cause, before and after state) and writes one audit row (`accounting.requeue_event` or
`accounting.acknowledge_unrecoverable`). `attempts` keeps counting, so a requeued row has the one supervised attempt the cap leaves: if ERP fails it
again it is dead-lettered again with the new reason and the history keeps the old one. Replaying the same approved call changes nothing; two
simultaneous calls have one effect (order credit lock `sedra:order-credit:<tenant>:<order>`, then row locks).

Open question for ERP (issue 39): there is no per-event status endpoint. `reconcile` answers for documents that carry `sedra_event_id`, so a
master-data or other non-ledger event cannot be proven not-posted and its requeue is refused. A row marked `posted_at_erp` stays `failed_permanent`
(Core never sets `applied` without a 2xx), so events that depend on it stay blocked until a separately approved reconciliation path exists.

## Closed by the published contract

Envelope and endpoint (old 1, 2), provisioning trigger and state reporting (3), item mapping and who creates items (5,
master data events), actor attribution (10), rounding (7: residue line), shipping, refunds, cancellations, deposits (8),
retry model and nonce (11).

## Still open for the ERP side

1. Unregistered businesses: the adapter applies the 10% VAT template; how should an invoice of a business with no VAT
   registration be posted (PR #9/#10)?
2. `payout.settled` and `chargeback.opened`: which Core data is the source (PSP settlement report rows, provider
   dispute webhooks)? Core has neither stored yet (PR #12).
3. Marketplace orders: are vendor allocations posted, and to which ledger (PR #10)?
4. `psp_fee` on `payment.captured`: Core holds no provider fee; confirm it stays optional (PR #12).
5. 401 is retried by Core; confirm a signature failure is never permanent (PR #9).

### Enterprise dedicated database (additive, 2026-12-10)

`settings.erp_profile.dedicated_database_ref` (set by a platform admin only) makes Core send `entitlement {basis: "enterprise", reference}` on `POST /v1/provision`; ERP then gives the business its own database even in pooled mode (sedra-erp #55). Without the reference Core never claims `enterprise`. Three synthetic test businesses (`qa-pool-a`, `qa-pool-b`, `qa-enterprise-a`) are created once by a deploy script for the production pooled-mode validation; real merchant accounting activation stays off.

Fixtures (2026-12-11, `qa-pool-a` only): `SEDRA_QA_POOL_FIXTURES=1 npx medusa exec ./src/scripts/qa-pool-fixtures.ts` (also run by the `erp-pool-validation-fixtures` deploy script when the flag is set) ensures product handle `qa-pool-a-300`, SKU `QA-POOL-A-300`, variant `Fixture 300.000 BHD (synthetic)`, published, BHD 300.000, opening stock 0 (set stock as the QA identity with `inventory.levels.set`), and the identity `apple.qa-pool-a@fixtures.example.test` (role manager, qa-pool-a only, never platform admin, no password; sign-in is developer sign-in with the test credential held by Guardian). `npx medusa exec ./src/scripts/qa-pool-verify.ts` is a read-only routing check (JSON lines, exits non-zero when outbox rows cross between the two synthetic businesses); it is never run on deploy. `qa-pool-b` stays empty.
