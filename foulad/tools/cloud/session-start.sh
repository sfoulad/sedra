#!/bin/bash
# Sedra-Core SessionStart hook for Claude Code cloud sessions (no-op anywhere else).
# Services are not kept between sessions, so this starts Postgres and Redis, migrates the local
# database, seeds it if empty, starts the backend (medusa develop) and refreshes the QA fixtures.
# It only ever touches LOCAL services: it refuses to run when the database, Redis or NODE_ENV
# point anywhere else. It never fails the session: problems are reported in one line and logged.
# Session-start pointer for every Sedra engineering agent (local and cloud); the policy itself lives in the skill.
echo "Sedra: before work, load sedra-quality-gates; check PR ownership and existing evidence (its scripts); routine gate decisions come from the scripts."
[ "${CLAUDE_CODE_REMOTE:-}" = "true" ] || exit 0
# EG-001: report whether the pinned engineering skills (v1.14.0) are installed in this cloud session. The
# environment setup script installs them before Claude starts; this line is the evidence a fresh session records.
SKILLS_N=$(timeout 30 claude plugin list 2>/dev/null | grep -oE 'sedra-(platform|methodology|engineering|commerce|merchant)@sedra' | sort -u | wc -l || true)
echo "Sedra skills: ${SKILLS_N:-0}/5 pinned plugins installed (v1.14.0)$([ "${SKILLS_N:-0}" = 5 ] || echo '; see /tmp/sedra-skills-setup.log and foulad/docs/environment-inventory.md')"

REPO="${CLAUDE_PROJECT_DIR:-$(cd "$(dirname "$0")/../../.." && pwd)}"
BACKEND="$REPO/foulad/apps/backend"
# Overrides for testing this hook without touching the session's own backend: SEDRA_PORT (default 9000) and
# SEDRA_DEV_ENV (default /root/.config/sedra/dev.env); DATABASE_URL and REDIS_URL come from the environment.
PORT="${SEDRA_PORT:-9000}"
SUFFIX=$([ "$PORT" = 9000 ] || echo "-$PORT")
LOG="/tmp/sedra-session-start$SUFFIX.log"
BACKEND_LOG="/tmp/sedra-backend$SUFFIX.log"
LOCAL_API="http://localhost:$PORT"
DEV_ENV="${SEDRA_DEV_ENV:-/root/.config/sedra/dev.env}"
SEED_MARKER="$BACKEND/.sedra-local-seed-complete"   # written only after seed AND data scripts succeed
export PATH=/usr/local/bin:$PATH   # Node 24 (the image puts Node 22 first)
: > "$LOG"

fail() { echo "Sedra session start: $1 (see $LOG)"; exit 0; }
# Host of a URL, or empty. Never prints the URL itself (it may hold a password).
url_host() { node -e 'try { console.log(new URL(process.argv[1]).hostname) } catch { console.log("") }' "$1"; }
is_local() { case "$1" in localhost|127.0.0.1|::1|\[::1\]) return 0 ;; *) return 1 ;; esac; }
step() { local t="$1"; shift; timeout "$t" "$@" >>"$LOG" 2>&1; }

[ -f "$BACKEND/package.json" ] || fail "backend not found at $BACKEND"
[ -d "$BACKEND/node_modules" ] || fail "backend dependencies missing; run npm ci in foulad/apps/backend"

# Development secrets: created once outside the repo (normally by the environment setup script, so the seeded
# database and the keys match), then loaded for every step below; loaded before the guards so its values are
# checked too. Values are never printed. dev-secrets.sh is taken from the directory of this script, so the pinned
# copy under /opt/sedra-bootstrap runs its own pinned sibling, not the checked-out branch's.
SEDRA_DEV_ENV="$DEV_ENV" bash "$(cd "$(dirname "$0")" && pwd)/dev-secrets.sh" >>"$LOG" 2>&1 || fail "could not create $DEV_ENV"
set -a; . "$DEV_ENV"; set +a

# 0. Local-only guards: never migrate, seed or write fixtures anywhere but this VM.
[ "${NODE_ENV:-}" = "production" ] && fail "NODE_ENV=production; refusing to touch any database"
# Railway deployment variables mean production values (see src/lib/foulad/runtime-env.ts); CLI tokens do not.
env | cut -d= -f1 | grep -E '^RAILWAY_' | grep -vqxE 'RAILWAY_(API_)?TOKEN' \
  && fail "Railway deployment variables are present; refusing to touch any database"
