#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
PROJECT_PATH="${IOS_DIR}/HearthMail/HearthMail.xcodeproj"
SCHEME="HearthMail"
SIMULATOR_NAME="${HEARTH_IOS_SIMULATOR:-iPhone 18 Pro}"
DERIVED_DATA="${HEARTH_IOS_DERIVED_DATA:-/tmp/hearth-mail-ios-derived}"
SCREENSHOT_DIR=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --screenshots)
      SCREENSHOT_DIR="$2"
      shift 2
      ;;
    --simulator)
      SIMULATOR_NAME="$2"
      shift 2
      ;;
    *)
      echo "Unknown argument: $1" >&2
      exit 1
      ;;
  esac
done

echo "==> Regenerating Xcode project..."
python3 "${SCRIPT_DIR}/generate_xcodeproj.py"

UDID="$(xcrun simctl list devices available | grep -F "${SIMULATOR_NAME} (" | head -n 1 | sed -E 's/.*\(([0-9A-F-]+)\).*/\1/')"
if [[ -z "${UDID}" ]]; then
  echo "Error: Simulator '${SIMULATOR_NAME}' not found" >&2
  exit 1
fi

echo "==> Ensuring ${SIMULATOR_NAME} (${UDID}) is booted..."
xcrun simctl boot "${UDID}" >/dev/null 2>&1 || true
xcrun simctl bootstatus "${UDID}" -b

echo "==> Running unit & DST tests on ${SIMULATOR_NAME} (${UDID})..."
xcodebuild test \
  -project "${PROJECT_PATH}" \
  -scheme "${SCHEME}" \
  -destination "id=${UDID}" \
  -derivedDataPath "${DERIVED_DATA}" \
  CODE_SIGNING_ALLOWED=NO

if [[ -n "${SCREENSHOT_DIR}" ]]; then
  mkdir -p "${SCREENSHOT_DIR}"
  APP_PATH="${DERIVED_DATA}/Build/Products/Debug-iphonesimulator/HearthMail.app"
  BUNDLE_ID="com.hearthmail.ios"

  if [[ ! -d "${APP_PATH}" ]]; then
    echo "Error: Built app not found at ${APP_PATH}" >&2
    exit 1
  fi

  xcrun simctl install "${UDID}" "${APP_PATH}"

  if [[ "${SIMULATOR_NAME}" == *"Duo"* ]]; then
    # Open (unfolded) Duo screens + Closed (cover) posture check
    OPEN_SCREENS=(
      "duo-mail"
      "duo-split"
      "duo-calendar"
      "duo-compose"
      "duo-pills"
    )
    CLOSED_SCREENS=(
      "inbox"
      "calendar-3day"
    )

    for theme in light dark; do
      xcrun simctl ui "${UDID}" appearance "${theme}"
      for screen in "${OPEN_SCREENS[@]}"; do
        xcrun simctl terminate "${UDID}" "${BUNDLE_ID}" >/dev/null 2>&1 || true
        xcrun simctl launch "${UDID}" "${BUNDLE_ID}" --theme "${theme}" --posture open --demo-screen "${screen}" >/dev/null
        sleep 1.4
        OUT="${SCREENSHOT_DIR}/${screen}-${theme}.png"
        xcrun simctl io "${UDID}" screenshot --display=1 "${OUT}" >/dev/null
        echo "Captured ${OUT}"
      done
      for screen in "${CLOSED_SCREENS[@]}"; do
        xcrun simctl terminate "${UDID}" "${BUNDLE_ID}" >/dev/null 2>&1 || true
        xcrun simctl launch "${UDID}" "${BUNDLE_ID}" --theme "${theme}" --posture closed --demo-screen "${screen}" >/dev/null
        sleep 1.4
        OUT="${SCREENSHOT_DIR}/duo-closed-${screen}-${theme}.png"
        xcrun simctl io "${UDID}" screenshot --display=1 "${OUT}" >/dev/null
        echo "Captured ${OUT}"
      done
    done
  else
    SCREENS=(
      "inbox"
      "pills"
      "calendar-agenda"
      "calendar-timeline"
      "calendar-3day"
      "compose"
      "conversation"
      "mailboxes"
      "settings"
      "sweep"
    )

    for theme in light dark; do
      xcrun simctl ui "${UDID}" appearance "${theme}"
      for screen in "${SCREENS[@]}"; do
        xcrun simctl terminate "${UDID}" "${BUNDLE_ID}" >/dev/null 2>&1 || true
        xcrun simctl launch "${UDID}" "${BUNDLE_ID}" --theme "${theme}" --demo-screen "${screen}" >/dev/null
        sleep 1.4
        OUT="${SCREENSHOT_DIR}/${screen}-${theme}.png"
        xcrun simctl io "${UDID}" screenshot "${OUT}" >/dev/null
        echo "Captured ${OUT}"
      done
    done
  fi
fi

echo "==> iOS verification complete."
