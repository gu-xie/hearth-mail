#!/usr/bin/env bash
# Submit a macOS artifact (.zip, .dmg, or .pkg) to Apple notarization and wait for the verdict.
#
# Usage: scripts/notarize-macos.sh <artifact>
# Required env: APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID
# Optional env: NOTARIZE_TIMEOUT (default 45m)
#
# Fails (exit 1) unless Apple reports status "Accepted"; on rejection the notary log is printed.
# Never echoes credential values.
set -euo pipefail

ARTIFACT="${1:?usage: notarize-macos.sh <artifact>}"
: "${APPLE_ID:?APPLE_ID is required}"
: "${APPLE_APP_SPECIFIC_PASSWORD:?APPLE_APP_SPECIFIC_PASSWORD is required}"
: "${APPLE_TEAM_ID:?APPLE_TEAM_ID is required}"
TIMEOUT="${NOTARIZE_TIMEOUT:-45m}"

if [ ! -f "$ARTIFACT" ]; then
  echo "Artifact not found: $ARTIFACT" >&2
  exit 1
fi

RESULT_JSON="$(mktemp -t notarize-result)"
trap 'rm -f "$RESULT_JSON"' EXIT

echo "Submitting $(basename "$ARTIFACT") for notarization (timeout ${TIMEOUT})..."
# --wait exits non-zero on timeout/errors; a rejected submission still exits 0, so check status below.
xcrun notarytool submit "$ARTIFACT" \
  --apple-id "$APPLE_ID" \
  --password "$APPLE_APP_SPECIFIC_PASSWORD" \
  --team-id "$APPLE_TEAM_ID" \
  --wait --timeout "$TIMEOUT" \
  --output-format json >"$RESULT_JSON"

# shellcheck disable=SC2016  # JS template literal, not shell expansion
read -r SUBMISSION_ID STATUS < <(
  node -e '
    const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
    console.log(`${r.id ?? "unknown"} ${r.status ?? "unknown"}`);
  ' "$RESULT_JSON"
)

echo "Notarization submission ${SUBMISSION_ID}: ${STATUS}"
if [ "$STATUS" != "Accepted" ]; then
  xcrun notarytool log "$SUBMISSION_ID" \
    --apple-id "$APPLE_ID" \
    --password "$APPLE_APP_SPECIFIC_PASSWORD" \
    --team-id "$APPLE_TEAM_ID" || true
  echo "Notarization failed for $(basename "$ARTIFACT") (status: ${STATUS})" >&2
  exit 1
fi
