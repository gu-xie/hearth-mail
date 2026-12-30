#!/usr/bin/env node
// Classifies changed files in a pull request or push to decide which CI jobs need to run.
//
// Conservative policy:
//   - Docs allowlist (`docsOnly`): README.md, LICENSE, .github/pull_request_template.md,
//     docs/**, site/**, and *.md. Untested docs skip all jobs; site/** and TRADEMARKS.md
//     still run `run_frontend` so Vitest site/policy checks run.
//   - Pure frontend (`src/**`, `public/**`, `index.html`, `tsconfig.json`, `vitest.config.ts`)
//     and auxiliary scripts/workflows run `run_frontend` without native Rust/NSIS/bench jobs.
//   - `crates/**` runs `run_frontend` + `run_rust`, and adds `run_bench` for `crates/core/**`.
//   - Packaging/app-shell files (`src-tauri/**`, `Cargo.toml`, `Cargo.lock`, `package.json`,
//     `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `vite.config.ts`, `scripts/check-bundle-identity.mjs`,
//     `scripts/classify-ci-changes.mjs`, `.github/workflows/ci.yml`) trigger `run_windows_nsis`
//     (and `run_rust`); workspace manifests and CI classifier/workflow changes trigger all jobs.
//   - Any empty file list, zero base SHA, git error, or unrecognized path conservatively triggers all jobs.
//
// Usage:
//   node scripts/classify-ci-changes.mjs --base <base-sha> --head <head-sha> [--github-output <path>] [--cwd <dir>]

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { pathToFileURL } from "node:url";

export const DOCS_ONLY_EXACT_PATHS = new Set([
  "README.md",
  "LICENSE",
  ".github/pull_request_template.md",
]);

export const DOCS_ONLY_DIR_PREFIXES = ["docs/", "site/"];

const MARKDOWN_FILE_RE = /(?:^|\/)[^/]+\.md$/;

export const FRONTEND_ONLY_EXACT_PATHS = new Set([
  "index.html",
  "tsconfig.json",
  "vitest.config.ts",
]);

export const FRONTEND_ONLY_DIR_PREFIXES = ["src/", "public/"];

export const AUXILIARY_SCRIPT_OR_WORKFLOW_EXACT_PATHS = new Set([
  "scripts/bump-version.mjs",
  "scripts/check-oauth-release-wiring.mjs",
  "scripts/check-pr-issue.mjs",
  "scripts/check-private-ips.mjs",
  "scripts/make-updater-manifest.mjs",
  ".github/workflows/pages.yml",
  ".github/workflows/pr-issue-check.yml",
  ".github/workflows/release.yml",
]);

export const AUXILIARY_SCRIPT_OR_WORKFLOW_DIR_PREFIXES = ["scripts/__tests__/"];

export const CORE_BENCH_EXACT_PATHS = new Set([
  "Cargo.toml",
  "Cargo.lock",
  ".github/workflows/ci.yml",
  "scripts/classify-ci-changes.mjs",
]);

export const CORE_BENCH_DIR_PREFIXES = ["crates/core/"];

export const CROSS_RUST_EXACT_PATHS = new Set([
  "Cargo.toml",
  "Cargo.lock",
  ".github/workflows/ci.yml",
  "scripts/classify-ci-changes.mjs",
]);

export const MACOS_PR_EXACT_PATHS = new Set([
  "Cargo.toml",
  "Cargo.lock",
  ".github/workflows/ci.yml",
  ".github/workflows/release.yml",
  "scripts/classify-ci-changes.mjs",
]);

export const MACOS_PR_DIR_PREFIXES = ["src-tauri/"];

export const RELEASE_CACHE_SEED_EXACT_PATHS = new Set([
  "Cargo.toml",
  "Cargo.lock",
  ".github/workflows/ci.yml",
  "scripts/classify-ci-changes.mjs",
]);

const CARGO_TOML_PATH_RE = /(?:^|\/)Cargo\.toml$/;

