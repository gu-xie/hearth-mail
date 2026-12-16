import { describe, expect, it, vi } from "vitest";
import {
  extractLinkedIssueNumbers,
  verifyLinkedIssue,
} from "../check-pr-issue.mjs";

describe("scripts/check-pr-issue.mjs", () => {
  it("extracts closing keywords, Refs, and full issue URLs while ignoring HTML comments", () => {
    const body = `
## Linked Issue
<!-- Closes #999 should be ignored -->
Closes #226
Refs: #34
Also tracked at https://github.com/gu-xie/hearth-mail/issues/231.
`;
    expect(extractLinkedIssueNumbers(body, "gu-xie/hearth-mail")).toEqual([
      226, 34, 231,
    ]);
  });

  it("rejects empty bodies, placeholders, and zero issue numbers", () => {
    expect(extractLinkedIssueNumbers("", "gu-xie/hearth-mail")).toEqual([]);
    expect(
      extractLinkedIssueNumbers(
        "Closes #<!-- issue number -->\nFixes #0\nResolves #N",
        "gu-xie/hearth-mail",
      ),
    ).toEqual([]);
  });

  it("verifies real issues via GitHub API and rejects PR numbers or missing issues", async () => {
    const mockFetch = vi.fn(async (url: string | URL) => {
      const s = String(url);
      if (s.endsWith("/issues/231")) {
        return new Response(JSON.stringify({ number: 231, title: "Real issue" }), {
          status: 200,
        });
      }
      if (s.endsWith("/issues/224")) {
        return new Response(
          JSON.stringify({ number: 224, pull_request: { url: "..." } }),
          { status: 200 },
        );
      }
      return new Response("Not Found", { status: 404 });
    });

    const ok = await verifyLinkedIssue({
      body: "Closes #231",
      repo: "gu-xie/hearth-mail",
      token: "synthetic-token",
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(ok.ok).toBe(true);
    expect(ok.linkedIssues).toEqual([231]);

    const prRef = await verifyLinkedIssue({
      body: "Closes #224",
      repo: "gu-xie/hearth-mail",
      token: "synthetic-token",
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(prRef.ok).toBe(false);
    expect(prRef.reason).toContain("pull request, not an issue");

    const missing = await verifyLinkedIssue({
      body: "Fixes #99999",
      repo: "gu-xie/hearth-mail",
      token: "synthetic-token",
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(missing.ok).toBe(false);
    expect(missing.reason).toContain("not found");
  });

  it("skips automated bot PRs like dependabot[bot]", async () => {
    const mockFetch = vi.fn();
    const res = await verifyLinkedIssue({
      body: "Bumps foo from 1.0 to 1.1",
      repo: "gu-xie/hearth-mail",
      author: "dependabot[bot]",
      fetchImpl: mockFetch as unknown as typeof fetch,
    });
    expect(res.ok).toBe(true);
    expect(res.skipped).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
