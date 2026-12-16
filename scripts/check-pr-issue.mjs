#!/usr/bin/env node
// Verifies that a pull request description references at least one real GitHub Issue
// (not a placeholder and not another pull request).
//
// Usage in GitHub Actions:
//   PR_BODY="..." GITHUB_REPOSITORY="owner/repo" GITHUB_TOKEN="..." PR_AUTHOR="..." \
//     node scripts/check-pr-issue.mjs

import { pathToFileURL } from "node:url";

const BOT_AUTHORS = new Set(["dependabot[bot]", "renovate[bot]"]);

const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const KEYWORD_ISSUE_RE =
  /\b(?:closes?|closed|fix(?:es|ed)?|resolves?|resolved|refs?|part\s+of|issue)\s*:?\s+#([1-9]\d*)\b/gi;

/**
 * Extracts unique positive GitHub issue numbers linked in a PR body.
 * Strips HTML comments first so template placeholders never count.
 *
 * @param {string} rawBody
 * @param {string} [repoFullName] e.g. "gu-xie/hearth-mail"
 * @returns {number[]}
 */
export function extractLinkedIssueNumbers(rawBody, repoFullName = "") {
  if (typeof rawBody !== "string" || !rawBody.trim()) {
    return [];
  }
  const body = rawBody.replace(HTML_COMMENT_RE, " ");
  const found = new Set();

  for (const match of body.matchAll(KEYWORD_ISSUE_RE)) {
    const num = Number.parseInt(match[1], 10);
    if (Number.isInteger(num) && num > 0) {
      found.add(num);
    }
  }

  const escapedRepo = repoFullName
    ? repoFullName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    : "[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+";
  const urlRe = new RegExp(
    `https://github\\.com/${escapedRepo}/issues/([1-9]\\d*)\\b`,
    "gi",
  );
  for (const match of body.matchAll(urlRe)) {
    const num = Number.parseInt(match[1], 10);
    if (Number.isInteger(num) && num > 0) {
      found.add(num);
    }
  }

  return Array.from(found);
}

/**
 * Validates that the PR body references at least one real GitHub Issue in `repo`.
 *
 * @param {{
 *   body: string,
 *   repo: string,
 *   token?: string,
 *   author?: string,
 *   fetchImpl?: typeof fetch,
 * }} options
 * @returns {Promise<{ ok: boolean, skipped?: boolean, linkedIssues: number[], invalidRefs: string[], reason: string }>}
 */
export async function verifyLinkedIssue({
  body,
  repo,
  token = "",
  author = "",
  fetchImpl = globalThis.fetch,
}) {
  if (BOT_AUTHORS.has(author.trim().toLowerCase())) {
    return {
      ok: true,
      skipped: true,
      linkedIssues: [],
      invalidRefs: [],
      reason: `Skipped linked-issue check for automated author '${author}'.`,
    };
  }

  const candidates = extractLinkedIssueNumbers(body, repo);
  if (candidates.length === 0) {
    return {
      ok: false,
      linkedIssues: [],
      invalidRefs: [],
      reason:
        "Pull request body must link a GitHub Issue (e.g. `Closes #123`, `Fixes #123`, `Refs #123`, or a full issue URL). " +
        "Use an existing issue or create one first (`gh issue create ...`), then update the PR description.",
    };
  }

  if (!repo || !repo.includes("/")) {
    return {
      ok: false,
      linkedIssues: [],
      invalidRefs: [],
      reason: `Invalid GITHUB_REPOSITORY value '${repo}'.`,
    };
  }

  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "hearth-mail-ci-issue-check",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const validIssues = [];
  const invalidRefs = [];

  for (const num of candidates) {
    const url = `https://api.github.com/repos/${repo}/issues/${num}`;
    let resp;
    try {
      resp = await fetchImpl(url, { headers });
    } catch (err) {
      return {
        ok: false,
        linkedIssues: validIssues,
        invalidRefs,
        reason: `Failed querying GitHub API for issue #${num}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (resp.status === 404) {
      invalidRefs.push(`#${num} (not found in ${repo})`);
      continue;
    }
    if (!resp.ok) {
      return {
        ok: false,
        linkedIssues: validIssues,
        invalidRefs,
        reason: `GitHub API returned HTTP ${resp.status} while verifying issue #${num}.`,
      };
    }

    const data = await resp.json();
    if (data && typeof data === "object" && "pull_request" in data && data.pull_request) {
      invalidRefs.push(`#${num} (is a pull request, not an issue)`);
      continue;
    }
    validIssues.push(num);
  }

  if (validIssues.length === 0) {
    return {
      ok: false,
      linkedIssues: [],
      invalidRefs,
      reason: `No valid GitHub Issue found in ${repo}. Rejected references: ${invalidRefs.join(", ")}.`,
    };
  }

  return {
    ok: true,
    linkedIssues: validIssues,
    invalidRefs,
    reason: `Verified linked GitHub Issue(s): ${validIssues.map((n) => `#${n}`).join(", ")}.`,
  };
}

async function main() {
  const result = await verifyLinkedIssue({
    body: process.env.PR_BODY ?? "",
    repo: process.env.GITHUB_REPOSITORY ?? "",
    token: process.env.GITHUB_TOKEN ?? "",
    author: process.env.PR_AUTHOR ?? "",
  });

  if (result.ok) {
    console.log(result.reason);
    process.exit(0);
  }
  console.error(`::error::${result.reason}`);
  process.exit(1);
}

const invokedAsScript =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedAsScript) {
  await main();
}
