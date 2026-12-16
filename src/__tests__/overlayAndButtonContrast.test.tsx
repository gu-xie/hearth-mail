// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Account } from "../contracts";
import type { LocalDraftListEntry } from "../ui/compose/localDraftStore";
import { DraftsView } from "../ui/inbox/DraftsView";

type Rgb = [number, number, number];
type Rgba = [number, number, number, number];

async function readCss(relPath: string): Promise<string> {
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

function extractCssDecls(css: string, selector: string): Record<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  if (!match) {
    throw new Error(`Missing CSS block for selector: ${selector}`);
  }
  return Object.fromEntries(
    [...match[1].matchAll(/([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]),
  );
}

function parseRgba(val: string): Rgba {
  const hexMatch = /^#([0-9a-f]{6})$/i.exec(val.trim());
  if (hexMatch) {
    return [
      parseInt(hexMatch[1].slice(0, 2), 16),
      parseInt(hexMatch[1].slice(2, 4), 16),
      parseInt(hexMatch[1].slice(4, 6), 16),
      1,
    ];
  }
  const rgbaMatch =
    /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(val.trim());
  if (!rgbaMatch) {
    throw new Error(`Unexpected CSS color value: ${val}`);
  }
  return [
    Number(rgbaMatch[1]),
    Number(rgbaMatch[2]),
    Number(rgbaMatch[3]),
    rgbaMatch[4] === undefined ? 1 : Number(rgbaMatch[4]),
  ];
}

function compositeOver(fg: Rgba, backdrop: Rgb): Rgb {
  const a = fg[3];
  return [
    fg[0] * a + backdrop[0] * (1 - a),
    fg[1] * a + backdrop[1] * (1 - a),
    fg[2] * a + backdrop[2] * (1 - a),
  ];
}

function relativeLuminance(rgb: Rgb): number {
  return rgb.reduce((sum, ch, idx) => {
    const v = ch / 255;
    const linear = v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    return sum + [0.2126, 0.7152, 0.0722][idx] * linear;
  }, 0);
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const TEST_ACCOUNTS: Account[] = [
  {
    id: "acc-test",
    provider: "gmail",
    email: "alex@example.com",
    display_name: "Alex Example",
    created_at: "2026-12-15T09:00:00Z",
    updated_at: "2026-12-15T09:00:00Z",
  },
];

const SAMPLE_DRAFT: LocalDraftListEntry = {
  id: "draft-1",
  accountId: "acc-test",
  kind: "compose",
  threadId: null,
  subject: "Quarterly roadmap notes",
  toRaw: "jordan@example.com",
  ccRaw: "",
  bccRaw: "",
  bodyText: "Sharing the updated draft agenda for tomorrow's review.",
  snippet: "Sharing the updated draft agenda for tomorrow's review.",
  updatedAt: Date.now() - 120_000,
  origin: "hand-written",
  pendingAiReply: false,
  hasConflict: false,
};

describe("Issue #208: Windows solid overlay tokens (macOS unchanged) and Drafts primary button contrast", () => {
  let tokensCss = "";
  let componentsCss = "";
  let interactionsCss = "";
  let forcedColorsCss = "";
  let draftsCss = "";
  let inboxCss = "";
  let rootTokens: Record<string, string> = {};
  let winRootTokens: Record<string, string> = {};
  let darkMacTokens: Record<string, string> = {};
  let lightMacTokens: Record<string, string> = {};
  let darkWinTokens: Record<string, string> = {};
  let lightWinTokens: Record<string, string> = {};

  beforeAll(async () => {
    [tokensCss, componentsCss, interactionsCss, forcedColorsCss, draftsCss, inboxCss] =
      await Promise.all([
        readCss("src/ui/shared/tokens.css"),
        readCss("src/ui/shared/components.css"),
        readCss("src/ui/shared/interactions.css"),
        readCss("src/ui/shared/forcedColors.css"),
        readCss("src/ui/inbox/drafts.css"),
        readCss("src/ui/inbox/inbox.css"),
      ]);

    rootTokens = extractCssDecls(tokensCss, ":root");
    winRootTokens = extractCssDecls(tokensCss, ':root[data-platform="windows"]');
    darkMacTokens = {
      ...rootTokens,
      ...extractCssDecls(tokensCss, ':root,\n[data-theme="dark"]'),
    };
    lightMacTokens = {
      ...rootTokens,
      ...extractCssDecls(tokensCss, '[data-theme="light"]'),
    };
    darkWinTokens = {
      ...darkMacTokens,
      ...winRootTokens,
      ...extractCssDecls(
        tokensCss,
        ':root[data-platform="windows"],\n:root[data-platform="windows"][data-theme="dark"],\n[data-platform="windows"] [data-theme="dark"]',
      ),
    };
    lightWinTokens = {
      ...lightMacTokens,
      ...winRootTokens,
      ...extractCssDecls(
        tokensCss,
        ':root[data-platform="windows"][data-theme="light"],\n[data-platform="windows"] [data-theme="light"]',
      ),
    };
  });

  it("preserves original macOS overlay opacity, 28px blur, and scrim values while making Windows overlays solid (0.94, 14px blur, lighter scrim)", () => {
    // macOS / base values stay identical to main
    expect(rootTokens["--glass-blur"]).toBe("28px");
    expect(rootTokens["--surface-overlay-blur"]).toBe("28px");
    expect(rootTokens["--surface-overlay-saturate"]).toBe("140%");
    expect(darkMacTokens["--surface-overlay"]).toBe("rgba(22, 24, 29, 0.70)");
    expect(darkMacTokens["--overlay-scrim"]).toBe("rgba(8, 10, 13, 0.60)");
    expect(lightMacTokens["--surface-overlay"]).toBe("rgba(248, 249, 251, 0.74)");
    expect(lightMacTokens["--overlay-scrim"]).toBe("rgba(18, 22, 30, 0.32)");

    // Windows-only overrides: solid 0.94 opacity, modest 14px blur, lighter scrim
    expect(winRootTokens["--surface-overlay-blur"]).toBe("14px");
    expect(winRootTokens["--surface-overlay-saturate"]).toBe("120%");
    expect(winRootTokens["--surface-overlay-backdrop"]).toContain("var(--surface-overlay-blur)");

    for (const [label, tokens, isLight, expectedScrimAlpha] of [
      ["Windows dark", darkWinTokens, false, 0.52],
      ["Windows light", lightWinTokens, true, 0.28],
    ] as const) {
      const overlay = parseRgba(tokens["--surface-overlay"]);
      expect(overlay[3], `${label} --surface-overlay alpha >= 0.88`).toBeGreaterThanOrEqual(0.88);
      expect(overlay[3], `${label} --surface-overlay alpha <= 0.94`).toBeLessThanOrEqual(0.94);
      expect(overlay[3], `${label} --surface-overlay alpha is 0.94`).toBe(0.94);

      if (isLight) {
        expect(overlay[0], `${label} light panel should be near white (R)`).toBeGreaterThanOrEqual(248);
        expect(overlay[1], `${label} light panel should be near white (G)`).toBeGreaterThanOrEqual(248);
        expect(overlay[2], `${label} light panel should be near white (B)`).toBeGreaterThanOrEqual(248);
      } else {
        expect(overlay[0], `${label} dark panel should be solid dark (R)`).toBeLessThanOrEqual(32);
        expect(overlay[1], `${label} dark panel should be solid dark (G)`).toBeLessThanOrEqual(32);
        expect(overlay[2], `${label} dark panel should be solid dark (B)`).toBeLessThanOrEqual(36);
      }

      const scrim = parseRgba(tokens["--overlay-scrim"]);
      expect(scrim[3], `${label} lighter scrim`).toBe(expectedScrimAlpha);
    }
  });

  it("meets WCAG AA (>= 4.5:1) for Windows overlay body text over worst-case backdrops in dark and light mode", () => {
    const worstCaseBackdrops: Array<[string, Rgb]> = [
      ["pure black (#000000)", [0, 0, 0]],
      ["pure white (#ffffff)", [255, 255, 255]],
      ["Windows 11 dark Mica (#202020)", [32, 32, 32]],
      ["Windows 11 light Mica (#f3f3f3)", [243, 243, 243]],
      ["Windows 10 dark solid fallback (#0c0d0f)", [12, 13, 15]],
      ["Windows 10 light solid fallback (#eceef1)", [236, 238, 241]],
    ];

    const bodyTextTokens = ["--text-primary", "--text-secondary", "--text-muted"] as const;

    for (const [variant, tokens] of [
      ["Windows dark", darkWinTokens],
      ["Windows light", lightWinTokens],
    ] as const) {
      const overlayRgba = parseRgba(tokens["--surface-overlay"]);
      for (const [backdropName, backdropRgb] of worstCaseBackdrops) {
        const compositedBg = compositeOver(overlayRgba, backdropRgb);
        for (const textToken of bodyTextTokens) {
          const fgRgba = parseRgba(tokens[textToken]);
          const fgRgb: Rgb = [fgRgba[0], fgRgba[1], fgRgba[2]];
          const ratio = contrastRatio(fgRgb, compositedBg);
          expect(
            ratio,
            `${variant}: ${textToken} on --surface-overlay over ${backdropName} (${ratio.toFixed(2)}:1)`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it("routes floating overlay surfaces to --surface-overlay while keeping main layout panes translucent and forced-colors opaque", async () => {
    const backdropOverlayFiles = [
      "src/ui/shared/components.css",
      "src/ui/inbox/commandPalette.css",
      "src/ui/inbox/mailSearch.css",
      "src/ui/inbox/inbox.css",
      "src/ui/inbox/mailArrivals.css",
    ];
    for (const file of backdropOverlayFiles) {
      const css = await readCss(file);
      expect(css, `${file} should use --surface-overlay`).toContain("var(--surface-overlay)");
      expect(css, `${file} should use --surface-overlay-backdrop`).toContain(
        "var(--surface-overlay-backdrop)",
      );
    }

    const blurOverlayFiles = [
      "src/ui/inbox/threadContextMenu.css",
      "src/ui/updates/updates.css",
      "src/ui/popout/popout.css",
      "src/ui/contacts/contactsReconnectBanner.css",
      "src/ui/onboarding/onboarding.css",
    ];
    for (const file of blurOverlayFiles) {
      const css = await readCss(file);
      expect(css, `${file} should use --surface-overlay`).toContain("var(--surface-overlay)");
      expect(css, `${file} should use --surface-overlay-blur`).toContain(
        "var(--surface-overlay-blur)",
      );
    }

    // Main sidebar pane keeps smoked-glass translucency
    expect(parseRgba(darkMacTokens["--bg-sidebar"])[3]).toBeLessThan(0.75);
    expect(parseRgba(lightMacTokens["--bg-sidebar"])[3]).toBeLessThan(0.75);
    expect(inboxCss).toMatch(/\.sidebar\s*\{[^}]*background:\s*var\(--bg-sidebar\);/s);

    // Forced-colors mode remains opaque
    expect(forcedColorsCss).toContain("--surface-overlay: Canvas;");
    expect(forcedColorsCss).toContain("--surface-overlay-backdrop: none;");
  });

  it("meets WCAG AA (>= 4.5:1) for primary button labels and keyboard hints across enabled, hover, and disabled states in light and dark mode", () => {
    for (const [themeName, tokens] of [
      ["dark", darkMacTokens],
      ["light", lightMacTokens],
    ] as const) {
      const accentRgb = compositeOver(parseRgba(tokens["--accent"]), [0, 0, 0]);
      const accentHoverRgb = compositeOver(parseRgba(tokens["--accent-hover"]), [0, 0, 0]);
      const onAccentRgb = compositeOver(parseRgba(tokens["--text-on-accent"]), [0, 0, 0]);
      const kbdRaisedRgba = parseRgba(tokens["--kbd-raised-bg"]);

      // Enabled label on default & hover primary button
      expect(
        contrastRatio(onAccentRgb, accentRgb),
        `${themeName} primary label on --accent`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(onAccentRgb, accentHoverRgb),
        `${themeName} primary label on --accent-hover`,
      ).toBeGreaterThanOrEqual(4.5);

      // Enabled keyboard hint inside primary button (raised keycap)
      const kbdOnAccent = compositeOver(kbdRaisedRgba, accentRgb);
      const kbdOnAccentHover = compositeOver(kbdRaisedRgba, accentHoverRgb);
      expect(
        contrastRatio(onAccentRgb, kbdOnAccent),
        `${themeName} primary .kbd on --accent`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(onAccentRgb, kbdOnAccentHover),
        `${themeName} primary .kbd on --accent-hover`,
      ).toBeGreaterThanOrEqual(4.5);

      // Disabled button label & keyboard hint
      const disabledBgRgb = compositeOver(parseRgba(tokens["--bg-disabled"]), [0, 0, 0]);
      const disabledFgRgb = compositeOver(parseRgba(tokens["--fg-disabled"]), [0, 0, 0]);
      const disabledKbdBg = compositeOver(parseRgba(tokens["--kbd-bg"]), disabledBgRgb);
      expect(
        contrastRatio(disabledFgRgb, disabledBgRgb),
        `${themeName} disabled label on --bg-disabled`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(disabledFgRgb, disabledKbdBg),
        `${themeName} disabled .kbd on --bg-disabled`,
      ).toBeGreaterThanOrEqual(4.5);

      // Explicit Send button label & keyboard hint
      const sendBgRgb = compositeOver(parseRgba(tokens["--send-bg"]), [0, 0, 0]);
      const sendHoverRgb = compositeOver(parseRgba(tokens["--send-hover"]), [0, 0, 0]);
      const sendFgRgb = compositeOver(parseRgba(tokens["--send-fg"]), [0, 0, 0]);
      expect(
        contrastRatio(sendFgRgb, sendBgRgb),
        `${themeName} send label on --send-bg`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(sendFgRgb, sendHoverRgb),
        `${themeName} send label on --send-hover`,
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(sendFgRgb, compositeOver(kbdRaisedRgba, sendBgRgb)),
        `${themeName} send .kbd on --send-bg`,
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("styles Drafts primary buttons and all sibling filled primary buttons for default, hover, active, focus-visible, disabled, and .kbd states", () => {
    // drafts.css covers every state explicitly for .draft-btn.draft-btn-primary
    expect(draftsCss).toMatch(
      /\.draft-btn\.draft-btn-primary\s*\{[^}]*background:\s*var\(--accent\);[^}]*color:\s*var\(--text-on-accent\);/s,
    );
    expect(draftsCss).toMatch(
      /\.draft-btn\.draft-btn-primary:hover:not\(:disabled\)\s*\{[^}]*background:\s*var\(--accent-hover\);[^}]*color:\s*var\(--text-on-accent\);/s,
    );
    expect(draftsCss).toMatch(
      /\.draft-btn\.draft-btn-primary:active:not\(:disabled\)\s*\{[^}]*color:\s*var\(--text-on-accent\);/s,
    );
    expect(draftsCss).toMatch(
      /\.draft-btn:focus-visible\s*\{[^}]*box-shadow:\s*var\(--focus-ring\);/s,
    );
    expect(draftsCss).toMatch(
      /\.draft-btn\.draft-btn-primary:disabled\s*\{[^}]*background:\s*var\(--bg-disabled\);[^}]*color:\s*var\(--fg-disabled\);/s,
    );
    expect(draftsCss).toMatch(
      /\.draft-btn\.draft-btn-primary:not\(:disabled\)\s+\.kbd\s*\{[^}]*background:\s*var\(--kbd-raised-bg\);[^}]*border-color:\s*var\(--kbd-raised-border\);[^}]*color:\s*var\(--text-on-accent\);/s,
    );
    expect(draftsCss).toMatch(
      /\.draft-btn\.draft-btn-primary:disabled\s+\.kbd\s*\{[^}]*background:\s*var\(--kbd-bg\);[^}]*border-color:\s*var\(--kbd-border\);[^}]*color:\s*var\(--fg-disabled\);/s,
    );

    // Shared components.css and interactions.css cover Drafts + InlineDiffBar + other filled primary buttons
    for (const selector of [
      ".btn-compose",
      ".hearth-btn-primary",
      ".hearth-btn.primary",
      ".draft-btn-primary",
      ".diff-bar-btn.is-primary",
      ".outbox-btn-primary",
      ".quit-queued-btn-primary",
    ]) {
      expect(componentsCss, `components.css primary .kbd includes ${selector}`).toContain(selector);
      expect(interactionsCss, `interactions.css primary .kbd includes ${selector}`).toContain(
        selector,
      );
      expect(forcedColorsCss, `forcedColors.css primary .kbd includes ${selector}`).toContain(
        selector,
      );
    }

    // Shared disabled and active interaction coverage for .draft-btn, .diff-bar-btn, .outbox-btn, .quit-queued-btn
    for (const btnClass of [".draft-btn", ".diff-bar-btn", ".outbox-btn", ".quit-queued-btn"]) {
      expect(interactionsCss).toMatch(new RegExp(`:is\\([^)]*\\${btnClass}[^)]*\\):active:not\\(:disabled\\)`));
      expect(interactionsCss).toMatch(new RegExp(`:is\\([^)]*\\${btnClass}[^)]*\\):disabled:disabled`));
    }
  });

  describe("DraftsView Compose and Resume primary button rendering", () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
      vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      container = document.createElement("div");
      container.setAttribute("data-theme", "light");
      document.body.appendChild(container);
      root = createRoot(container);
    });

    afterEach(() => {
      act(() => root.unmount());
      container.remove();
      vi.unstubAllGlobals();
    });

    it("renders empty-state Compose button with primary classes, label, and C keyboard hint", async () => {
      await act(async () => {
        root.render(
          <DraftsView
            drafts={[]}
            accounts={TEST_ACCOUNTS}
            onCompose={vi.fn()}
            onResumeDraft={vi.fn()}
            onDeleteDraft={vi.fn()}
            onResolveConflict={vi.fn()}
          />,
        );
      });

      const composeBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="drafts-empty-compose"]',
      );
      expect(composeBtn).not.toBeNull();
      expect(composeBtn!.classList.contains("draft-btn")).toBe(true);
      expect(composeBtn!.classList.contains("draft-btn-primary")).toBe(true);
      expect(composeBtn!.disabled).toBe(false);
      expect(composeBtn!.textContent).toContain("Compose");

      const kbd = composeBtn!.querySelector<HTMLElement>("kbd.kbd");
      expect(kbd).not.toBeNull();
      expect(kbd!.textContent).toBe("C");
      expect(
        composeBtn!.matches(".draft-btn.draft-btn-primary:not(:disabled)"),
      ).toBe(true);
      expect(kbd!.matches(".draft-btn.draft-btn-primary:not(:disabled) .kbd")).toBe(true);
    });

    it("renders draft-preview Resume button with primary classes, label, and Enter keyboard hint", async () => {
      await act(async () => {
        root.render(
          <DraftsView
            drafts={[SAMPLE_DRAFT]}
            accounts={TEST_ACCOUNTS}
            onCompose={vi.fn()}
            onResumeDraft={vi.fn()}
            onDeleteDraft={vi.fn()}
            onResolveConflict={vi.fn()}
          />,
        );
      });

      const resumeBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="draft-preview-resume"]',
      );
      expect(resumeBtn).not.toBeNull();
      expect(resumeBtn!.classList.contains("draft-btn")).toBe(true);
      expect(resumeBtn!.classList.contains("draft-btn-primary")).toBe(true);
      expect(resumeBtn!.disabled).toBe(false);
      expect(resumeBtn!.textContent).toContain("Resume");

      const kbd = resumeBtn!.querySelector<HTMLElement>("kbd.kbd");
      expect(kbd).not.toBeNull();
      expect(kbd!.textContent?.trim().length).toBeGreaterThan(0);
      expect(
        resumeBtn!.matches(".draft-btn.draft-btn-primary:not(:disabled)"),
      ).toBe(true);
      expect(kbd!.matches(".draft-btn.draft-btn-primary:not(:disabled) .kbd")).toBe(true);
    });
  });
});
