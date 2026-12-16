# ADR 0021: Core to ERP financial event outbox

Status: accepted for phase A, Foundation (owner decisions, 2026-12-04). Real merchant activation is NOT approved.

**Context.** ERPNext (sfoulad/sedra-erp) is Sedra's integrated, headless accounting engine and is authoritative for
accounting records. Sedra Core stays the single source of truth for identity, businesses, customers, permissions and
commerce events. Each business has its own ERP site behind one private gateway (`gateway/sedra_erp_gateway.py`), which
accepts only signed service calls and applies events idempotently on `event_id` (`adapter/sedra_erp_adapter.py`).
Core needs to hand every merchant financial fact to that ledger so that temporary ERP unavailability never loses an
event, no fact is posted twice, and one business's event can never reach another business's ledger.

**Decision.**

1. **Transactional outbox in Core.** A new module `foulad_erp` (`src/modules/erp`) holds `foulad_erp_outbox`: one row
   per financial fact, keyed by a deterministic `event_id` from the source (`ord_<order id>:invoiced`,
   `pay_<payment id>:captured`; unique index). Each row keeps the tenant, the bound ERP business id, the type, the
   adapter payload, the actor (`user`, `ai` or `system`, the actor id and a correlation id), `status`
   (`pending`, `sent`, `applied`, `failed_permanent`), `attempts`, `next_attempt_at`, `last_error_reason` (a reason code,
   never an ERP message), `last_http_status` and the ERP document name. A re-emitted fact returns the existing row.
2. **Emission right after the commerce event.** Subscribers on `order.placed` / `order.completed` (one `order.invoiced`
   event id) and `payment.captured` write the row (`lib/foulad/erp/emit.ts`). The tenant is derived from the order's
   sales channel, never from client input. Only merchant sales are sources (finance.md domain A); Sedra subscriptions
   and marketplace commissions are never emitted. Lines carry the net unit price before VAT and after discounts,
   rounded with Core's precision table (BHD 3 decimals); `sku` falls back to the variant id. The ledger is BHD only:
   another currency is recorded as a dead letter (`unsupported_currency`), not dropped.
3. **Delivery by a scheduled job** (`sedra-erp-outbox`, every minute): rows are claimed with
   `FOR UPDATE SKIP LOCKED` and a 5-minute lease, sent through the signed gateway client (`lib/foulad/erp/client.ts`)
   and classified. `applied` only after a 2xx that names the ERP document, which is stored. Network errors, timeouts,
   408, 425, 429 and 5xx are retried with exponential backoff (30 s doubling to 1 h, 20 % jitter; dead letter after 30
   attempts). Any other 4xx is permanent and moves to the dead letter. The gateway's own 403 (no ERP site yet) keeps
   the row pending. A crash after sending leaves the row `sent`; it is re-sent when the lease expires, which is safe
   because ERP is idempotent on `event_id`. A payment waits until its order's invoice is applied.
4. **Service identity only.** The gateway sees Core's key id and signature, never a Sedra user. The originating actor
   stays in the outbox row and, for dead letters, in the audit log.
5. **Business mapping.** `erpBusinessId(tenant id) = "sb" + sha256(tenant id)[0:30]` (gateway rule
   `^[a-z0-9]{4,40}$`), stored once in `foulad_erp_business` (unique per tenant and per id) and always read back from
   there. Delivery refuses a row whose bound id differs from its tenant's stored id (`business_mismatch`), so an event
   of business A can never be sent as business B.
6. **Provisioning state, not provisioning.** `foulad_erp_business.state` is `requested`, `provisioning`, `ready`,
   `suspended` or `failed` (no row means `none`). The row is written lazily before the first financial event and the
   write is idempotent and resumable. ERP creates the site; Core records the request, marks the business `ready` on the
   first applied event, and exposes `setErpProvisioningState` and `onErpProvisioningRequested` as the hook for phase B.
   Suspended and failed businesses are not delivered.
