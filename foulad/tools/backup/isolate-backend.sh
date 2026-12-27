#!/usr/bin/env bash
# Copies the backend to DEST without any .env file. medusa-config.ts calls loadEnv(), which reads .env files from the
# working directory, so a clean process environment alone would still pick up live Redis or provider settings.
#   usage: isolate-backend.sh BACKEND_DIR DEST
set -euo pipefail
SRC="$(cd "$1" && pwd)"; DEST="$2"
mkdir -p "$DEST"
tar -C "$SRC" --exclude='.env*' --exclude=./node_modules --exclude=./.medusa --exclude=./static --exclude=./integration-tests -cf - . | tar -C "$DEST" -xf -
[ ! -d "$SRC/node_modules" ] || ln -s "$(cd "$SRC/node_modules" && pwd -P)" "$DEST/node_modules"
[ -z "$(find "$DEST" -name '.env*')" ] || { echo "isolate-backend: an .env file was copied" >&2; exit 1; }
