#!/usr/bin/env node
// Classifies changed files in a pull request to decide whether CI can skip
// heavy native builds (macOS Rust & Smoke Test, Windows Rust & Unsigned NSIS Build).
//
// Conservative policy:
//   - Only files strictly inside the docs/site allowlist count as docs-only:
//       README.md, LICENSE, .github/pull_request_template.md, docs/**, site/**, and *.md.
//   - Any file outside this allowlist (app code, Cargo/package manifests, lockfiles,
//     scripts, configs, index.html, workflows, etc.) triggers the heavy jobs.
//   - Empty file lists or git errors conservatively default to running heavy jobs.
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
 * Classifies a list of changed file paths.
 * Conservatively sets `runHeavy: true` if any file is outside the docs-only set
 * or if no changed files are provided.
 * @param {string[]} files
 * @returns {{ docsOnly: boolean, runHeavy: boolean, changedCount: number, triggeringFiles: string[], reason: string }}
 */
export function classifyChangedFiles(files) {
  if (!Array.isArray(files) || files.length === 0) {
    return {
      docsOnly: false,
      runHeavy: true,
      changedCount: 0,
      triggeringFiles: [],
      reason: "no changed files detected; defaulting to running heavy jobs",
    };
  }

  const triggeringFiles = files.filter((filePath) => !isDocsOnlyPath(filePath));
  if (triggeringFiles.length === 0) {
    return {
      docsOnly: true,
      runHeavy: false,
      changedCount: files.length,
      triggeringFiles: [],
      reason: "all changed files are within the docs/site allowlist",
    };
  }

  return {
    docsOnly: false,
    runHeavy: true,
    changedCount: files.length,
    triggeringFiles,
    reason: `${triggeringFiles.length} file(s) outside the docs/site allowlist`,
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

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const { files, mergeBase, strategy } = getChangedFilesFromGit({
    base: opts.base,
    head: opts.head,
    cwd: opts.cwd,
  });
  const result = classifyChangedFiles(files);

  console.log(`Diff strategy: ${strategy} (base=${mergeBase}, head=${opts.head})`);
  console.log(`Changed files (${result.changedCount}):`);
  for (const file of files.slice(0, 50)) {
    const tag = isDocsOnlyPath(file) ? "docs" : "code";
    console.log(`  [${tag}] ${file}`);
  }
  if (files.length > 50) {
    console.log(`  ... and ${files.length - 50} more`);
  }
  console.log(
    `Decision: docs_only=${result.docsOnly} run_heavy=${result.runHeavy} (${result.reason})`
  );

  if (opts.githubOutput) {
    fs.appendFileSync(
      opts.githubOutput,
      `run_heavy=${result.runHeavy}\ndocs_only=${result.docsOnly}\n`,
      "utf8"
    );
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
