#!/usr/bin/env node
// Scans all git-tracked text files for RFC 1918 private IPv4 addresses
// (10/8, 172.16/12, 192.168/16) to prevent personal LAN addresses from
// leaking into source code, tests, docs, or configs.
//
// Usage:
//   node scripts/check-private-ips.mjs
//   node scripts/check-private-ips.mjs --dir /path/to/repo

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";

/**
 * Matches RFC 1918 private IPv4 addresses with strict 0-255 octet validation
 * (no leading zeros) and digit/dot boundary assertions so version strings,
 * OIDs, and 5-segment dotted numbers are not falsely matched.
 *
 * Covered ranges:
 *   - 10/8
 *   - 172.16/12
 *   - 192.168/16
 */
export const PRIVATE_IPV4_RE = new RegExp(
  `(?<![0-9.])(?:10\\.${OCTET}|172\\.(?:1[6-9]|2\\d|3[01])|192\\.168)\\.${OCTET}\\.${OCTET}(?![0-9.])`,
  "g"
);

const BINARY_PROBE_BYTES = 8192;

/**
 * Tight, explicit allowlist of exact `(path, ips)` pairs permitted to contain
 * textbook RFC 1918 IPv4 literals.
 *
 * Policy:
 *   - Only add entries for files that genuinely implement or test RFC 1918
 *     private-IP detection, classification, or SSRF blocking.
 *   - List exact textbook test IPs only; never allowlist broad directories,
 *     whole files without explicit IPs, or personal/real LAN addresses.
 *   - For general docs, examples, and non-RFC1918 test fixtures, use
 *     `localhost` or RFC 5737 documentation addresses (192.0.2.x, 198.51.100.x,
 *     203.0.113.x) instead of adding an allowlist entry.
 *
 * @type {ReadonlyArray<{ path: string, ips: readonly string[], reason: string }>}
 */
const REPO_ALLOWLIST_ENTRIES = [
  {
    path: "CONTRACTS.md",
    ips: ["10.0.0.0", "172.16.0.0", "192.168.0.0"],
    reason: "Privacy Badge Classification spec defining RFC 1918 CIDR ranges",
  },
  {
    path: "src/ui/privacy/privacyBadge.ts",
    ips: ["10.0.0.0", "172.16.0.0", "192.168.0.0"],
    reason: "RFC 1918 CIDR range comments in isPrivateOrLinkLocalV4",
  },
  {
    path: "src/ui/privacy/__tests__/privacy.test.ts",
    ips: ["10.0.0.5", "172.16.5.10", "192.168.1.42", "192.168.1.5"],
    reason: "Unit tests verifying RFC 1918 private-IP classification in privacyBadge.ts",
  },
  {
    path: "src/ui/privacy/__tests__/networkLogPrivacyBadges.test.tsx",
    ips: ["192.168.1.42"],
    reason: "Integration tests verifying RFC 1918 LAN privacy badges in NetworkLogView and AiSettings",
  },
  {
    path: "ios/HearthMail/Tests/ModelRoutingTests.swift",
    ips: ["192.168.1.10"],
    reason: "Unit tests verifying RFC 1918 LAN allowlist and prefix-spoofing rejection in ModelProfile.swift",
  },
];

export const DEFAULT_ALLOWLIST = [
  ...REPO_ALLOWLIST_ENTRIES,
  {
    path: "scripts/check-private-ips.mjs",
    ips: Array.from(new Set(REPO_ALLOWLIST_ENTRIES.flatMap((entry) => entry.ips))),
    reason: "Exact textbook RFC 1918 IPs enumerated in REPO_ALLOWLIST_ENTRIES above",
  },
];

/**
 * Normalizes a repository-relative path to POSIX forward slashes.
 * @param {string} rawPath
 * @returns {string}
 */
