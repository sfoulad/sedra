# Core inventory movement emitter and accounting setup (design, Core side)

Status: design proposal, 2026-12-11. Docs only (risk R0): no code, migration, flag, deployment or contract change is made or implied.
Real merchant accounting stays disabled (`SEDRA_ERP_REAL_MERCHANT_ACTIVATION` unset); no activation gate changes.
Every wire name below that is not already in `lib/foulad/erp/events.ts` is a proposal that ERP must confirm; Core invents no endpoint.

Cited, not repeated: [accounting-integration-record](../accounting-integration-record.md) (study lead decisions 1 to 3, section 5
inventory evidence), [business-fundamentals-audit-core](../business-fundamentals-audit-core.md) (BFA-I-01 to I-11),
[accounting-setup](accounting-setup.md), [accounting-sync](accounting-sync.md), [accounting-ownership](accounting-ownership.md),
[erp-purchasing](erp-purchasing.md), [expense-modernization-gap-assessment](../expense-modernization-gap-assessment.md),
[tax-compliance-gap-assessment](../tax-compliance-gap-assessment.md). ERP input: `docs/core-contracts/erp-accounting-lifecycles-evidence.md`
in sedra-erp (sections 3, 3.1, 3.2 and 4), cited as ERP-EVIDENCE.

Paths below are relative to `foulad/apps/backend/src/` and were checked to exist at `origin/foulad/main` 8fa4010729.

## 0. What exists today (facts the design builds on)

| Fact | Where |
|---|---|
| Outbox: one row per deterministic `event_id` (unique), statuses pending, sent, applied, failed_permanent, skipped; `depends_on`, `meta` (Core figures, never sent), `payload`, lease and backoff | `modules/erp/models/erp-outbox-event.ts`, `lib/foulad/erp/outbox.ts` |
| `type` is a database enum; it already grew by migration (quotation types) | `modules/erp/models/erp-outbox-event.ts`, `modules/erp/migrations/` |
| ERP event types and wire field allow-lists, mirrored contract check `erpContractViolation`, id pattern `ID_RE` (8 to 96 chars) | `lib/foulad/erp/events.ts` |
| No inventory, fulfilment or delivery event type exists in `ERP_TYPES` | `lib/foulad/erp/events.ts` |
| `order.invoiced` is emitted on `order.placed` / `order.completed`; ERP posts stock at invoice (`update_stock=1`, record section 1, ERP-EVIDENCE 3.2) | `subscribers/erp-order-invoiced.ts`, `lib/foulad/erp/emit.ts` |
| Return: `order.return_received` becomes `order.returned` (credit note) | `subscribers/erp-order-returned.ts` |
| Medusa fulfilment workflow adjusts inventory levels at fulfilment creation and emits `order.fulfillment_created`, `delivery.created`, `shipment.created`, `order.fulfillment_canceled` | Medusa `packages/core/core-flows` (`create-fulfillment.ts`, `events.ts`); Core already listens to the first two (`subscribers/order-delivery-lifecycle.ts`, `subscribers/living-workforce.ts`) |
| Core-originated stock changes: `inventory.levels.set` (note accepted, never stored), `inventory.levels.bulk_set` (7 day idempotency record) | `lib/foulad/capabilities/inventory.ts`, `lib/foulad/inventory-bulk.ts` |
| Medusa keeps level snapshots only: no per-movement history, reservation rows change and disappear | BFA-I-04 |
| Reconciliation of applied rows against ERP (`reconcileEvents`, requeue at most `RECONCILE_MAX_REQUEUES`), sweep for facts without a row | `lib/foulad/erp/client.ts`, `lib/foulad/erp/sweep.ts` |
| Core's own activity label `order.fulfilled` (capability `orders.fulfillment.create`) is NOT a Medusa or ERP event | `lib/foulad/business-activity.ts` |

Naming note: Medusa's event is `order.fulfillment_created`. `order.fulfilled` in this document means the proposed ERP wire event
(ERP-EVIDENCE 3.2 step 3), never the Medusa event and never the activity label.

## A. Inventory movement emitter

### A1. Which events become movements

One Core movement record per physical stock change that Core can observe at the moment it happens. Types are a closed set.