[ -n "${DATABASE_URL:-}" ] || fail "DATABASE_URL is not set"
is_local "$(url_host "$DATABASE_URL")" || fail "DATABASE_URL is not a local database; refusing to migrate or seed"
if [ -n "${REDIS_URL:-}" ]; then is_local "$(url_host "$REDIS_URL")" || fail "REDIS_URL is not local; refusing"; fi
for f in "$BACKEND/.env" "$BACKEND/.env.local"; do
  [ -f "$f" ] && grep -qE '^[[:space:]]*(export[[:space:]]+)?(DATABASE_URL|REDIS_URL)[[:space:]]*[=:]' "$f" && fail "$f sets DATABASE_URL/REDIS_URL; remove it so only the checked environment is used"
done

# 1. Services.
service postgresql start >>"$LOG" 2>&1 || fail "Postgres did not start"
service redis-server start >>"$LOG" 2>&1 || redis-server --daemonize yes >>"$LOG" 2>&1 || fail "Redis did not start"
for i in $(seq 1 30); do pg_isready -q -h 127.0.0.1 && break; sleep 1; done

cd "$BACKEND" || fail "cannot enter $BACKEND"

# 2. Schema, plus a first seed on an empty database. The one-time data scripts are re-run after a
#    seed because on an empty database they ran before any region or business existed.
step 150 npx medusa db:migrate || fail "db:migrate failed"
if [ ! -f "$SEED_MARKER" ]; then
  [ -f .seed-secrets.json ] || { step 200 npm run seed:demo || fail "seed:demo failed"; }
  for s in enable-offline-payments enable-sedra-gateways enable-sedra-sandbox-provider \
           enable-business-modules assign-website-addresses; do
    step 50 npx medusa exec "./src/migration-scripts/$s.ts" || fail "data script $s failed"
  done
  date -u +%FT%TZ > "$SEED_MARKER"
fi

# 2b. Local QA identities, idempotent and needed on every start (also for a database seeded before they existed): the test
#     platform administrator seated as owner of the QA businesses (qa-fixtures signs in as it) and the registered synthetic
#     shoppers (shopper sign-in needs a phone provider, so a local database gets them from this script). The admin script
#     refuses any RAILWAY_* variable, CLI tokens included, so they are removed for this one step only (never read or printed).
FOULAD_SUPERADMIN_EMAILS="${FOULAD_SUPERADMIN_EMAILS:-superadmin@foulad-os.test}" \
  step 100 env -u RAILWAY_TOKEN -u RAILWAY_API_TOKEN npx medusa exec ./src/scripts/ci-platform-admin-session.ts || fail "ci-platform-admin-session failed"
step 100 npx medusa exec ./src/scripts/qa-local-shoppers.ts || fail "qa-local-shoppers failed"

# 3. Backend on $PORT (left running for the session), then the QA fixtures against it, explicitly local.
if ! curl -sf -o /dev/null "$LOCAL_API/health"; then
  PORT="$PORT" nohup setsid npx medusa develop >"$BACKEND_LOG" 2>&1 < /dev/null &
  for i in $(seq 1 75); do curl -sf -o /dev/null "$LOCAL_API/health" && break; sleep 2; done
  curl -sf -o /dev/null "$LOCAL_API/health" || fail "backend did not become healthy (log: $BACKEND_LOG)"
fi
[ -n "${FOULAD_DEV_AUTH_SECRET:-}" ] || fail "FOULAD_DEV_AUTH_SECRET is not set; QA fixtures skipped"
BASE_URL="$LOCAL_API" SECRETS="$BACKEND/.seed-secrets.json" DEV_AUTH_SECRET="$FOULAD_DEV_AUTH_SECRET" \
  step 100 node "$REPO/foulad/tools/e2e/qa-fixtures.mjs" || fail "qa-fixtures failed"

echo "Sedra session start: Postgres, Redis and backend ($LOCAL_API, log $BACKEND_LOG) ready; QA fixtures refreshed."
exit 0
