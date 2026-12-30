import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  classifyChangedFiles,
  getChangedFilesFromGit,
  isDocsOnlyPath,
  isFrontendOnlyPath,
  isUntestedDocsPath,
  normalizeRepoPath,
} from "../classify-ci-changes.mjs";

const tempDirs: string[] = [];

function createTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hearth-ci-changes-"));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  return dir;
}

function writeAndCommit(dir: string, files: Record<string, string>, message: string): string {
  for (const [relPath, content] of Object.entries(files)) {
    const full = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-m", message], { cwd: dir });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("classify-ci-changes", () => {
  describe("isDocsOnlyPath", () => {
    it("allows docs, site, markdown, PR template, and LICENSE paths", () => {
      const allowed = [
        "README.md",
        "LICENSE",
        ".github/pull_request_template.md",
        "CONTRACTS.md",
        "TRADEMARKS.md",
        "docs/architecture.md",
        "docs/screenshots/inbox.png",
        "docs/nested/dir/notes.txt",
        "site/index.html",
        "site/styles.css",
        "site/CNAME",
        "site/assets/hero.webp",
        "design/DESIGN_TOKENS.md",
        "crates/core/README.md",
        "./README.md",
        "site\\privacy.html",
      ];
      for (const p of allowed) {
        expect(isDocsOnlyPath(p), `expected ${p} to be docs-only`).toBe(true);
      }
    });

    it("rejects app code, manifests, configs, workflows, scripts, and lookalike paths", () => {
      const nonDocs = [
        "src/App.tsx",
        "src-tauri/src/main.rs",
        "src-tauri/tauri.conf.json",
        "crates/core/src/lib.rs",
        "Cargo.toml",
        "Cargo.lock",
        "package.json",
        "pnpm-lock.yaml",
        "scripts/classify-ci-changes.mjs",
        "vite.config.ts",
        "vitest.config.ts",
        "tsconfig.json",
        "index.html",
        "public/favicon.ico",
        ".github/workflows/ci.yml",
        ".github/workflows/pages.yml",
        ".github/workflows/release.yml",
        "docs.txt",
        "docs-extra/guide.ts",
        "site-config.ts",
        "src/site/index.html",
        "src/docs/help.ts",
        "README.mdx",
        "README.md.bak",
        "LICENSE.txt",
        "src/LICENSE",
        "docs/../src/App.tsx",
        "../README.md",
        "/README.md",
        ".md",
        "docs/.md",
        "",
      ];
      // Note: docs/.md is inside docs/ so docs/** matches it; test bare .md and foo/.md separately.
      for (const p of nonDocs.filter((x) => x !== "docs/.md")) {
        expect(isDocsOnlyPath(p), `expected ${p} to not be docs-only`).toBe(false);
      }
      expect(isDocsOnlyPath("foo/.md")).toBe(false);
      expect(normalizeRepoPath("docs/../src/App.tsx")).toBeNull();
    });
  });

  describe("isUntestedDocsPath and isFrontendOnlyPath", () => {
    it("treats site/** and TRADEMARKS.md as tested docs rather than untested docs", () => {
      expect(isUntestedDocsPath("README.md")).toBe(true);
      expect(isUntestedDocsPath("docs/setup.md")).toBe(true);
      expect(isUntestedDocsPath("LICENSE")).toBe(true);
      expect(isUntestedDocsPath(".github/pull_request_template.md")).toBe(true);
      expect(isUntestedDocsPath("CONTRACTS.md")).toBe(true);
      expect(isUntestedDocsPath("crates/core/README.md")).toBe(true);

      expect(isUntestedDocsPath("site/index.html")).toBe(false);
      expect(isUntestedDocsPath("site/privacy.html")).toBe(false);
      expect(isUntestedDocsPath("TRADEMARKS.md")).toBe(false);
    });

    it("identifies strict frontend-only paths and excludes Rust/packaging paths", () => {
      for (const p of [
        "src/App.tsx",
        "src/ui/settings/settings.css",
        "index.html",
        "public/icon.svg",
        "tsconfig.json",
        "vitest.config.ts",
      ]) {
        expect(isFrontendOnlyPath(p), `expected ${p} to be frontend-only`).toBe(true);
      }

      for (const p of [
        "package.json",
        "pnpm-lock.yaml",
        "vite.config.ts",
        "src-tauri/src/lib.rs",
        "crates/core/src/lib.rs",
        "README.md",
        "site/index.html",
        "scripts/check-bundle-identity.mjs",
        "../src/App.tsx",
      ]) {
        expect(isFrontendOnlyPath(p), `expected ${p} not to be frontend-only`).toBe(false);
      }
    });
  });

  describe("classifyChangedFiles", () => {
    it("skips all jobs for pure untested documentation changes", () => {
      const result = classifyChangedFiles([
        "README.md",
        "docs/setup.md",
        "LICENSE",
        ".github/pull_request_template.md",
      ]);
      expect(result.docsOnly).toBe(true);
      expect(result.runHeavy).toBe(false);
      expect(result.runFrontend).toBe(false);
      expect(result.runRust).toBe(false);
      expect(result.runWindowsNsis).toBe(false);
      expect(result.runBench).toBe(false);
      expect(result.triggeringFiles).toEqual([]);
      expect(result.changedCount).toBe(4);
    });

    it("runs frontend tests (and skips native jobs) for site/** and TRADEMARKS.md changes", () => {
      const result = classifyChangedFiles([
        "site/index.html",
        "site/privacy.html",
        "TRADEMARKS.md",
      ]);
      expect(result.docsOnly).toBe(true);
      expect(result.runHeavy).toBe(false);
      expect(result.runFrontend).toBe(true);
      expect(result.runRust).toBe(false);
      expect(result.runWindowsNsis).toBe(false);
      expect(result.runBench).toBe(false);
      expect(result.triggeringFiles).toEqual([]);
    });

    it("runs only frontend jobs for pure frontend UI/CSS/TS changes", () => {
      const result = classifyChangedFiles([
        "src/App.tsx",
        "src/ui/settings/settings.css",
        "index.html",
        "public/icon.svg",
        "tsconfig.json",
        "vitest.config.ts",
      ]);
      expect(result.docsOnly).toBe(false);
      expect(result.runHeavy).toBe(false);
      expect(result.runFrontend).toBe(true);
      expect(result.runRust).toBe(false);
      expect(result.runWindowsNsis).toBe(false);
      expect(result.runBench).toBe(false);
      expect(result.triggeringFiles).toEqual([]);
    });

    it("runs only frontend tests for auxiliary scripts and non-CI workflows", () => {
      const result = classifyChangedFiles([
        "scripts/make-updater-manifest.mjs",
        "scripts/bump-version.mjs",
        "scripts/check-pr-issue.mjs",
        "scripts/check-private-ips.mjs",
        "scripts/check-oauth-release-wiring.mjs",
        "scripts/__tests__/contrast.test.ts",
        ".github/workflows/pages.yml",
        ".github/workflows/pr-issue-check.yml",
        ".github/workflows/release.yml",
      ]);
      expect(result.docsOnly).toBe(false);
      expect(result.runHeavy).toBe(false);
      expect(result.runFrontend).toBe(true);
      expect(result.runRust).toBe(false);
      expect(result.runWindowsNsis).toBe(false);
      expect(result.runBench).toBe(false);
      expect(result.triggeringFiles).toEqual([]);
    });

    it("runs Rust + frontend (without Windows NSIS or core bench) for non-core Rust crates", () => {
      const result = classifyChangedFiles([
        "crates/classify/src/rules.rs",
        "crates/mail-gmail/src/oauth.rs",
      ]);
      expect(result.docsOnly).toBe(false);
      expect(result.runHeavy).toBe(true);
      expect(result.runFrontend).toBe(true);
      expect(result.runRust).toBe(true);
      expect(result.runWindowsNsis).toBe(false);
      expect(result.runBench).toBe(false);
      expect(result.triggeringFiles).toEqual([
        "crates/classify/src/rules.rs",
        "crates/mail-gmail/src/oauth.rs",
      ]);
    });

    it("adds encryption benchmarks without Windows NSIS when only crates/core changes", () => {
      const result = classifyChangedFiles(["crates/core/src/db.rs"]);
      expect(result.docsOnly).toBe(false);
      expect(result.runHeavy).toBe(true);
      expect(result.runFrontend).toBe(true);
      expect(result.runRust).toBe(true);
      expect(result.runWindowsNsis).toBe(false);
      expect(result.runBench).toBe(true);
      expect(result.triggeringFiles).toEqual(["crates/core/src/db.rs"]);
    });

    it("adds Windows NSIS packaging without core bench for src-tauri and frontend bundling config changes", () => {
      const result = classifyChangedFiles([
        "src-tauri/src/lib.rs",
        "src-tauri/tauri.conf.json",
        "vite.config.ts",
        "package.json",
        "pnpm-lock.yaml",
        "scripts/check-bundle-identity.mjs",
      ]);
      expect(result.docsOnly).toBe(false);
      expect(result.runHeavy).toBe(true);
      expect(result.runFrontend).toBe(true);
      expect(result.runRust).toBe(true);
      expect(result.runWindowsNsis).toBe(true);
      expect(result.runBench).toBe(false);
    });

    it("gates cross-platform Linux Rust and PR macOS runs appropriately", () => {
      const crateOnly = classifyChangedFiles(["crates/core/src/db.rs"]);
      expect(crateOnly.runCrossRust).toBe(true);
      expect(crateOnly.runMacosPr).toBe(false);

      const tauriOnly = classifyChangedFiles(["src-tauri/src/lib.rs"]);
      expect(tauriOnly.runCrossRust).toBe(false);
      expect(tauriOnly.runMacosPr).toBe(true);

      const releaseWorkflow = classifyChangedFiles([".github/workflows/release.yml"]);
      expect(releaseWorkflow.runCrossRust).toBe(false);
      expect(releaseWorkflow.runMacosPr).toBe(true);

      for (const file of [
        "Cargo.toml",
        "Cargo.lock",
        ".github/workflows/ci.yml",
        "scripts/classify-ci-changes.mjs",
      ]) {
        const res = classifyChangedFiles([file]);
        expect(res.runCrossRust, file).toBe(true);
        expect(res.runMacosPr, file).toBe(true);
      }

      const frontendOnly = classifyChangedFiles(["src/App.tsx"]);
      expect(frontendOnly.runCrossRust).toBe(false);
      expect(frontendOnly.runMacosPr).toBe(false);
    });

    it("seeds the Windows release cache only when Cargo manifests, lockfile, or CI workflow/classifier change", () => {
      for (const file of [
        "Cargo.toml",
        "Cargo.lock",
        "crates/core/Cargo.toml",
        "src-tauri/Cargo.toml",
        ".github/workflows/ci.yml",
        "scripts/classify-ci-changes.mjs",
      ]) {
        expect(classifyChangedFiles([file]).seedReleaseCache, file).toBe(true);
      }
      for (const file of [
        "README.md",
        "src/App.tsx",
        "crates/core/src/db.rs",
        "src-tauri/src/lib.rs",
        ".github/workflows/release.yml",
      ]) {
        expect(classifyChangedFiles([file]).seedReleaseCache, file).toBe(false);
      }
    });

    it("runs every job when workspace Cargo manifests, classifier, or ci.yml change", () => {
      for (const file of [
        "Cargo.toml",
        "Cargo.lock",
        ".github/workflows/ci.yml",
        "scripts/classify-ci-changes.mjs",
      ]) {
        const result = classifyChangedFiles(["README.md", file]);
        expect(result.docsOnly, file).toBe(false);
        expect(result.runHeavy, file).toBe(true);
        expect(result.runFrontend, file).toBe(true);
        expect(result.runRust, file).toBe(true);
        expect(result.runWindowsNsis, file).toBe(true);
        expect(result.runBench, file).toBe(true);
        expect(result.triggeringFiles, file).toEqual([file]);
      }
    });

    it("conservatively runs all jobs when changed file list is empty or contains unknown root paths", () => {
      const empty = classifyChangedFiles([]);
      expect(empty.docsOnly).toBe(false);
      expect(empty.runHeavy).toBe(true);
      expect(empty.runFrontend).toBe(true);
      expect(empty.runRust).toBe(true);
      expect(empty.runWindowsNsis).toBe(true);
      expect(empty.runBench).toBe(true);
      expect(empty.changedCount).toBe(0);

      const unknown = classifyChangedFiles(["rust-toolchain.toml"]);
      expect(unknown.docsOnly).toBe(false);
      expect(unknown.runHeavy).toBe(true);
      expect(unknown.runFrontend).toBe(true);
      expect(unknown.runRust).toBe(true);
      expect(unknown.runWindowsNsis).toBe(true);
      expect(unknown.runBench).toBe(true);
      expect(unknown.triggeringFiles).toEqual(["rust-toolchain.toml"]);
    });
  });

  describe("getChangedFilesFromGit", () => {
    it("classifies a docs-only PR correctly even after main advances with app code", () => {
      const dir = createTempRepo();
      writeAndCommit(
        dir,
        {
          "README.md": "# Hearth Mail\n",
          "src/app.ts": "export const v = 1;\n",
        },
        "initial"
      );

      execFileSync("git", ["checkout", "-b", "docs-pr"], { cwd: dir });
      const prHead = writeAndCommit(
        dir,
        {
          "README.md": "# Hearth Mail updated\n",
          "docs/my guide.md": "hello\n",
          "site/index.html": "<h1>Hearth Mail</h1>\n",
        },
        "docs: update readme and site"
      );

      execFileSync("git", ["checkout", "main"], { cwd: dir });
      const mainTip = writeAndCommit(
        dir,
        {
          "src/app.ts": "export const v = 2;\n",
        },
        "feat: update app on main"
      );

      const { files, strategy } = getChangedFilesFromGit({
        base: mainTip,
        head: prHead,
        cwd: dir,
      });
      expect(strategy).toBe("merge-base");
      expect(files.sort()).toEqual(["README.md", "docs/my guide.md", "site/index.html"]);
      const result = classifyChangedFiles(files);
      expect(result.docsOnly).toBe(true);
      expect(result.runFrontend).toBe(true);
      expect(result.runHeavy).toBe(false);
    });

    it("detects code deletions when frontend or Rust code is renamed into docs/ (--no-renames)", () => {
      const dir = createTempRepo();
      const base = writeAndCommit(
        dir,
        {
          "src/helper.ts": "export const x = 1;\nexport const y = 2;\nexport const z = 3;\n",
          "crates/core/src/helper.rs": "pub fn x() -> i32 { 1 }\npub fn y() -> i32 { 2 }\n",
        },
        "initial"
      );

      execFileSync("git", ["checkout", "-b", "rename-fe-pr"], { cwd: dir });
      fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
      execFileSync("git", ["mv", "src/helper.ts", "docs/helper-fe.md"], { cwd: dir });
      execFileSync("git", ["commit", "-m", "move frontend helper to docs"], { cwd: dir });
      const feHead = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: dir,
        encoding: "utf8",
      }).trim();

      const feChanged = getChangedFilesFromGit({ base, head: feHead, cwd: dir });
      expect(feChanged.files.sort()).toEqual(["docs/helper-fe.md", "src/helper.ts"]);
      const feResult = classifyChangedFiles(feChanged.files);
      expect(feResult.docsOnly).toBe(false);
      expect(feResult.runFrontend).toBe(true);
      expect(feResult.runHeavy).toBe(false);

      execFileSync("git", ["mv", "crates/core/src/helper.rs", "docs/helper-rs.md"], { cwd: dir });
      execFileSync("git", ["commit", "-m", "move rust helper to docs"], { cwd: dir });
      const rsHead = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: dir,
        encoding: "utf8",
      }).trim();

      const rsChanged = getChangedFilesFromGit({ base, head: rsHead, cwd: dir });
      expect(rsChanged.files).toContain("crates/core/src/helper.rs");
      const rsResult = classifyChangedFiles(rsChanged.files);
      expect(rsResult.runHeavy).toBe(true);
      expect(rsResult.runRust).toBe(true);
      expect(rsResult.runBench).toBe(true);
      expect(rsResult.triggeringFiles).toEqual(["crates/core/src/helper.rs"]);
    });

    it("writes all classification outputs via CLI --github-output and handles all-zero base SHAs", () => {
      const dir = createTempRepo();
      const base = writeAndCommit(dir, { "README.md": "v1\n" }, "initial");
      execFileSync("git", ["checkout", "-b", "docs-cli"], { cwd: dir });
      const head = writeAndCommit(dir, { "README.md": "v2\n" }, "docs: tweak");

      const outputFile = path.join(dir, "github-output.txt");
      const scriptPath = fileURLToPath(
        new URL("../classify-ci-changes.mjs", import.meta.url)
      );
      execFileSync(
        process.execPath,
        [scriptPath, "--base", base, "--head", head, "--cwd", dir, "--github-output", outputFile],
        { encoding: "utf8" }
      );

      expect(fs.readFileSync(outputFile, "utf8")).toBe(
        [
          "run_heavy=false",
          "docs_only=true",
          "run_frontend=false",
          "run_rust=false",
          "run_cross_rust=false",
          "run_macos_pr=false",
          "run_windows_nsis=false",
          "run_bench=false",
          "seed_release_cache=false",
        ].join("\n") + "\n"
      );

      const zeroOutputFile = path.join(dir, "github-output-zero.txt");
      execFileSync(
        process.execPath,
        [
          scriptPath,
          "--base",
          "0000000000000000000000000000000000000000",
          "--head",
          head,
          "--cwd",
          dir,
          "--github-output",
          zeroOutputFile,
        ],
        { encoding: "utf8" }
      );

      expect(fs.readFileSync(zeroOutputFile, "utf8")).toBe(
        [
          "run_heavy=true",
          "docs_only=false",
          "run_frontend=true",
          "run_rust=true",
          "run_cross_rust=true",
          "run_macos_pr=true",
          "run_windows_nsis=true",
          "run_bench=true",
          "seed_release_cache=true",
        ].join("\n") + "\n"
      );
    });
  });
});
