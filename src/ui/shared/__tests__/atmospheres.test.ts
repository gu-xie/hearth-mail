// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  ACCENT_SWATCHES,
  ATMOSPHERE_PRESETS,
  CUSTOM_PRESET_ID,
  ROTATABLE_PRESETS,
  applyAppearanceToDocument,
  computeSidebarVisualTokens,
  computeSolarDrift,
  getAtmospherePreset,
  getNextPresetId,
  oklchToHex,
  pickDailyPresetId,
  resolveAccentTokens,
  resolveBackdropRender,
  resolveEffectivePresetId,
  resolveEmailPaper,
  rgbToOklchHue,
} from "../atmospheres";
import {
  DEFAULT_APPEARANCE_CONFIG,
  resolveAppearanceConfig,
} from "../../settings/configUtils";

function relativeLuminance(hex: string): number {
  const clean = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => {
    const v = parseInt(clean.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA: string, hexB: string): number {
  const la = relativeLuminance(hexA);
  const lb = relativeLuminance(hexB);
  const hi = Math.max(la, lb);
  const lo = Math.min(la, lb);
  return (hi + 0.05) / (lo + 0.05);
}

describe("atmospheres catalog and helpers", () => {
  it("contains unique offline-only presets with no external URLs", () => {
    const ids = new Set<string>();
    for (const preset of ATMOSPHERE_PRESETS) {
      expect(ids.has(preset.id)).toBe(false);
      ids.add(preset.id);
      if (preset.imageUrl) {
        expect(preset.imageUrl).not.toMatch(/^https?:\/\//i);
      }
      // Every fallback is assigned to CSS `background-image`, which rejects bare trailing colors.
      for (const fb of [preset.fallbackDark, preset.fallbackLight]) {
        expect(fb).not.toMatch(/,\s*#[0-9a-f]{3,8}\s*$/i);
        expect(fb).not.toMatch(/^\s*#[0-9a-f]{3,8}\s*$/i);
      }
      expect(preset.hue).toBeGreaterThanOrEqual(0);
      expect(preset.hue).toBeLessThan(360);
    }
    expect(ATMOSPHERE_PRESETS.length).toBe(12);
    expect(ROTATABLE_PRESETS.every((p) => p.id !== "default")).toBe(true);
    expect(getAtmospherePreset("unknown-scene").id).toBe("default");
  });

  it("picks a deterministic offline daily preset and skips rotation for default/custom", () => {
    const day = new Date(2026, 11, 17, 10, 0, 0);
    const first = pickDailyPresetId(day);
    const second = pickDailyPresetId(day);
    expect(first).toBe(second);
    expect(ROTATABLE_PRESETS.some((p) => p.id === first)).toBe(true);

    expect(
      resolveEffectivePresetId({ preset: "default", daily_rotation: true }, day, false),
    ).toBe("default");
    expect(
      resolveEffectivePresetId({ preset: CUSTOM_PRESET_ID, daily_rotation: true }, day, true),
    ).toBe(CUSTOM_PRESET_ID);
    expect(
      resolveEffectivePresetId({ preset: CUSTOM_PRESET_ID, daily_rotation: false }, day, false),
    ).toBe("default");
    expect(
      resolveEffectivePresetId({ preset: "alpine-dusk", daily_rotation: true }, day, false),
    ).toBe(first);
  });

  it("cycles presets cleanly including wrap-around", () => {
    const first = ATMOSPHERE_PRESETS[0].id;
    const second = ATMOSPHERE_PRESETS[1].id;
    const last = ATMOSPHERE_PRESETS[ATMOSPHERE_PRESETS.length - 1].id;
    expect(getNextPresetId(first)).toBe(second);
    expect(getNextPresetId(last)).toBe(first);
  });

  it("maps OKLCH accent tokens with WCAG AA contrast on white text", () => {
    expect(resolveAccentTokens("neutral", "alpine-dusk", "dark")).toBeNull();
    expect(resolveAccentTokens("auto", "default", "dark")).toBeNull();

    for (const theme of ["dark", "light"] as const) {
      for (const swatch of ACCENT_SWATCHES) {
        if (swatch.id === "neutral") continue;
        const tokens = resolveAccentTokens(swatch.id, "alpine-dusk", theme);
        expect(tokens).not.toBeNull();
        if (!tokens) continue;
        expect(tokens.accent).toMatch(/^#[0-9a-f]{6}$/);
        expect(contrastRatio(tokens.accent, tokens.textOnAccent)).toBeGreaterThanOrEqual(4.5);
        expect(contrastRatio(tokens.accentHover, tokens.textOnAccent)).toBeGreaterThanOrEqual(4.5);
      }
      for (const preset of ATMOSPHERE_PRESETS) {
        if (preset.id === "default") continue;
        const autoTokens = resolveAccentTokens("auto", preset.id, theme);
        expect(autoTokens).not.toBeNull();
        if (!autoTokens) continue;
        expect(
          contrastRatio(autoTokens.accent, autoTokens.textOnAccent),
          `${preset.id} (${theme}) accent contrast`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }

    // Round-trip sanity check on oklchToHex -> rgbToOklchHue.
    const pine = oklchToHex(0.55, 0.1, 160);
    const r = parseInt(pine.slice(1, 3), 16);
    const g = parseInt(pine.slice(3, 5), 16);
    const b = parseInt(pine.slice(5, 7), 16);
    expect(Math.abs(rgbToOklchHue(r, g, b) - 160)).toBeLessThanOrEqual(3);
  });

  it("resolves email paper palettes for dark and light themes", () => {
    const autoDark = resolveEmailPaper("auto", "alpine-dusk", "dark");
    expect(autoDark.isDarkCanvas).toBe(true);
    expect(autoDark.darkTargets).toBeUndefined();

    const whiteDark = resolveEmailPaper("white", "alpine-dusk", "dark");
    expect(whiteDark.isDarkCanvas).toBe(false);

    const slateLight = resolveEmailPaper("slate", "misty-dolomites", "light");
    expect(slateLight.isDarkCanvas).toBe(true);

    const newsprint = resolveEmailPaper("newsprint", "alpine-dusk", "dark");
    expect(newsprint.isDarkCanvas).toBe(false);
    expect(newsprint.lightPalette?.canvas).toBe("#f6f0e4");
    expect(
      contrastRatio(newsprint.lightPalette!.canvas, newsprint.lightPalette!.text),
    ).toBeGreaterThanOrEqual(7);

    const matchDark = resolveEmailPaper("match", "redwood-fog", "dark");
    expect(matchDark.isDarkCanvas).toBe(true);
    expect(matchDark.darkTargets?.canvas).toMatch(/^#[0-9a-f]{6}$/);
    expect(
      contrastRatio(matchDark.darkTargets!.canvas!, matchDark.darkTargets!.text!),
    ).toBeGreaterThanOrEqual(7);

    const matchLight = resolveEmailPaper("match", "warm-dune", "light");
    expect(matchLight.isDarkCanvas).toBe(false);
    expect(
      contrastRatio(matchLight.lightPalette!.canvas, matchLight.lightPalette!.text),
    ).toBeGreaterThanOrEqual(7);

    const frosted = resolveEmailPaper("frosted", "still-fjord", "light");
    expect(frosted.frosted).toBe(true);
  });

  it("computes wall-clock solar drift phases without location", () => {
    expect(computeSolarDrift(new Date(2026, 5, 1, 6, 30)).phase).toBe("dawn");
    expect(computeSolarDrift(new Date(2026, 5, 1, 13, 0)).phase).toBe("day");
    expect(computeSolarDrift(new Date(2026, 5, 1, 18, 45)).phase).toBe("dusk");
    expect(computeSolarDrift(new Date(2026, 5, 1, 22, 15)).phase).toBe("night");
  });

  it("applies and cleanly clears document attributes and CSS tokens", () => {
    const root = document.createElement("html");
    const active = applyAppearanceToDocument(
      {
        ...DEFAULT_APPEARANCE_CONFIG,
        preset: "redwood-fog",
        frost: "crystal",
        pane_style: "framed",
        email_paper: "match",
        reading_font: "serif",
        reading_spacing: "book",
        reading_measure: "narrow",
        paper_grain: true,
        focus_desk: true,
        solar_drift: true,
      },
      "dark",
      null,
      new Date(2026, 5, 1, 19, 0),
      root,
    );
    expect(active.active).toBe(true);
    expect(root.getAttribute("data-atmosphere")).toBe("redwood-fog");
    expect(root.getAttribute("data-frost")).toBe("crystal");
    expect(root.getAttribute("data-pane-style")).toBe("framed");
    expect(root.getAttribute("data-email-paper")).toBe("match");
    expect(root.getAttribute("data-reading-font")).toBe("serif");
    expect(root.getAttribute("data-paper-grain")).toBe("true");
    expect(root.getAttribute("data-focus-desk")).toBe("true");
    expect(root.getAttribute("data-accent-custom")).toBe("true");
    expect(root.style.getPropertyValue("--accent")).toMatch(/^#[0-9a-f]{6}$/);
    expect(root.style.getPropertyValue("--atmo-accent")).toBe(
      root.style.getPropertyValue("--accent"),
    );
    expect(root.style.getPropertyValue("--email-dark-canvas")).toMatch(/^#[0-9a-f]{6}$/);
    expect(root.style.getPropertyValue("--atmo-scene-bg")).toContain("url(");
    expect(root.style.getPropertyValue("--atmo-sidebar-scrim")).toContain("linear-gradient(");
    expect(root.style.getPropertyValue("--atmo-accent-gradient")).toContain("linear-gradient(");
    expect(root.style.getPropertyValue("--atmo-list-tint")).toMatch(/^#[0-9a-f]{6}$/);
    expect(root.style.getPropertyValue("--atmo-reader-tint")).toMatch(/^#[0-9a-f]{6}$/);

    // Neutral accent omits the colored top accent gradient hairline.
    applyAppearanceToDocument(
      { ...DEFAULT_APPEARANCE_CONFIG, preset: "alpine-dusk", accent: "neutral" },
      "dark",
      null,
      new Date(2026, 5, 1, 19, 0),
      root,
    );
    expect(root.style.getPropertyValue("--atmo-accent-gradient")).toBe("none");

    // Resetting to defaults removes every override.
    const reset = applyAppearanceToDocument(
      { ...DEFAULT_APPEARANCE_CONFIG },
      "dark",
      null,
      new Date(2026, 5, 1, 19, 0),
      root,
    );
    expect(reset.active).toBe(false);
    expect(root.hasAttribute("data-atmosphere")).toBe(false);
    expect(root.hasAttribute("data-frost")).toBe(false);
    expect(root.hasAttribute("data-pane-style")).toBe(false);
    expect(root.hasAttribute("data-email-paper")).toBe(false);
    expect(root.hasAttribute("data-reading-font")).toBe(false);
    expect(root.hasAttribute("data-accent-custom")).toBe(false);
    expect(root.style.getPropertyValue("--accent")).toBe("");
    expect(root.style.getPropertyValue("--atmo-accent")).toBe("");
    expect(root.style.getPropertyValue("--email-dark-canvas")).toBe("");
    expect(root.style.getPropertyValue("--atmo-scene-bg")).toBe("");
    expect(root.style.getPropertyValue("--atmo-sidebar-scrim")).toBe("");
    expect(root.style.getPropertyValue("--atmo-accent-gradient")).toBe("");
    expect(root.style.getPropertyValue("--atmo-list-tint")).toBe("");
    expect(root.style.getPropertyValue("--atmo-reader-tint")).toBe("");
  });

  it("normalizes and clamps untrusted appearance config inputs", () => {
    const resolved = resolveAppearanceConfig({
      layout: {
        split_inbox: true,
        shortcut_map: "hearth",
        density: "comfortable",
        theme: "dark",
        appearance: {
          preset: "  Fuji-Dawn ",
          blur: 999,
          scrim: -20,
          custom_accent_hue: -30,
          frost: "invalid" as never,
          email_paper: "NEWSPRINT" as never,
          ambient_motion: false,
          inbox_zero_reveal: false,
        },
      },
    });
    expect(resolved.preset).toBe("fuji-dawn");
    expect(resolved.blur).toBe(100);
    expect(resolved.scrim).toBe(0);
    expect(resolved.custom_accent_hue).toBe(330);
    expect(resolved.frost).toBe("frosted");
    expect(resolved.email_paper).toBe("newsprint");
    expect(resolved.ambient_motion).toBe(false);
    expect(resolved.inbox_zero_reveal).toBe(false);
  });

  it("enforces WCAG AA mid-scrim contrast floor on bright and custom photos", () => {
    const worstCase = {
      frost: "crystal" as const,
      scrim: 0,
      accent: "auto" as const,
      custom_accent_hue: null,
    };
    const compositeWhite = (alpha: number) => {
      // Composite rgba(10, 12, 18, alpha) over pure #ffffff
      const r = Math.round(10 * alpha + 255 * (1 - alpha));
      const g = Math.round(12 * alpha + 255 * (1 - alpha));
      const b = Math.round(18 * alpha + 255 * (1 - alpha));
      const hex = (n: number) => n.toString(16).padStart(2, "0");
      return `#${hex(r)}${hex(g)}${hex(b)}`;
    };
    for (const presetId of ["misty-dolomites", "fuji-dawn", CUSTOM_PRESET_ID]) {
      const tokens = computeSidebarVisualTokens(worstCase, presetId, "light");
      expect(tokens.scrimAlphas.mid).toBeGreaterThanOrEqual(0.52);
      const midBg = compositeWhite(tokens.scrimAlphas.mid);
      expect(contrastRatio("#ffffff", midBg)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("resolves custom backdrop render when data URL is present", () => {
    const dataUrl = "data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=";
    const render = resolveBackdropRender(
      { ...DEFAULT_APPEARANCE_CONFIG, preset: CUSTOM_PRESET_ID },
      "light",
      dataUrl,
    );
    expect(render.active).toBe(true);
    expect(render.imageUrl).toBe(dataUrl);
  });
});
