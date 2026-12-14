#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const VALID_BUMPS = new Set(["auto", "patch", "minor", "major"]);
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;
const CONVENTIONAL_BREAKING_HEADER_RE = /^[a-zA-Z0-9_-]+(?:\([^)\r\n]+\))?!:/;
const BREAKING_FOOTER_RE = /^BREAKING[ -]CHANGE(?::|\s|$)/m;
const FEAT_HEADER_RE = /^feat(?:\([^)\r\n]+\))?:/;

/**
 * Parse and validate a semver string (with optional leading "v").
 * @param {string} raw
 */
function parseSemver(raw) {
  if (typeof raw !== "string") {
    throw new Error(`Invalid semver version: ${String(raw)}`);
  }
  const match = raw.trim().match(SEMVER_RE);
  if (!match) {
    throw new Error(`Invalid semver version "${raw}" (expected X.Y.Z or vX.Y.Z)`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  return {
    major,
    minor,
    patch,
    formatted: `${major}.${minor}.${patch}`,
  };
}

/**
 * Return true when a release should be skipped to prevent release-commit loops.
 * @param {string | null | undefined} headCommitSubject
 * @returns {boolean}
 */
export function shouldSkipRelease(headCommitSubject) {
  if (typeof headCommitSubject !== "string") {
    return false;
  }
  const trimmed = headCommitSubject.trim();
  return trimmed.startsWith("chore(release):") || trimmed.includes("[skip release]");
}

/**
 * Determine Conventional Commit bump level from commit messages since the previous tag.
 * @param {string[]} commitMessages
 * @returns {"major" | "minor" | "patch"}
 */
function detectBumpFromCommits(commitMessages) {
  let hasFeat = false;

  for (const rawMsg of commitMessages) {
    if (typeof rawMsg !== "string") continue;
    const msg = rawMsg.trim();
    if (!msg) continue;

    const firstLine = msg.split(/\r?\n/)[0].trim();

    if (
      CONVENTIONAL_BREAKING_HEADER_RE.test(firstLine) ||
      BREAKING_FOOTER_RE.test(msg) ||
      /\bBREAKING[ -]CHANGE\b/.test(firstLine)
    ) {
      return "major";
    }

    if (FEAT_HEADER_RE.test(firstLine)) {
      hasFeat = true;
    }
  }

  return hasFeat ? "minor" : "patch";
}

/**
 * Compute the next semantic version and git tag.
 *
 * @param {{
 *   latestTag: string | null | undefined,
 *   currentVersion: string,
 *   commitMessages?: string[],
 *   bumpOverride?: "auto" | "patch" | "minor" | "major"
 * }} params
 * @returns {{ version: string, tag: string, bump: "initial" | "patch" | "minor" | "major" }}
 */
export function computeNextVersion({
  latestTag,
  currentVersion,
  commitMessages = [],
  bumpOverride = "auto",
}) {
  const override = bumpOverride || "auto";
  if (!VALID_BUMPS.has(override)) {
    throw new Error(
      `Invalid bump override "${override}" (expected auto, patch, minor, or major)`
    );
  }

  const hasTag = typeof latestTag === "string" && latestTag.trim().length > 0;

  if (!hasTag) {
    const base = parseSemver(currentVersion);
    if (override === "auto") {
      return {
        version: base.formatted,
        tag: `v${base.formatted}`,
        bump: "initial",
      };
    }
    const next = applyBump(base, override);
    return {
      version: next,
      tag: `v${next}`,
      bump: override,
    };
  }

  const base = parseSemver(latestTag);
  const bump = override === "auto" ? detectBumpFromCommits(commitMessages) : override;
  const next = applyBump(base, bump);

  return {
    version: next,
    tag: `v${next}`,
    bump,
  };
}

/**
 * @param {{ major: number, minor: number, patch: number }} base
 * @param {"major" | "minor" | "patch"} bump
 * @returns {string}
 */
function applyBump(base, bump) {
  if (bump === "major") {
    return `${base.major + 1}.0.0`;
  }
  if (bump === "minor") {
    return `${base.major}.${base.minor + 1}.0`;
  }
  return `${base.major}.${base.minor}.${base.patch + 1}`;
}

/**
 * Update only `[workspace.package]` `version = "..."` in Cargo.toml without
 * touching `[workspace.dependencies]` or any other section.
 * @param {string} content
 * @param {string} nextVersion
 * @returns {string}
 */
function updateCargoTomlWorkspaceVersion(content, nextVersion) {
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(/\r?\n/);

  let currentSection = "";
  let foundWorkspacePackage = false;
  let updatedCount = 0;

  const updatedLines = lines.map((line) => {
    const sectionMatch = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
    if (sectionMatch) {
      currentSection = sectionMatch[1].trim();
      if (currentSection === "workspace.package") {
        foundWorkspacePackage = true;
      }
      return line;
    }

    if (currentSection === "workspace.package") {
      const versionMatch = line.match(/^(\s*version\s*=\s*)"([^"]*)"(.*)$/);
      if (versionMatch) {
        updatedCount += 1;
        return `${versionMatch[1]}"${nextVersion}"${versionMatch[3]}`;
      }
    }

    return line;
  });

  if (!foundWorkspacePackage) {
    throw new Error("Cargo.toml is missing [workspace.package] section");
  }
  if (updatedCount !== 1) {
    throw new Error(
      `Expected exactly 1 version field in [workspace.package] of Cargo.toml, found ${updatedCount}`
    );
  }

  return updatedLines.join(eol);
}

/**
 * Update a JSON file's top-level `"version"` property in place.
 * @param {string} filePath
 * @param {string} nextVersion
 */
function updateJsonManifestVersion(filePath, nextVersion) {
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw);
  if (typeof parsed.version !== "string") {
    throw new Error(`${filePath} does not have a string "version" field`);
  }
  parsed.version = nextVersion;
  fs.writeFileSync(filePath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
}

/**
 * Update Cargo.toml (`[workspace.package]` only), package.json, and
 * src-tauri/tauri.conf.json in lockstep.
 *
 * @param {string} dir
 * @param {string} nextVersion
 * @returns {string[]} Paths of updated manifest files
 */
export function updateManifestVersions(dir, nextVersion) {
  const cleanVersion = parseSemver(nextVersion).formatted;

  const cargoPath = path.join(dir, "Cargo.toml");
  const pkgPath = path.join(dir, "package.json");
  const tauriConfPath = path.join(dir, "src-tauri", "tauri.conf.json");

  const cargoContent = fs.readFileSync(cargoPath, "utf8");
  const nextCargoContent = updateCargoTomlWorkspaceVersion(cargoContent, cleanVersion);
  fs.writeFileSync(cargoPath, nextCargoContent, "utf8");

  updateJsonManifestVersion(pkgPath, cleanVersion);
  updateJsonManifestVersion(tauriConfPath, cleanVersion);

  return [cargoPath, pkgPath, tauriConfPath];
}

function runGit(dir, args, allowFailure = false) {
  try {
    return execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err) {
    if (allowFailure) {
      return null;
    }
    throw err;
  }
}

function parseCliArgs(argv) {
  const opts = {
    dir: process.cwd(),
    bump: process.env.INPUT_BUMP || "auto",
    dryRun: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dir" && argv[i + 1]) {
      opts.dir = path.resolve(argv[++i]);
    } else if (arg === "--bump" && argv[i + 1]) {
      opts.bump = argv[++i];
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }

  return opts;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const pkgPath = path.join(opts.dir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const currentVersion = pkg.version;

  const latestTag = runGit(
    opts.dir,
    ["describe", "--tags", "--abbrev=0", "--match", "v*"],
    true
  );

  let commitMessages = [];
  if (latestTag) {
    const rawLog = runGit(
      opts.dir,
      ["log", `${latestTag}..HEAD`, "--format=%B%x1e"],
      false
    );
    commitMessages = rawLog
      ? rawLog
          .split("\x1e")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
  }

  const result = computeNextVersion({
    latestTag,
    currentVersion,
    commitMessages,
    bumpOverride: opts.bump,
  });

  const existingTag = runGit(
    opts.dir,
    ["rev-parse", "-q", "--verify", `refs/tags/${result.tag}`],
    true
  );
  if (existingTag) {
    throw new Error(`Git tag ${result.tag} already exists (${existingTag})`);
  }

  if (!opts.dryRun) {
    updateManifestVersions(opts.dir, result.version);
  }

  if (process.env.GITHUB_OUTPUT) {
    const outputLines = [
      `version=${result.version}`,
      `tag=${result.tag}`,
      `bump=${result.bump}`,
      `latest_tag=${latestTag ?? ""}`,
    ];
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `${outputLines.join("\n")}\n`, "utf8");
  }

  console.log(
    JSON.stringify({
      latestTag: latestTag ?? null,
      currentVersion,
      nextVersion: result.version,
      nextTag: result.tag,
      bump: result.bump,
      dryRun: opts.dryRun,
    })
  );
}

// True only when this file is the script node was launched with. process.argv[1] may be an
// arbitrary non-path argument (e.g. `node -e "import('./scripts/bump-version.mjs')..." "<subject>"`
// in the release workflow), so a non-existent path must mean "imported as a module", not a crash.
function detectCliEntrypoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(fs.realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

const isCliEntrypoint = detectCliEntrypoint();

if (isCliEntrypoint) {
  main();
}