| Movement type | Core trigger (the single capture point) | Sign | Wire event (proposal) | Phase |
|---|---|---|---|---|
| `sale` | Medusa `order.fulfillment_created`, one line per fulfilled item and location; partial quantities allowed; kit lines multiply by `required_quantity` | negative | `order.fulfilled` (Delivery Note, ERP-EVIDENCE 3.2) | P4 |
| `sale_reversal` | Medusa `order.fulfillment_canceled` | positive | reversal of the `order.fulfilled` event | P4 |
| `return` | `order.return_received` with restock | positive | existing `order.returned` stays the posting source for invoice mode; return Delivery Note only in delivery mode | P6 |
| `adjustment` | `inventory.levels.set` and `inventory.levels.bulk_set` after the level is written (delta = written value minus the value read under the lock) | signed | inventory movement family (Stock Entry Material Receipt or Issue) | P3 |
| `count` | a counting session that sets absolute quantities (no Core route yet: BFA-I-10) | signed delta against book | same family (Stock Reconciliation) | after BFA-I-10 |
| `opening` | baseline at books start, see A7 | positive | same family (Stock Reconciliation, opening) | P5 |
| `receipt` | not emitted by Core. ERP posts stock-in through Purchase Receipt or a stock-item bill and Medusa never learns of it (record section 5). Whether Core records a Medusa-side increase is open question Q4 | positive | none | decision |
| `transfer`, `damage`, `expiry` | no Medusa workflow or Core capability exists (BFA-I-09, I-11). Transfer is modelled later as two movements sharing one source reference; damage and expiry are adjustment reason codes | | | later |

A movement type has exactly one posting source (ERP-EVIDENCE 3): a sale never also arrives as an adjustment. Core enforces this at
capture: the adjustment capture is skipped for a level change whose `source` is a fulfilment workflow, because the fulfilment
event already records it.

Out-of-band level changes (Medusa admin, a direct workflow call) are not captured. They are detected, not prevented (A5).

### A2. Immutable identity

A movement is never updated or deleted. Fields:

| Field | Rule |
|---|---|
| `movement_id` | deterministic, unique, at most 96 characters matching `ID_RE`; hashed with the same pattern as `advanceEventId` when longer |
| `tenant_id` | the business; every query scoped by it |
| `type`, `reason` | closed type set; reason code from a closed list per type (adjustment: `received`, `correction`, `damaged`, `expired`, `shrinkage`, `other`) plus the stored note (closes the `note` gap of BFA-I-02) |
| `source_ref` | order, fulfilment, return, or capability call (idempotency key) or session id |
| `variant_id`, `sku` | both; sku is what ERP keys on (`product.upserted`), so a movement for a variant whose product event is not yet applied depends on it |
| `inventory_item_id`, `location_id` | Medusa identities; warehouse name for ERP is the stock location code mapping, default `Stores` until ERP warehouses exist |
| `quantity` | signed integer in stock units (Medusa levels are integers) |
| `effective_at` | instant of the physical change (fulfilment time, adjustment time) in UTC, plus the business-local `date` computed with `localDate` and the tenant timezone |
| `stock_before`, `stock_after` | the level read and written under the lock; powers chain continuity (A5) |
| `seq` | per (tenant, variant, location) monotonic number assigned under the lock |
| `reverses` | the `movement_id` it reverses, or null |
| `actor` | the outbox actor mapping (`actorFrom`) |

Deterministic ids:

| Type | `movement_id` |
|---|---|
| sale | `mv_ful_<fulfillment_id>_<variant_id>_<location_id>` |
| adjustment (single) | `mv_adj_<hash(idempotency_key, variant_id, location_id)>` |
| adjustment (bulk) | `mv_adj_<hash(batch id, row index, variant_id, location_id)>`, so a replayed batch yields the same ids |
| return | `mv_ret_<return_id>_<variant_id>_<location_id>` |
| reversal | `rev_<original movement_id>` (ERP form `reversal:<original_event_id>`, ERP-EVIDENCE 3.1; hashed if over 96) |

The ERP wire `event_id` equals the movement id (one event per movement line, or one per fulfilment carrying its lines with id
`ful_<fulfillment_id>:fulfilled`; Q2 asks ERP which). Sale and adjustment ids can never collide because their prefixes differ.

