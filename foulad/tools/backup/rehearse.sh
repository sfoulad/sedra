#!/usr/bin/env bash
# Backup, restore and migration rehearsal on THIS machine. Never touches production.
#
#   bash foulad/tools/backup/rehearse.sh                 synthetic data: migrate + seed:demo, back up with the production
#                                                        code, restore with restore.sh, compare every table, then rerun
#                                                        migrations on the restored copy; tampering and a wrong key must fail.
#   BACKUP_FILE=x.dump.enc BACKUP_ENCRYPTION_KEY=... bash foulad/tools/backup/rehearse.sh
#                                                        a real backup (operator, isolated machine): restore it into a
#                                                        scratch database and rehearse this checkout's pending migrations.
#
# Needs: DATABASE_URL of a LOCAL Postgres user that may create databases, backend dependencies (npm ci), psql, pg_dump,
# pg_restore. Creates and drops only databases named sedra_rehearsal_*. Prints counts and PASS/FAIL, never row data.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
BACKEND="$HERE/../../apps/backend"
die() { echo "rehearse: $1" >&2; exit 1; }
[ -n "${DATABASE_URL:-}" ] || die "DATABASE_URL is not set"
db_url() { node -e 'const u=new URL(process.argv[1]); u.pathname="/"+process.argv[2]; console.log(u.toString())' "$DATABASE_URL" "$1"; }
DATABASE_URL="$(node "$HERE/local-url.mjs" "$DATABASE_URL")" || die "only a local database is allowed"
unset PGHOST PGHOSTADDR PGPORT PGDATABASE PGSERVICE PGSERVICEFILE PGSYSCONFDIR PGOPTIONS # libpq settings must not redirect it
ADMIN="$(db_url postgres)"
SRC="sedra_rehearsal_src_$$"; DST="sedra_rehearsal_dst_$$"
W="$(mktemp -d)"
cleanup() {
  for d in "$SRC" "$DST"; do psql "$ADMIN" -Xqc "drop database if exists $d with (force)" >/dev/null 2>&1 || true; done
  rm -rf "$W"
}
trap cleanup EXIT
createdb_() { psql "$ADMIN" -Xqv ON_ERROR_STOP=1 -c "create database $1"; }
# Migrations and seeds run with a clean environment, in a copy of the backend that holds no .env file: no provider,
# payment, mail, storage or Redis setting can reach them.
medusa() { # medusa DB args...
  local db="$1"; shift
  ( cd "$W/backend" && env -i PATH="$PATH" HOME="$W" DATABASE_URL="$(db_url "$db")" MEDUSA_DISABLE_TELEMETRY=true NODE_ENV=development \
      JWT_SECRET=rehearsal-only-jwt-secret-000000000 COOKIE_SECRET=rehearsal-only-cookie-secret-000000 \
      node node_modules/@medusajs/cli/cli.js "$@" ) >"$W/medusa.log" 2>&1 || { tail -30 "$W/medusa.log" >&2; die "medusa $1 failed"; }
}
counts() { bash "$HERE/fingerprint.sh" "$(db_url "$1")" >"$2"; }
mkdir -p "$W/.config/medusa"; echo '{"telemetry":{"enabled":false}}' >"$W/.config/medusa/config.json"
bash "$HERE/isolate-backend.sh" "$BACKEND" "$W/backend"
START=$(date +%s)

if [ -z "${BACKUP_FILE:-}" ]; then
  BACKUP_ENCRYPTION_KEY="$(openssl rand -base64 32)"; export BACKUP_ENCRYPTION_KEY
  echo "== source: migrate and seed synthetic data"
  createdb_ "$SRC"
  medusa "$SRC" db:migrate
  medusa "$SRC" exec ./src/scripts/seed-demo.ts
  counts "$SRC" "$W/src.fp"
  echo "== back up with the production backup code"
  DATABASE_URL="$(db_url "$SRC")" node --experimental-strip-types --no-warnings "$HERE/rehearse-upload.mjs" "$W"
  BACKUP_FILE="$(ls "$W"/*.dump.enc)"; SYNTHETIC=1
