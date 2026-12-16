#!/bin/sh
# Applies pending migrations (idempotent) and starts Medusa.
# MEDUSA_WORKER_MODE=shared runs API + background worker in one process.
#
# Runs from the built server directory (/app in the image). The three migrate steps are what
# `medusa db:migrate` does in one process tree (module migrations and link sync, then search
# indexes, then migration scripts); running them one after the other keeps only one Medusa
# process alive at a time instead of the parent waiting on a forked child. Each step exits
# non-zero on failure, so `set -e` stops here and the deploy fails exactly as before.
# Medusa is started with node directly (no npx/npm in between) so SIGTERM reaches it and
# it shuts down gracefully.
set -e
MEDUSA="node node_modules/@medusajs/cli/cli.js"
if [ "${MEDUSA_WORKER_MODE:-shared}" != "worker" ] && [ "${SKIP_MIGRATIONS:-false}" != "true" ]; then
  $MEDUSA db:migrate --skip-search --skip-scripts
  $MEDUSA db:migrate:search
  $MEDUSA db:migrate:scripts
fi
exec $MEDUSA start
