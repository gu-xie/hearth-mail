#!/usr/bin/env python3
"""Extract the two public iOS OAuth settings into a private, out-of-tree xcconfig."""
import argparse
import os
import plistlib
import re
from pathlib import Path

parser = argparse.ArgumentParser()
parser.add_argument("plist", type=Path, help="Google OAuth iOS client plist")
parser.add_argument("output", type=Path, help="Private .xcconfig outside the repository")
args = parser.parse_args()
target = args.output.expanduser().resolve()
if target.suffix != ".xcconfig" or target.is_relative_to(Path(__file__).resolve().parents[2]):
    parser.error("Choose an .xcconfig path outside this checkout.")
try:
    config = plistlib.loads(args.plist.read_bytes())
except (OSError, ValueError, plistlib.InvalidFileException):
    parser.error("Cannot read the Google OAuth plist.")
client = config.get("CLIENT_ID", "")
if (config.get("BUNDLE_ID") != "com.hearthmail.ios"
        or not re.fullmatch(r"[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com", client)
        or config.get("REVERSED_CLIENT_ID") != ".".join(reversed(client.split(".")))):
    parser.error("Expected an iOS client and matching URL scheme for com.hearthmail.ios.")
os.umask(0o077)
target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
with target.open("w") as out:
    os.fchmod(out.fileno(), 0o600)
    out.write(f"HEARTH_IOS_GOOGLE_CLIENT_ID = {client}\n")
    out.write(f"HEARTH_IOS_GOOGLE_PREFIX = {client.split('.')[0]}\n")
print("Verified the iOS bundle and prepared Google Sign-In settings.")
