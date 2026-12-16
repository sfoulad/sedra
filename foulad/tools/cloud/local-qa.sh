#!/bin/bash
# Local QA from a clean database: one command that yields a passing compat-check against synthetic QA businesses.
#
#   bash foulad/tools/cloud/local-qa.sh [--keep]
#
# 1. drops and recreates a scratch database (default sedra_qa_run, only names starting "sedra_qa_") and flushes a scratch Redis
#    database index, so the run never touches a database or cache another session uses;
# 2. migrates, runs seed:demo and the one-time data scripts, seats the seeded platform administrator (ci-platform-admin-session)
#    and creates the registered synthetic shoppers (qa-local-shoppers);
# 3. starts the backend on a scratch port (default 9188) with fake providers only (no payment, SMS, email or AI provider);
# 4. runs qa-fixtures.mjs (representative data on qa-shop and qa-market) and compat-check.mjs.
#
# Overrides: SEDRA_QA_DB, SEDRA_QA_PORT, SEDRA_QA_REDIS_DB, SEDRA_DEV_ENV. --keep leaves the backend running afterwards.
# Local only: refuses NODE_ENV=production, Railway deployment variables and any database or Redis that is not on this machine.
# Secret values are never printed. It writes foulad/apps/backend/.seed-secrets.qa-run.json (gitignored, recreated each run) and
# never touches .seed-secrets.json. It does not kill other sessions' connections: if the scratch database is in use it stops.
set -eu
KEEP=0; [ "${1:-}" = "--keep" ] && KEEP=1
REPO="${CLAUDE_PROJECT_DIR:-$(cd "$(dirname "$0")/../../.." && pwd)}"
BACKEND="$REPO/foulad/apps/backend"
DB="${SEDRA_QA_DB:-sedra_qa_run}"
PORT="${SEDRA_QA_PORT:-9188}"
RDB="${SEDRA_QA_REDIS_DB:-11}"
DEV_ENV="${SEDRA_DEV_ENV:-/root/.config/sedra/dev.env}"
LOG_DIR="${SEDRA_QA_LOG_DIR:-${TMPDIR:-/tmp}/sedra-local-qa}"
mkdir -p "$LOG_DIR"
die() { echo "local-qa: $1" >&2; exit 1; }
step() { local label="$1"; shift; echo "== $label"; "$@" >"$LOG_DIR/$(echo "$label" | tr ' /' '__').log" 2>&1 || { echo "local-qa: '$label' failed; see $LOG_DIR/$(echo "$label" | tr ' /' '__').log" >&2; exit 1; }; }

[[ "$DB" =~ ^sedra_qa_[a-z0-9_]+$ ]] || die "SEDRA_QA_DB must match sedra_qa_[a-z0-9_]+ (never a plain sedra_qa or another session's database)"
[ "${NODE_ENV:-development}" = "production" ] && die "NODE_ENV=production; refusing"
# CLI credentials are not used here and must not reach any child process; deployment variables mean production values.
unset RAILWAY_TOKEN RAILWAY_API_TOKEN
env | cut -d= -f1 | grep -q '^RAILWAY_' && die "Railway deployment variables are present; refusing"
[ -n "${DATABASE_URL:-}" ] || die "DATABASE_URL is not set (a local Postgres user is needed to create the scratch database)"
export PATH=/usr/local/bin:$PATH

# Development secrets (created once, outside the repository). An exported FOULAD_DEV_AUTH_SECRET overrides the file's default,
# and the backend and the suites below inherit this one environment, so both sides always hold the same value.
SEDRA_DEV_ENV="$DEV_ENV" bash "$(dirname "$0")/dev-secrets.sh" >/dev/null 2>&1 || die "could not create $DEV_ENV"
set -a; . "$DEV_ENV"; set +a
[ "${#FOULAD_DEV_AUTH_SECRET}" -ge 32 ] || die "FOULAD_DEV_AUTH_SECRET must be 32+ characters"