export const PACKAGING_EXACT_PATHS = new Set([
  "Cargo.toml",
  "Cargo.lock",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "vite.config.ts",
  "scripts/check-bundle-identity.mjs",
  "scripts/classify-ci-changes.mjs",
  ".github/workflows/ci.yml",
]);

export const PACKAGING_DIR_PREFIXES = ["src-tauri/"];

const ALL_ZERO_SHA_RE = /^0+$/;

/**
 * Normalizes a repository-relative path for classification.
 * Returns null if the path is empty or contains unsafe traversal segments.
 * @param {string} rawPath
 * @returns {string | null}
 */
export function normalizeRepoPath(rawPath) {
  if (typeof rawPath !== "string") {
    return null;
  }
  let normalized = rawPath.replace(/\\/g, "/").trim();
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  if (!normalized || normalized.startsWith("/")) {
    return null;
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return null;
  }
  return normalized;
}

/**
 * Returns true if a single repository-relative path belongs strictly to the
 * docs/site-only allowlist.
 * @param {string} rawPath
 * @returns {boolean}
 */
export function isDocsOnlyPath(rawPath) {
  const filePath = normalizeRepoPath(rawPath);
  if (!filePath) {
    return false;
  }
  if (DOCS_ONLY_EXACT_PATHS.has(filePath)) {
    return true;
  }
  if (DOCS_ONLY_DIR_PREFIXES.some((prefix) => filePath.startsWith(prefix))) {
    return true;
  }
  if (MARKDOWN_FILE_RE.test(filePath)) {
    return true;
  }
  return false;
}

/**
 * Returns true if a path is documentation not covered by Vitest assertions
 * (excludes `site/**` and `TRADEMARKS.md`, which are asserted by frontend tests).
 * @param {string} rawPath
 * @returns {boolean}
 */
export function isUntestedDocsPath(rawPath) {
  const filePath = normalizeRepoPath(rawPath);
  if (!filePath) {
    return false;
  }
  return isDocsOnlyPath(filePath) && !filePath.startsWith("site/") && filePath !== "TRADEMARKS.md";
}

/**
 * Returns true if a path is strictly a frontend asset/source/test configuration file
 * with no Rust crate or packaging dependency.
 * @param {string} rawPath
 * @returns {boolean}
 */
export function isFrontendOnlyPath(rawPath) {
  const filePath = normalizeRepoPath(rawPath);
  if (!filePath || isDocsOnlyPath(filePath)) {
    return false;
  }
  if (FRONTEND_ONLY_EXACT_PATHS.has(filePath)) {
    return true;
  }
  return FRONTEND_ONLY_DIR_PREFIXES.some((prefix) => filePath.startsWith(prefix));
}

/**
 * Returns true if a path belongs to non-CI auxiliary scripts or workflows tested by Vitest.
 * @param {string} rawPath
 * @returns {boolean}
 */
export function isFrontendOnlyScriptOrAuxiliaryWorkflow(rawPath) {
  const filePath = normalizeRepoPath(rawPath);
  if (!filePath) {
    return false;
  }
  if (AUXILIARY_SCRIPT_OR_WORKFLOW_EXACT_PATHS.has(filePath)) {
    return true;
  }
  return AUXILIARY_SCRIPT_OR_WORKFLOW_DIR_PREFIXES.some((prefix) => filePath.startsWith(prefix));
}

/**
 * Returns true if a path belongs to a workspace Rust library crate under `crates/`.
 * @param {string} rawPath
 * @returns {boolean}
 */
export function isPureRustLibraryCratePath(rawPath) {
  const filePath = normalizeRepoPath(rawPath);
  if (!filePath || isDocsOnlyPath(filePath)) {
    return false;
  }
  return filePath.startsWith("crates/");
}

/**
 * Returns true if a path affects `hearth-core` benchmarks or benchmark workflow orchestration.
 * @param {string} rawPath
 * @returns {boolean}
 */
