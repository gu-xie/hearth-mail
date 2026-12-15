#!/usr/bin/env node
// Verifies OAuth release wiring and credential hygiene for Hearth Mail:
//   1. .github/workflows/release.yml passes HEARTH_GOOGLE_CLIENT_ID (vars.) and
//      HEARTH_GOOGLE_CLIENT_SECRET (secrets.) ONLY to the `cargo tauri build` step,
//      and never echoes or logs them.
//   2. No other workflow in .github/workflows/ passes either variable.
//   3. No tracked source file contains a real/hardcoded Google OAuth client ID or
//      client secret (outside clearly synthetic constants in test files/modules).
//   4. TRADEMARKS.md exists and states that forks must use their own OAuth client
//      and must not ship Hearth Mail's client ID.
//
// Usage:
//   node scripts/check-oauth-release-wiring.mjs
//   node scripts/check-oauth-release-wiring.mjs --dir /path/to/repo

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const OAUTH_ENV_VARS = [
  "HEARTH_GOOGLE_CLIENT_ID",
  "HEARTH_GOOGLE_CLIENT_SECRET",
];

const EXPECTED_CLIENT_ID_LINE =
  /^\s*HEARTH_GOOGLE_CLIENT_ID:\s*\$\{\{\s*vars\.HEARTH_GOOGLE_CLIENT_ID\s*\}\}\s*$/;
const EXPECTED_CLIENT_SECRET_LINE =
  /^\s*HEARTH_GOOGLE_CLIENT_SECRET:\s*\$\{\{\s*secrets\.HEARTH_GOOGLE_CLIENT_SECRET\s*\}\}\s*$/;

const GOOGLE_CLIENT_ID_RE =
  /\b([0-9]{4,20})-([a-zA-Z0-9_-]+)\.apps\.googleusercontent\.com\b/g;
const GOOGLE_CLIENT_SECRET_RE = /\bGOCSPX-([A-Za-z0-9_-]{12,})\b/g;

const BINARY_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".icns",
  ".pdf",
  ".zip",
  ".gz",
  ".tgz",
  ".dmg",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".sqlite",
  ".db",
]);

function stripYamlComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && line[i - 1] !== "\\") {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1])) {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

function leadingSpaces(line) {
  let count = 0;
  while (count < line.length && line[count] === " ") {
    count += 1;
  }
  return count;
}

/**
 * Extracts GitHub Actions steps from workflow YAML along with lines outside steps.
 * @param {string} yamlText
 */
function parseWorkflowSteps(yamlText) {
  const lines = yamlText.split(/\r?\n/);
  const steps = [];
  const outsideStepLines = [];

  let inSteps = false;
  let stepsKeyIndent = -1;
  let currentStep = null;

  function flushStep() {
    if (currentStep) {
      steps.push(currentStep);
      currentStep = null;
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    const indent = leadingSpaces(raw);

    if (trimmed === "" || trimmed.startsWith("#")) {
      if (currentStep) {
        currentStep.lines.push({ lineNo: i + 1, raw });
      }
      continue;
    }

    if (inSteps && indent <= stepsKeyIndent) {
      flushStep();
      inSteps = false;
      stepsKeyIndent = -1;
    }

    if (!inSteps) {
      if (/^steps:\s*(#.*)?$/.test(trimmed)) {
        inSteps = true;
        stepsKeyIndent = indent;
      } else {
        outsideStepLines.push({ lineNo: i + 1, raw });
      }
      continue;
    }

    // Inside `steps:`
    const stepStartMatch = raw.match(/^(\s*)-\s+(.*)$/);
    if (
      stepStartMatch &&
      (currentStep === null || stepStartMatch[1].length <= currentStep.itemIndent)
    ) {
      flushStep();
      currentStep = {
        itemIndent: stepStartMatch[1].length,
        name: "",
        lines: [{ lineNo: i + 1, raw }],
      };
      const nameMatch = stepStartMatch[2].match(/^name:\s*(.+?)\s*$/);
      if (nameMatch) {
        currentStep.name = stripYamlComment(nameMatch[1]).trim().replace(/^["']|["']$/g, "");
      }
      continue;
    }

    if (currentStep) {
      currentStep.lines.push({ lineNo: i + 1, raw });
      if (!currentStep.name) {
        const nameMatch = trimmed.match(/^name:\s*(.+?)\s*$/);
        if (nameMatch && indent > currentStep.itemIndent) {
          currentStep.name = stripYamlComment(nameMatch[1]).trim().replace(/^["']|["']$/g, "");
        }
      }
    } else {
      outsideStepLines.push({ lineNo: i + 1, raw });
    }
  }
  flushStep();

  const parsedSteps = steps.map((step) => {
    const envLines = [];
    const runLines = [];
    let section = null;
    let sectionIndent = -1;

    for (const entry of step.lines) {
      const raw = entry.raw;
      const trimmed = raw.trim();
      const indent = leadingSpaces(raw);

      if (trimmed === "" || trimmed.startsWith("#")) {
        continue;
      }

      const contentAfterDash =
        indent === step.itemIndent && trimmed.startsWith("- ")
          ? trimmed.slice(2).trim()
          : trimmed;
      const effectiveIndent =
        indent === step.itemIndent && trimmed.startsWith("- ")
          ? step.itemIndent + 2
          : indent;

      if (section && effectiveIndent <= sectionIndent) {
        section = null;
        sectionIndent = -1;
      }

      if (!section) {
        if (/^env:\s*(#.*)?$/.test(contentAfterDash)) {
          section = "env";
          sectionIndent = effectiveIndent;
          continue;
        }
        const inlineRun = contentAfterDash.match(/^run:\s*(.*)$/);
        if (inlineRun) {
          const rest = inlineRun[1].trim();
          if (rest === "|" || rest === "|-" || rest === "|+" || rest === ">" || rest === ">-") {
            section = "run";
            sectionIndent = effectiveIndent;
          } else if (rest) {
            runLines.push({ lineNo: entry.lineNo, text: stripYamlComment(rest).trim() });
          }
          continue;
        }
        continue;
      }

      if (section === "env") {
        envLines.push({ lineNo: entry.lineNo, text: stripYamlComment(raw) });
      } else if (section === "run") {
        // Inside a shell block, `#` starts a shell comment.
        if (!trimmed.startsWith("#")) {
          runLines.push({ lineNo: entry.lineNo, text: trimmed });
        }
      }
    }

    return {
      name: step.name || "(unnamed step)",
      envLines,
      runLines,
      lines: step.lines,
    };
  });

  return { steps: parsedSteps, outsideStepLines };
}

/**
 * Validates `.github/workflows/release.yml` OAuth env wiring and logging hygiene.
 * @param {string} yamlText
 * @returns {string[]}
 */
export function validateReleaseWorkflow(yamlText) {
  const errors = [];
  const { steps, outsideStepLines } = parseWorkflowSteps(yamlText);

  // Neither OAuth env var may be set globally at workflow or job scope.
  for (const { lineNo, raw } of outsideStepLines) {
    const code = stripYamlComment(raw);
    for (const varName of OAUTH_ENV_VARS) {
      if (code.includes(varName)) {
        errors.push(
          `release.yml:${lineNo} references ${varName} outside the macOS build step; pass it ONLY in the cargo tauri build step env`
        );
      }
    }
  }

  const buildSteps = steps.filter((step) =>
    step.runLines.some((l) => /\bcargo\s+tauri\s+build\b/.test(l.text))
  );

  if (buildSteps.length === 0) {
    errors.push(
      'release.yml must contain at least one step running "cargo tauri build" (found 0)'
    );
  } else {
    for (const buildStep of buildSteps) {
      const hasClientId = buildStep.envLines.some((l) => EXPECTED_CLIENT_ID_LINE.test(l.text));
      const hasClientSecret = buildStep.envLines.some((l) =>
        EXPECTED_CLIENT_SECRET_LINE.test(l.text)
      );

      if (!hasClientId) {
        errors.push(
          `release.yml build step "${buildStep.name}" must set HEARTH_GOOGLE_CLIENT_ID: \${{ vars.HEARTH_GOOGLE_CLIENT_ID }} in env`
        );
      }
      if (!hasClientSecret) {
        errors.push(
          `release.yml build step "${buildStep.name}" must set HEARTH_GOOGLE_CLIENT_SECRET: \${{ secrets.HEARTH_GOOGLE_CLIENT_SECRET }} in env`
        );
      }
    }
  }

  const buildStepSet = new Set(buildSteps);
  for (const step of steps) {
    // No step's run block (including the build step itself) may echo/log/reference either var.
    for (const { lineNo, text } of step.runLines) {
      for (const varName of OAUTH_ENV_VARS) {
        if (text.includes(varName)) {
          errors.push(
            `release.yml:${lineNo} in step "${step.name}" references or echoes ${varName} in run script`
          );
        }
      }
    }

    // No other step may pass or reference either var in env or elsewhere.
    if (!buildStepSet.has(step)) {
      for (const { lineNo, raw } of step.lines) {
        const code = stripYamlComment(raw);
        for (const varName of OAUTH_ENV_VARS) {
          if (code.includes(varName)) {
            errors.push(
              `release.yml:${lineNo} in non-build step "${step.name}" must not pass or reference ${varName}`
            );
          }
        }
      }
    }
  }

  return errors;
}

/**
 * Validates that a non-release workflow file does NOT pass or reference the OAuth env vars.
 * @param {string} filename
 * @param {string} yamlText
 * @returns {string[]}
 */
export function validateOtherWorkflow(filename, yamlText) {
  const errors = [];
  const lines = yamlText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const code = stripYamlComment(lines[i]);
    for (const varName of OAUTH_ENV_VARS) {
      if (code.includes(varName)) {
        errors.push(
          `${filename}:${i + 1} must not pass or reference ${varName} (only release.yml may pass it)`
        );
      }
    }
  }
  return errors;
}

/**
 * Returns true if a relative repo path is a dedicated test file.
 * @param {string} relPath
 */
export function isTestFilePath(relPath) {
  const normalized = relPath.replaceAll("\\", "/");
  return (
    /(^|\/)(__tests__|tests)\//.test(normalized) ||
    /\.(test|spec)\.[cm]?[jt]sx?$/.test(normalized) ||
    /_test\.rs$/.test(normalized)
  );
}

/**
 * Returns true if a matched Google OAuth client ID is an obvious synthetic placeholder.
 * @param {string} digits
 * @param {string} slug
 */
export function isSyntheticClientId(digits, slug) {
  const isRepeatedDigit = /^(\d)\1{3,}$/.test(digits);
  if (isRepeatedDigit) {
    return true;
  }
  const isSequentialPlaceholder = /^(1234|123456|12345678|1234567890|123456789012)$/.test(
    digits
  );
  const hasSyntheticSlug =
    /(synthetic|fake|dummy|mock|example|placeholder|test|envclient|keychainclient|hearthclient|byoclient)/i.test(
      slug
    );
  return isSequentialPlaceholder && hasSyntheticSlug;
}

function isSyntheticClientSecret(suffix) {
  return /(synthetic|fake|dummy|mock|example|placeholder|test|^0+$|^x+$)/i.test(suffix);
}

function lineNumberAt(content, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (content.charCodeAt(i) === 10) {
      line += 1;
    }
  }
  return line;
}

/**
 * Scans a single source file for real/hardcoded Google OAuth client IDs or secrets.
 * Synthetic test fixtures are allowed only in test files or inside Rust `#[cfg(test)]` blocks.
 * @param {string} relPath
 * @param {string} content
 * @returns {string[]}
 */
export function scanSourceForOAuthCredentials(relPath, content) {
  const errors = [];
  const normalized = relPath.replaceAll("\\", "/");
  const fileIsTest = isTestFilePath(normalized);
  const rustCfgTestIndex = normalized.endsWith(".rs")
    ? content.search(/^\s*#\[cfg\(test\)\]/m)
    : -1;

  const isIndexInTestContext = (index) =>
    fileIsTest || (rustCfgTestIndex !== -1 && index >= rustCfgTestIndex);

  GOOGLE_CLIENT_ID_RE.lastIndex = 0;
  for (const match of content.matchAll(GOOGLE_CLIENT_ID_RE)) {
    const [, digits, slug] = match;
    const index = match.index ?? 0;
    const allowed = isIndexInTestContext(index) && isSyntheticClientId(digits, slug);
    if (!allowed) {
      const lineNo = lineNumberAt(content, index);
      errors.push(
        `${normalized}:${lineNo} contains a hardcoded Google OAuth client ID outside allowed synthetic test fixtures`
      );
    }
  }

  GOOGLE_CLIENT_SECRET_RE.lastIndex = 0;
  for (const match of content.matchAll(GOOGLE_CLIENT_SECRET_RE)) {
    const [, suffix] = match;
    const index = match.index ?? 0;
    const allowed = isIndexInTestContext(index) && isSyntheticClientSecret(suffix);
    if (!allowed) {
      const lineNo = lineNumberAt(content, index);
      errors.push(
        `${normalized}:${lineNo} contains a hardcoded Google OAuth client secret outside allowed synthetic test fixtures`
      );
    }
  }

  return errors;
}

/**
 * Validates `TRADEMARKS.md` covers fork OAuth client restrictions.
 * @param {string} markdownText
 * @returns {string[]}
 */
export function validateTrademarksDoc(markdownText) {
  const errors = [];
  if (!markdownText || !markdownText.trim()) {
    return ["TRADEMARKS.md must exist and be non-empty"];
  }

  if (!/\bforks?\b/i.test(markdownText)) {
    errors.push("TRADEMARKS.md must explicitly address forks");
  }

  if (
    !/(must\s+not|do\s+not|may\s+not|cannot|prohibited)[\s\S]{0,160}(ship|reuse|extract|embed)[\s\S]{0,160}(oauth|client\s*id)/i.test(
      markdownText
    )
  ) {
    errors.push(
      "TRADEMARKS.md must explicitly state that forks must not ship or reuse Hearth Mail's Google OAuth client ID"
    );
  }

  if (
    !/(their\s+own|your\s+own|own\s+(google(\s+cloud)?\s+)?oauth\s+client)/i.test(markdownText)
  ) {
    errors.push(
      "TRADEMARKS.md must state that forks must create/use their own Google OAuth client"
    );
  }

  return errors;
}

function listFilesForScan(dir) {
  try {
    const output = execFileSync("git", ["ls-files", "-z"], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return output
      .split("\0")
      .filter(Boolean)
      .filter((rel) => fs.existsSync(path.join(dir, rel)));
  } catch {
    // Fallback for non-git fixture directories in tests.
    const results = [];
    const skipDirs = new Set([".git", "node_modules", "target", "dist"]);
    function walk(currentDir) {
      for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (!skipDirs.has(entry.name)) {
            walk(path.join(currentDir, entry.name));
          }
        } else if (entry.isFile()) {
          results.push(path.relative(dir, path.join(currentDir, entry.name)));
        }
      }
    }
    walk(dir);
    return results;
  }
}

/**
 * Runs all OAuth release-wiring and credential hygiene checks against a repo directory.
 * @param {{ dir?: string }} [options]
 */
export function checkOAuthReleaseWiring({ dir = process.cwd() } = {}) {
  const errors = [];
  const checkedWorkflows = [];

  const workflowsDir = path.join(dir, ".github", "workflows");
  const releaseWorkflowPath = path.join(workflowsDir, "release.yml");
  if (!fs.existsSync(releaseWorkflowPath)) {
    errors.push("Missing .github/workflows/release.yml");
  } else {
    checkedWorkflows.push(".github/workflows/release.yml");
    errors.push(...validateReleaseWorkflow(fs.readFileSync(releaseWorkflowPath, "utf8")));
  }

  if (fs.existsSync(workflowsDir)) {
    const entries = fs
      .readdirSync(workflowsDir)
      .filter((name) => /\.(ya?ml)$/i.test(name) && name !== "release.yml")
      .sort();
    for (const name of entries) {
      const rel = `.github/workflows/${name}`;
      checkedWorkflows.push(rel);
      errors.push(...validateOtherWorkflow(rel, fs.readFileSync(path.join(workflowsDir, name), "utf8")));
    }
  }

  const trademarksPath = path.join(dir, "TRADEMARKS.md");
  if (!fs.existsSync(trademarksPath)) {
    errors.push("Missing TRADEMARKS.md at repository root");
  } else {
    errors.push(...validateTrademarksDoc(fs.readFileSync(trademarksPath, "utf8")));
  }

  const filesToScan = listFilesForScan(dir);
  let checkedFilesCount = 0;
  for (const rel of filesToScan) {
    const ext = path.extname(rel).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) {
      continue;
    }
    const fullPath = path.join(dir, rel);
    const stat = fs.lstatSync(fullPath);
    if (!stat.isFile()) {
      continue;
    }
    const buf = fs.readFileSync(fullPath);
    if (buf.includes(0)) {
      continue;
    }
    checkedFilesCount += 1;
    errors.push(...scanSourceForOAuthCredentials(rel, buf.toString("utf8")));
  }

  return {
    ok: errors.length === 0,
    checkedWorkflows,
    checkedFilesCount,
    errors,
  };
}

function parseCliArgs(argv) {
  const opts = { dir: process.cwd() };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--dir" && argv[i + 1]) {
      opts.dir = path.resolve(argv[++i]);
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return opts;
}

function detectCliEntrypoint() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(fs.realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (detectCliEntrypoint()) {
  const opts = parseCliArgs(process.argv.slice(2));
  const result = checkOAuthReleaseWiring(opts);
  if (!result.ok) {
    for (const err of result.errors) {
      console.error(`ERROR: ${err}`);
    }
    process.exit(1);
  }
  console.log(
    `OAuth release wiring OK: workflows=${result.checkedWorkflows.length}, scannedFiles=${result.checkedFilesCount}`
  );
}