url_host() { node -e 'try { console.log(new URL(process.argv[1]).hostname) } catch { console.log("") }' "$1"; }
is_local() { case "$1" in localhost|127.0.0.1|::1|\[::1\]) return 0 ;; *) return 1 ;; esac; }
is_local "$(url_host "$DATABASE_URL")" || die "DATABASE_URL is not local; refusing"
REDIS_BASE="${REDIS_URL:-redis://localhost:6379}"
is_local "$(url_host "$REDIS_BASE")" || die "REDIS_URL is not local; refusing"

ADMIN_URL="$(node -e 'const u=new URL(process.argv[1]);u.pathname="/postgres";console.log(u.toString())' "$DATABASE_URL")"
export DATABASE_URL="$(node -e 'const u=new URL(process.argv[1]);u.pathname="/"+process.argv[2];console.log(u.toString())' "$DATABASE_URL" "$DB")"
export REDIS_URL="$(node -e 'const u=new URL(process.argv[1]);u.pathname="/"+process.argv[2];console.log(u.toString())' "$REDIS_BASE" "$RDB")"
export NODE_ENV=development PORT BASE_URL="http://localhost:$PORT" FOULAD_SUPERADMIN_EMAILS=superadmin@foulad-os.test
# A run-specific seed file (gitignored by .seed-secrets*.json): never the session backend's own .seed-secrets.json.
SEED_FILE="$BACKEND/.seed-secrets.qa-run.json"
export FOULAD_SEED_OUTPUT="$SEED_FILE" SECRETS="$SEED_FILE"

service postgresql start >/dev/null 2>&1 || true
(service redis-server start >/dev/null 2>&1 || redis-server --daemonize yes >/dev/null 2>&1) || true
for _ in $(seq 1 30); do pg_isready -q -h 127.0.0.1 && break; sleep 1; done
curl -s -o /dev/null "http://localhost:$PORT/health" && die "something already listens on port $PORT; set SEDRA_QA_PORT"

# Our own previous backend may still be closing its connections: retry a few times, never force other sessions off.
step "create scratch database $DB" bash -c "for i in 1 2 3 4 5 6 7 8; do psql '$ADMIN_URL' -v ON_ERROR_STOP=1 -c 'drop database if exists $DB' && break; [ \$i = 8 ] && exit 1; sleep 3; done; psql '$ADMIN_URL' -v ON_ERROR_STOP=1 -c 'create database $DB' && redis-cli -n $RDB flushdb"
rm -f "$SEED_FILE"
cd "$BACKEND"
step "migrate" npx medusa db:migrate
step "seed demo" npm run seed:demo
for s in enable-offline-payments enable-sedra-gateways enable-sedra-sandbox-provider enable-business-modules assign-website-addresses; do
  step "data script $s" npx medusa exec "./src/migration-scripts/$s.ts"
done
step "seat platform admin" npx medusa exec ./src/scripts/ci-platform-admin-session.ts
step "create synthetic shoppers" npx medusa exec ./src/scripts/qa-local-shoppers.ts

echo "== start backend on :$PORT (log $LOG_DIR/backend.log)"
nohup setsid npx medusa develop >"$LOG_DIR/backend.log" 2>&1 < /dev/null &
BPID=$!
# Stops only what listens on this scratch port (never another session's backend).
stop() { [ "$KEEP" = 1 ] && return 0; local p; for p in $(lsof -t -i ":$PORT" -sTCP:LISTEN 2>/dev/null) "$BPID"; do kill "$p" 2>/dev/null || true; done; }
trap stop EXIT
for _ in $(seq 1 90); do curl -sf -o /dev/null "http://localhost:$PORT/health" && break; sleep 2; done
curl -sf -o /dev/null "http://localhost:$PORT/health" || die "backend did not become healthy (log $LOG_DIR/backend.log)"

step "qa-fixtures" node "$REPO/foulad/tools/e2e/qa-fixtures.mjs"
echo "== compat-check"
node "$REPO/foulad/tools/e2e/compat-check.mjs"
echo "local-qa: done. Backend $([ "$KEEP" = 1 ] && echo "left running on :$PORT" || echo "stopped"); database $DB; seed file $SEED_FILE"
