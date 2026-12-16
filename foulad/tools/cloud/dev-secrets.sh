#!/bin/bash
# Creates the LOCAL DEVELOPMENT secrets file once and never changes it afterwards (the local database holds data
# sealed with these keys). Default: /root/.config/sedra/dev.env (directory 700, file 600), outside the repository.
# Override the path with SEDRA_DEV_ENV. Values are generated here and written only to that file: never printed.
# Load it with:  set -a; . /root/.config/sedra/dev.env; set +a
# Each line keeps a value already set in the environment (NAME="${NAME:-generated}").
# Development only: production values live in Railway / Cloudflare and are never copied here.
set -eu
F="${SEDRA_DEV_ENV:-/root/.config/sedra/dev.env}"
[ -s "$F" ] && exit 0
D="$(dirname "$F")"
umask 077
mkdir -p "$D"
chmod 700 "$D"
command -v openssl >/dev/null || { echo "dev-secrets: openssl is required" >&2; exit 1; }
b64() { openssl rand -base64 "$1" | tr -d '\n'; }
hex() { openssl rand -hex "$1"; }
# The former fixed development key (secret-box.ts, id "dev"; public, derived in code): kept readable so rows the
# database already sealed with it still open. Not a secret.
OLD_DEV="dev:$(printf %s sedra-development-only-secret-key | openssl dgst -sha256 -binary | openssl base64 -A)"
T="$(mktemp "$D/.dev.env.XXXXXX")"
cat > "$T" <<EOF
# Sedra local development secrets (generated $(date -u +%Y-%m-%d); development only, never production).
# Do not edit or regenerate: data in the local database is sealed with SEDRA_SECRETS_KEY.
NODE_ENV="\${NODE_ENV:-development}"
SEDRA_SECRETS_KEY="\${SEDRA_SECRETS_KEY:-$(b64 32)}"
SEDRA_SECRETS_KEY_ID="\${SEDRA_SECRETS_KEY_ID:-dev1}"
SEDRA_SECRETS_OLD_KEYS="\${SEDRA_SECRETS_OLD_KEYS:-$OLD_DEV}"
MCP_GATEWAY_SHARED_SECRET="\${MCP_GATEWAY_SHARED_SECRET:-$(hex 32)}"
SESSION_ENCRYPTION_KEY="\${SESSION_ENCRYPTION_KEY:-$(hex 32)}"
FOULAD_DEV_AUTH_SECRET="\${FOULAD_DEV_AUTH_SECRET:-$(hex 24)}"
SANDBOX_PAYMENT_WEBHOOK_SECRET="\${SANDBOX_PAYMENT_WEBHOOK_SECRET:-$(hex 32)}"
APP_JWT_SECRET="\${APP_JWT_SECRET:-$(hex 32)}"
EOF
chmod 600 "$T"
mv "$T" "$F"
