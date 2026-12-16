ERP to Core feed: protected pull of ERP-owned accounting documents (off by default)

- Core pulls `sedra_erp.api.feed_events` through the private signed gateway in the `sedra-erp-sweep` job. The ERP never calls Core.
- New table `foulad_erp_inbound`, plus cursor fields on `foulad_erp_business`. The migration was generated with `medusa db:generate foulad_erp` and is additive.
- Exactly-once per business and ERP `event_id`. Stale entity versions are ignored. A page with a foreign business, an unknown type or a contract violation is refused whole and audited (`accounting.erp_feed`).
- Gates are unchanged: `SEDRA_ERP_SYNC`, test businesses only, and a ledger in state `ready`. `accounting.sync_status` gains an additive `inbound` block.
- Tests: `integration-tests/http/erp-feed.spec.ts`.