export function isCoreBenchRelevantPath(rawPath) {
  const filePath = normalizeRepoPath(rawPath);
  if (!filePath || isDocsOnlyPath(filePath)) {
    return false;
  }
  if (CORE_BENCH_EXACT_PATHS.has(filePath)) {
    return true;
  }
  return CORE_BENCH_DIR_PREFIXES.some((prefix) => filePath.startsWith(prefix));
}

/**
 * Returns true if a path affects the Tauri desktop shell, dependency lockfiles, or bundling.
 * @param {string} rawPath
 * @returns {boolean}
 */
export function isPackagingOrAppShellPath(rawPath) {
  const filePath = normalizeRepoPath(rawPath);
  if (!filePath || isDocsOnlyPath(filePath)) {
    return false;
  }
  if (PACKAGING_EXACT_PATHS.has(filePath)) {
    return true;
  }
  return PACKAGING_DIR_PREFIXES.some((prefix) => filePath.startsWith(prefix));
}

export function isCrossRustPath(rawPath) {
  const filePath = normalizeRepoPath(rawPath);
  if (!filePath || isDocsOnlyPath(filePath)) {
    return false;
  }
  if (CROSS_RUST_EXACT_PATHS.has(filePath)) {
    return true;
  }
  return isPureRustLibraryCratePath(filePath);
}

export function isMacosPrPath(rawPath) {
  const filePath = normalizeRepoPath(rawPath);
  if (!filePath || isDocsOnlyPath(filePath)) {
    return false;
  }
  if (MACOS_PR_EXACT_PATHS.has(filePath)) {
    return true;
  }
  return MACOS_PR_DIR_PREFIXES.some((prefix) => filePath.startsWith(prefix));
}

export function isReleaseCacheSeedPath(rawPath) {
  const filePath = normalizeRepoPath(rawPath);
  if (!filePath || isDocsOnlyPath(filePath)) {
    return false;
  }
  return RELEASE_CACHE_SEED_EXACT_PATHS.has(filePath) || CARGO_TOML_PATH_RE.test(filePath);
}

/**
 * Classifies a list of changed file paths into granular CI job triggers.
 * Conservatively defaults to running all jobs if `files` is empty or contains unknown paths.
 * @param {string[]} files
 * @returns {{
 *   docsOnly: boolean,
 *   runHeavy: boolean,
 *   runFrontend: boolean,
 *   runRust: boolean,
 *   runCrossRust: boolean,
 *   runMacosPr: boolean,
 *   runWindowsNsis: boolean,
 *   runBench: boolean,
 *   seedReleaseCache: boolean,
 *   changedCount: number,
 *   triggeringFiles: string[],
 *   reason: string
 * }}
 */
