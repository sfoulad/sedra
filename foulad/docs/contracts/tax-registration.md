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

Status 2026-12-16 (sedra-erp `main` 50af6ed9, repository evidence; ERP has not posted that #71 is deployed, and the deployed version can differ): ERP #71 (merged 2026-12-11) adds the event `tax.registration_upserted` (`registration_id`, `version`, `jurisdiction`, `registration_number`, `effective_from`, `effective_to`, `status` registered or not_registered, optional `certificate_ref`) and one posting-date lookup. Core sends none of it: no emitter and no event type exist in Core (`erp/events.ts`), `ERP_ACCEPTS_DATED_REGISTRATION` is `false`, and `erp_sync.state` stays `pending_erp_support` while dates are recorded. Until then the deployed ERP validates `profile.updated` strictly and accepts `vat {registered, number, rate}` only.

Ordering, hard dependency: once #71 is deployed and migrated, a POOLED business with no registration record is refused 422 `tax_registration_required` on `order.invoiced`, `quotation.issued`, `purchase.invoiced` and `expense.recorded`, and a record that does not cover the posting date is refused 422 `tax_registration_unknown` (both permanent, held in Core, never retried). A dedicated or legacy site without records keeps its site-flag fallback. So #71 must not be deployed to a pool that carries live Core traffic before Core can send the first record per business (dated from the true start of registration, or an explicit `not_registered` history before it). Before that emitter is built: (1) `registrationIdOf` (`tax-history.ts`) is not period-scoped, so a re-registration would reuse an id; (2) `version` and `sedra_event_id` (`<registration_id>:v<version>`) exist in the history entry; (3) the emitter is a separate R3 PR behind `SEDRA_TAX_REGISTRATION_HISTORY` and its own default-off flag, with owner confirmation of the tax point (PR 338). None of this is built or enabled here.

## Rules to keep

- The catalog rate (10%, effective-dated) is descriptive. Pooled posting, checkout and ERP must never read it: the Bahrain tax region (`provision.ts`) and the ERP profile (`erp/events.ts`, `rate: 10`) still carry their own constant, and a test pins that they equal the catalog.

## VAT effective-date decision (checkout and accounting)

One function decides (`lib/foulad/tax-decision.ts`, `decideVat(business, as_of, {basis})`): `registered` true, false or null (unknown), `status` (registered, not_registered, scheduled, deregistered, unknown) and a reason code. `as_of` is the supply date for sales and the expense date for expenses, in the business's accounting timezone (Bahrain by default). No other code reads the bare `registered` flag to decide taxation.

- Scheduled (`effective_from` in the future): NOT charged. Deregistered (after `effective_to`): NOT charged on supplies after that date. A deregistration date in the future keeps VAT on until that date even though the flag is already off.
- A registration without `effective_from` (recorded before dates existed): supplies treat it as registered from the beginning, exactly as before (existing businesses with a plain flag are unchanged); expenses treat it as unknown (owner decision 2026-12-05, `vat_effective_from_required`), never defaulted.
- Unknown is never registered and never silently unregistered: the tax calculation fails with `conflict`, `details.reason = tax_registration_unknown`. It cannot occur for supplies under the rule above; it is the safeguard if it ever does.
- Used by: the Sedra tax provider (cart totals, checkout, order creation and manual orders, which all pass through it), expenses (`vatStatusOn`), the public tenant read, the ERP profile (`vat.registered` is the decision for today; a scheduled registration is not sent as registered) and the invoice reconciliation reference. The job `sedra-tax-date-sync` (hourly) reconciles each business's decision (its own timezone) with the last decision synced (`settings.vat_synced`), re-sends the profile and recalculates open carts on a mismatch, so a missed or failed run is recovered; one business failing never stops the others, and any failure is logged as `[sedra] tax_date_sync_failed` and fails the run.
- Refunds and corrections keep the original treatment: they are built from the original order's stored tax and amounts and never call the decision with today's date.
- Apple: `GET /store/foulad/tenant` `vat_registered` now means registered by effective date today (false while scheduled or after deregistration); additive `vat_status`. `charges_vat` follows the same decision. No field is removed or retyped.
- No feature flag: for every business without dates the behaviour is identical; only businesses that recorded dates change, as intended.
- Tax point at completion: `completeCartWorkflow`'s validate hook re-decides (`lib/foulad/tax-point-guard.ts`) and compares with the cart's tax lines. When they disagree (a registration started or ended since the cart was priced) completion is REFUSED with `tax_point_changed` and nothing is placed. A cart whose payment is not authorised is then recalculated and its payment collection refreshed (the pending session is dropped; the shopper reviews the new total and pays again). A cart with an authorised or captured payment is never recalculated: it stays refused until that payment is cancelled or refunded. The tax point is the order's creation (completion) date, not the payment or delivery date: this needs OWNER CONFIRMATION before ENABLE.
- `as_of` labels its basis: `basis: "expense"` for `registered`, `status` and `reason` (a missing start date is unknown); `as_of.supply` is the same date on the sales basis (a missing start date is registered from the beginning, as checkout treats it).
- BLOCKS ENABLE (not fixable in Core now): ERP posts VAT by its own flag at posting time, so a document posted after a registration changes follows today's state whatever its supply date. The registration change must not be enabled for real merchants until ERP's dated lookup (ERP PR 71) and Core's registration emitter with period-scoped ids exist. Real merchant accounting stays disabled meanwhile.
- Legacy undated registrations stay registered from the beginning for sales (unchanged). Proposal, nothing run: list them with the read-only script `npx medusa exec ./src/scripts/list-undated-vat-registrations.ts` (ids, handles, whether an end date exists, last update; never the number), ask each merchant to confirm its real `effective_from` through the existing registration form (an explicit, audited, per-business change that also resolves the expense `vat_effective_from_required` state), and only then rely on dates. No bulk or silent migration.
- Known limits: ERP posts VAT by its own flag at posting time (no effective dates; a back-dated document follows today's state), so quotations and invoices are computed by ERP from the profile Core sends for today; dated registrations reach ERP only when ERP supports them (erp_sync `pending_erp_support`). A cart created before `effective_from` and completed after it keeps the tax lines it was priced with until it is recalculated (the daily job recalculates open carts). A failure to read a business's registration still adds no VAT and is logged (`vat_lookup_failed`), as before.
