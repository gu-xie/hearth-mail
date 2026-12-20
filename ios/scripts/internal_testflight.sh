#!/usr/bin/env bash
# Archive for a generic iOS device, then let Xcode sign for internal TestFlight
# during distribution. No development device, signing identity or team in Git.
set -euo pipefail
umask 077

usage() {
  cat <<EOF
Usage: $0 [--check|--export|--validate|--upload] [--api-key] [--archive path.xcarchive]
  --check     Check the selected key and/or archive offline. No Apple requests.
  --export    Sign an internal-only IPA without uploading (default).
  --validate  Validate with Apple.
  --upload    Upload to internal TestFlight only.
  --api-key   Use an App Store Connect team key instead of the Xcode login.
              Put AuthKey_<KEY_ID>.p8 and issuer-id in a private directory
              (~/.config/hearth-mail/testflight or HEARTH_IOS_ASC_DIR).
Distribution requires HEARTH_IOS_TEAM_ID. New archives also need HEARTH_IOS_XCCONFIG.
EOF
  exit "${1:-2}"
}

action=
use_key=false
archive=
while [[ $# -gt 0 ]]; do
  case "$1" in
    --help|-h) usage 0 ;;
    --check|--export|--validate|--upload)
      [[ -z "$action" ]] || usage >&2
      action=${1#--}; shift ;;
    --api-key) use_key=true; shift ;;
    --archive) [[ $# -ge 2 && -n "$2" && -z "$archive" && "$2" != --* ]] || usage >&2; archive=$2; shift 2 ;;
    *) usage >&2 ;;
  esac
done
action=${action:-export}

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
project="$script_dir/../HearthMail/HearthMail.xcodeproj"
distribution_args=(-allowProvisioningUpdates)
if [[ "$use_key" == true ]]; then
  # Only the key path and identifiers go to xcodebuild. Never source a settings
  # file, copy the private key into build output, or fall back to a login.
  key_dir=${HEARTH_IOS_ASC_DIR-"$HOME/.config/hearth-mail/testflight"}
  key_info=$(python3 - "$key_dir" "$script_dir" <<'PY'
import os
import re
import stat
import subprocess
import sys
import uuid
from pathlib import Path

directory = Path(sys.argv[1])
repo = Path(sys.argv[2]).resolve().parents[1]

def check_private(path, kind):
    info = path.lstat()
    if not kind(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        sys.exit("Use a user-owned directory (700) and regular files (600 or 400), without symlinks.")

try:
    if not directory.is_absolute() or directory.resolve().is_relative_to(repo):
        sys.exit("Choose an absolute HEARTH_IOS_ASC_DIR outside the repository.")
    check_private(directory, stat.S_ISDIR)
    keys = list(directory.glob("*.p8"))
    match = re.fullmatch(r"AuthKey_([A-Z0-9]{10})\.p8", keys[0].name) if len(keys) == 1 else None
    if not match:
        sys.exit("Expected exactly one App Store Connect team key named AuthKey_<KEY_ID>.p8.")
    issuer_file = directory / "issuer-id"
    for path in (keys[0], issuer_file):
        check_private(path, stat.S_ISREG)
    issuer = issuer_file.read_text(encoding="ascii").strip()
    if str(uuid.UUID(issuer)) != issuer.lower():
        raise ValueError
    # Parse locally without prompting for a passphrase or printing the key.
    result = subprocess.run(
        ["/usr/bin/openssl", "pkey", "-in", str(keys[0]), "-passin", "pass:", "-noout"],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    if result.returncode:
        sys.exit("The .p8 file cannot be read as a non-interactive private key.")
    print(match[1], issuer)
except OSError:
    sys.exit("Cannot read the App Store Connect key directory, .p8 file or issuer-id. See ios/TESTFLIGHT.md.")
except ValueError:
    sys.exit("issuer-id must contain the App Store Connect issuer UUID.")
PY
  )
  read -r key_id issuer_id <<< "$key_info"
  distribution_args+=(-authenticationKeyPath "$key_dir/AuthKey_$key_id.p8"
                      -authenticationKeyID "$key_id" -authenticationKeyIssuerID "$issuer_id")
  echo "App Store Connect team key passed local checks. Apple permissions have not been tested."
fi

if [[ "$action" == check ]]; then
  if [[ -z "$archive" ]]; then
    [[ "$use_key" == true ]] || usage >&2
    exit 0
  fi
  out="" # No build directory or export options are created for an offline check.
else
  [[ ${HEARTH_IOS_TEAM_ID:-} =~ ^[A-Z0-9]{10}$ ]] || usage >&2
  out_root=${HEARTH_IOS_BUILD_DIR:-"$HOME/src/hearth-ios-builds"}
  mkdir -p "$out_root"
  out=$(mktemp -d "$out_root/internal.XXXXXX")
  echo "Private build output in $out"
fi
if [[ -z "$archive" ]]; then
  if [[ ! -r "${HEARTH_IOS_XCCONFIG:-}" ]]; then
    echo "Set HEARTH_IOS_XCCONFIG to the private iOS Google configuration first." >&2
    exit 2
  fi
  archive="$out/HearthMail.xcarchive"
  python3 "$script_dir/generate_xcodeproj.py"
  xcodebuild archive -project "$project" -scheme HearthMail -configuration Release \
    -destination 'generic/platform=iOS' -archivePath "$archive" \
    -derivedDataPath "$out_root/DerivedData" \
    CODE_SIGNING_ALLOWED=NO -xcconfig "$HEARTH_IOS_XCCONFIG" \
    > "$out/archive.log" 2>&1 || { echo "Archive failed. See $out/archive.log" >&2; exit 1; }
fi
app="$archive/Products/Applications/HearthMail.app"
[[ -f "$app/Info.plist" && -x "$app/HearthMail" && -f "$app/Assets.car" ]] || usage >&2
plutil -lint "$app/PrivacyInfo.xcprivacy"
python3 - "$app/Info.plist" "$action" "$out/options.plist" <<'PY'
import os
import plistlib
import re
import sys

info, action, output = sys.argv[1:]
with open(info, "rb") as src:
    app = plistlib.load(src)
if app["CFBundleIdentifier"] != "com.hearthmail.ios" or app["DTPlatformName"] != "iphoneos":
    sys.exit("Expected the Hearth Mail device archive.")
client = app.get("GIDClientID", "")
schemes = [s for entry in app.get("CFBundleURLTypes", []) for s in entry.get("CFBundleURLSchemes", [])]
if (not re.fullmatch(r"[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com", client)
        or ".".join(reversed(client.split("."))) not in schemes):
    sys.exit("The iOS Google client and reversed callback scheme must be present and match.")
if app.get("ITSAppUsesNonExemptEncryption") is not False:
    sys.exit("Review export compliance for this preview before continuing.")
print(f"Hearth Mail {app['CFBundleShortVersionString']} ({app['CFBundleVersion']})")
if action == "check":
    sys.exit(0)
options = {
    "method": "validation" if action == "validate" else "app-store-connect",
    "destination": "export" if action == "export" else "upload",
    "testFlightInternalTestingOnly": True,
    "signingStyle": "automatic",
    "teamID": os.environ["HEARTH_IOS_TEAM_ID"],
    "manageAppVersionAndBuildNumber": True,
    "stripSwiftSymbols": True,
    "uploadSymbols": True,
}
with open(output, "wb") as dest:
    plistlib.dump(options, dest)
PY
if [[ "$action" == check ]]; then
  echo "Archive passed local checks. No signing or upload was attempted."
  exit 0
fi

echo "Running Xcode $action for internal testing only"
xcodebuild -exportArchive -archivePath "$archive" -exportOptionsPlist "$out/options.plist" \
  -exportPath "$out/distribution" "${distribution_args[@]}" \
  > "$out/distribution.log" 2>&1 || { echo "Distribution failed. See $out/distribution.log" >&2; exit 1; }

if [[ "$action" == export ]]; then
  ipa="$out/distribution/HearthMail.ipa"
  unpacked=$(mktemp -d "$out/check.XXXXXX")
  trap 'rm -rf "$unpacked"' EXIT
  unzip -q "$ipa" -d "$unpacked"
  signed="$unpacked/Payload/HearthMail.app"
  codesign --verify --deep --strict "$signed"
  codesign -d --entitlements :- "$signed" > "$unpacked/entitlements.plist" 2>/dev/null
  python3 - "$unpacked/entitlements.plist" <<'PY'
import os, plistlib, sys
with open(sys.argv[1], "rb") as src:
    signed = plistlib.load(src)
if (signed.get("get-task-allow") or not signed.get("beta-reports-active")
        or signed.get("com.apple.developer.team-identifier") != os.environ["HEARTH_IOS_TEAM_ID"]
        or not signed.get("application-identifier", "").endswith(".com.hearthmail.ios")):
    sys.exit("Unexpected distribution entitlements.")
PY
  echo "Verified signed IPA at $ipa"
fi
echo "Xcode $action completed. Archive at $archive"
