#!/usr/bin/env bash
# Sedra upstream boundary guard.
#
# Every Sedra change lives in foulad/** (plus .github/workflows/foulad-*.yml). Original Medusa files must stay
# byte-identical to the upstream release that foulad/main is based on, so upgrades stay a clean merge.
# This compares the WHOLE tree with git (no 300-file limit) and fails on any other difference.
#
# Approved exceptions (a minimal core fix waiting for upstream) are listed one path per line in
# foulad/tools/guard/approved-upstream-patches.txt with a reason, and must also be recorded in
# foulad/docs/upstream-sync.md ("Upstream files modified").
#
#   foulad/tools/guard/upstream-boundary.sh [ref]       (default ref: HEAD)
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
REF="${1:-HEAD}"
VERSION=$(git show "$REF:foulad/apps/backend/package.json" | sed -n 's/.*"@medusajs\/medusa": *"\([0-9.]*\)".*/\1/p' | head -1)
[ -n "$VERSION" ] || { echo "Cannot read the pinned @medusajs/medusa version"; exit 2; }
TAG="v$VERSION"
if ! git rev-parse -q --verify "refs/tags/$TAG" >/dev/null; then
  git fetch -q --no-tags https://github.com/medusajs/medusa.git "refs/tags/$TAG:refs/tags/$TAG"
fi
ALLOW_FILE=foulad/tools/guard/approved-upstream-patches.txt
APPROVED=$(git show "$REF:$ALLOW_FILE" 2>/dev/null | sed -e 's/#.*//' -e 's/[[:space:]]*$//' | grep -v '^$' || true)
CHANGED=$(git diff --name-status "$TAG" "$REF" -- . ':(exclude)foulad/**' ':(exclude).github/workflows/foulad-*.yml')
TOTAL_SEDRA=$(git diff --name-only "$TAG" "$REF" -- foulad | wc -l | tr -d ' ')
VIOLATIONS=""
while IFS=$'\t' read -r status path rest; do
  [ -z "${status:-}" ] && continue
  p="${rest:-$path}"
  # An entry is "<path>" (any change) or "<status> <path>" (only that change, e.g. "A" = new file).
  if printf '%s\n' "$APPROVED" | grep -qxF "$p" || printf '%s\n' "$APPROVED" | grep -qxF "${status:0:1} $p"; then echo "approved core patch: $status $p"; continue; fi
  VIOLATIONS+="$status $p"$'\n'
done <<< "$CHANGED"
echo "upstream $TAG vs $REF: $TOTAL_SEDRA Sedra files under foulad/, $(printf '%s' "$CHANGED" | grep -c . || true) path(s) outside foulad/ checked"
if [ -n "$VIOLATIONS" ]; then
  echo "UPSTREAM BOUNDARY VIOLATION: original Medusa files differ from $TAG:"
  printf '%s' "$VIOLATIONS"
  echo "Move the change under foulad/, or get it approved and list it in $ALLOW_FILE."
  exit 1
fi
echo "OK: no original Medusa file is modified."
