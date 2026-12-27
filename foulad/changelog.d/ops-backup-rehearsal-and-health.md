operations: backup rehearsal, safer restore, backup health check

- New `tools/backup/rehearse.sh`: local backup, restore, table-by-table comparison, refusal checks and a migration
  rehearsal on the restored copy (also for a real backup on an isolated machine).
- `restore.sh`: one transaction, refuses a non-empty target, never leaves a plaintext dump behind, optional local client.
- `GET /sedra/app/admin/health` gains a `database_backup` service (additive): not configured in production, never run,
  failed, older than 26 hours or hung is `degraded`, so `overall` can now be `degraded` for a backup problem.