export function normalizeRepoPath(rawPath) {
  let normalized = String(rawPath).replace(/\\/g, "/").trim();
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

/**
 * Builds a path -> Set<ip> lookup map from an allowlist array.
 * @param {ReadonlyArray<{ path: string, ips: readonly string[], reason: string }>} allowlist
 * @returns {Map<string, Set<string>>}
 */
export function buildAllowlistMap(allowlist) {
  const map = new Map();
  for (const entry of allowlist) {
    if (!entry || typeof entry.path !== "string" || !entry.path.trim()) {
      throw new Error("Allowlist entry must have a non-empty string path");
    }
    if (!Array.isArray(entry.ips) || entry.ips.length === 0) {
      throw new Error(`Allowlist entry for ${entry.path} must specify a non-empty ips array`);
    }
    if (typeof entry.reason !== "string" || !entry.reason.trim()) {
      throw new Error(`Allowlist entry for ${entry.path} must specify a non-empty reason`);
    }
    const key = normalizeRepoPath(entry.path);
    let ipSet = map.get(key);
    if (!ipSet) {
      ipSet = new Set();
      map.set(key, ipSet);
    }
    for (const ip of entry.ips) {
      if (typeof ip !== "string" || !ip.trim()) {
        throw new Error(`Allowlist entry for ${entry.path} contains an invalid IP entry`);
      }
      ipSet.add(ip.trim());
    }
  }
  return map;
}

/**
 * Heuristic binary check matching Git's NUL-byte sniff over the leading 8 KiB.
 * @param {Buffer} buffer
 * @returns {boolean}
 */
export function isBinaryBuffer(buffer) {
  return buffer.subarray(0, BINARY_PROBE_BYTES).includes(0);
}

/**
 * Scans UTF-8 text line by line for RFC 1918 private IPv4 addresses.
 * @param {string} text
 * @param {{ allowedIps?: ReadonlySet<string> }} [options]
 * @returns {{
 *   violations: Array<{ line: number, column: number, ip: string }>,
 *   allowlistedCount: number
 * }}
 */
export function findPrivateIpsInText(text, { allowedIps } = {}) {
  const violations = [];
  let allowlistedCount = 0;
  const lines = text.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const lineText = lines[i];
    PRIVATE_IPV4_RE.lastIndex = 0;
    let match;
    while ((match = PRIVATE_IPV4_RE.exec(lineText)) !== null) {
      const ip = match[0];
      if (allowedIps?.has(ip)) {
        allowlistedCount += 1;
        continue;
      }
      violations.push({
        line: i + 1,
        column: match.index + 1,
        ip,
      });
    }
  }

  return { violations, allowlistedCount };
}

/**
 * Lists all git-tracked files in `dir` using `git ls-files -z`.
 * @param {string} dir
 * @returns {string[]}
 */
export function listTrackedFiles(dir) {
  const raw = execFileSync("git", ["ls-files", "-z"], {
    cwd: dir,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return raw
    .toString("utf8")
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map(normalizeRepoPath);
}

/**
 * Runs the private IPv4 scan across git-tracked files (or an explicit file list).
 * @param {{
 *   dir?: string,
 *   allowlist?: ReadonlyArray<{ path: string, ips: readonly string[], reason: string }>,
 *   files?: string[],
 * }} [options]
 * @returns {{
 *   ok: boolean,
 *   scannedFiles: number,
 *   binarySkipped: number,
 *   allowlistedMatches: number,
 *   violations: Array<{ file: string, line: number, column: number, ip: string }>
 * }}
 */
export function checkPrivateIps({
  dir = process.cwd(),
  allowlist = DEFAULT_ALLOWLIST,
  files,
} = {}) {
  const resolvedDir = path.resolve(dir);
  const allowlistMap = buildAllowlistMap(allowlist);
  const trackedFiles = Array.isArray(files)
    ? files.map(normalizeRepoPath)
    : listTrackedFiles(resolvedDir);

  let scannedFiles = 0;
  let binarySkipped = 0;
  let allowlistedMatches = 0;
  const violations = [];

  for (const relPath of trackedFiles) {
    const fullPath = path.resolve(resolvedDir, relPath);
    let stat;
    try {
      stat = fs.lstatSync(fullPath);
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
        continue;
      }
      throw err;
    }
    if (!stat.isFile()) {
      continue;
    }

    const buffer = fs.readFileSync(fullPath);
    if (isBinaryBuffer(buffer)) {
      binarySkipped += 1;
      continue;
    }

    scannedFiles += 1;
    const text = buffer.toString("utf8");
    const allowedIps = allowlistMap.get(relPath);
    const { violations: fileViolations, allowlistedCount } = findPrivateIpsInText(text, {
      allowedIps,
    });
    allowlistedMatches += allowlistedCount;

    for (const v of fileViolations) {
      violations.push({
        file: relPath,
        line: v.line,
        column: v.column,
        ip: v.ip,
      });
    }
  }

  return {
    ok: violations.length === 0,
    scannedFiles,
    binarySkipped,
    allowlistedMatches,
    violations,
  };
}

function parseCliArgs(argv) {
  const opts = { dir: process.cwd() };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dir" && i + 1 < argv.length) {
      opts.dir = path.resolve(argv[++i]);
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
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
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const result = checkPrivateIps(opts);
    if (!result.ok) {
      console.error(
        `ERROR: Found ${result.violations.length} unallowlisted RFC 1918 private IPv4 address(es):`
      );
      for (const v of result.violations) {
        console.error(`  ${v.file}:${v.line}:${v.column}  ${v.ip}`);
      }
      console.error(
        "Use localhost or RFC 5737 documentation addresses (192.0.2.x, 198.51.100.x, 203.0.113.x) for examples/fixtures, " +
          "or add a tight (path, ips, reason) entry to DEFAULT_ALLOWLIST in scripts/check-private-ips.mjs ONLY for genuine RFC 1918 detection code/tests."
      );
      process.exit(1);
    }
    console.log(
      `Private IP check OK: scanned ${result.scannedFiles} tracked text file(s) ` +
        `(${result.binarySkipped} binary skipped, ${result.allowlistedMatches} allowlisted match(es)).`
    );
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
