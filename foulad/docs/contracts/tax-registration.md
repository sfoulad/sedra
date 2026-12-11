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
| `as_of` | only with `?date=YYYY-MM-DD`: `{date, registered, reason, standard_rate}`; `registered` and `reason` use the same rule as expense VAT (`never_registered`, `before_effective_from`, `after_effective_to`, `effective_from_unknown`); a malformed date is 400 `invalid_input` reason `invalid_date` |

`GET .../vat/history` (manager): `{history: [{id, jurisdiction, registered, number, effective_from, effective_to, recorded_at, recorded_by, source}]}`, oldest first. `source` is `current_record` for the single entry shown when changes were recorded before history existed.

`GET /sedra/app/tax/jurisdictions` (public): `{jurisdictions: [jurisdiction_info]}`; Bahrain only.

MCP: `tax.registration.get {date?}` (manager read, tenant-scoped; the public jurisdictions route has no capability).

## Write

`POST .../vat` (owner) accepts an optional `jurisdiction` (default `bh`). A country that is unknown, not enabled or not validated is refused: 400 `invalid_input`, `details.reason = tax_jurisdiction_not_validated`. Each successful write appends a history entry and an audit row (jurisdiction and dates, never the number).

## ERP

The deployed ERP validates `profile.updated` strictly and accepts `vat {registered, number, rate}` only, so Core sends no dated registration. `erp_sync.state` is `pending_erp_support` while dates are recorded. ERP's `tax_registration_unknown` (422, hold, never retry, expense dated before known registration history) is not in sedra-erp main as of this change; adding it to `EXPENSE_HOLD_CODES` (erp/client.ts) belongs to the expense workstream.
