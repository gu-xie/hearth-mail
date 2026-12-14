import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeNextVersion,
  shouldSkipRelease,
  updateManifestVersions,
} from "../bump-version.mjs";

const tempDirs: string[] = [];

function createTempRepoFixture(version = "0.1.0") {
  const dir = mkdtempSync(path.join(tmpdir(), "hearth-bump-test-"));
  tempDirs.push(dir);
  mkdirSync(path.join(dir, "src-tauri"), { recursive: true });

  writeFileSync(
    path.join(dir, "Cargo.toml"),
    [
      "[workspace]",
      'resolver = "2"',
      'members = ["crates/core", "src-tauri"]',
      "",
      "[workspace.package]",
      `version = "${version}"`,
      'edition = "2021"',
      "publish = false",
      'license = "AGPL-3.0-only"',
      "",
      "[workspace.dependencies]",
      'serde = { version = "1.0", features = ["derive"] }',
      'tauri = { version = "2.1", features = [] }',
      'tokio = { version = "1.0", features = ["full"] }',
      "",
    ].join("\n"),
    "utf8"
  );

  writeFileSync(
    path.join(dir, "package.json"),
    `${JSON.stringify(
      {
        name: "hearth-mail",
        private: true,
        version,
        license: "AGPL-3.0-only",
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  writeFileSync(
    path.join(dir, "src-tauri", "tauri.conf.json"),
    `${JSON.stringify(
      {
        productName: "Hearth Mail",
        version,
        identifier: "com.hearthmail.app",
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("shouldSkipRelease", () => {
  it("skips commits starting with chore(release):", () => {
    expect(shouldSkipRelease("chore(release): v0.1.0 [skip ci]")).toBe(true);
    expect(shouldSkipRelease("  chore(release): v1.2.3  ")).toBe(true);
  });

  it("skips commits containing [skip release]", () => {
    expect(shouldSkipRelease("docs: update README [skip release]")).toBe(true);
    expect(shouldSkipRelease("[skip release] hotfix note")).toBe(true);
  });

  it("does not skip normal commits or non-strings", () => {
    expect(shouldSkipRelease("feat: add gmail sync")).toBe(false);
    expect(shouldSkipRelease("fix: handle release tag parsing")).toBe(false);
    expect(shouldSkipRelease("")).toBe(false);
    expect(shouldSkipRelease(null)).toBe(false);
    expect(shouldSkipRelease(undefined)).toBe(false);
  });
});

describe("computeNextVersion", () => {
  it("uses currentVersion for initial release when latestTag is null", () => {
    expect(
      computeNextVersion({
        latestTag: null,
        currentVersion: "0.1.0",
        commitMessages: ["feat: initial baseline"],
      })
    ).toEqual({
      version: "0.1.0",
      tag: "v0.1.0",
      bump: "initial",
    });
  });

  it("bumps patch when commits since latestTag have no feat or breaking change", () => {
    expect(
      computeNextVersion({
        latestTag: "v0.1.0",
        currentVersion: "0.1.0",
        commitMessages: [
          "fix: prevent crash on empty mailbox",
          "ci: speed up cargo cache",
          "docs: clarify OAuth setup",
        ],
      })
    ).toEqual({
      version: "0.1.1",
      tag: "v0.1.1",
      bump: "patch",
    });
  });

  it("bumps minor when any commit starts with feat: or feat(scope):", () => {
    expect(
      computeNextVersion({
        latestTag: "v0.1.0",
        currentVersion: "0.1.0",
        commitMessages: [
          "fix: typo in tooltip",
          "feat(outlook): implement Graph delta sync",
        ],
      })
    ).toEqual({
      version: "0.2.0",
      tag: "v0.2.0",
      bump: "minor",
    });
  });

  it("bumps major when any commit has Conventional Commit !: or BREAKING CHANGE", () => {
    expect(
      computeNextVersion({
        latestTag: "v0.2.3",
        currentVersion: "0.2.3",
        commitMessages: [
          "feat: add quick snooze",
          "fix(core)!: change config schema format",
        ],
      })
    ).toEqual({
      version: "1.0.0",
      tag: "v1.0.0",
      bump: "major",
    });

    expect(
      computeNextVersion({
        latestTag: "v0.2.3",
        currentVersion: "0.2.3",
        commitMessages: [
          "feat: migrate keychain item naming\n\nBREAKING CHANGE: requires re-auth",
        ],
      })
    ).toEqual({
      version: "1.0.0",
      tag: "v1.0.0",
      bump: "major",
    });
  });

  it("respects explicit bumpOverride values", () => {
    expect(
      computeNextVersion({
        latestTag: "v0.1.0",
        currentVersion: "0.1.0",
        commitMessages: ["docs: readme tweak"],
        bumpOverride: "minor",
      })
    ).toEqual({
      version: "0.2.0",
      tag: "v0.2.0",
      bump: "minor",
    });

    expect(
      computeNextVersion({
        latestTag: null,
        currentVersion: "0.1.0",
        commitMessages: [],
        bumpOverride: "patch",
      })
    ).toEqual({
      version: "0.1.1",
      tag: "v0.1.1",
      bump: "patch",
    });
  });

  it("rejects invalid semver strings or invalid bump overrides", () => {
    expect(() =>
      computeNextVersion({
        latestTag: "not-a-tag",
        currentVersion: "0.1.0",
        commitMessages: [],
      })
    ).toThrow(/Invalid semver/);

    expect(() =>
      computeNextVersion({
        latestTag: "v0.1.0",
        currentVersion: "0.1.0",
        commitMessages: [],
        bumpOverride: "prerelease" as never,
      })
    ).toThrow(/Invalid bump override/);
  });
});

describe("updateManifestVersions", () => {
  it("updates Cargo.toml [workspace.package], package.json, and tauri.conf.json without altering dependency versions", () => {
    const dir = createTempRepoFixture("0.1.0");
    updateManifestVersions(dir, "0.2.0");

    const cargoToml = readFileSync(path.join(dir, "Cargo.toml"), "utf8");
    expect(cargoToml).toContain('[workspace.package]\nversion = "0.2.0"');
    expect(cargoToml).toContain('serde = { version = "1.0", features = ["derive"] }');
    expect(cargoToml).toContain('tauri = { version = "2.1", features = [] }');
    expect(cargoToml).toContain('tokio = { version = "1.0", features = ["full"] }');

    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    expect(pkg.version).toBe("0.2.0");

    const tauriConf = JSON.parse(
      readFileSync(path.join(dir, "src-tauri", "tauri.conf.json"), "utf8")
    );
    expect(tauriConf.version).toBe("0.2.0");
  });

  it("throws if Cargo.toml lacks [workspace.package]", () => {
    const dir = createTempRepoFixture("0.1.0");
    writeFileSync(path.join(dir, "Cargo.toml"), "[workspace]\nmembers = []\n", "utf8");
    expect(() => updateManifestVersions(dir, "0.2.0")).toThrow(
      /\[workspace\.package\]/
    );
  });
});

describe("module import from node -e", () => {
  it("does not crash when argv[1] is a commit subject rather than a file path", () => {
    const script = path.resolve(__dirname, "../bump-version.mjs");
    const out = execFileSync(
      process.execPath,
      [
        "-e",
        `import(${JSON.stringify(script)}).then(m => console.log(m.shouldSkipRelease(process.argv[1]) ? 'true' : 'false'))`,
        "ci: auto-version bump and macOS GitHub Releases on merge to main",
      ],
      { encoding: "utf8" }
    );
    expect(out.trim()).toBe("false");
  });
});
