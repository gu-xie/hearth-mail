#!/usr/bin/env bash
set -euo pipefail
umask 077

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
project="$script_dir/../HearthMail/HearthMail.xcodeproj"
simulator="${HEARTH_IOS_SIMULATOR:-iPhone 18 Pro}"
derived="${HEARTH_IOS_DERIVED_DATA:-$HOME/Library/Developer/Xcode/DerivedData/HearthMail-QA}"
screenshots=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --screenshots) screenshots="${2:?Missing output directory}"; shift 2 ;;
    --simulator) simulator="${2:?Missing simulator name or UDID}"; shift 2 ;;
    *) echo "Unknown argument $1" >&2; exit 1 ;;
  esac
done

python3 "$script_dir/generate_xcodeproj.py"
udid=$(xcrun simctl list devices available --json | python3 -c '
import json, sys
matches = [d for group in json.load(sys.stdin)["devices"].values() for d in group
           if sys.argv[1] in (d["name"], d["udid"])]
if not matches:
    sys.exit("No available simulator named " + sys.argv[1])
print(next((d for d in matches if d["state"] == "Booted"), matches[-1])["udid"])
' "$simulator")
xcrun simctl bootstatus "$udid" -b

mkdir -p "$derived"
results=$(mktemp -d "$derived/verification.XXXXXX")
options=(-parallel-testing-enabled NO)
if [[ -n "${HEARTH_IOS_XCCONFIG:-}" ]]; then
  options+=(-xcconfig "$HEARTH_IOS_XCCONFIG")
fi
if [[ -z "$screenshots" ]]; then
  options+=("-skip-testing:HearthMailUITests/HearthMailUITests/testPreviewGallery")
fi
echo "Testing the app, state simulations and UI on $simulator"
xcodebuild test -project "$project" -scheme HearthMail -destination "id=$udid" \
  -derivedDataPath "$derived" -resultBundlePath "$results/HearthMail.xcresult" \
  "${options[@]}"

if [[ -n "$screenshots" ]]; then
  # XCUITest captures the application on the active display after its controls
  # are ready. A layout override doesn't switch a simulator's physical display.
  xcrun xcresulttool export attachments --path "$results/HearthMail.xcresult" \
    --output-path "$results/attachments" --filter "gallery-*" >/dev/null
  python3 - "$results/attachments" "$screenshots" <<'PY'
import json
import shutil
import sys
from pathlib import Path

source, destination = map(Path, sys.argv[1:])
destination.mkdir(parents=True, exist_ok=True)
written = set()
for test in json.loads((source / "manifest.json").read_text()):
    for attachment in test["attachments"]:
        name = attachment["suggestedHumanReadableName"].split("_")[0]
        if not name.startswith("gallery-"):
            continue
        original = source / attachment["exportedFileName"]
        target = destination / (name[len("gallery-"):] + original.suffix)
        shutil.copyfile(original, target)
        written.add(target)
if len(written) < 20:
    sys.exit("Missing light or dark screenshots. Check the XCUITest attachments.")
print(f"Captured {len(written)} screens in {destination}")
PY
fi
echo "Verification results at $results/HearthMail.xcresult"
