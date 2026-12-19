import { beforeAll, describe, expect, it } from "vitest";

async function readWorkspaceFile(relPath: string): Promise<string> {
  const fsMod = "node:fs";
  const pathMod = "node:path";
  const { readFileSync } = (await import(/* @vite-ignore */ fsMod)) as {
    readFileSync: (path: string, encoding: "utf8") => string;
  };
  const { resolve } = (await import(/* @vite-ignore */ pathMod)) as {
    resolve: (...parts: string[]) => string;
  };
  return readFileSync(resolve(relPath), "utf8");
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

interface TopLevelBlock {
  prelude: string;
  body: string;
}

/**
 * Parses top-level CSS blocks (tracking brace depth and string literals) and
 * rejects unbalanced braces or stray top-level declarations.
 */
function parseTopLevelBlocks(css: string): {
  blocks: TopLevelBlock[];
  trailingText: string;
} {
  const blocks: TopLevelBlock[] = [];
  let i = 0;
  let preludeStart = 0;

  while (i < css.length) {
    const ch = css[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < css.length && css[i] !== quote) {
        if (css[i] === "\\") i += 2;
        else i += 1;
      }
      i += 1;
      continue;
    }

    if (ch === "{") {
      const prelude = css.slice(preludeStart, i).trim();
      let depth = 1;
      const bodyStart = i + 1;
      i += 1;
      while (i < css.length && depth > 0) {
        const inner = css[i];
        if (inner === '"' || inner === "'") {
          const quote = inner;
          i += 1;
          while (i < css.length && css[i] !== quote) {
            if (css[i] === "\\") i += 2;
            else i += 1;
          }
          i += 1;
          continue;
        }
        if (inner === "{") depth += 1;
        else if (inner === "}") depth -= 1;
        i += 1;
      }
      expect(depth, `Unbalanced braces in block "${prelude}"`).toBe(0);
      const body = css.slice(bodyStart, i - 1);
      blocks.push({ prelude, body });
      preludeStart = i;
      continue;
    }

    expect(ch, `Unexpected closing brace at index ${i}`).not.toBe("}");
    i += 1;
  }

  return {
    blocks,
    trailingText: css.slice(preludeStart).trim(),
  };
}

/** Extracts `property: value` pairs from declaration blocks inside a CSS body. */
function extractDeclarations(css: string): Array<{ prop: string; value: string }> {
  const declarations: Array<{ prop: string; value: string }> = [];
  const blockPattern = /\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = blockPattern.exec(css)) !== null) {
    const body = match[1];
    for (const rawDecl of body.split(";")) {
      const trimmed = rawDecl.trim();
      if (!trimmed) continue;
      const colonIdx = trimmed.indexOf(":");
      if (colonIdx <= 0) continue;
      const prop = trimmed.slice(0, colonIdx).trim();
      const value = trimmed.slice(colonIdx + 1).trim();
      declarations.push({ prop, value });
    }
  }
  return declarations;
}

