#!/usr/bin/env bash
# Restore drill / disaster recovery. See foulad/docs/runbook.md#restore.
#   BACKUP_ENCRYPTION_KEY=... TARGET_DATABASE_URL=postgres://... ./restore.sh foulad-os-<ts>.dump.enc
# 1) fetch:   wrangler r2 object get foulad-os-backups/db/<name> --file <name> --remote
# 2) decrypt: node decrypt.mjs
# 3) restore: pg_restore (v18, in Docker) into an EMPTY database, then point DATABASE_URL at it.
#    PG_CLIENT=local uses the psql and pg_restore on PATH instead (they must be at least the dump's version).
# The restore is one transaction and is refused if the target already has tables: a failed or wrong restore changes nothing.
set -euo pipefail
IN="$1"; : "${TARGET_DATABASE_URL:?TARGET_DATABASE_URL is required}"
DIR="$(cd "$(dirname "$IN")" && pwd)"
umask 077
WORK="$(mktemp -d "$DIR/.restore.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT # the plaintext dump never outlives this script, whether or not the restore succeeds
node "$(dirname "$0")/decrypt.mjs" "$IN" "$WORK/db.dump"
pg() { # pg <psql|pg_restore> args...
  if [ "${PG_CLIENT:-docker}" = local ]; then "$@"
  else docker run --rm --network host --user "$(id -u):$(id -g)" -v "$WORK:$WORK:ro" postgres:18-alpine "$@"; fi
}
TABLES="$(pg psql "$TARGET_DATABASE_URL" -XAtc "select count(*) from information_schema.tables where table_schema not in ('pg_catalog','information_schema')")"
[ "$TABLES" = 0 ] || { echo "restore refused: the target database is not empty ($TABLES tables)" >&2; exit 1; }
pg pg_restore --no-owner --no-privileges --single-transaction --exit-on-error -d "$TARGET_DATABASE_URL" "$WORK/db.dump"
echo "restore complete"
