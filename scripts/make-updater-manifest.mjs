#!/usr/bin/env node
// Generates the tauri-plugin-updater static manifest (`latest.json`) for a GitHub Release.
//
// Usage:
//   node scripts/make-updater-manifest.mjs \
//     --version 0.3.0 \
//     --notes-file notes.md \
//     --platform darwin-aarch64 \
//     --url https://github.com/gu-xie/hearth-mail/releases/download/v0.3.0/Hearth-Mail-v0.3.0-macos-aarch64.app.tar.gz \
//     --sig-file Hearth-Mail-v0.3.0-macos-aarch64.app.tar.gz.sig \
//     --platform windows-x86_64 \
//     --url https://github.com/gu-xie/hearth-mail/releases/download/v0.3.0/Hearth-Mail-v0.3.0-windows-x86_64-setup.exe \
//     --sig-file Hearth-Mail-v0.3.0-windows-x86_64-setup.exe.sig \
//     --out latest.json
//
// Repeat --platform/--url/--sig-file (in the same order) for each release target.
import fs from "node:fs";
import { pathToFileURL } from "node:url";

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const PLATFORM = /^(darwin|linux|windows)-(aarch64|x86_64|i686|armv7)(?:-[a-z]+)?$/;

/**
 * @param {{
 *   version: string,
 *   notes?: string,
 *   pubDate?: string | Date,
 *   platforms: Record<string, { url: string, signature: string }>,
 * }} input
 */
export function buildUpdaterManifest({ version, notes = "", pubDate = new Date(), platforms }) {
  const cleanVersion = String(version).trim().replace(/^v/, "");
  if (!SEMVER.test(cleanVersion)) {
    throw new Error(`Invalid semver version: ${version}`);
  }
  const date = pubDate instanceof Date ? pubDate : new Date(pubDate);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid pub_date: ${pubDate}`);
  }

  const entries = Object.entries(platforms ?? {});
  if (entries.length === 0) {
    throw new Error("At least one platform is required");
  }
  const outPlatforms = {};
  for (const [platform, { url, signature }] of entries) {
    if (!PLATFORM.test(platform)) {
      throw new Error(`Invalid updater platform key: ${platform}`);
    }
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") {
      throw new Error(`Update URL must use https: ${url}`);
    }
    const sig = String(signature ?? "").trim();
    if (!sig) {
      throw new Error(`Missing signature for ${platform}`);
    }
    outPlatforms[platform] = { signature: sig, url: parsed.href };
  }

  return {
    version: cleanVersion,
    notes: String(notes ?? "").trim(),
    // RFC 3339, as tauri-plugin-updater expects.
    pub_date: date.toISOString().replace(/\.\d{3}Z$/, "Z"),
    platforms: outPlatforms,
  };
}

function parseArgs(argv) {
  const opts = { platforms: [], urls: [], sigFiles: [] };
  const requireValue = (flag, value) => {
    if (value === undefined) {
      throw new Error(`Missing value for ${flag}`);
    }
    return value;
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    switch (arg) {
      case "--version":
        opts.version = requireValue(arg, value);
        i += 1;
        break;
      case "--notes-file":
        opts.notesFile = requireValue(arg, value);
        i += 1;
        break;
      case "--pub-date":
        opts.pubDate = requireValue(arg, value);
        i += 1;
        break;
      case "--platform":
        opts.platforms.push(requireValue(arg, value));
        i += 1;
        break;
      case "--url":
        opts.urls.push(requireValue(arg, value));
        i += 1;
        break;
      case "--sig-file":
        opts.sigFiles.push(requireValue(arg, value));
        i += 1;
        break;
      case "--out":
        opts.out = requireValue(arg, value);
        i += 1;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (
    opts.platforms.length !== opts.urls.length ||
    opts.platforms.length !== opts.sigFiles.length
  ) {
    throw new Error("--platform, --url and --sig-file must be given the same number of times");
  }
  const seen = new Set();
  for (const platform of opts.platforms) {
    if (seen.has(platform)) {
      throw new Error(`Duplicate --platform entry: ${platform}`);
    }
    seen.add(platform);
  }
  return opts;
}

function detectCliEntrypoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(fs.realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (detectCliEntrypoint()) {
  const opts = parseArgs(process.argv.slice(2));
  const platforms = {};
  opts.platforms.forEach((platform, idx) => {
    platforms[platform] = {
      url: opts.urls[idx],
      signature: fs.readFileSync(opts.sigFiles[idx], "utf8"),
    };
  });
  const manifest = buildUpdaterManifest({
    version: opts.version,
    notes: opts.notesFile ? fs.readFileSync(opts.notesFile, "utf8") : "",
    pubDate: opts.pubDate ?? new Date(),
    platforms,
  });
  const json = `${JSON.stringify(manifest, null, 2)}\n`;
  if (opts.out) {
    fs.writeFileSync(opts.out, json, "utf8");
  } else {
    process.stdout.write(json);
  }
}