7. **Gates.** The platform switch is on by default since the owner directive of 2026-12-05 (kill switch `SEDRA_DISABLE_ERP_SYNC=1`: nothing written, sent or listed). The financial activation gate is unchanged:
   only businesses with `settings.test_business === true` are emitted, checked at enqueue and again at delivery. A
   `qa-` handle without the flag is not enough. Without `SEDRA_ERP_GATEWAY_URL`, `SEDRA_ERP_KEY_ID` and
   `SEDRA_ERP_SIGNING_SECRET` nothing is sent and rows wait.
8. **Dead letters are visible.** A dead letter writes a `failed` audit row (`capability: accounting.erp_delivery`,
   the actor, the correlation id as `request_id`, the reason code as `error`), so it appears in the existing
   `operations.failed` surface; the job heartbeat (`jobs.status`, platform admins) carries each pass's counts.
9. **Capabilities** (behind the flag, MCP parity through the registry): `accounting.sync_status` (read, manager) and
   `accounting.retry_failed` (sensitive: every caller, person or AI, creates an approval that a manager or owner
   decides; platform admins hold owner in any business).

**Consequences.** Financial facts survive ERP outages and redeploys; duplicates are prevented by the event id on both
sides. Known gaps, for later phases: a Core-side failure between the commerce event and the subscriber (event bus
retry exhausted) is not yet swept up by a reconciliation pass; refunds, cancellations (credit notes), shipping lines,
booking payments and offline payment records are not emitted; the `company` argument is sent as null until the ERP
side reports it. Contract: `docs/contracts/erp-gateway.md`.

## Addendum 2026-12-05: ERP to Core feed (protected two-way synchronization)

Synchronization in the other direction is a pull of ERP-owned documents, not a free two-way sync. This follows the
published contract (sedra-internal-contracts `contracts/erp-core-v1.md`, "ERP-to-Core event feed").
- **Transport.** The `sedra-erp-sweep` job calls `POST sedra_erp.api.feed_events` through the same private, signed
  gateway. The ERP never calls Core, and Core exposes no endpoint for it.
- **What flows.** Only `invoice.issued`, `credit_note.issued` (documents raised in ERPNext itself) and
  `depreciation.posted`. Core never takes stock, prices, catalogue, customers, orders or payments from the ERP.
  Documents that came from a Core event are not published by the ERP, so there is no loop.
- **Storage.** Events are kept read-only in `foulad_erp_inbound`, keyed by business and ERP `event_id`, never by the id alone, because each ERP site names its own documents. A replay adds nothing. An
  entity version that is not newer than one Core holds is kept as `ignored_stale` and is never applied.
- **Fail closed.** One event with another business's id, an unknown type or a contract violation (including `data`
  over 64 KiB) refuses the whole page. Nothing from that page is stored, the cursor stays, and the refusal is audited
  (`accounting.erp_feed`, ids and reason codes only).
- **Checkpoint.** A page's rows and its cursor (`foulad_erp_business.feed_cursor`) are written in one transaction, so a
  crash replays the page.
- **Gates.** The same gates as the outbox: the `erp_sync` switch (kill switch `SEDRA_DISABLE_ERP_SYNC`), test businesses only, and a ledger in state `ready`.
- **Visibility.** `accounting.sync_status` reports the inbound side under `inbound`, with counts per type, the latest
  event time, the pull time and the last reason code.
- **Corrections (2026-12-05).** ERPNext never edits a submitted document. A cancellation of a published document
  arrives as `<kind>.cancelled` (entity version 2, `data.cancels_event_id`), so it supersedes the issue under the same
  version rule; an amendment is a new issued document naming `data.amended_from`. A document cancelled before it was
  published is never published.
- **Inbound reconciliation (2026-12-05).** Core verifies what it holds: the read-only `reconcile` method accepts ERP
  feed ids and reports per-kind feed totals, and the sweep records `matched`, `mismatch` or `erp_missing` per row and
  `matched`, `behind` or `mismatch` per business. Reconciliation never changes or deletes an inbound row's content.