### A3. Idempotency and concurrency

- Idempotency: unique index on `movement_id`; a second capture of the same source returns the existing record (no second row, no
  second outbox row), mirroring `enqueueErpEvent` (`findByEventId`). Event bus redelivery of `order.fulfillment_created` is therefore safe.
- A second guard unique index on (`type`, `source_ref`, `variant_id`, `location_id`) catches a different id for the same source.
- Concurrency: read level, write level and insert the movement happen under a Postgres advisory lock keyed by (tenant, variant,
  location) (the provisioning pass already uses an advisory lock, `lib/foulad/erp/provision.ts`). `stock_before` and `stock_after` are
  recorded; the movement delta is what the lock observed, never what the caller asked for. Two concurrent absolute sets therefore
  produce two movements whose deltas sum to the real change.
- Ordering to ERP: each movement row sets `depends_on` to the previous movement event of the same (variant, location) (the outbox
  already holds a row until its dependencies are `applied`). A dead-lettered earlier movement blocks later ones; they count as
  `blocked` in `accounting.sync_status`, which is the intended visible failure, not a silent skip.
- The movement is written in the same database transaction as the outbox row (same pattern as other emitters); a failure to enqueue
  never rolls back stock (stock is Medusa's; the sweep, A6, repairs a missing row). Conversely an ERP failure never changes stock.

### A4. Reversal rule

Never edit or delete. A correction is a new movement with `reverses` set, opposite sign, own id (A2), same `source_ref` family, and
the reason `reversal`. Reversing a reversal is refused. A cancelled fulfilment produces exactly one `sale_reversal` per sale movement.
An adjustment made in error is corrected by a new adjustment, not a reversal, unless the owner of the capability call asks to undo it
(then reversal). Closed accounting periods: a movement dated in a filed VAT period is held (`skipped`, `closed_period`) exactly like
other dated facts (`accounting-setup.md`, closed period section); Core never re-dates it.

### A5. Reconciliation Core versus ERP (per movement, not only aggregate)

Aggregate control (ERP-EVIDENCE 3): Core supplies Medusa physical quantity per sku and location; ERP returns Bin quantity,
valuation and the difference (`inventory_reconciliation`, a proposed ERP report; Core exposes it through the existing
`finance.erp_report` path only after ERP delivers it, `lib/foulad/erp/finance-reports.ts`).

Per movement control, run by a Core job (extends the sweep, `lib/foulad/erp/sweep.ts`; read-only toward ERP):

| Defect | Detected by | Action |
|---|---|---|
| Missing (Core movement, no ERP document) | `reconcileEvents` over applied movement ids (up to 500 per call) plus outbox rows stuck pending; ERP report lists Core ids it never saw | requeue idempotently, at most `RECONCILE_MAX_REQUEUES` times, then `mismatch` audit item shown in `operations.failed` |
| Duplicated (two ERP documents for one source) | ERP report groups by source reference; Core side prevented by A3 unique indexes | audited `mismatch`; never auto-corrected; a reversing movement is a human decision |
| Misordered (valuation-relevant backdating) | Core: `seq` order disagrees with `effective_at` order for the same variant and location; ERP report flags backdated postings | review item; Core never re-dates |
| Out-of-band change | chain break: `stock_before` of movement n+1 is not `stock_after` of movement n | review item naming the variant, location and the unexplained delta; Core may offer an adjustment proposal (approval, never automatic) |
| Timing difference in invoice mode | stock left ERP at invoice, left Medusa at fulfilment (record section 5) | reported as `invoiced_not_fulfilled` quantity per sku so it is not read as a defect |

All results are Core figures plus ERP answers; nothing is derived from ERP output alone.

### A6. Where the record lives, and migration impact (proposal)

Option 1: reuse only the ERP outbox. Rejected as the sole store: the outbox is delivery state (a skipped or dead-lettered row is not
a movement history), it has no per-variant sequence or before/after, and reconciliation must see movements even when ERP delivery is
off or the business is in invoice mode.

Option 2 (recommended): a small immutable Core table plus outbox rows.
- New model `foulad_erp_movement` in the existing erp module (`modules/erp/models/`), insert-only (no update path in the service),
  columns as A2, unique `movement_id`, the guard unique index of A3, index (`tenant_id`, `variant_id`, `location_id`, `seq`).
- Outbox: add event type values to the `type` enum (proposed `order.fulfilled` and the inventory family name once ERP confirms it),
  `meta.core` carries `movement_id`, `seq`, `stock_before`, `stock_after`.
- Migration impact: additive only (one new table, enum values added to the outbox check constraint); no data rewrite, no existing row
  touched. Generated, never hand-written: `DATABASE_URL=postgres://sedra:sedra@127.0.0.1:5432/sedra_gen npx medusa db:generate erp`
  (scratch `sedra_gen` database). Forward-only in production, same rule as `Migration20261205223429` (never run `down()`); rollback
  is redeploying the previous image and leaving the schema. Risk R3 (migration). The constraint swap briefly locks the outbox table.
- Retention: never deleted by code; tenant-scoped reads only.
- Written only when the flag is on and the business is eligible (no ledger, no movements); there is no historical backfill (A7).

### A7. One stock-posting path per fulfilment; starting baseline

Rules:
1. Core decides when a fulfilment exists as an event: `order.fulfillment_created`, partial quantities allowed, one `order.fulfilled`
   per fulfilment id. No Core code derives fulfilment from invoice time.
2. Per-business posting mode `stock_posted_by` = `invoice` (today) or `delivery`. The mode is stored per business (proposed
   additive nullable column on `foulad_erp_business`, with `stock_mode_effective_at`), default `invoice`, changed only by an audited
   platform admin action after ERP confirms the per-business switch exists (ERP-EVIDENCE 3.2 step 5) and the gates below pass.
3. `order.invoiced` behaviour is unchanged until then: no `stock_posted_by`, no `fulfillment_refs`, `update_stock` stays ERP's default.
   After cutover the invoice event snapshots the mode (`stock_posted_by` on the event, plus in `meta`), so an order invoiced before
   cutover keeps invoice posting forever and its later fulfilments never emit `order.fulfilled`.
4. In `invoice` mode, `sale` movements are recorded in Core (history, chain continuity) but their outbox row is `skipped` with reason
   `stock_posted_by_invoice`. `adjustment` and `opening` movements are sent in either mode, because they never also arrive as a sale.
5. An invoice referring to deliveries ERP has not received is held, never double-posted (ERP answers retryable 503, ERP-EVIDENCE 3.2).

Starting-ledger-baseline rule: a movement history starts at the flag-on instant per business. Stock existing at that instant is
brought into the ledger by one `opening` movement per sku (Stock Reconciliation at the books or cutover date), taken from Medusa
physical quantity at that instant and stored with its own id `mv_open_<tenant>_<sku>_<cutover date>`. Acceptance tests state the
baseline explicitly (units and unit cost before the first test step); expected ledger values are always baseline plus the
study lead's deltas.

Flag and gates:
- Env `SEDRA_ERP_INVENTORY_EMITTER`, default off, read like `erpAutoProvisionEnabled` (`lib/foulad/erp/outbox.ts`): off means no
  movement rows and no outbox rows; the existing `SEDRA_DISABLE_ERP_SYNC` kill switch still wins. No other env or flag.
- Enabling it for any business needs: (1) ERP deployed-evidence for the movement events and the per-business switch (deployed
  version and registered handler, as for `vat.period_closed`, record decision 4), (2) Guardian review of the Core emitter,
  (3) the golden scenario below passing on the synthetic business and the pooled pair, (4) test businesses before any real
  merchant, and real merchants only after `SEDRA_ERP_REAL_MERCHANT_ACTIVATION` is approved by the owner.

### A8. Golden scenario and partial delivery as Core acceptance tests

Source of expected values: the study lead's independently recalculated table (ERP-EVIDENCE section 4, BHD, 10 percent VAT). The
test file holds those numbers as constants with a comment citing the signed table; no assertion reads a value from an ERP response
to decide pass or fail (ERP responses are compared to the constants). Core tests run against a fake ERP gateway
(`lib/foulad/__tests__/erp-samples.ts` style) for Core's own legs and against the synthetic business in the combined run.

Single-step scenario, Core legs (stock baseline before step 5: 10 units at 2.000 = 20.000, from steps 2 to 4):

| Step | Core assertion | Study lead expected value |
|---|---|---|
| 2 to 4 receipt, bill, payment | none: Core has no receipt emitter (Q4); covered by ERP bench and `purchase.invoiced` tests | stock 20.000, GRNI 0, payable 0 |
| 5 order of 4 units, invoice | `order.invoiced` in `delivery` mode carries `stock_posted_by=delivery` and no stock effect; in `invoice` mode unchanged | receivable 22.000, revenue 20.000 (VAT 2.000) |
| 5 fulfil 4 units | one `sale` movement of -4 for the sku and location, `stock_before` 10, `stock_after` 6, one `order.fulfilled` event with id `ful_<id>:fulfilled`, replay creates no second row | after both: six units, inventory 12.000, COGS 8.000 |
| 5 repeat the fulfilment event | no new movement, no new outbox row | unchanged |
| cancel the fulfilment | one `sale_reversal` +4, `reverses` set, chain continuous | inventory back to 20.000, COGS 0 |
| invoice-mode business fulfils | movement recorded, outbox row `skipped` / `stock_posted_by_invoice` | no second stock posting |

Partial delivery extension (order 4 units at 5.000, delivered 1, invoiced 3, delivered 3, invoiced 1):

| Day | Core assertion | Study lead expected value |
|---|---|---|
| 1 deliver 1 | `sale` -1 for fulfilment f1; `order.fulfilled` lines sum 1 | stock 18.000, COGS 2.000, no revenue, no VAT, no receivable |
| 2 invoice 3 | invoice for 3 units, `stock_posted_by=delivery`, no stock | revenue 15.000, VAT 1.500, receivable 16.500, COGS 2.000 |
| 3 deliver 3 | `sale` -3 for fulfilment f2, depends on f1 movement (same sku and location) | stock 12.000, COGS 8.000 |
| 4 invoice last unit | invoice for 1 unit | cumulative revenue 20.000, VAT 2.000, receivable 22.000 |

Gap found: Core emits exactly one `order.invoiced` per order (`ord_<order>:invoiced`, `lib/foulad/erp/events.ts`
`invoicedEventId`). Days 2 and 4 need partial invoices, which Core cannot emit today. Either the partial-delivery acceptance test
runs with one full invoice at day 2 (the day 3 and 4 invoice values then differ and the study lead must supply those figures), or
Core designs partial invoicing as a separate additive contract. Open question Q3.

Further Core tests: ordering chain (movement n+1 waits for n; dead letter blocks and is counted), concurrency (two parallel
adjustments produce two movements with consistent before/after), bulk replay idempotency, closed-period hold, tenant isolation (no
movement of business A visible or sendable for B), flag off writes nothing, kit lines, location mapping, and a chain-break
detection test.

## B. Accounting setup (Core side)

### B1. Current setup status

`GET /sedra/app/businesses/{tenant}/accounting/setup`, capability `accounting.setup_status` (`lib/foulad/capabilities/accounting.ts`,
`lib/foulad/erp/setup.ts`). Six states, fully described in `accounting-setup.md`:

| State | Meaning | Merchant action |
|---|---|---|
| `not_eligible` (reason `not_in_plan`, `not_bahrain`, `paused`, `not_available`) | no ledger possible now | upgrade, or none |
| `waiting_for_details` | `missing` lists `legal_name`, `cr_number`, `business_address`, `branch_location`, `vat_number` with `fix` | complete the named detail |
| `setting_up` | provisioning (progress 0 to 100), or `paused` | none |
| `ready` | books running from `books_start_at` | none |
| `failed` | retry through `accounting.retry_failed` (manager approval) | approve retry |
| `suspended` | platform pause | contact support |

The ledger is created lazily by the first financial fact; `books_start_at` is set once and never moves. Gates unchanged:
`SEDRA_ERP_REAL_MERCHANT_ACTIVATION` off, `SEDRA_DISABLE_ERP_AUTO_PROVISION` wins, limits per pass and in total.

### B2. What Core must collect

| Item | Today | Needed for ledger quality | Core-owned? |
|---|---|---|---|
| Legal name, CR number, registered or branch address | collected, blocks start (`buildProfile` in `lib/foulad/erp/events.ts`) | unchanged | yes |
| VAT registered flag and 15 digit number | `settings.vat` (`lib/foulad/vat.ts`: `vatRegistrationOf`, `VAT_NUMBER_RE`); number blocks start only when registered | unchanged | yes |
| VAT effective from and to | stored (`vatWindowOf`, `vatStatusOn`); `vatReconciliationOf` reports `needs_effective_from` | must be present before dated sales and expenses are trusted; ERP reads only the site flag until the dated registration lands (ERP-EVIDENCE finding 4) | Core collects; ERP consumption pending |
| Timezone | tenant timezone, used by `localDate` for event dates; eligibility accepts `Asia/Bahrain` | show and confirm, read only | yes |
| Base currency | BHD only, enforced (`isBhd`, `ERP_LEDGER_CURRENCY`) | show read only; not a choice | yes |
| Books start date | automatic: the first fact (`books_start_at`); never moves | optional merchant chosen earlier date is an additive proposal (B4); only valid before the ledger exists, and only if ERP can post dated opening balances at that date (ERP-EVIDENCE finding 8) | Core records; ERP supports dated openings only as proposal |
| Opening receivables | `finance.opening_receivables.import` (dry run, then approve), `lib/foulad/erp/opening.ts` | supported | yes |
| Opening stock | none (`bulk_set` sets Medusa only) | `opening` movement (A7); ERP Stock Reconciliation | after P5 |
| Opening payables, bank and cash, equity, fixed assets | none | not supported by ERP today (proposed routes only) | not offered |

Rule: Core never shows a checklist item as available that ERP cannot post; unsupported items show `not_available_yet`.

### B3. What blocks real activation (unchanged, restated for the checklist)

Owner approval of real merchant activation; the accounting integrity items (ERP-EVIDENCE roadmap group A: #67 revision, dated tax
registration, overlap guard, CI bench); Guardian review of Core emitters; and per business, the five `missing` details. The checklist
below only reports; it opens no gate.

### B4. Core-owned checklist fields for Apple (additive only)

Additive optional response fields on the existing setup status (and its `setup` object on `erp_not_active` reads). Existing fields,
states, reasons and `missing` are unchanged.

```json
{
  "checklist": [
    { "key": "identity | address | vat | timezone_currency | books_start | opening_receivables | opening_stock | opening_payables | opening_cash_equity | opening_assets",
      "state": "done | todo | blocked | not_available_yet | not_applicable",
      "label": { "en": "...", "ar": "..." }, "hint": { "en": "...", "ar": "..." },
      "detail": { },
      "fix": { "capability": "string | null", "app_route": "string | null", "people_only": true } }
  ],
  "vat_effective_from_needed": true,
  "opening_receivables_pending": 0,
  "stock_posting_mode": "invoice | delivery | null"
}
```

- `detail` examples: `books_start` carries `books_start_at` and `locked: true` once a ledger exists; `opening_receivables` carries the
  pending count (skipped `pre_ledger` invoices not yet imported, from the outbox); `vat` carries `registered`, `effective_from`.
- `stock_posting_mode` is informational for the merchant ("Stock is recorded when you invoice" or "when you deliver"); it is never a
  merchant-writable field. Hidden (null) until the inventory emitter flag is on for the business.
- New capability only if a merchant-chosen books start is built: `accounting.books_start.set` (write, manager approval, people only,
  refused once `books_start_at` exists; 409 `books_start_locked`). Not proposed for P1.
- Arabic strings: every label and hint has en and ar, brand name written as the approved Arabic brand spelling.
- Notification rule unchanged: one inbox item only when the merchant must act (`accounting_setup`).
- Backward compatible: older Apple builds ignore unknown fields. MCP tool `accounting_setup_status` mirrors the capability, so
  `docs/mcp-coverage.md` and the generator must be re-run in the same PR (the coverage doc is known to be drifted from its
  generator; fix separately, not here).

## C. Phased implementation plan

Risk levels follow sedra-quality-gates: R0 docs; R2 ordinary feature behind a flag; R3 migration, payments or tenant isolation
(independent security review, affected-suite regression). One PR each, none enables anything.

| PR | Content | Risk | Flag | Tests | Depends on |
|---|---|---|---|---|---|
| P0 | this document | R0 | none | brand guard, non-ASCII check | none |
| P1 | setup checklist fields (B4), read only, derived from existing data; no ERP call | R2 | none (additive fields) | unit for `buildSetupStatus` states, `checklist` shapes, en and ar, tenant scoping; contract doc update in `accounting-setup.md` | none |
| P2 | movement model, generated migration, pure identity and chain builders (A2, A3), insert-only service, no wiring | R3 | `SEDRA_ERP_INVENTORY_EMITTER` read but nothing calls it | unit for ids, hashing, uniqueness, chain math; migration generated and applied on `sedra_gen` and the local integration database; forward-only note | none (ERP not needed) |
| P3 | capture adjustments (`inventory.levels.set`, `bulk_set`) under the lock; reason code and note stored; outbox rows for `adjustment`, still `skipped` while ERP has no event | R3 | flag off by default | integration: concurrency, bulk replay, flag off writes nothing, tenant isolation | P2; ERP event name (Q2) for sending |
| P4 | capture fulfilment and fulfilment cancel (`order.fulfillment_created`, `order.fulfillment_canceled`); `sale` movements recorded, outbox `skipped` in invoice mode; `order.fulfilled` builder and `erpContractViolation` entry | R3 | flag off | A8 single-step and partial legs with fake gateway; duplicate event delivery; kit and location cases | P2; ERP deployed evidence for `order.fulfilled` and the per-business switch |
| P5 | `opening` movements at baseline; reconciliation job and `inventory_reconciliation` read path in `finance.erp_report` | R2 | flag off | chain-break, missing, duplicate, misordered fixtures; baseline test | P3, P4; ERP report delivered |
| P6 | per-business `stock_posted_by` mode column (generated migration), platform admin audited switch, invoice snapshot, return Delivery Note leg | R3 | flag off; admin action off until approved | the full golden scenario and partial-delivery extension on the synthetic business and pooled pair; negative: no double posting | P4, P5; Guardian review; owner approval before any real merchant |
| P7 | Medusa-side effect of ERP purchase receipts, if decided (Q4); transfer, count when BFA-I-09 and I-10 exist | R3 | flag off | per decision | Q4 |

Enablement is not a PR: it is an owner approval after deployed evidence, Guardian review and the passing scenarios (A7). Test
businesses first, real merchants never before `SEDRA_ERP_REAL_MERCHANT_ACTIVATION` is approved.

## Open questions (maximum eight)

| # | To | Question |
|---|---|---|
| Q1 | ERP | Confirm wire names, fields and idempotency for `order.fulfilled` and the inventory movement family (adjustment, count, opening) and whether the per-business `stock_posted_by` switch is set by Core in the event or by ERP configuration. |
| Q2 | ERP | One `order.fulfilled` per fulfilment with lines, or one event per movement line? Core proposes one per fulfilment (id `ful_<fulfillment_id>:fulfilled`) with the movement ids in `meta`. |
| Q3 | Owner / study lead | The partial-delivery scenario needs partial invoices (days 2 and 4); Core emits one invoice per order. Build partial invoicing as a separate contract, or supply expected values for a single invoice? |
| Q4 | Owner / ERP | ERP stock-in (receipt or stock-item bill) never reaches Medusa. Should Core mirror receipts into Medusa levels (needs a Core emitter for receipts and a Medusa increase path), or keep stock in as an ERP-only figure reported by `inventory_reconciliation`? |
| Q5 | ERP / Guardian | Deployed evidence and registry listing for the movement handlers and the Delivery Note path, as produced for `vat.period_closed`; who runs the synthetic live call that needs owner approval. |
| Q6 | Guardian | Accept the A3 locking and chain-continuity design (advisory lock, `stock_before` and `stock_after`) and the reconciliation checks A5 as the Core side of the control; any additional review required for R3 P2 to P6. |
| Q7 | ERP | Warehouse mapping: stock location code to ERP warehouse before warehouses exist (default `Stores`), and which quantity unit and valuation source the `opening` movement may carry. |
| Q8 | Owner | Should a merchant be allowed to choose an earlier books start date with dated opening balances (B2), given ERP supports only receivables today, or stay with the automatic first-fact date until ERP supports payables, stock, cash and equity openings? |
