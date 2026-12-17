import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const css = readFileSync(new URL("../../src/ui/shared/tokens.css", import.meta.url), "utf8");
const indexCss = readFileSync(new URL("../../src/index.css", import.meta.url), "utf8");
type Color = [number, number, number];

function declarations(selector: string): Record<string, string> {
  const block = css.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`));
  if (!block) throw new Error(`Missing ${selector}`);
  return Object.fromEntries([...block[1].matchAll(/([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}

function parseColor(value: string, backdrop?: Color): Color {
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
  if (hexMatch) {
    const h = hexMatch[1].length === 3 ? [...hexMatch[1]].map((v) => v + v).join("") : hexMatch[1];
    return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as Color;
  }
  const rgbMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(value);
  if (rgbMatch) {
    const fg: Color = [Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3])];
    const alpha = rgbMatch[4] === undefined ? 1 : Number(rgbMatch[4]);
    if (alpha >= 1) return fg;
    if (!backdrop) throw new Error(`Expected backdrop for translucent color ${value}`);
    return [0, 1, 2].map((i) => Math.round(fg[i] * alpha + backdrop[i] * (1 - alpha))) as Color;
  }
  throw new Error(`Expected hex or rgb(a) color, got ${value}`);
}

function resolveColor(tokens: Record<string, string>, key: string, backdrop?: Color): Color {
  let value = tokens[key];
  const seen = new Set<string>();
  while (value && value.startsWith("var(")) {
    const inner = value.slice(4, -1).trim();
    if (seen.has(inner)) throw new Error(`Cyclic CSS var ${key}`);
    seen.add(inner);
    value = tokens[inner];
  }
  if (!value) throw new Error(`Missing token ${key}`);
  return parseColor(value, backdrop);
}

function contrast(a: Color, b: Color): number {
  const luminance = (c: Color) => c.reduce((sum, n, i) => {
    const v = n / 255;
    return sum + [0.2126, 0.7152, 0.0722][i] * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  }, 0);
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

it("enforces a single translucent neutral grey palette with zero legacy data-palette or copper rules", () => {
  expect(css).not.toMatch(/\[data-palette\s*=/);
  for (const legacyHex of ["#c04f1f", "#f29863", "#b34416", "#983811", "#d9612d", "#0b0a09", "#efede8"]) {
    expect(css.toLowerCase()).not.toContain(legacyHex);
  }
  expect(indexCss).toContain(':root[data-tauri="true"]');
  expect(indexCss).toContain("background: transparent;");
});

it("keeps text, translucent RGBA surfaces, semantic badges, keycaps, UI controls, and color-scheme WCAG AA in Dark and Light modes", () => {
  const root = declarations(":root");
  const dark = declarations(':root,\n[data-theme="dark"]');
  const light = declarations('[data-theme="light"]');
  const sharedTheme = declarations(":root,\n[data-theme]");

  const requiredSharedTokens = [
    "--font-display",
    "--font-sans",
    "--font-mono",
    "--tracking-display",
    "--tracking-heading",
    "--tracking-ui",
    "--tracking-caps",
    "--topbar-height",
    "--glass-blur",
    "--glass-saturate",
    "--glass-backdrop",
    "--focus-ring",
  ] as const;

  for (const token of requiredSharedTokens) {
    expect(root[token], `Missing :root token ${token}`).toBeTruthy();
  }

  for (const mode of ["dark", "light"] as const) {
    const tokens = {
      ...root,
      ...(mode === "dark" ? dark : light),
      ...sharedTheme,
    };

    expect(tokens["color-scheme"], `${mode}: color-scheme`).toBe(mode);
    expect(tokens["--bg-canvas-backdrop"], `${mode}: --bg-canvas-backdrop`).toBeTruthy();
    expect(tokens["--specular-top"], `${mode}: --specular-top`).toBeTruthy();
    expect(tokens["--border-specular"], `${mode}: --border-specular`).toBeTruthy();
    expect(tokens["--border-hairline"], `${mode}: --border-hairline`).toBeTruthy();
    expect(tokens["--border-strong"], `${mode}: --border-strong`).toBeTruthy();
    expect(tokens["--bg-glass"], `${mode}: --bg-glass`).toBeTruthy();

    // Primary glass panes must remain translucent RGBA so native macOS vibrancy shines through
    for (const glassToken of ["--bg-sidebar", "--bg-list", "--bg-reader", "--bg-glass"] as const) {
      expect(tokens[glassToken], `${mode}: ${glassToken} must be translucent rgba()`).toMatch(/^rgba\(/i);
    }

    const canvasBg = resolveColor(tokens, "--bg-canvas");
    const listBg = resolveColor(tokens, "--bg-list", canvasBg);
    const surfaceBgs = [
      "--bg-canvas",
      "--bg-sidebar",
      "--bg-list",
      "--bg-reader",
      "--bg-surface",
      "--bg-surface-hover",
      "--bg-surface-active",
      "--bg-elevated",
      "--bg-input",
      "--bg-glass",
    ] as const;

    // Verify every surface composited over --bg-canvas AND interactive surfaces composited over --bg-list
    for (const bgToken of surfaceBgs) {
      const backdrops: ReadonlyArray<[string, Color]> =
        bgToken === "--bg-surface-hover" || bgToken === "--bg-surface-active"
          ? [["canvas", canvasBg], ["list", listBg]]
          : [["canvas", canvasBg]];

      for (const [backdropName, backdrop] of backdrops) {
        const bg = resolveColor(tokens, bgToken, backdrop);
        for (const fgToken of ["--text-primary", "--text-secondary", "--text-muted", "--accent-text"] as const) {
          const fg = resolveColor(tokens, fgToken, bg);
          expect(contrast(fg, bg), `${mode}: ${fgToken} on ${bgToken} (over ${backdropName})`).toBeGreaterThanOrEqual(4.5);
        }
        const accentSoft = resolveColor(tokens, "--accent-soft", bg);
        const accentText = resolveColor(tokens, "--accent-text", accentSoft);
        expect(
          contrast(accentText, accentSoft),
          `${mode}: --accent-text on --accent-soft over ${bgToken} (${backdropName})`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }

    for (const bgToken of ["--bg-canvas", "--bg-sidebar", "--bg-list", "--bg-reader", "--bg-surface", "--bg-surface-hover", "--bg-elevated"] as const) {
      const bg = resolveColor(tokens, bgToken, canvasBg);
      const accent = resolveColor(tokens, "--accent", bg);
      expect(contrast(accent, bg), `${mode}: --accent UI contrast on ${bgToken}`).toBeGreaterThanOrEqual(3.0);
    }

    for (const [fgToken, softToken] of [
      ["--green", "--green-soft"],
      ["--blue", "--blue-soft"],
      ["--amber", "--amber-soft"],
      ["--red", "--red-soft"],
    ] as const) {
      for (const bgToken of ["--bg-list", "--bg-reader", "--bg-surface", "--bg-elevated", "--bg-glass"] as const) {
        const bg = resolveColor(tokens, bgToken, canvasBg);
        const fg = resolveColor(tokens, fgToken, bg);
        expect(contrast(fg, bg), `${mode}: ${fgToken} on ${bgToken}`).toBeGreaterThanOrEqual(4.5);
        const softBg = resolveColor(tokens, softToken, bg);
        expect(contrast(fg, softBg), `${mode}: ${fgToken} on ${softToken} over ${bgToken}`).toBeGreaterThanOrEqual(4.5);
      }
    }

    // Space identity color presets (6 presets, >= 3:1 UI & >= 4.5:1 text on dark and light surfaces)
    for (const spaceToken of [
      "--space-cobalt",
      "--space-emerald",
      "--space-amber",
      "--space-rose",
      "--space-violet",
      "--space-teal",
    ] as const) {
      for (const bgToken of [
        "--bg-canvas",
        "--bg-sidebar",
        "--bg-list",
        "--bg-reader",
        "--bg-surface",
        "--bg-surface-hover",
        "--bg-surface-active",
        "--bg-elevated",
      ] as const) {
        const bg = resolveColor(tokens, bgToken, canvasBg);
        const fg = resolveColor(tokens, spaceToken, bg);
        expect(contrast(fg, bg), `${mode}: ${spaceToken} on ${bgToken}`).toBeGreaterThanOrEqual(3.0);
        expect(contrast(fg, bg), `${mode}: ${spaceToken} text contrast on ${bgToken}`).toBeGreaterThanOrEqual(4.5);
      }
    }

    const accentBg = resolveColor(tokens, "--accent");
    const accentHoverBg = resolveColor(tokens, "--accent-hover");
    const onAccent = resolveColor(tokens, "--text-on-accent");
    const sendBg = resolveColor(tokens, "--send-bg");
    const sendHoverBg = resolveColor(tokens, "--send-hover");
    const sendFg = resolveColor(tokens, "--send-fg");

    expect(contrast(onAccent, accentBg), `${mode}: --text-on-accent on --accent`).toBeGreaterThanOrEqual(4.5);
    expect(contrast(onAccent, accentHoverBg), `${mode}: --text-on-accent on --accent-hover`).toBeGreaterThanOrEqual(4.5);
    expect(contrast(sendFg, sendBg), `${mode}: --send-fg on --send-bg`).toBeGreaterThanOrEqual(4.5);
    expect(contrast(sendFg, sendHoverBg), `${mode}: --send-fg on --send-hover`).toBeGreaterThanOrEqual(4.5);
    expect(
      contrast(resolveColor(tokens, "--fg-disabled"), resolveColor(tokens, "--bg-disabled")),
      `${mode}: --fg-disabled on --bg-disabled`,
    ).toBeGreaterThanOrEqual(4.5);

    // Keycap chip contrast on standard surfaces and raised primary buttons
    for (const bgToken of ["--bg-surface", "--bg-elevated", "--bg-glass"] as const) {
      const bg = resolveColor(tokens, bgToken, canvasBg);
      const kbdBg = resolveColor(tokens, "--kbd-bg", bg);
      const kbdFg = resolveColor(tokens, "--text-secondary", kbdBg);
      expect(contrast(kbdFg, kbdBg), `${mode}: .kbd over ${bgToken}`).toBeGreaterThanOrEqual(4.5);
    }
    const raisedOnAccent = resolveColor(tokens, "--kbd-raised-bg", accentBg);
    expect(contrast(onAccent, raisedOnAccent), `${mode}: raised .kbd on --accent`).toBeGreaterThanOrEqual(4.5);
    const raisedOnSend = resolveColor(tokens, "--kbd-raised-bg", sendBg);
    expect(contrast(sendFg, raisedOnSend), `${mode}: raised .kbd on --send-bg`).toBeGreaterThanOrEqual(4.5);

    // Hover vs active row visual separation
    const hover = resolveColor(tokens, "--bg-surface-hover", listBg);
    const active = resolveColor(tokens, "--bg-surface-active", listBg);
    expect(hover, `${mode}: hover vs selected distinct`).not.toEqual(active);
    const delta = Math.abs(hover[0] - active[0]) + Math.abs(hover[1] - active[1]) + Math.abs(hover[2] - active[2]);
    expect(delta, `${mode}: hover vs selected color separation`).toBeGreaterThanOrEqual(20);
  }
});

it("enforces HEA-22 focus-visible rings, disabled tokens, visible row-time, integer selection bars, and unified active press", () => {
  const interactions = readFileSync(new URL("../../src/ui/shared/interactions.css", import.meta.url), "utf8");
  const inbox = readFileSync(new URL("../../src/ui/inbox/inbox.css", import.meta.url), "utf8");

  expect(interactions).toContain(":focus-visible");
  expect(interactions).toContain("var(--focus-ring)");
  expect(interactions).toContain("var(--fg-disabled)");
  expect(interactions).toContain("var(--bg-disabled)");
  expect(interactions).toContain("filter: brightness(0.9)");
  expect(interactions).toContain("transform: none");
  expect(interactions).toContain(".thread-row.thread-row .row-time { display: inline; }");
  expect(interactions).toContain(".thread-row.thread-row.selected::before { width: 3px; }");

  expect(inbox).not.toContain("2.5px");
  expect(inbox).not.toMatch(/outline:\s*(none|0)/);
  expect(inbox).not.toMatch(/:active[^{]*\{[^}]*scale\(/);
});
