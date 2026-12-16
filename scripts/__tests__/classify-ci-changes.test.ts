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
        expect(isDocsOnlyPath(p), `expected ${p} to require heavy jobs`).toBe(false);
      }
      expect(isDocsOnlyPath("foo/.md")).toBe(false);
      expect(normalizeRepoPath("docs/../src/App.tsx")).toBeNull();
    });
  });

  describe("classifyChangedFiles", () => {
    it("skips heavy jobs when every changed file is docs-only", () => {
      const result = classifyChangedFiles([
        "README.md",
        "site/index.html",
        "site/privacy.html",
        "docs/setup.md",
        ".github/pull_request_template.md",
        "LICENSE",
      ]);
      expect(result.docsOnly).toBe(true);
      expect(result.runHeavy).toBe(false);
      expect(result.triggeringFiles).toEqual([]);
      expect(result.changedCount).toBe(6);
    });

    it("runs heavy jobs when a docs change is combined with any code or workflow change", () => {
      const result = classifyChangedFiles([
        "README.md",
        "site/index.html",
        ".github/workflows/ci.yml",
      ]);
      expect(result.docsOnly).toBe(false);
      expect(result.runHeavy).toBe(true);
      expect(result.triggeringFiles).toEqual([".github/workflows/ci.yml"]);
    });

    it("conservatively runs heavy jobs when the changed file list is empty", () => {
      const result = classifyChangedFiles([]);
      expect(result.docsOnly).toBe(false);
      expect(result.runHeavy).toBe(true);
      expect(result.changedCount).toBe(0);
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
      expect(classifyChangedFiles(files).runHeavy).toBe(false);
    });

    it("detects code deletions when a code file is renamed into docs/ (--no-renames)", () => {
      const dir = createTempRepo();
      const base = writeAndCommit(
        dir,
        {
          "src/helper.ts": "export const x = 1;\nexport const y = 2;\nexport const z = 3;\n",
        },
        "initial"
      );

      execFileSync("git", ["checkout", "-b", "rename-pr"], { cwd: dir });
      fs.mkdirSync(path.join(dir, "docs"), { recursive: true });
      execFileSync("git", ["mv", "src/helper.ts", "docs/helper.md"], { cwd: dir });
      execFileSync("git", ["commit", "-m", "move helper to docs"], { cwd: dir });
      const head = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: dir,
        encoding: "utf8",
      }).trim();

      const { files } = getChangedFilesFromGit({ base, head, cwd: dir });
      expect(files.sort()).toEqual(["docs/helper.md", "src/helper.ts"]);
      const result = classifyChangedFiles(files);
      expect(result.runHeavy).toBe(true);
      expect(result.triggeringFiles).toEqual(["src/helper.ts"]);
    });

    it("writes run_heavy and docs_only outputs via the CLI --github-output flag", () => {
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

      expect(fs.readFileSync(outputFile, "utf8")).toBe("run_heavy=false\ndocs_only=true\n");
    });
  });
});