export function classifyChangedFiles(files) {
  if (!Array.isArray(files) || files.length === 0) {
    return {
      docsOnly: false,
      runHeavy: true,
      runFrontend: true,
      runRust: true,
      runCrossRust: true,
      runMacosPr: true,
      runWindowsNsis: true,
      runBench: true,
      seedReleaseCache: true,
      changedCount: 0,
      triggeringFiles: [],
      reason: "no changed files detected; defaulting to running all jobs",
    };
  }

  let allDocsOnly = true;
  let runFrontend = false;
  let runRust = false;
  let runCrossRust = false;
  let runMacosPr = false;
  let runWindowsNsis = false;
  let runBench = false;
  let seedReleaseCache = false;
  const triggeringFiles = [];

  for (const rawFile of files) {
    const isDoc = isDocsOnlyPath(rawFile);
    const isUntestedDoc = isUntestedDocsPath(rawFile);
    const isFe = isFrontendOnlyPath(rawFile);
    const isAux = isFrontendOnlyScriptOrAuxiliaryWorkflow(rawFile);
    const isCrate = isPureRustLibraryCratePath(rawFile);
    const isPack = isPackagingOrAppShellPath(rawFile);
    const isBench = isCoreBenchRelevantPath(rawFile);
    const isCrossRust = isCrossRustPath(rawFile);
    const isMacosPr = isMacosPrPath(rawFile);
    const isSeed = isReleaseCacheSeedPath(rawFile);
    const recognized = isDoc || isFe || isAux || isCrate || isPack;

    if (!isDoc) {
      allDocsOnly = false;
    }
    if (!isUntestedDoc) {
      runFrontend = true;
    }

    if (!recognized) {
      runFrontend = true;
      runRust = true;
      runCrossRust = true;
      runMacosPr = true;
      runWindowsNsis = true;
      runBench = true;
      seedReleaseCache = true;
      triggeringFiles.push(rawFile);
      continue;
    }

    const needsRust = !isDoc && !isFe && !isAux;
    const needsWindowsNsis = isPack;
    const needsBench = isBench;

    if (needsRust) {
      runRust = true;
    }
    if (needsWindowsNsis) {
      runWindowsNsis = true;
    }
    if (needsBench) {
      runBench = true;
    }
    if (isCrossRust) {
      runCrossRust = true;
    }
    if (isMacosPr) {
      runMacosPr = true;
    }
    if (isSeed) {
      seedReleaseCache = true;
    }
    if (needsRust || needsWindowsNsis || needsBench) {
      triggeringFiles.push(rawFile);
    }
  }

  const docsOnly = allDocsOnly;
  const runHeavy = runRust || runWindowsNsis || runBench;

  let reason;
  if (docsOnly && !runFrontend) {
    reason = "all changed files are untested docs; skipping build and native jobs";
  } else if (docsOnly) {
    reason = "all changed files are docs/site with site or trademark tests; running frontend only";
  } else if (!runHeavy) {
    reason = "all changed files are frontend or auxiliary scripts; skipping native Rust/NSIS/bench jobs";
  } else {
    reason = `${triggeringFiles.length} file(s) require native CI jobs (rust=${runRust}, windows_nsis=${runWindowsNsis}, bench=${runBench})`;
  }

  return {
    docsOnly,
    runHeavy,
    runFrontend,
    runRust,
    runCrossRust,
    runMacosPr,
    runWindowsNsis,
    runBench,
    seedReleaseCache,
    changedCount: files.length,
    triggeringFiles,
    reason,
  };
}

function validateGitRef(ref, label) {
  if (typeof ref !== "string" || ref.trim() === "" || ref.startsWith("-")) {
    throw new Error(`Invalid ${label} git ref: ${JSON.stringify(ref)}`);
  }
  return ref.trim();
}

