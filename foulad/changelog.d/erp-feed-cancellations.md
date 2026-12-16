ERP to Core feed: cancellations, amendments and inbound reconciliation (off by default)

- The feed accepts `invoice.cancelled`, `credit_note.cancelled` and `depreciation.cancelled` (entity_version 2, `data.cancels_event_id` required). A cancellation supersedes its issue; an amendment arrives as a new issue event naming `data.amended_from`.
- Inbound reconciliation: after the feed pull, the `sedra-erp-sweep` job asks the ERP's read-only `reconcile` about the feed rows Core holds (ERP feed ids) and marks each `matched`, `mismatch` or `erp_missing`; it compares Core's per-kind counts and amounts with the ERP's `totals.feed` (`matched`, `behind`, `mismatch`). Disagreements are audited under `accounting.erp_feed` with ids and reason codes only.
- Migration generated with `medusa db:generate foulad_erp`: additive columns `reconcile_status`, `reconciled_at` on `foulad_erp_inbound` and `feed_reconcile_status`, `feed_reconciled_at` on `foulad_erp_business`; the type check gains the cancelled types.
- `accounting.sync_status` `inbound` gains a `reconcile` block. Gates unchanged.
- Tests: `integration-tests/http/erp-feed.spec.ts`.
