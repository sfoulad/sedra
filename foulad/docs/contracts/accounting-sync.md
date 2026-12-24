# Accounting sync: contract for Sedra Apple

Status: **Deployed and stable, released to Sedra Apple for Build 37 onward** (Core `foulad/main` 2281b95 and later).
Acceptance 2026-12-05 on the QA business `qa-shop`: ledger provisioned, 25/25 Sedra events applied with no dead
letter, and an ERP-issued invoice, its cancellation and its amendment pulled by Core with zero row, total and
reconcile mismatches (evidence: sfoulad/sedra#239, sfoulad/sedra-erp#26). Additive only from here: fields are never removed or renamed. Decision: ADR 0021. Core-side
ERP transport: [erp-gateway.md](erp-gateway.md) (not for the app).

Shows a merchant whether the business's sales, payments, refunds and corrections are reaching its accounting ledger,
and whether the ledger and Sedra agree. The ledger itself (ERPNext) is never reached by the app: Core is the only
caller, over a private, signed connection.

## Rules

- **Availability:** behind the platform switch `erp_sync`. While it is off the two capabilities are not listed by
  `GET /sedra/app/capabilities` and an invoke is refused. Eligible businesses (Bahrain, BHD, plan includes accounting; see accounting-setup.md) and test businesses get a
  ledger; real merchant activation was approved on 2026-12-05; a business without a ledger still renders "not set up" (`provisioning.state: "none"`)
  as the normal state.
- **Who:** managers and owners of the business (platform admins act as owner). Vendor seats and operators never see it.
- **No customer data** is returned: counts, states, reason codes and event ids only.
- **Money:** this contract carries no amounts. Reports with money come from the finance contracts.
- **Times** are ISO 8601 UTC instants with `Z`, or `null`.
- **AI:** `accounting.sync_status` is a plain read. `accounting.retry_failed` is sensitive: every caller, person or AI,
  gets `202 pending_approval`; a manager or owner decides it in the app (`POST /sedra/app/approvals/{id}/decide`).

## Availability gates

The app shows accounting sync only when all of these hold; otherwise it hides the section or shows "not set up".

| Gate | Where it is decided | Today |
| --- | --- | --- |
| Platform switch `erp_sync` (on by default; kill switch `SEDRA_DISABLE_ERP_SYNC`) | Core; capabilities unlisted and refused while off | on |
| Business is eligible (plan, Bahrain/BHD, live) or a test business | Core; see accounting-setup.md | Eligible businesses and QA businesses |
| Ledger `provisioning.state = ready` | Core sweep and provisioning | per business |
| Real merchant activation | owner, 2026-12-05: automatic for eligible businesses (accounting-setup.md); Guardian validates the corrections before the first real merchant ledger is started | **approved, automatic** |
| Live payments | separate gates (payments contract) | **off** |

Discover availability with `GET /sedra/app/capabilities` (the two names are listed only while the switch is on),
then read `accounting.sync_status`. Never infer it from the plan or modules.

## Financial workflows

What the merchant does in Sedra; what reaches the ledger. The app never sends these: Core emits them automatically.

| In Sedra | Ledger record | Outbox event id |
| --- | --- | --- |
| Order invoiced | Sales Invoice | `ord_<order>:invoiced` |
| Payment captured (cash, bank transfer, other: bank; Tap, CrediMax, BENEFIT: PSP clearing) | Payment Entry | `pay_<id>:captured` |
| Order cancelled / returned | Credit note against the invoice | `ord_<order>:cancelled`, `ret_<return>:returned` (a later partial receipt: `:returned:2`, ...; each carries only the newly received units) |
| Refund | Refund against the credit note | `ref_<id>:refunded` |
| Booking deposit captured (no order yet) | Customer advance | `pay_<payment>:deposit` |
| Provider payout settled | PSP clearing to bank | `psp_<provider>_<reference>:settled` |
| Chargeback opened | Journal against clearing | `cb_<dispute>:opened` |
| Business profile, customer, product changed | Master data | `prof_<erp business>:v<n>`, `cus_<customer>:v<n>`, `prd_<variant>:v<n>` |

A return credit note that would take the invoice over its posted total, by rounding or after another credit, is stored as a `held` row (reason `credit_exceeds_invoice`) with its units and is never sent on its own (when refunds or a cancellation already fill the invoice, the receipt is recorded as a `skipped` row with its units, no money, and is credited only if that earlier credit fails while the sweep still looks at the return). `accounting.release_held` (allowlist `credit_exceeds_invoice:order.returned`, default off) re-checks the total and refuses while it is still over; a rounding excess therefore stays held until a person reconciles it in the ledger.

From the ledger to Sedra (`inbound`): invoices and credit notes issued directly in the ledger, and scheduled
depreciation, plus their cancellations (`*.cancelled`) and amendments (a new `*.issued` that names the document it
replaces). Read-only in Sedra.

Integrity: every fact has one deterministic id, is stored before delivery, is retried, and is never posted twice. Every
sweep (10 minutes) re-checks Sedra's facts against the ledger and the ledger's documents and totals against Sedra.
A difference is audited and shows up in `reconcile` / `inbound.reconcile`; a missing document is re-sent automatically.
A dead letter waits for `accounting.retry_failed`, which always needs a manager's or owner's approval.

## Capabilities

Both through `POST /sedra/app/invoke/{capability}` with body `{ tenant, input, idempotency_key?, dry_run?, reason? }`
(also the Agent API and the MCP tools of the same name).

### `accounting.sync_status` (read, `reports:read`, manager)

Input `{}`. Returns:

```json
{
  "enabled": true,
  "gateway_configured": true,
  "provisioning": {
    "state": "ready",
    "erp_business_id": "sb9738f05fce58686bad074d76f27983",
    "requested_at": "2026-12-05T14:31:07Z",
    "state_changed_at": "2026-12-05T14:33:17Z",
    "erp_step": "active",
    "attempts": 1,
    "last_error_reason": null
  },
  "outbox": { "pending": 0, "sent": 0, "applied": 25, "failed_permanent": 0, "dead_letter": 0, "blocked_by_dead_letter": 0, "oldest_open_at": null },
  "reconcile": { "matched": 25, "mismatch": 0, "erp_missing": 0 },
  "inbound": {
    "applied": 4, "ignored_stale": 0,
    "by_type": { "invoice.issued": 3, "invoice.cancelled": 1 },
    "latest_event_at": "2026-12-05T15:02:11Z", "pulled_at": "2026-12-05T15:10:33Z", "last_error_reason": null,
    "reconcile": { "rows": { "matched": 4 }, "totals": "matched", "reconciled_at": "2026-12-05T15:10:34Z" }
  },
  "last_error": null
}
```

(Values illustrative.)

- `provisioning.state`: `none` (no ledger), `requested`, `provisioning`, `ready`, `suspended`, `failed`. While
  `provisioning`, `erp_step` is `requested`, `db_ready`, `registered`, `configured`, then `active` once ready. Show
  `last_error_reason` only as a reason code; `profile_incomplete:<fields>` names business profile fields to complete.
- `outbox`: Sedra to ledger. `pending`/`sent` are on their way (`oldest_open_at` shows how long); `applied` reached the
  ledger; `dead_letter` (same as `failed_permanent`) needs a retry; `blocked_by_dead_letter` waits behind one.
- `reconcile`: Sedra's facts checked against the ledger: `matched`, `mismatch` (amounts differ), `erp_missing`
  (re-sent automatically).
- `inbound`: ledger to Sedra, documents issued in the ledger itself (`invoice.issued`, `credit_note.issued`,
  `depreciation.posted`, and their `*.cancelled` corrections; an amendment is a new `*.issued`). `reconcile.rows`
  counts `matched`, `mismatch`, `erp_missing`; `reconcile.totals` is `null` (not checked yet), `matched`, `behind`
  (Sedra has not pulled the latest yet; transient) or `mismatch`.
- `last_error`: `{ reason, event_id, type, status, at }` of the latest delivery error, or `null`.

Suggested app states: healthy when `provisioning.state = ready`, `dead_letter = 0`, `reconcile.mismatch = 0` and
`inbound.reconcile.totals` is `matched` or `null`; attention otherwise.

### `accounting.retry_failed` (sensitive, `orders:write`, manager; approval always)

Input `{ "event_ids"?: string[] }` (at most 100; omit to retry every dead letter of the business). Event ids look like
the outbox ids in the workflows table (for example `ord_<order id>:invoiced`, `prd_<variant id>:v2`). `dry_run: true` returns the preview
`{ ..., would_request_provisioning }`. Once approved it returns `{ requeued, event_ids, ..., provisioning_requested }`:
dead letters go back to the outbox, and a whole-business retry also asks for a failed ledger setup again. The ledger
never posts an event twice.

## Errors

The standard envelope (`sedra-api-contracts`): `403 forbidden` below manager or without the scope; `403 forbidden`
with `details.reason: feature_disabled` (`details.feature: erp_sync`) while the switch is off; `400 invalid_input` for a malformed
event id.
