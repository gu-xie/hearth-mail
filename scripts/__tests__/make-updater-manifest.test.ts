import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildUpdaterManifest } from "../make-updater-manifest.mjs";

const URL_AARCH64 =
  "https://github.com/gu-xie/hearth-mail/releases/download/v0.3.0/Hearth-Mail-v0.3.0-macos-aarch64.app.tar.gz";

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
});
