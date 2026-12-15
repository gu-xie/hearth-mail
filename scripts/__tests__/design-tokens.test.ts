import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const sourceRoot = fileURLToPath(new URL("../../src/", import.meta.url));

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "__tests__") return [];
    const path = join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(path) : [path];
  });
}

it("uses the shared components and tokens for interface styling", () => {
  const violations: string[] = [];
  for (const path of sourceFiles(sourceRoot)) {
    const file = relative(sourceRoot, path);
    const source = readFileSync(path, "utf8");

    const check = (pattern: RegExp, content = source) => {
      for (const match of content.matchAll(pattern)) {
        violations.push(`${file}: ${match[0].trim()}`);
      }
    };
    if (file.endsWith(".tsx") && !/^ui\/shared\/(Icon|HearthEmblem)\.tsx$/.test(file)) {
      check(/<svg\b/g);
    }
    if (file.endsWith(".tsx") && file !== "ui/shared/KeyboardHint.tsx") {
      check(/<kbd\b/g);
      check(/\b(?:fontSize|gap|rowGap|columnGap|(?:margin|padding)\w*):\s*(?:[1-9]\d*\b|["'][^"'\n]*\d(?:px|rem|em)\b)/g);
      check(/\b(?:color|backgroundColor|borderColor):\s*["'](?:#[\da-f]{3,8}\b|(?:rgb|hsl)a?\()/gi);
    }
    if (file.endsWith(".css") && file !== "ui/shared/tokens.css") {
      const rules = source.replace(/\/\*[\s\S]*?\*\//g, "");
      check(/(?:#[\da-f]{3,8}\b|\b(?:rgb|hsl)a?\([^)]+\))/gi, rules);
      check(/\b(?:font-size|line-height|border-radius|(?:padding|margin)(?:-[\w-]+)?|(?:row-|column-)?gap):[^;\n]*\b(?:\d+(?:\.\d+)?)(?:px|rem|em)\b/g, rules);
      check(/\bline-height:\s*(?:\d|\.\d)[^;\n]*/g, rules);
    }
  }
  expect(violations).toEqual([]);
});

it("defines the canonical single-palette Smoked Glass & Graphite / Frosted Glass & Mist Grey token contract", () => {
  const tokensCss = readFileSync(join(sourceRoot, "ui/shared/tokens.css"), "utf8");
  const emblemTsx = readFileSync(join(sourceRoot, "ui/shared/HearthEmblem.tsx"), "utf8");

  expect(tokensCss).not.toMatch(/\[data-palette\s*=/);
  for (const legacyCopper of ["#c04f1f", "#f29863", "#b34416", "#983811", "#d9612d"]) {
    expect(tokensCss.toLowerCase()).not.toContain(legacyCopper);
  }
  for (const legacyEmblemHex of ["#f6b27a", "#d86832", "#9c3711", "#5c534a", "#423b34"]) {
    expect(emblemTsx.toLowerCase()).not.toContain(legacyEmblemHex);
  }

  expect(tokensCss).toContain("--font-display:");
  expect(tokensCss).toContain("--font-sans:");
  expect(tokensCss).toContain("--font-mono:");
  expect(tokensCss).toContain("--tracking-display:");
  expect(tokensCss).toContain("--tracking-heading:");
  expect(tokensCss).toContain("--tracking-ui:");
  expect(tokensCss).toContain("--tracking-caps:");
  expect(tokensCss).toContain("--topbar-height: 44px;");
  expect(tokensCss).toContain("--glass-blur: 28px;");
  expect(tokensCss).toContain("--glass-saturate: 140%;");
  expect(tokensCss).toContain("--glass-backdrop:");
  expect(tokensCss).toContain("--bg-canvas-backdrop:");
  expect(tokensCss).toContain("--specular-top:");
  expect(tokensCss).toContain("--border-specular:");
  expect(tokensCss).toContain("--border-hairline:");
  expect(tokensCss).toContain("--border-strong:");
  expect(tokensCss).toContain("--bg-glass:");
});