else
  : "${BACKUP_ENCRYPTION_KEY:?BACKUP_ENCRYPTION_KEY is required with BACKUP_FILE}"; SYNTHETIC=0
fi

echo "== restore into an empty scratch database"
createdb_ "$DST"
PG_CLIENT=local TARGET_DATABASE_URL="$(db_url "$DST")" bash "$HERE/restore.sh" "$BACKUP_FILE" >/dev/null
counts "$DST" "$W/dst.fp"
TABLES=$(grep -c '^table ' "$W/dst.fp"); ROWS=$(awk '/^table /{n+=$3} END{print n+0}' "$W/dst.fp")
[ "$TABLES" -gt 0 ] || die "the restored database has no tables"
if [ "$SYNTHETIC" = 1 ]; then
  if ! diff "$W/src.fp" "$W/dst.fp" >&2; then
    diff <(pg_dump --schema-only --no-owner --no-privileges "$(db_url "$SRC")") <(pg_dump --schema-only --no-owner --no-privileges "$(db_url "$DST")") | head -40 >&2 || true
    die "FAIL: the restored database differs from the source"
  fi
  [ "$ROWS" -gt 0 ] || die "FAIL: nothing was compared"
  echo "PASS restore: schema, sequences and $TABLES tables ($ROWS rows) identical to the source"

  echo "== negative checks"
  cp "$BACKUP_FILE" "$W/tampered.enc"
  node -e 'const fs=require("fs"),f=process.argv[1],b=fs.readFileSync(f); b[b.length>>1]^=1; fs.writeFileSync(f,b)' "$W/tampered.enc"
  psql "$ADMIN" -Xqc "drop database $DST with (force)"; createdb_ "$DST"
  if PG_CLIENT=local TARGET_DATABASE_URL="$(db_url "$DST")" bash "$HERE/restore.sh" "$W/tampered.enc" >/dev/null 2>&1; then die "FAIL: a tampered backup restored"; fi
  if BACKUP_ENCRYPTION_KEY="$(openssl rand -base64 32)" PG_CLIENT=local TARGET_DATABASE_URL="$(db_url "$DST")" \
      bash "$HERE/restore.sh" "$BACKUP_FILE" >/dev/null 2>&1; then die "FAIL: a wrong key restored"; fi
  if PG_CLIENT=local TARGET_DATABASE_URL="$(db_url "$SRC")" bash "$HERE/restore.sh" "$BACKUP_FILE" >/dev/null 2>&1; then die "FAIL: restored over a non-empty database"; fi
  [ -z "$(find "$W" -name db.dump)" ] || die "FAIL: a plaintext dump was left behind"
  echo "PASS refusals: tampered file, wrong key, non-empty target; no plaintext left"
  PG_CLIENT=local TARGET_DATABASE_URL="$(db_url "$DST")" bash "$HERE/restore.sh" "$BACKUP_FILE" >/dev/null
else
  echo "PASS restore: $TABLES tables, $ROWS rows"
fi

echo "== migration readiness: run this checkout's migrations on the restored copy"
medusa "$DST" db:migrate
counts "$DST" "$W/migrated.fp"
# Row counts may grow (new migrations, data scripts). A table that disappeared or lost rows needs a person to explain it.
LOST="$(awk '/^table /{ if (NR==FNR) before[$2]=$3; else after[$2]=$3 } END { for (t in before) if (!(t in after)) print t " removed"; else if (after[t]+0 < before[t]+0) print t " " before[t] " -> " after[t] }' "$W/dst.fp" "$W/migrated.fp")"
[ -z "$LOST" ] || { echo "$LOST" >&2; die "FAIL: migrations removed tables or rows"; }
CHANGED=$(diff <(sort "$W/dst.fp") <(sort "$W/migrated.fp") | grep -c '^>' || true)
echo "PASS migrations: applied on the restored copy, no table or row lost ($CHANGED fingerprint lines changed)"
echo "rehearsal PASS in $(( $(date +%s) - START ))s"
