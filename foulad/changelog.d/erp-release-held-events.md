erp: approval-gated release of held outbox events

- Core: new platform-only capability `accounting.release_held` (always an approval; refused while erp_sync is off) and `releaseHeldEvents` in `lib/foulad/erp/release-held.ts`. It moves held outbox rows of the explicitly named hold reasons back to pending only when the stored event still passes the ERP contract check and none of its dependencies is still held; a row that fails stays held with the reason in `meta.release_blocked`. The dry run returns counts per reason. Nothing calls it on a schedule and no flag or gate changes.
- Additive. Documents: capability-matrix.md counts (the capability is platform-only, so mcp-coverage.md has no row).
