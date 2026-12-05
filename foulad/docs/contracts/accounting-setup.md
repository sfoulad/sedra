# Accounting setup status (merchant-facing)

Owner direction (2026-12-05): eligible businesses get accounting automatically, in the background, and the merchant
can always see where it stands. Ownership: [accounting-ownership.md](accounting-ownership.md). Transport and
provisioning: [erp-gateway.md](erp-gateway.md). Sync health: [accounting-sync.md](accounting-sync.md).
Additive change: new capability, new route, new optional response fields, new outbox status.

## Who gets a ledger, and when

Eligible: `features.erp_accounting` in the plan (an existing ledger keeps flowing even if the plan later loses it),
a Bahrain business trading in BHD (registration country `bh`, or timezone Asia/Bahrain), a live merchant (not a test
or demo business). Test businesses behave as before (`settings.test_business`, opt-in by `settings.erp_profile.auto_provision`).

Triggers, all through the idempotent `ensureErpBusiness`: business creation (onboarding step 8), a plan change
that grants `features.erp_accounting` (`assignPlan`, plan migration, admin entitlement override, convert-to-merchant),
the first financial fact, and a background backfill of existing businesses (3 ledger requests per 10-minute sweep).
When the merchant saves a missing detail (profile, VAT number, branch address), the next provisioning pass starts it
at once instead of waiting for the 15-minute re-check.

Kill switch: server env `SEDRA_DISABLE_ERP_AUTO_PROVISION` (default: automatic provisioning on). When set, no new
ledger is requested for real merchants; existing ledgers and test businesses keep working. Status reason: `paused`.

Ledger cap: Core never starts more ledgers than `SEDRA_ERP_MAX_LEDGERS` (default 25, kept below the ERP provisioner's
`MAX_BUSINESSES` and the ERP database volume). A business beyond the cap stays `requested` (merchant sees "setting up",
never failed); a ledger already started is always resumed. The job heartbeat reports `ledger_cap_reached`. ERP's own
full answer (409 `code: capacity_exhausted`) is treated the same as its "business limit" wording.

Limits: one ledger starts per pass, at most 20 starts per hour, 3 in flight. When ERP reports its business limit the
backfill pauses (30 minutes), the businesses stay `requested` (not failed) and the platform sees
`provision:business_limit_reached` in `accounting.sync_status`. Rows are never deleted or rewritten.

## Books start (financial integrity)

`books_start_at` is recorded when the ledger is requested. Nothing before it is replayed. Money events (payment
captured, refunded, chargeback, cancel, return, booking deposit) of orders placed before that moment are stored as
outbox rows with status `skipped`, `last_error_reason: "pre_ledger"`, audited as a success
(`accounting.erp_delivery`) and counted as `outbox.skipped_pre_ledger` in `accounting.sync_status`. They are not dead
letters and never block the queue. An opening-balance import is out of scope.

## GET /sedra/app/businesses/{tenant}/accounting/setup

(also `/foulad/app/...`; capability `accounting.setup_status`, scope `reports:read`, manager or owner, MCP tool `accounting_setup_status`)

```json
{
  "state": "not_eligible | waiting_for_details | setting_up | ready | failed | suspended",
  "eligible": true,
  "ready": false,
  "reason": "not_in_plan | not_bahrain | paused | not_available | null",
  "title": { "en": "...", "ar": "..." },
  "message": { "en": "...", "ar": "..." },
  "missing": [
    { "field": "legal_name | cr_number | business_address | branch_location | vat_number",
      "label": { "en": "...", "ar": "..." }, "hint": { "en": "...", "ar": "..." },
      "fix": { "capability": "business.profile.update | locations.address.set | null", "app_route": "profile | vat | null", "input": { }, "people_only": true } }
  ],
  "progress": 40,
  "requested_at": "ISO | null", "ready_at": "ISO | null", "books_start_at": "ISO | null",
  "books_note": { "en": "...", "ar": "..." },
  "skipped_pre_ledger": 0,
  "retry": { "capability": "accounting.retry_failed", "needs_approval": true }
}
```

- `missing` is filled only for `waiting_for_details`; `progress` (0 to 100) only while `setting_up`; `retry` only for `failed`.
- `reason` is set only for `not_eligible`. No ERP identifiers, hosts, secrets or internal field codes are returned.
- Accounting reads without a ledger keep their `erp_not_active` empty state and now carry an additive `setup`
  object (same shape) saying why.

## Notification (inbox)

One inbox item for the business's owners and managers when setup needs the merchant, never otherwise.

- Kind: `accounting_setup`, specialist `finance` (Living Office finance specialist), severity `warning`
  (waiting_for_details) or `critical` (failed), requires action.
- Payload `data`: `{ type: "accounting_setup", tenant_id, state: "waiting_for_details" | "failed", notice_ref, specialist: "finance", missing: [field...], localized: { title, message } }`.
- Action ref: `accounting_setup:{tenant_id}:{notice_ref}`; target kind `accounting_setup` (opens the setup screen).
- Idempotent: the sent state is stored on the ledger row and claimed with a conditional update, so there is one item
  per state transition, not per provisioning pass. When the state moves on (to setting_up, ready, not_eligible, or a
  different notice state) the previous item is resolved. Nothing is sent while setting_up, ready or not_eligible.