function runGit(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function hasCommit(ref, cwd) {
  try {
    runGit(["cat-file", "-e", `${ref}^{commit}`], cwd);
    return true;
  } catch {
    return false;
  }
}

function tryFetchCommit(ref, cwd) {
  try {
    runGit(["fetch", "--no-tags", "origin", ref], cwd);
  } catch {
    // Best-effort fetch; caller will verify commit presence or fall back.
  }
}

/**
 * Computes the list of changed files between `merge-base(base, head)` and `head`.
 * Uses `--no-renames` so moving/deleting a code file into a docs directory is
 * always reported under both paths, and `-z` to handle spaces/special characters.
 * @param {{ base: string, head: string, cwd?: string }} options
 * @returns {{ files: string[], mergeBase: string, strategy: string }}
 */
export function getChangedFilesFromGit({ base, head, cwd = process.cwd() }) {
  const baseRef = validateGitRef(base, "base");
  const headRef = validateGitRef(head, "head");

  if (!hasCommit(baseRef, cwd)) {
    tryFetchCommit(baseRef, cwd);
  }
  if (!hasCommit(headRef, cwd)) {
    tryFetchCommit(headRef, cwd);
  }

  let diffBase;
  let diffHead;
  let strategy;

  if (hasCommit(baseRef, cwd) && hasCommit(headRef, cwd)) {
    diffBase = runGit(["merge-base", baseRef, headRef], cwd).trim();
    diffHead = headRef;
    strategy = "merge-base";
  } else if (hasCommit("HEAD^1", cwd) && hasCommit("HEAD^2", cwd)) {
    // Fallback for GitHub Actions pull_request merge commits when base/head refs
    // are not independently resolvable.
    diffBase = runGit(["rev-parse", "HEAD^1"], cwd).trim();
    diffHead = runGit(["rev-parse", "HEAD"], cwd).trim();
    strategy = "merge-commit-fallback";
  } else {
    throw new Error(
      `Unable to resolve PR base (${baseRef}) and head (${headRef}) commits in git history.`
    );
  }

  const raw = runGit(["diff", "--name-only", "--no-renames", "-z", diffBase, diffHead], cwd);
  const files = raw.split("\0").filter((entry) => entry.length > 0);
  return { files, mergeBase: diffBase, strategy };
}

function parseCliArgs(argv) {
  const opts = {
    base: "",
    head: "",
    cwd: process.cwd(),
    githubOutput: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--base" && i + 1 < argv.length) {
      opts.base = argv[++i];
    } else if (arg === "--head" && i + 1 < argv.length) {
      opts.head = argv[++i];
    } else if (arg === "--cwd" && i + 1 < argv.length) {
      opts.cwd = argv[++i];
    } else if (arg === "--github-output" && i + 1 < argv.length) {
      opts.githubOutput = argv[++i];
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return opts;
}

function formatGithubOutputs(result) {
  return [
    `run_heavy=${result.runHeavy}`,
    `docs_only=${result.docsOnly}`,
    `run_frontend=${result.runFrontend}`,
    `run_rust=${result.runRust}`,
    `run_cross_rust=${result.runCrossRust}`,
    `run_macos_pr=${result.runMacosPr}`,
    `run_windows_nsis=${result.runWindowsNsis}`,
    `run_bench=${result.runBench}`,
    `seed_release_cache=${result.seedReleaseCache}`,
  ].join("\n") + "\n";
}

function fileTag(file) {
  if (isUntestedDocsPath(file)) return "docs";
  if (isDocsOnlyPath(file)) return "site/trademarks";
  if (isFrontendOnlyPath(file)) return "frontend";
  if (isFrontendOnlyScriptOrAuxiliaryWorkflow(file)) return "aux-script";
  if (isPackagingOrAppShellPath(file)) return "packaging";
  if (isCoreBenchRelevantPath(file)) return "core";
  if (isPureRustLibraryCratePath(file)) return "rust-crate";
  return "code";
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (ALL_ZERO_SHA_RE.test(opts.base.trim())) {
    const fallback = {
      docsOnly: false,
      runHeavy: true,
      runFrontend: true,
      runRust: true,
      runCrossRust: true,
      runMacosPr: true,
      runWindowsNsis: true,
      runBench: true,
      seedReleaseCache: true,
    };
    console.log("Base SHA is all zeros (initial or force push); defaulting to running all jobs.");
    if (opts.githubOutput) {
      fs.appendFileSync(opts.githubOutput, formatGithubOutputs(fallback), "utf8");
    }
    return;
  }

  const { files, mergeBase, strategy } = getChangedFilesFromGit({
    base: opts.base,
    head: opts.head,
    cwd: opts.cwd,
  });
  const result = classifyChangedFiles(files);

  console.log(`Diff strategy: ${strategy} (base=${mergeBase}, head=${opts.head})`);
  console.log(`Changed files (${result.changedCount}):`);
  for (const file of files.slice(0, 50)) {
    console.log(`  [${fileTag(file)}] ${file}`);
  }
  if (files.length > 50) {
    console.log(`  ... and ${files.length - 50} more`);
  }
  console.log(
    `Decision: docs_only=${result.docsOnly} run_heavy=${result.runHeavy} run_frontend=${result.runFrontend} run_rust=${result.runRust} run_cross_rust=${result.runCrossRust} run_macos_pr=${result.runMacosPr} run_windows_nsis=${result.runWindowsNsis} run_bench=${result.runBench} seed_release_cache=${result.seedReleaseCache} (${result.reason})`
  );

  if (opts.githubOutput) {
    fs.appendFileSync(opts.githubOutput, formatGithubOutputs(result), "utf8");
  }
}

const isMain =
  process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url;

if (isMain) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
