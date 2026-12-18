import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildUpdaterManifest } from "../make-updater-manifest.mjs";

const URL_AARCH64 =
  "https://github.com/gu-xie/hearth-mail/releases/download/v0.3.0/Hearth-Mail-v0.3.0-macos-aarch64.app.tar.gz";
const URL_WIN_X64 =
  "https://github.com/gu-xie/hearth-mail/releases/download/v0.3.0/Hearth-Mail-v0.3.0-windows-x86_64-setup.exe";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("make-updater-manifest", () => {
  it("builds a tauri updater latest.json with version, notes, pub_date and platforms", () => {
    const manifest = buildUpdaterManifest({
      version: "v0.3.0",
      notes: "  Fixes\n",
      pubDate: "2026-12-14T20:00:00.123Z",
      platforms: { "darwin-aarch64": { url: URL_AARCH64, signature: "c2lnbmF0dXJl\n" } },
    });
    expect(manifest).toEqual({
      version: "0.3.0",
      notes: "Fixes",
      pub_date: "2026-12-14T20:00:00Z",
      platforms: {
        "darwin-aarch64": { signature: "c2lnbmF0dXJl", url: URL_AARCH64 },
      },
    });
  });

  it("rejects invalid versions, platforms, plain-http URLs and missing signatures", () => {
    const platforms = { "darwin-aarch64": { url: URL_AARCH64, signature: "sig" } };
    expect(() => buildUpdaterManifest({ version: "latest", platforms })).toThrow(/semver/);
    expect(() =>
      buildUpdaterManifest({ version: "0.3.0", platforms: { macos: platforms["darwin-aarch64"] } }),
    ).toThrow(/platform/);
    expect(() =>
      buildUpdaterManifest({
        version: "0.3.0",
        platforms: { "darwin-aarch64": { url: "http://example.com/a.tar.gz", signature: "sig" } },
      }),
    ).toThrow(/https/);
    expect(() =>
      buildUpdaterManifest({
        version: "0.3.0",
        platforms: { "darwin-aarch64": { url: URL_AARCH64, signature: " " } },
      }),
    ).toThrow(/signature/);
    expect(() => buildUpdaterManifest({ version: "0.3.0", platforms: {} })).toThrow(/platform/);
  });

  it("writes latest.json from the CLI", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hearth-manifest-test-"));
    tempDirs.push(dir);
    const sig = path.join(dir, "app.tar.gz.sig");
    const notes = path.join(dir, "notes.md");
    const out = path.join(dir, "latest.json");
    writeFileSync(sig, "c2lnbmF0dXJl");
    writeFileSync(notes, "## What's Changed\n* Auto-updater");

    execFileSync(process.execPath, [
      path.resolve(__dirname, "../make-updater-manifest.mjs"),
      "--version", "0.3.0",
      "--notes-file", notes,
      "--pub-date", "2026-12-14T20:00:00Z",
      "--platform", "darwin-aarch64",
      "--url", URL_AARCH64,
      "--sig-file", sig,
      "--out", out,
    ]);

    const written = JSON.parse(readFileSync(out, "utf8"));
    expect(written.version).toBe("0.3.0");
    expect(written.notes).toContain("Auto-updater");
    expect(written.pub_date).toBe("2026-12-14T20:00:00Z");
    expect(written.platforms["darwin-aarch64"]).toEqual({
      signature: "c2lnbmF0dXJl",
      url: URL_AARCH64,
    });
  });

  it("builds and writes a multi-platform latest.json with both darwin-aarch64 and windows-x86_64", () => {
    const manifest = buildUpdaterManifest({
      version: "0.3.0",
      notes: "Windows & macOS release",
      pubDate: "2026-12-15T18:00:00Z",
      platforms: {
        "darwin-aarch64": { url: URL_AARCH64, signature: "mac-sig\n" },
        "windows-x86_64": { url: URL_WIN_X64, signature: "win-sig\n" },
      },
    });
    expect(manifest.platforms).toEqual({
      "darwin-aarch64": { signature: "mac-sig", url: URL_AARCH64 },
      "windows-x86_64": { signature: "win-sig", url: URL_WIN_X64 },
    });

    const dir = mkdtempSync(path.join(tmpdir(), "hearth-manifest-multi-"));
    tempDirs.push(dir);
    const macSig = path.join(dir, "mac.app.tar.gz.sig");
    const winSig = path.join(dir, "win-setup.exe.sig");
    const notes = path.join(dir, "notes.md");
    const out = path.join(dir, "latest.json");
    writeFileSync(macSig, "bWFjLXNpZw==\n");
    writeFileSync(winSig, "d2luLXNpZw==\n");
    writeFileSync(notes, "## What's Changed\n* Windows x64 support");

    execFileSync(process.execPath, [
      path.resolve(__dirname, "../make-updater-manifest.mjs"),
      "--version", "0.3.0",
      "--notes-file", notes,
      "--pub-date", "2026-12-15T18:00:00Z",
      "--platform", "darwin-aarch64",
      "--url", URL_AARCH64,
      "--sig-file", macSig,
      "--platform", "windows-x86_64",
      "--url", URL_WIN_X64,
      "--sig-file", winSig,
      "--out", out,
    ]);

    const written = JSON.parse(readFileSync(out, "utf8"));
    expect(Object.keys(written.platforms)).toEqual(["darwin-aarch64", "windows-x86_64"]);
    expect(written.platforms["darwin-aarch64"]).toEqual({
      signature: "bWFjLXNpZw==",
      url: URL_AARCH64,
    });
    expect(written.platforms["windows-x86_64"]).toEqual({
      signature: "d2luLXNpZw==",
      url: URL_WIN_X64,
    });
  });

  it("rejects duplicate --platform arguments on the CLI", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hearth-manifest-dup-"));
    tempDirs.push(dir);
    const sig = path.join(dir, "app.sig");
    writeFileSync(sig, "c2ln");

    expect(() =>
      execFileSync(
        process.execPath,
        [
          path.resolve(__dirname, "../make-updater-manifest.mjs"),
          "--version", "0.3.0",
          "--platform", "windows-x86_64",
          "--url", URL_WIN_X64,
          "--sig-file", sig,
          "--platform", "windows-x86_64",
          "--url", URL_WIN_X64,
          "--sig-file", sig,
        ],
        { stdio: "pipe" },
      ),
    ).toThrow(/Duplicate --platform/);
  });

  it("release.yml populates latest.json notes from the GitHub release body and rejects empty bodies", () => {
    const workflow = readFileSync(
      path.resolve(__dirname, "../../.github/workflows/release.yml"),
      "utf8",
    );
    const bodyFetchIdx = workflow.indexOf(
      'gh release view "${NEXT_TAG}" --json body --jq .body > "${STAGE_DIR}/release-notes.md"',
    );
    const emptyCheckIdx = workflow.indexOf(
      "grep -q '[^[:space:]]' \"${STAGE_DIR}/release-notes.md\"",
    );
    const manifestIdx = workflow.indexOf(
      '--notes-file "${STAGE_DIR}/release-notes.md"',
    );
    const publishIdx = workflow.indexOf(
      'gh release edit "${NEXT_TAG}" --draft=false --latest',
    );
    expect(bodyFetchIdx).toBeGreaterThan(-1);
    expect(emptyCheckIdx).toBeGreaterThan(bodyFetchIdx);
    expect(manifestIdx).toBeGreaterThan(emptyCheckIdx);
    expect(publishIdx).toBeGreaterThan(manifestIdx);
  });

  it("release.yml builds Windows from the bumped commit, signs app + NSIS via Azure Artifact Signing before updater .sig, and publishes once after both platforms succeed", () => {
    const workflow = readFileSync(
      path.resolve(__dirname, "../../.github/workflows/release.yml"),
      "utf8",
    );

    // No version-bump race: bump-version.mjs runs once (in prepare-release); macOS and Windows
    // run in parallel from the same prepared commit_sha.
    expect(workflow.match(/scripts\/bump-version\.mjs/g)).toHaveLength(2); // shouldSkipRelease + bump
    const prepareIdx = workflow.indexOf("  prepare-release:");
    expect(prepareIdx).toBeGreaterThan(-1);
    const macSection = workflow.slice(
      workflow.indexOf("  release-macos:"),
      workflow.indexOf("  release-windows:"),
    );
    expect(macSection).toContain("needs: [prepare-release]");
    expect(macSection).toContain("runs-on: [self-hosted, macOS, ARM64, mac-mini]");
    expect(macSection).toContain("ref: ${{ needs.prepare-release.outputs.commit_sha }}");
    expect(macSection).toContain(
      "    environment:\n      name: Mac app\n      url: https://github.com/gu-xie/hearth-mail/releases/latest",
    );
    const winSection = workflow.slice(
      workflow.indexOf("  release-windows:"),
      workflow.indexOf("  publish-release:"),
    );
    expect(winSection).toContain("needs: [prepare-release]");
    expect(winSection).toContain("ref: ${{ needs.prepare-release.outputs.commit_sha }}");
    expect(winSection).toContain(
      "    environment:\n      name: Windows app\n      url: https://github.com/gu-xie/hearth-mail/releases/latest",
    );
    expect(winSection).toContain("id-token: write");

    // Azure OIDC login & Artifact Signing exact IDs (pinned to commit SHAs)
    expect(workflow).toMatch(/uses: azure\/login@[0-9a-f]{40} # v2/);
    expect(workflow).toContain("client-id: 58dc3e9d-8631-4e82-abbd-80390eb1b269");
    expect(workflow).toContain("tenant-id: ed8aaa96-56a2-47a8-85ef-f8c626df7cac");
    expect(workflow).toContain("subscription-id: 1967a4fc-1a92-47da-b21b-a8ee7b1d7d8c");
    expect(workflow).toMatch(/uses: azure\/artifact-signing-action@[0-9a-f]{40} # v2/);
    expect(workflow).toContain("endpoint: https://eus.codesigning.azure.net/");
    expect(workflow).toContain("signing-account-name: hearthmail-signing");
    expect(workflow).toContain("certificate-profile-name: hearth-mail-public");

    // Strict Windows signing order:
    // build app -> sign app .exe -> bundle NSIS (--no-binary-patching) -> sign NSIS -> verify BOTH -> updater .sig
    const buildIdx = winSection.indexOf("cargo tauri build --ci --no-bundle --no-sign");
    const signAppIdx = winSection.indexOf(
      "files: ${{ github.workspace }}\\target\\release\\hearth-mail.exe",
    );
    const bundleIdx = winSection.indexOf(
      "cargo tauri bundle --ci --bundles nsis --no-binary-patching --no-sign",
    );
    const signSetupIdx = winSection.indexOf(
      "files: ${{ steps.bundle_nsis.outputs.setup_path }}",
    );
    const verifyBothIdx = winSection.indexOf(
      "Verify Authenticode signatures on app binary and NSIS installer",
    );
    const updaterSigIdx = winSection.indexOf(
      'cargo tauri signer sign --app-version "$env:NEXT_VERSION" "$setupPath"',
    );
    expect(buildIdx).toBeGreaterThan(-1);
    expect(signAppIdx).toBeGreaterThan(buildIdx);
    expect(bundleIdx).toBeGreaterThan(signAppIdx);
    expect(signSetupIdx).toBeGreaterThan(bundleIdx);
    expect(verifyBothIdx).toBeGreaterThan(signSetupIdx);
    expect(updaterSigIdx).toBeGreaterThan(verifyBothIdx);
    expect(winSection).toContain("Get-AuthenticodeSignature");
    expect(winSection).toContain("Gu Yan Xie");

    // Publish job waits for BOTH macOS and Windows and writes latest.json & SHA256SUMS.txt once.
    const publishSection = workflow.slice(workflow.indexOf("  publish-release:"));
    expect(publishSection).toContain("needs: [prepare-release, release-macos, release-windows]");
    expect(publishSection).toContain("--platform darwin-aarch64");
    expect(publishSection).toContain("--platform windows-x86_64");
    expect(publishSection).toContain("SHA256SUMS.txt");
    expect(workflow.match(/make-updater-manifest\.mjs/g)).toHaveLength(1);
    expect(
      workflow.match(/gh release edit "\$\{NEXT_TAG\}" --draft=false --latest/g),
    ).toHaveLength(1);
  });

  it("ci.yml splits Windows Rust checks and unsigned NSIS build cleanly without signing secrets, and pr-issue-check.yml isolates issue checks", () => {
    const ci = readFileSync(
      path.resolve(__dirname, "../../.github/workflows/ci.yml"),
      "utf8",
    );
    expect(ci).not.toContain("macos-15");
    expect(ci).toContain("  linux-rust-check:");
    const macIdx = ci.indexOf("  macos-rust-and-smoke:");
    const rustIdx = ci.indexOf("  windows-rust-check:");
    const nsisIdx = ci.indexOf("  windows-nsis-build:");
    const benchIdx = ci.indexOf("  windows-encryption-bench:");
    expect(macIdx).toBeGreaterThan(-1);
    expect(rustIdx).toBeGreaterThan(macIdx);
    expect(nsisIdx).toBeGreaterThan(rustIdx);
    expect(benchIdx).toBeGreaterThan(nsisIdx);

    const macJob = ci.slice(macIdx, rustIdx);
    expect(macJob).toContain("runs-on: [self-hosted, macOS, ARM64, mac-mini]");
    expect(macJob).toContain("github.event.pull_request.head.repo.full_name == github.repository");

    const rustJob = ci.slice(rustIdx, nsisIdx);
    expect(rustJob).toContain("runs-on: windows-latest");
    expect(rustJob).toContain("cargo clippy --locked --workspace --all-targets -- -D warnings");
    expect(rustJob).toContain("cargo nextest run --locked --workspace --no-fail-fast");
    expect(rustJob).not.toContain("--doc");
    expect(rustJob).not.toContain("azure/login");
    expect(rustJob).not.toContain("artifact-signing-action");
    expect(rustJob).not.toContain("id-token: write");

    const nsisJob = ci.slice(nsisIdx, benchIdx);
    expect(nsisJob).toContain("runs-on: windows-latest");
    expect(nsisJob).toContain("pnpm exec vite build");
    expect(nsisJob).toContain('"beforeBuildCommand":""');
    expect(nsisJob).toContain("--bundles nsis --no-sign");
    expect(nsisJob).not.toContain("azure/login");
    expect(nsisJob).not.toContain("artifact-signing-action");
    expect(nsisJob).not.toContain("id-token: write");

    const prIssueCheck = readFileSync(
      path.resolve(__dirname, "../../.github/workflows/pr-issue-check.yml"),
      "utf8",
    );
    expect(prIssueCheck).toContain("Require linked GitHub Issue");
    expect(prIssueCheck).toContain("scripts/check-pr-issue.mjs");
    expect(prIssueCheck).not.toContain("azure/login");
    expect(prIssueCheck).not.toContain("artifact-signing-action");
    expect(prIssueCheck).not.toContain("HEARTH_GOOGLE_CLIENT_ID");
    expect(prIssueCheck).not.toContain("HEARTH_GOOGLE_CLIENT_SECRET");
  });
});