describe("Windows High Contrast (forced-colors) stylesheet", () => {
  let indexCssRaw = "";
  let forcedColorsRaw = "";
  let forcedColorsNoComments = "";

  beforeAll(async () => {
    indexCssRaw = await readWorkspaceFile("src/index.css");
    forcedColorsRaw = await readWorkspaceFile("src/ui/shared/forcedColors.css");
    forcedColorsNoComments = stripCssComments(forcedColorsRaw);
  });

  it("is imported from src/index.css in the @import prologue after tokens.css and components.css", () => {
    const cleanedIndex = stripCssComments(indexCssRaw);
    const tokensIdx = cleanedIndex.indexOf('@import "./ui/shared/tokens.css";');
    const componentsIdx = cleanedIndex.indexOf(
      '@import "./ui/shared/components.css";',
    );
    const forcedIdx = cleanedIndex.indexOf(
      '@import "./ui/shared/forcedColors.css";',
    );
    const firstRuleIdx = cleanedIndex.indexOf("{");

    expect(tokensIdx).toBeGreaterThanOrEqual(0);
    expect(componentsIdx).toBeGreaterThan(tokensIdx);
    expect(forcedIdx).toBeGreaterThan(componentsIdx);
    expect(forcedIdx).toBeLessThan(firstRuleIdx);
  });

  it("gates EVERY rule inside @media (forced-colors: active) with zero unguarded top-level rules", () => {
    const { blocks, trailingText } = parseTopLevelBlocks(forcedColorsNoComments);

    expect(trailingText).toBe("");
    expect(blocks.length).toBeGreaterThan(0);

    for (const block of blocks) {
      expect(block.prelude).toMatch(/^@media\s*\(\s*forced-colors\s*:\s*active\s*\)$/);
      expect(block.body.trim().length).toBeGreaterThan(0);
    }
  });

  it("uses CSS System Colors exclusively with zero hardcoded hex, rgb/rgba, hsl/hsla, or color-mix values", () => {
    const declarations = extractDeclarations(forcedColorsNoComments);
    expect(declarations.length).toBeGreaterThan(80);

    const forbiddenColorSyntax =
      /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb|color-mix)\s*\(/i;
    const forbiddenNamedColors =
      /\b(?:white|black|red|green|blue|gray|grey|yellow|orange|purple|pink|cyan|magenta|silver|navy|teal|maroon|olive|lime|aqua|fuchsia)\b/i;

    for (const { prop, value } of declarations) {
      expect(
        forbiddenColorSyntax.test(value),
        `Forbidden hardcoded color function/hex in "${prop}: ${value}"`,
      ).toBe(false);

      if (
        prop.startsWith("--") ||
        /(?:^|-)(?:color|background|border|outline|fill|stroke|caret-color|accent-color|scrollbar-color)/i.test(
          prop,
        )
      ) {
        expect(
          forbiddenNamedColors.test(value),
          `Forbidden named color in "${prop}: ${value}"`,
        ).toBe(false);
      }
    }

    const requiredSystemColors = [
      "Canvas",
      "CanvasText",
      "Highlight",
      "HighlightText",
      "ButtonFace",
      "ButtonText",
      "ButtonBorder",
      "Field",
      "FieldText",
      "LinkText",
      "ActiveText",
      "GrayText",
      "Mark",
      "MarkText",
    ];
    for (const sysColor of requiredSystemColors) {
      expect(
        forcedColorsNoComments,
        `Expected CSS System Color "${sysColor}" to be used`,
      ).toContain(sysColor);
    }
  });

  it("overrides design tokens for both dark/light and Windows variants", () => {
    expect(forcedColorsNoComments).toContain(':root[data-theme="dark"]');
    expect(forcedColorsNoComments).toContain(':root[data-theme="light"]');
    expect(forcedColorsNoComments).toContain(':root[data-platform="windows"]');
    expect(forcedColorsNoComments).toContain(
      ':root[data-platform="windows"][data-theme="dark"]',
    );
    expect(forcedColorsNoComments).toContain(
      ':root[data-platform="windows"][data-theme="light"]',
    );
    expect(forcedColorsNoComments).toContain("--bg-canvas: Canvas;");
    expect(forcedColorsNoComments).toContain("--bg-sidebar: Canvas;");
    expect(forcedColorsNoComments).toContain("--bg-glass: Canvas;");
    expect(forcedColorsNoComments).toContain("--surface-overlay: Canvas;");
    expect(forcedColorsNoComments).toContain("--glass-backdrop: none;");
    expect(forcedColorsNoComments).toContain("--surface-overlay-backdrop: none;");
    expect(forcedColorsNoComments).toContain("--fg-disabled: GrayText;");
    expect(forcedColorsNoComments).toContain("--google-btn-bg: ButtonFace;");
    expect(forcedColorsNoComments).toContain("--google-btn-fg: ButtonText;");
    expect(forcedColorsNoComments).toContain("--google-btn-border: ButtonBorder;");
  });

  it("ensures opaque surfaces, removes glass blur, and adds real structural/card/modal/menu/input borders", () => {
    expect(forcedColorsNoComments).toContain("backdrop-filter: none !important;");
    expect(forcedColorsNoComments).toContain(
      "-webkit-backdrop-filter: none !important;",
    );
    expect(forcedColorsNoComments).toContain(':root[data-tauri="true"]');
    expect(forcedColorsNoComments).toContain("background-color: Canvas !important;");

    for (const selector of [
      ".sidebar",
      ".list-pane",
      ".reader-pane",
      ".pane-divider",
      ".surface-glass",
      ".command-palette",
      ".mail-search",
      ".move-picker",
      ".shortcuts-hud",
      ".thread-context-menu",
      ".quit-queued-dialog",
      ".toast",
      ".compose-modal",
      ".slash-menu",
      ".selection-toolbar",
      ".recipient-suggestions",
      ".privacy-pill-popover",
      ".attachment-lightbox",
      ".message-card",
      ".hearth-section-card",
      ".hearth-wizard-card",
      ".hearth-google-signin-box",
      ".hearth-google-disclosure",
      ".hearth-google-disclosure-link",
      ".hearth-google-signin-btn",
      ".hearth-google-signin-svg",
      ".hearth-kpi-card",
      ".hearth-update-pill",
      ".hearth-update-sheet",
      ".sidebar-update-wrap",
      ".sidebar-update-btn",
      ".hearth-demo-banner",
      ".hearth-contacts-reconnect-banner",
      ".popout-titlebar",
      ".popout-undo-toast",
      ".hearth-input",
      ".hearth-select",
      ".hearth-textarea",
    ]) {
      expect(
        forcedColorsNoComments,
        `Missing surface/border coverage for "${selector}"`,
      ).toContain(selector);
    }
  });

  it("provides unmistakable :focus-visible and :focus-within rings using Highlight", () => {
    expect(forcedColorsNoComments).toContain(":focus-visible");
    expect(forcedColorsNoComments).toContain(":focus-within");
    expect(forcedColorsNoComments).toContain(
      "outline: 2px solid Highlight !important;",
    );
    for (const interactiveRole of [
      '[role="button"]',
      '[role="switch"]',
      '[role="tab"]',
      '[role="option"]',
      '[role="menuitem"]',
      '[role="separator"]',
    ]) {
      expect(forcedColorsNoComments).toContain(interactiveRole);
    }
  });

  it("preserves selection, active states, unread dots, switches, inline diffs, and disabled GrayText", () => {
    expect(forcedColorsNoComments).toContain("::selection");
    expect(forcedColorsNoComments).toContain("forced-color-adjust: none;");
    expect(forcedColorsNoComments).toContain(
      "background-color: Highlight !important;",
    );
    expect(forcedColorsNoComments).toContain("color: HighlightText !important;");

    for (const selector of [
      ".thread-row.selected",
      ".thread-row.multi-selected",
      ".nav-item.active",
      ".draft-row.is-active",
      ".palette-item.active",
      ".mail-search-row.is-active",
      ".move-picker-item.active",
      ".thread-context-item:hover",
      ".slash-menu-item.is-active",
      ".recipient-suggestion-row.is-active",
      ".updates-sublabel-tab.active",
      ".hearth-settings-tab.active",
      ".hearth-ai-tab.active",
      ".hearth-filter-btn.active",
      '.mail-search-pill[aria-pressed="true"]',
      ".hearth-wizard-option-card.selected",
      ".hearth-provider-tile.selected",
      ".hearth-theme-choice.selected",
      ".unread-dot",
      ".row-account-bar",
      ".hearth-switch",
      ".hearth-switch.on",
      ".hearth-switch:disabled",
      ".hearth-dist-bar",
      ".diff-del",
      ".diff-ins",
      "button:disabled",
      '[aria-disabled="true"]',
    ]) {
      expect(
        forcedColorsNoComments,
        `Missing state coverage for "${selector}"`,
      ).toContain(selector);
    }

    expect(forcedColorsNoComments).toContain("color: GrayText !important;");
    expect(forcedColorsNoComments).toContain("border-color: GrayText !important;");
  });

  it("covers SVG icons, HearthEmblem, custom scrollbars, HTML email frame, and Windows caption controls", () => {
    // Icons & SVG emblem
    expect(forcedColorsNoComments).toContain(".hearth-icon");
    expect(forcedColorsNoComments).toContain("stroke: currentColor;");
    expect(forcedColorsNoComments).toContain(".hearth-emblem");
    expect(forcedColorsNoComments).toContain(".hearth-emblem path");

    // Scrollbars
    expect(forcedColorsNoComments).toContain("scrollbar-color: CanvasText Canvas;");
    expect(forcedColorsNoComments).toContain("::-webkit-scrollbar-track");
    expect(forcedColorsNoComments).toContain("::-webkit-scrollbar-thumb");
    expect(forcedColorsNoComments).toContain("::-webkit-scrollbar-thumb:hover");

    // HTML email container & attachment lightbox
    expect(forcedColorsNoComments).toContain(".msg-html-canvas");
    expect(forcedColorsNoComments).toContain(".attachment-lightbox-body");

    // Windows custom caption controls (@ui-chrome)
    for (const captionSelector of [
      ".win-caption-controls",
      ".win-caption-btn",
      ".win-caption-btn-minimize",
      ".win-caption-btn-maximize",
      ".win-caption-btn-close",
      ".win-caption-icon",
    ]) {
      expect(
        forcedColorsNoComments,
        `Missing Windows caption control coverage for "${captionSelector}"`,
      ).toContain(captionSelector);
    }
  });
});
