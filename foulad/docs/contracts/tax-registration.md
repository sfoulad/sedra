# Tax registration and jurisdictions (additive contract)

Status: 2026-12-11. Core only; Apple may adopt each field when present (decode-tolerant). Roadmap rows TXR-10, TXR-11, TXR-12 (partial), see [roadmap-tax.md](../roadmap-tax.md). Authority facts are UNVERIFIED configuration, not tax advice. A registration number check is a format check; the authority does not verify it.

## Reads

`GET /sedra/app/businesses/{t}/vat` (viewer), existing fields unchanged. Added:

| Field | Meaning |
| --- | --- |
| `jurisdiction` | ISO code, `bh` for every existing registration |
| `jurisdiction_info` | `code, name, currency_code, authority, tax_system, validated, number_rule {pattern, example, help {en, ar}, kind: "format_check"}` (en and ar objects) |
| `status` | `not_registered`, `scheduled` (registered, effective_from in the future), `registered`, `deregistered` (effective_to recorded). `registered` stays the checkout truth |
| `standard_rate` | today's standard rate `{jurisdiction, treatment, name, rate, effective_from, effective_to}`, `rate` a decimal string in percent; null when the catalog has none |
| `erp_sync` | `{state: not_applicable | pending_erp_support | synced, detail}` |
| `as_of` | only with `?date=YYYY-MM-DD`: `{date, registered, status, reason, standard_rate}`; `reason` uses the same rule as expense VAT (`never_registered`, `before_effective_from`, `after_effective_to`, `effective_from_unknown`). Unknown is never reported as unregistered: for `effective_from_unknown`, `registered` is `null` and `status` is `unknown` (otherwise `registered` is a boolean and `status` is `registered` or `not_registered`); ERP's tri-state and `tax_registration_unknown` follow the same rule; a malformed date is 400 `invalid_input` reason `invalid_date` |

`GET .../vat/history` (manager): `{history: [{id, registration_id, version, sedra_event_id, jurisdiction, registered, number, effective_from, effective_to, recorded_at, recorded_by, source}]}`, oldest first. `registration_id` is stable per business and jurisdiction; `version` counts 1, 2, ... per registration; `sedra_event_id` (also `id`) is `<registration_id>:v<version>`, deterministic. `source` is `current_record` (version and sedra_event_id null) for the single entry shown when no history was recorded.

`GET /sedra/app/tax/jurisdictions` (public): `{jurisdictions: [jurisdiction_info]}`; Bahrain only.

MCP: `tax.registration.get {date?}` (manager read, tenant-scoped; the public jurisdictions route has no capability).

## Write

`POST .../vat` (owner) accepts an optional `jurisdiction` (default `bh`). A country that is unknown, not enabled or not validated is refused: 400 `invalid_input`, `details.reason = tax_jurisdiction_not_validated`. Each successful write writes an audit row (jurisdiction and dates, never the number). With the flag `SEDRA_TAX_REGISTRATION_HISTORY` on (default OFF) a write that changes the record also appends a history entry in the same statement as the registration, so both change together or the request fails; a POST that changes nothing appends nothing. Flag off: no history is written and the history read shows the current record. The reads and additive fields are always on; they change no posting input. There is no `tax.registration_upserted` event or preparation path in this change.

## ERP

The deployed ERP validates `profile.updated` strictly and accepts `vat {registered, number, rate}` only, so Core sends no dated registration. `erp_sync.state` is `pending_erp_support` while dates are recorded. ERP's `tax_registration_unknown` (422, hold, never retry, expense dated before known registration history) is not in sedra-erp main as of this change; adding it to `EXPENSE_HOLD_CODES` (erp/client.ts) belongs to the expense workstream.

## Rules to keep

- The catalog rate (10%, effective-dated) is descriptive. Pooled posting, checkout and ERP must never read it: the Bahrain tax region (`provision.ts`) and the ERP profile (`erp/events.ts`, `rate: 10`) still carry their own constant, and a test pins that they equal the catalog.
- Checkout charges VAT from the `registered` flag only (`registeredLines`), so a registration with a future `effective_from` (`status: scheduled`) is already taxed at checkout. This change does not alter that; reported to the coordinator.
