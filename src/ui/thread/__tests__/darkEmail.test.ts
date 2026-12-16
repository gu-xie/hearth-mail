// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DARK_EMAIL_STYLE_ID,
  DEFAULT_TARGETS,
  MAX_CACHE_ENTRIES,
  adapt,
  adaptAsync,
  analyze,
  applyDarkEmail,
  applyDarkEmailAsync,
  buildDarkEmailCacheKey,
  clearDarkEmailCache,
  contrast,
  detectDarkSupport,
  ensureContrast,
  forceAuthoredDark,
  getDarkEmailCacheSize,
  keepSeparation,
  mapBackground,
  mapButton,
  oklchToRgb,
  over,
  pageLightness,
  parseColor,
  relLum,
  remove,
  restoreAuthoredMedia,
  rgbToOklch,
  sepTarget,
  separated,
  setEnabled,
  setOriginalView,
  showAuthoredLight,
  type RgbaColor,
} from "../darkEmail";

function makeDoc(html: string): Document {
  const iframe = document.createElement("iframe");
  document.body.appendChild(iframe);
  const doc = iframe.contentDocument!;
  doc.open();
  doc.write(html);
  doc.close();
  return doc;
}

function hueDiff(h1: number, h2: number): number {
  const d = Math.abs(h1 - h2) % 360;
  return d > 180 ? 360 - d : d;
}

function mockRect(el: Element, width: number, height: number): void {
  Object.defineProperty(el, "getBoundingClientRect", {
    configurable: true,
    value: () => ({
      width,
      height,
      top: 0,
      left: 0,
      right: width,
      bottom: height,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
  });
}

function extractRuleForEl(doc: Document, el: Element): string {
  const id = el.getAttribute("data-hdm");
  if (!id) return "";
  const css = doc.getElementById(DARK_EMAIL_STYLE_ID)?.textContent ?? "";
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`\\[data-hdm="${escaped}"\\]\\{([^}]*)\\}`).exec(css);
  return m ? m[1] : "";
}

function extractDeclColor(rule: string, prop: string): RgbaColor | null {
  const m = new RegExp(`(?:^|;)${prop}:([^;!]+)`).exec(rule);
  return m ? parseColor(m[1].trim()) : null;
}

afterEach(() => {
  clearDarkEmailCache();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

// ---------- 1. Colour math ----------

describe("OKLCH colour math", () => {
  it("parses rgb(), rgba(), modern space/slash, hex, named, transparent, and color(srgb ...)", () => {
    expect(parseColor("transparent")).toEqual({ r: 0, g: 0, b: 0, a: 0 });
    expect(parseColor("rgb(255, 128, 0)")).toEqual({ r: 255, g: 128, b: 0, a: 1 });
    expect(parseColor("rgba(10, 20, 30, 0.5)")).toEqual({ r: 10, g: 20, b: 30, a: 0.5 });
    expect(parseColor("rgb(10 20 30 / 25%)")).toEqual({ r: 10, g: 20, b: 30, a: 0.25 });
    expect(parseColor("rgb(100%, 50%, 0%)")).toEqual({ r: 255, g: 128, b: 0, a: 1 });

    expect(parseColor("#fff")).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseColor("#0f8a")).toEqual({ r: 0, g: 255, b: 136, a: 170 / 255 });
    expect(parseColor("#1f6feb")).toEqual({ r: 31, g: 111, b: 235, a: 1 });
    expect(parseColor("#1f6feb80")).toEqual({ r: 31, g: 111, b: 235, a: 128 / 255 });
    expect(parseColor("#12345")).toBeNull();

    expect(parseColor("white")).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseColor("Whitesmoke")).toEqual({ r: 245, g: 245, b: 245, a: 1 });
    expect(parseColor("rebeccapurple")).toEqual({ r: 102, g: 51, b: 153, a: 1 });
    expect(parseColor("aliceblue")).toEqual({ r: 240, g: 248, b: 255, a: 1 });

    // WebKit / Chromium color(srgb ...) parity
    expect(parseColor("color(srgb 1 0 0)")).toEqual({ r: 255, g: 0, b: 0, a: 1 });
    expect(parseColor("color(srgb 0.5 0.25 1 / 0.8)")).toEqual({ r: 128, g: 64, b: 255, a: 0.8 });
    expect(parseColor("color(srgb 0.5 0.25 1 / 50%)")).toEqual({ r: 128, g: 64, b: 255, a: 0.5 });
    expect(parseColor("color(srgb 50% 0% 100%)")).toEqual({ r: 128, g: 0, b: 255, a: 1 });
    expect(parseColor("color(srgb none 0.5 1)")).toEqual({ r: 0, g: 128, b: 255, a: 1 });
    expect(parseColor("color(srgb 1.2 -0.1 0.5)")).toEqual({ r: 255, g: 0, b: 128, a: 1 });

    expect(parseColor("")).toBeNull();
    expect(parseColor(null)).toBeNull();
    expect(parseColor("not-a-color")).toBeNull();
  });

  it("round-trips rgb -> oklch -> rgb accurately and clamps out-of-gamut chroma keeping hue", () => {
    const samples = [
      { r: 255, g: 255, b: 255 },
      { r: 0, g: 0, b: 0 },
      { r: 31, g: 111, b: 235 },
      { r: 214, g: 51, b: 108 },
      { r: 46, g: 125, b: 50 },
      { r: 194, g: 65, b: 12 },
    ];
    for (const c of samples) {
      const o = rgbToOklch(c);
      const back = oklchToRgb(o.L, o.C, o.h);
      expect(Math.abs(back.r - c.r)).toBeLessThanOrEqual(1);
      expect(Math.abs(back.g - c.g)).toBeLessThanOrEqual(1);
      expect(Math.abs(back.b - c.b)).toBeLessThanOrEqual(1);
    }

    // Out-of-gamut high chroma clamps into sRGB while preserving hue
    const clamped = oklchToRgb(0.55, 0.45, 250);
    expect(clamped.r).toBeGreaterThanOrEqual(0);
    expect(clamped.b).toBeLessThanOrEqual(255);
    expect(hueDiff(rgbToOklch(clamped).h, 250)).toBeLessThan(3);
  });

  it("computes relative luminance, WCAG contrast, and alpha compositing", () => {
    expect(relLum({ r: 0, g: 0, b: 0 })).toBeCloseTo(0, 5);
    expect(relLum({ r: 255, g: 255, b: 255 })).toBeCloseTo(1, 5);
    expect(contrast({ r: 255, g: 255, b: 255 }, { r: 0, g: 0, b: 0 })).toBeCloseTo(21, 1);
    expect(contrast({ r: 100, g: 100, b: 100 }, { r: 100, g: 100, b: 100 })).toBeCloseTo(1, 5);

    const blended = over({ r: 255, g: 0, b: 0, a: 0.5 }, { r: 0, g: 0, b: 255 });
    expect(blended).toEqual({ r: 127.5, g: 0, b: 127.5, a: 1 });
  });

  it("maps light, pastel, mid, and already-dark backgrounds by depth and hue", () => {
    const white = parseColor("#ffffff")!;
    const canvas = mapBackground(white, 0)!;
    const surface = mapBackground(white, 1)!;
    const raised = mapBackground(white, 2)!;
    expect(rgbToOklch(canvas).L).toBeLessThanOrEqual(0.25);
    expect(rgbToOklch(surface).L).toBeGreaterThan(rgbToOklch(canvas).L);
    expect(rgbToOklch(raised).L).toBeGreaterThan(rgbToOklch(surface).L);

    // Pastel pink stays a dark tint of pink (not grey, same hue within +-5 deg)
    const pastelPink = parseColor("#fbe7ef")!;
    const mappedPastel = mapBackground(pastelPink, 1)!;
    const origO = rgbToOklch(pastelPink);
    const mappedO = rgbToOklch(mappedPastel);
    expect(mappedO.L).toBeGreaterThanOrEqual(0.2);
    expect(mappedO.L).toBeLessThanOrEqual(0.35);
    expect(mappedO.C).toBeGreaterThan(0.02);
    expect(hueDiff(mappedO.h, origO.h)).toBeLessThan(5);

    // Mid tone maps to dark mid surface
    const midBlue = parseColor("#6b8ec9")!;
    const mappedMid = mapBackground(midBlue, 1)!;
    expect(rgbToOklch(mappedMid).L).toBeLessThan(0.45);
    expect(hueDiff(rgbToOklch(mappedMid).h, rgbToOklch(midBlue).h)).toBeLessThan(5);

    // Already dark returns null
    expect(mapBackground(parseColor("#181a1f")!, 0)).toBeNull();
  });

  it("maps brand buttons preserving hue, neutral light buttons, and lifts low-contrast dark buttons", () => {
    const darkSurface = parseColor(DEFAULT_TARGETS.surface)!;

    // Brand blue button keeps hue within +-5 deg
    const brandBlue = parseColor("#1f6feb")!;
    const mappedBrand = mapButton(brandBlue, darkSurface)!;
    expect(mappedBrand.lifted).toBeFalsy();
    expect(hueDiff(rgbToOklch(mappedBrand).h, rgbToOklch(brandBlue).h)).toBeLessThan(5);
    expect(rgbToOklch(mappedBrand).L).toBeGreaterThanOrEqual(0.45);
    expect(rgbToOklch(mappedBrand).L).toBeLessThanOrEqual(0.65);

    // Neutral light button maps to raised neutral grey
    const lightBtn = parseColor("#ffffff")!;
    const mappedNeutral = mapButton(lightBtn, darkSurface)!;
    expect(rgbToOklch(mappedNeutral).L).toBeCloseTo(0.36, 1);

    // Near-black button on dark surface (contrast < 1.6) is lifted
    const nearBlack = parseColor("#111827")!;
    expect(contrast(nearBlack, darkSurface)).toBeLessThan(1.6);
    const liftedBtn = mapButton(nearBlack, darkSurface)!;
    expect(liftedBtn.lifted).toBe(true);
    expect(rgbToOklch(liftedBtn).L).toBeGreaterThanOrEqual(0.33);
    expect(contrast(liftedBtn, darkSurface)).toBeGreaterThan(1.6);

    // Dark button with contrast >= 1.6 against dark surface stays untouched
    const midDarkGreen = parseColor("#2a6f3f")!;
    if (contrast(midDarkGreen, darkSurface) >= 1.6 && rgbToOklch(midDarkGreen).L < 0.5) {
      expect(mapButton(midDarkGreen, darkSurface)).toBeNull();
    }
  });

  it("keeps panel separation in the same direction (lighter stays lighter, darker stays darker)", () => {
    const gutterOrig = parseColor("#f4f4f2")!;
    const cardOrig = parseColor("#ffffff")!;
    const footerOrig = parseColor("#eeeeee")!;

    expect(sepTarget(cardOrig, cardOrig)).toBe(0);
    expect(sepTarget(cardOrig, gutterOrig)).toBeGreaterThanOrEqual(0.03);

    const behindCanvas = parseColor(DEFAULT_TARGETS.canvas)!;
    const mappedCard = mapBackground(cardOrig, 0)!;
    const sepCard = keepSeparation(mappedCard, behindCanvas, cardOrig, gutterOrig);
    expect(rgbToOklch(sepCard).L).toBeGreaterThan(rgbToOklch(behindCanvas).L + 0.025);

    // Footer was darker than white card -> must remain darker than mapped card
    const mappedCardSurface = parseColor(DEFAULT_TARGETS.surface)!;
    const mappedFooter = mapBackground(footerOrig, 2)!; // depth 2 would default to lighter raised
    const sepFooter = keepSeparation(mappedFooter, mappedCardSurface, footerOrig, cardOrig);
    expect(rgbToOklch(sepFooter).L).toBeLessThan(rgbToOklch(mappedCardSurface).L - 0.02);

    // Direct separated() call
    const nudged = separated(mappedCardSurface, mappedCardSurface, 0.05, 1);
    expect(rgbToOklch(nudged).L).toBeGreaterThan(rgbToOklch(mappedCardSurface).L + 0.04);
  });

  it("lifts coloured text to meet AA contrast while preserving hue within +-5 deg", () => {
    const bg = parseColor(DEFAULT_TARGETS.surface)!;
    const brandColors = ["#c2410c", "#1f3a5f", "#2e7d32", "#9a3412", "#6b2d5b", "#b5651d"];
    for (const hexStr of brandColors) {
      const orig = parseColor(hexStr)!;
      const lifted = ensureContrast(orig, bg, 4.5, true)!;
      expect(lifted).not.toBeNull();
      expect(contrast(lifted, bg)).toBeGreaterThanOrEqual(4.5);
      expect(hueDiff(rgbToOklch(lifted).h, rgbToOklch(orig).h)).toBeLessThanOrEqual(5);
    }

    // Already passing text returns null
    expect(ensureContrast(parseColor("#ffffff")!, bg, 4.5, true)).toBeNull();
  });
});

// ---------- 2. Dark support detection ----------

describe("detectDarkSupport", () => {
  it("detects meta color-scheme and supported-color-schemes (both attribute orders)", () => {
    expect(detectDarkSupport('<meta name="color-scheme" content="light dark">')).toEqual({
      supported: true,
      via: "meta color-scheme",
    });
    expect(
      detectDarkSupport('<meta content="dark light" name="supported-color-schemes">'),
    ).toEqual({
      supported: true,
      via: "meta supported-color-schemes",
    });
  });

  it("rejects light only in meta and CSS color-scheme", () => {
    expect(detectDarkSupport('<meta name="color-scheme" content="light only">')).toEqual({
      supported: false,
      via: null,
    });
    expect(detectDarkSupport("<style>:root { color-scheme: light only; }</style>")).toEqual({
      supported: false,
      via: null,
    });
  });

  it("detects @media (prefers-color-scheme: dark) and CSS color-scheme property", () => {
    expect(
      detectDarkSupport("<style>@media (prefers-color-scheme: dark) { body { background: #111 } }</style>"),
    ).toEqual({
      supported: true,
      via: "@media prefers-color-scheme: dark",
    });
    expect(detectDarkSupport("<style>:root { color-scheme: light dark; }</style>")).toEqual({
      supported: true,
      via: "color-scheme property",
    });
  });

  it("returns false for Outlook-only [data-ogsc]/[data-ogsb] hooks and plain light emails", () => {
    expect(detectDarkSupport("<style>[data-ogsc] .txt { color: #fff; } [data-ogsb] .bg { background: #000; }</style>")).toEqual({
      supported: false,
      via: null,
    });
    expect(detectDarkSupport("<html><body bgcolor='#ffffff'><p>Hello</p></body></html>")).toEqual({
      supported: false,
      via: null,
    });
  });
});

// ---------- 3. Authored dark media query control ----------

describe("forceAuthoredDark and showAuthoredLight", () => {
  it("rewrites dark/light media rules, switches them off in showAuthoredLight, and supports repeated toggles", () => {
    const doc = makeDoc(`<!doctype html><html><head><style>
      body { background: #ffffff; color: #111111; }
      @media (prefers-color-scheme: dark) { body { background: #0f1419; color: #e6edf3; } }
      @media (prefers-color-scheme: light) { .banner { background: #fafafa; } }
    </style></head><body><div class="banner">Hi</div></body></html>`);

    const sheet = doc.styleSheets[0];
    const darkRule = sheet.cssRules[1] as CSSMediaRule;
    const lightRule = sheet.cssRules[2] as CSSMediaRule;

    const changed = forceAuthoredDark(doc);
    expect(changed).toBe(2);
    expect(darkRule.media.mediaText).toBe("all");
    expect(lightRule.media.mediaText).toBe("not all");
    expect(doc.documentElement.style.getPropertyValue("color-scheme")).toBe("dark");

    // Toggle to original light
    showAuthoredLight(doc);
    expect(darkRule.media.mediaText).toBe("not all");
    expect(lightRule.media.mediaText).toContain("prefers-color-scheme: light");
    expect(doc.documentElement.style.getPropertyValue("color-scheme")).toBe("light");

    // Toggle BACK to authored dark (WeakMap preserved original media text)
    const changedAgain = forceAuthoredDark(doc);
    expect(changedAgain).toBe(2);
    expect(darkRule.media.mediaText).toBe("all");
    expect(lightRule.media.mediaText).toBe("not all");
    expect(doc.documentElement.style.getPropertyValue("color-scheme")).toBe("dark");

    // Restore completely
    restoreAuthoredMedia(doc);
    expect(darkRule.media.mediaText).toContain("prefers-color-scheme: dark");
    expect(lightRule.media.mediaText).toContain("prefers-color-scheme: light");
    expect(doc.documentElement.style.getPropertyValue("color-scheme")).toBe("");
  });
});

// ---------- 4. analyze & pageLightness ----------

describe("analyze and pageLightness", () => {
  it("detects light vs already-dark emails with and without layout rects", () => {
    const lightDoc = makeDoc('<html><body style="background:#ffffff"><p>Hello</p></body></html>');
    expect(pageLightness(lightDoc)).toBeGreaterThan(0.95);
    expect(analyze(lightDoc).alreadyDark).toBe(false);

    const darkDoc = makeDoc('<html><body style="background:#101216;color:#eee"><p>Dark</p></body></html>');
    expect(pageLightness(darkDoc)).toBeLessThan(0.5);
    expect(analyze(darkDoc).alreadyDark).toBe(true);
  });

  it("uses area-weighted geometry for dark wrappers and image-heavy detection", () => {
    const doc = makeDoc(
      '<html><body style="background:#ffffff"><div id="wrap" style="background:#14171c"><img id="pic" src="data:image/png;base64,AA=="></div></body></html>',
    );
    mockRect(doc.documentElement, 600, 800);
    mockRect(doc.body, 600, 800);
    const wrap = doc.getElementById("wrap")!;
    const pic = doc.getElementById("pic")!;
    mockRect(wrap, 600, 800);
    mockRect(pic, 580, 600);

    expect(pageLightness(doc)).toBeLessThan(0.3);
    const info = analyze(doc);
    expect(info.imageHeavy).toBe(true);
  });
});

// ---------- 5. adapt() engine behaviours ----------

describe("adapt()", () => {
  it("batches all getComputedStyle reads BEFORE any DOM writes", () => {
    const doc = makeDoc(`<html><body style="background:#ffffff;color:#222222">
      <div style="background:#f4f4f2;border:1px solid #cccccc"><p style="color:#444444">Hello</p></div>
    </body></html>`);

    const win = doc.defaultView!;
    let writeStarted = false;
    let readsAfterWrite = 0;

    const origGetCS = win.getComputedStyle.bind(win);
    vi.spyOn(win, "getComputedStyle").mockImplementation((el, pseudo) => {
      if (writeStarted) readsAfterWrite += 1;
      return origGetCS(el, pseudo);
    });

    const origSetAttr = win.Element.prototype.setAttribute;
    vi.spyOn(win.Element.prototype, "setAttribute").mockImplementation(function (
      this: Element,
      name: string,
      value: string,
    ) {
      if (name === "data-hdm" || name === "data-hdm-bgimg" || name === "data-hearth-dark") {
        writeStarted = true;
      }
      return origSetAttr.call(this, name, value);
    });

    const stats = adapt(doc);
    expect(stats.rules).toBeGreaterThan(0);
    expect(writeStarted).toBe(true);
    expect(readsAfterWrite).toBe(0);
  });

  it("adapts bgcolor attributes, tables, gradients (including color(srgb)), borders, and bulletproof buttons", () => {
    const doc = makeDoc(`<html><body bgcolor="#f2f2f2">
      <table bgcolor="#ffffff">
        <tr>
          <td id="grad" style="background-image:linear-gradient(135deg, #f9d5e5, color(srgb 0.89 0.84 0.97))">
            <p id="txt" style="color:#4a2c3a">Gradient heading</p>
          </td>
        </tr>
        <tr>
          <td id="bordered" style="border-top:1px solid #d5dde5;border-bottom:1px solid #222222;border-left:1px solid #f4a460">Cell</td>
        </tr>
        <tr>
          <td id="bp-btn" bgcolor="#2e7d32"><a id="bp-link" href="https://example.com" style="display:inline-block;padding:11px 20px;color:#ffffff">Track order</a></td>
        </tr>
        <tr>
          <td><a id="dark-btn" href="https://example.com" style="display:inline-block;background:#111827;color:#ffffff;padding:12px 20px">Verify</a></td>
        </tr>
      </table>
    </body></html>`);

    const stats = adapt(doc);
    expect(stats.gradients).toBe(1);
    expect(stats.buttons).toBeGreaterThanOrEqual(2);
    expect(stats.borders).toBeGreaterThanOrEqual(3);

    // Canvas is dark (L <= 0.25)
    expect(rgbToOklch(parseColor(stats.canvas)!).L).toBeLessThanOrEqual(0.25);

    // Gradient stops were rewritten to dark tints
    const gradRule = extractRuleForEl(doc, doc.getElementById("grad")!);
    expect(gradRule).toContain("background-image:linear-gradient");
    expect(gradRule).not.toContain("#f9d5e5");

    // Borders remapped (light grey -> border token, dark grey -> #4a505b, light chromatic -> L ~ 0.55)
    const borderRule = extractRuleForEl(doc, doc.getElementById("bordered")!);
    expect(borderRule).toContain("border-top-color:rgb(52,57,65)");
    expect(borderRule).toContain("border-bottom-color:rgb(74,80,91)");
    const leftBorder = extractDeclColor(borderRule, "border-left-color")!;
    expect(leftBorder).not.toBeNull();
    expect(rgbToOklch(leftBorder).L).toBeCloseTo(0.55, 1);

    // Bulletproof green button preserves green hue within +-5 deg
    const bpRule = extractRuleForEl(doc, doc.getElementById("bp-btn")!);
    const bpColor = extractDeclColor(bpRule, "background-color")!;
    expect(bpColor).not.toBeNull();
    expect(hueDiff(rgbToOklch(bpColor).h, rgbToOklch(parseColor("#2e7d32")!).h)).toBeLessThan(5);

    // Near-black button lifted with inset hairline
    const darkBtnRule = extractRuleForEl(doc, doc.getElementById("dark-btn")!);
    expect(darkBtnRule).toContain("box-shadow:inset 0 0 0 1px rgba(235,240,248,0.22)");
  });

  it("leaves url() background images and text over them untouched", () => {
    const doc = makeDoc(`<html><body style="background:#ffffff">
      <div id="hero" style="background-image:url(data:image/png;base64,AA==);background-color:#ffffff">
        <p id="over-text" style="color:#111111">Caption over photo</p>
      </div>
      <p id="normal-text" style="color:#111111">Normal paragraph</p>
    </body></html>`);

    adapt(doc);
    const hero = doc.getElementById("hero")!;
    const overText = doc.getElementById("over-text")!;
    const normalText = doc.getElementById("normal-text")!;

    expect(hero.getAttribute("data-hdm-bgimg")).toBe("1");
    expect(extractRuleForEl(doc, hero)).not.toContain("background-color");
    expect(extractRuleForEl(doc, overText)).toBe("");
    expect(extractRuleForEl(doc, normalText)).toContain("color:");
  });

  it("maps blue/indigo links to link token and respects large-text 3:1 vs normal 4.5:1 contrast", () => {
    const doc = makeDoc(`<html><body style="background:#ffffff">
      <p><a id="blue-link" href="https://example.com" style="color:#1f6feb">Blue link</a></p>
      <p><a id="orange-link" href="https://example.com" style="color:#9a3412">Orange link</a></p>
      <h1 id="large-heading" style="font-size:28px;color:#555555">Large heading</h1>
      <p id="bold-large" style="font-size:19px;font-weight:bold;color:#666666">Bold large</p>
    </body></html>`);

    adapt(doc);
    const canvas = parseColor(DEFAULT_TARGETS.canvas)!;

    const blueLinkColor = extractDeclColor(extractRuleForEl(doc, doc.getElementById("blue-link")!), "color")!;
    expect(blueLinkColor).toEqual(parseColor(DEFAULT_TARGETS.link));

    const orangeLinkColor = extractDeclColor(extractRuleForEl(doc, doc.getElementById("orange-link")!), "color")!;
    expect(contrast(orangeLinkColor, canvas)).toBeGreaterThanOrEqual(4.5);
    expect(hueDiff(rgbToOklch(orangeLinkColor).h, rgbToOklch(parseColor("#9a3412")!).h)).toBeLessThan(5);

    const largeColor = extractDeclColor(extractRuleForEl(doc, doc.getElementById("large-heading")!), "color")!;
    expect(contrast(largeColor, canvas)).toBeGreaterThanOrEqual(3.0);

    const boldLargeColor = extractDeclColor(extractRuleForEl(doc, doc.getElementById("bold-large")!), "color")!;
    expect(contrast(boldLargeColor, canvas)).toBeGreaterThanOrEqual(3.0);
  });

  it("gives transparent dark inline logos a light rounded chip and never inspects remote images", () => {
    const doc = makeDoc(`<html><body style="background:#ffffff">
      <img id="dark-logo" src="data:image/png;base64,iVBORw0KGgo=" alt="Logo">
      <img id="opaque-photo" src="data:image/png;base64,iVBORw0KGgo=" alt="Photo">
      <img id="light-logo" src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" alt="Light">
      <img id="remote-logo" src="https://cdn.example.com/logo.png" alt="Remote">
    </body></html>`);

    const darkLogo = doc.getElementById("dark-logo") as HTMLImageElement;
    const opaquePhoto = doc.getElementById("opaque-photo") as HTMLImageElement;
    const lightLogo = doc.getElementById("light-logo") as HTMLImageElement;
    const remoteLogo = doc.getElementById("remote-logo") as HTMLImageElement;

    mockRect(darkLogo, 180, 40);
    mockRect(opaquePhoto, 200, 120);
    mockRect(lightLogo, 140, 36);
    mockRect(remoteLogo, 180, 40);

    const drawSpy = vi.fn();
    let lastDrawn: HTMLImageElement | null = null;

    const origCreateElement = doc.createElement.bind(doc);
    vi.spyOn(doc, "createElement").mockImplementation(((tagName: string) => {
      const el = origCreateElement(tagName);
      if (tagName.toLowerCase() === "canvas") {
        (el as HTMLCanvasElement).getContext = (() => ({
          drawImage: (img: HTMLImageElement) => {
            lastDrawn = img;
            drawSpy(img);
          },
          getImageData: () => {
            const pixels = new Uint8ClampedArray(32 * 32 * 4);
            for (let i = 0; i < 32 * 32; i += 1) {
              const o = i * 4;
              if (lastDrawn === darkLogo) {
                // 60% transparent, 40% near-black
                if (i < 614) {
                  pixels[o + 3] = 0;
                } else {
                  pixels[o] = 20;
                  pixels[o + 1] = 22;
                  pixels[o + 2] = 26;
                  pixels[o + 3] = 255;
                }
              } else if (lastDrawn === opaquePhoto) {
                // 0% transparent, dark photo
                pixels[o] = 15;
                pixels[o + 1] = 15;
                pixels[o + 2] = 15;
                pixels[o + 3] = 255;
              } else {
                // 60% transparent, white logo
                if (i < 614) {
                  pixels[o + 3] = 0;
                } else {
                  pixels[o] = 240;
                  pixels[o + 1] = 240;
                  pixels[o + 2] = 240;
                  pixels[o + 3] = 255;
                }
              }
            }
            return { data: pixels };
          },
        })) as unknown as HTMLCanvasElement["getContext"];
      }
      return el;
    }) as typeof doc.createElement);

    const stats = adapt(doc);
    expect(stats.chips).toBe(1);

    // Dark transparent inline logo got light rounded chip
    const chipRule = extractRuleForEl(doc, darkLogo);
    expect(chipRule).toContain("background:#eceef1 !important");
    expect(chipRule).toContain("border-radius:6px !important");
    expect(chipRule).toContain("padding:4px 8px !important");

    // Opaque photo and light logo did NOT get chips
    expect(extractRuleForEl(doc, opaquePhoto)).toBe("");
    expect(extractRuleForEl(doc, lightLogo)).toBe("");

    // Remote image was NEVER drawn to canvas or given a chip
    expect(drawSpy).not.toHaveBeenCalledWith(remoteLogo);
    expect(extractRuleForEl(doc, remoteLogo)).toBe("");
  });

  it("supports dimImages without ever inverting images", () => {
    const doc = makeDoc('<html><body style="background:#ffffff"><img src="data:image/png;base64,AA=="></body></html>');

    adapt(doc, { dimImages: false });
    const cssOff = doc.getElementById(DARK_EMAIL_STYLE_ID)?.textContent ?? "";
    expect(cssOff).not.toContain("brightness(0.92)");
    expect(cssOff).not.toContain("invert");

    adapt(doc, { dimImages: true });
    const cssOn = doc.getElementById(DARK_EMAIL_STYLE_ID)?.textContent ?? "";
    expect(cssOn).toContain("img{filter:brightness(0.92) !important;}");
    expect(cssOn).not.toContain("invert");
  });

  it("rolls back completely via remove(doc) if an error throws mid-adaptation", () => {
    const doc = makeDoc('<html><body style="background:#ffffff"><p style="color:#222">Text</p></body></html>');
    const win = doc.defaultView!;
    vi.spyOn(win, "getComputedStyle").mockImplementation(() => {
      throw new Error("Simulated style error");
    });

    const stats = adapt(doc);
    expect(stats.aborted).toBe(true);
    expect(doc.getElementById(DARK_EMAIL_STYLE_ID)).toBeNull();
    expect(doc.documentElement.hasAttribute("data-hearth-dark")).toBe(false);
    expect(doc.querySelectorAll("[data-hdm], [data-hdm-bgimg]").length).toBe(0);
  });

  it("keeps state isolated across concurrent documents (no shared globals)", () => {
    const docA = makeDoc('<html><body style="background:#ffffff"><div id="a" style="background:#fbe7ef"><p>A</p></div></body></html>');
    const docB = makeDoc('<html><body style="background:#f2f2f2"><div id="b" style="background:#e1f5ec"><p>B</p></div></body></html>');

    const statsA = adapt(docA);
    const statsB = adapt(docB);
    expect(statsA.backgrounds).toBeGreaterThan(0);
    expect(statsB.backgrounds).toBeGreaterThan(0);

    const aColor = extractDeclColor(extractRuleForEl(docA, docA.getElementById("a")!), "background-color")!;
    const bColor = extractDeclColor(extractRuleForEl(docB, docB.getElementById("b")!), "background-color")!;
    expect(hueDiff(rgbToOklch(aColor).h, rgbToOklch(parseColor("#fbe7ef")!).h)).toBeLessThan(5);
    expect(hueDiff(rgbToOklch(bColor).h, rgbToOklch(parseColor("#e1f5ec")!).h)).toBeLessThan(5);
  });
});

// ---------- 6. Large emails & adaptAsync ----------

describe("adaptAsync large email chunking and budget cap", () => {
  it("adapts > 5,000 elements in chunks via requestIdleCallback/setTimeout when within budget", async () => {
    const items = Array.from({ length: 5020 }, (_, i) => `<span style="color:#222">Item ${i}</span>`).join("");
    const doc = makeDoc(`<html><body style="background:#ffffff">${items}</body></html>`);

    const stats = await adaptAsync(doc, { chunkSize: 1500, budgetMs: 5000 });
    expect(stats.aborted).toBeFalsy();
    expect(stats.elements).toBeGreaterThan(5000);
    expect(doc.getElementById(DARK_EMAIL_STYLE_ID)).not.toBeNull();
  });

  it("aborts and rolls back cleanly when budget cap is exceeded on > 5,000 elements", async () => {
    const items = Array.from({ length: 5010 }, () => "<span>x</span>").join("");
    const doc = makeDoc(`<html><body style="background:#ffffff">${items}</body></html>`);

    let fakeNow = 0;
    vi.spyOn(performance, "now").mockImplementation(() => {
      fakeNow += 60;
      return fakeNow;
    });

    const stats = await adaptAsync(doc, { chunkSize: 1000, budgetMs: 150 });
    expect(stats.aborted).toBe(true);
    expect(doc.getElementById(DARK_EMAIL_STYLE_ID)).toBeNull();
    expect(doc.querySelectorAll("[data-hdm]").length).toBe(0);
  });
});

// ---------- 7. LRU Cache ----------

describe("LRU cache", () => {
  it("applies cached stylesheet and data-hdm marks without calling getComputedStyle", () => {
    const rawHtml = '<html><body style="background:#ffffff"><div style="background:#f7f3ec"><p style="color:#333">Cached</p></div></body></html>';
    const cacheKey = { messageId: "msg-1", rawHtml, remoteImagesLoaded: false, dimImages: false };

    const doc1 = makeDoc(rawHtml);
    const first = adapt(doc1, { cacheKey });
    expect(first.fromCache).toBeFalsy();
    expect(getDarkEmailCacheSize()).toBe(1);

    const doc2 = makeDoc(rawHtml);
    const spy = vi.spyOn(doc2.defaultView!, "getComputedStyle");
    const second = adapt(doc2, { cacheKey });
    expect(second.fromCache).toBe(true);
    expect(spy).not.toHaveBeenCalled();
    expect(doc2.getElementById(DARK_EMAIL_STYLE_ID)?.textContent).toBe(
      doc1.getElementById(DARK_EMAIL_STYLE_ID)?.textContent,
    );
    expect(doc2.querySelectorAll("[data-hdm]").length).toBe(
      doc1.querySelectorAll("[data-hdm]").length,
    );
  });

  it("evicts least-recently-used entries at 200-entry cap and invalidates on key changes", () => {
    const html = '<html><body style="background:#ffffff"><p style="color:#222">Test</p></body></html>';
    const doc = makeDoc(html);

    for (let i = 0; i < MAX_CACHE_ENTRIES; i += 1) {
      adapt(doc, { cacheKey: { messageId: `m-${i}`, rawHtml: html } });
    }
    expect(getDarkEmailCacheSize()).toBe(MAX_CACHE_ENTRIES);

    // Touch m-0 so m-1 becomes LRU
    const hit0 = adapt(doc, { cacheKey: { messageId: "m-0", rawHtml: html } });
    expect(hit0.fromCache).toBe(true);

    // Insert 201st entry -> evicts m-1, keeps m-0
    adapt(doc, { cacheKey: { messageId: "m-new", rawHtml: html } });
    expect(getDarkEmailCacheSize()).toBe(MAX_CACHE_ENTRIES);

    const stillHit0 = adapt(doc, { cacheKey: { messageId: "m-0", rawHtml: html } });
    expect(stillHit0.fromCache).toBe(true);

    const miss1 = adapt(doc, { cacheKey: { messageId: "m-1", rawHtml: html } });
    expect(miss1.fromCache).toBeFalsy();

    // Key changes invalidate cache
    expect(
      buildDarkEmailCacheKey({ messageId: "a", rawHtml: html, dimImages: false }),
    ).not.toBe(
      buildDarkEmailCacheKey({ messageId: "a", rawHtml: html, dimImages: true }),
    );
    expect(
      buildDarkEmailCacheKey({ messageId: "a", rawHtml: html, targets: { canvas: "#111111" } }),
    ).not.toBe(
      buildDarkEmailCacheKey({ messageId: "a", rawHtml: html, targets: { canvas: "#222222" } }),
    );

    clearDarkEmailCache();
    expect(getDarkEmailCacheSize()).toBe(0);
  });
});

// ---------- 8. High-level helpers: applyDarkEmail & setOriginalView ----------

describe("applyDarkEmail and setOriginalView", () => {
  const lightHtml = '<html><body style="background:#ffffff;color:#222"><p>Hello from sender@example.com</p></body></html>';
  const darkAwareHtml = `<!doctype html><html><head>
    <meta name="color-scheme" content="light dark">
    <style>
      body { background: #ffffff; color: #1f2328; }
      @media (prefers-color-scheme: dark) { body { background: #0f1419 !important; color: #e6edf3 !important; } }
    </style>
  </head><body><p>Dark aware newsletter</p></body></html>`;

  it("leaves light mode, off mode, plain text, and already-dark emails unadapted with canToggle=false", () => {
    const doc = makeDoc(lightHtml);

    // Adapt first in dark mode, then switch to light -> must strip everything cleanly (AC #2, #33)
    const darkRes = applyDarkEmail(doc, { rawHtml: lightHtml, theme: "dark", mode: "needed" });
    expect(darkRes.state).toBe("adapted");
    expect(darkRes.canvas).toBe("dark");
    expect(darkRes.canToggle).toBe(true);

    const lightRes = applyDarkEmail(doc, { rawHtml: lightHtml, theme: "light", mode: "needed" });
    expect(lightRes).toEqual({ state: "light", canvas: "light", canToggle: false, authoredDark: false });
    expect(doc.getElementById(DARK_EMAIL_STYLE_ID)).toBeNull();
    expect(doc.querySelectorAll("[data-hdm]").length).toBe(0);

    const offRes = applyDarkEmail(doc, { rawHtml: lightHtml, theme: "dark", mode: "off" });
    expect(offRes).toEqual({ state: "off", canvas: "light", canToggle: false, authoredDark: false });

    const plainRes = applyDarkEmail(doc, { rawHtml: lightHtml, theme: "dark", mode: "needed", isPlainText: true });
    expect(plainRes).toEqual({ state: "plain", canvas: "light", canToggle: false, authoredDark: false });

    const alreadyDarkDoc = makeDoc('<html><body style="background:#12151a;color:#eee"><p>Dark</p></body></html>');
    const alreadyRes = applyDarkEmail(alreadyDarkDoc, {
      rawHtml: '<html><body style="background:#12151a;color:#eee"><p>Dark</p></body></html>',
      theme: "dark",
      mode: "needed",
    });
    expect(alreadyRes).toEqual({
      state: "already-dark",
      canvas: "sender-dark",
      canToggle: false,
      authoredDark: false,
    });
  });

  it("uses authored dark when mode='needed' and email actually darkens, falls back to adapt when still light, and forces adapt when mode='always'", () => {
    const doc = makeDoc(darkAwareHtml);
    const neededRes = applyDarkEmail(doc, { rawHtml: darkAwareHtml, theme: "dark", mode: "needed" });
    expect(neededRes.state).toBe("authored");
    expect(neededRes.canvas).toBe("sender-dark");
    expect(neededRes.canToggle).toBe(true);
    expect(neededRes.authoredDark).toBe(true);
    expect(doc.getElementById(DARK_EMAIL_STYLE_ID)).toBeNull();

    // Toggle authored dark -> original -> back to authored dark in place
    const origRes = setOriginalView(doc, true, neededRes);
    expect(origRes.state).toBe("original");
    expect(origRes.canvas).toBe("light");
    expect(doc.documentElement.style.getPropertyValue("color-scheme")).toBe("light");

    const backRes = setOriginalView(doc, false, origRes);
    expect(backRes.state).toBe("authored");
    expect(backRes.canvas).toBe("sender-dark");
    expect(doc.documentElement.style.getPropertyValue("color-scheme")).toBe("dark");

    // Mode "always" redraws dark-aware email on Hearth surfaces (AC #7)
    const alwaysRes = applyDarkEmail(doc, { rawHtml: darkAwareHtml, theme: "dark", mode: "always" });
    expect(alwaysRes.state).toBe("adapted");
    expect(alwaysRes.canvas).toBe("dark");
    expect(alwaysRes.authoredDark).toBe(false);
    expect(doc.getElementById(DARK_EMAIL_STYLE_ID)).not.toBeNull();

    // Declared dark support but still light (L >= 0.7) -> adapted (AC #6)
    const fakeDarkHtml =
      '<html><head><meta name="color-scheme" content="light dark"></head><body style="background:#ffffff"><p style="color:#222">Still white</p></body></html>';
    const fakeDoc = makeDoc(fakeDarkHtml);
    const fakeRes = applyDarkEmail(fakeDoc, { rawHtml: fakeDarkHtml, theme: "dark", mode: "needed" });
    expect(fakeRes.state).toBe("adapted");
    expect(fakeRes.authoredDark).toBe(false);

    // AC #6: dark media rule WITHOUT !important overridden by inline <body style="background:#ffffff">
    // Must adapt in BOTH headless (rawBodyArea === 0) and real-browser layout (rawBodyArea > 0).
    const overriddenDarkHtml = `<!doctype html><html><head>
      <meta name="color-scheme" content="light dark">
      <style>@media (prefers-color-scheme: dark) { body { background: #14161a; color: #eee; } }</style>
    </head><body style="background:#ffffff;color:#222"><p>Stays white in real browsers</p></body></html>`;

    const headlessDoc = makeDoc(overriddenDarkHtml);
    const headlessRes = applyDarkEmail(headlessDoc, {
      rawHtml: overriddenDarkHtml,
      theme: "dark",
      mode: "needed",
    });
    expect(headlessRes.state).toBe("adapted");
    expect(headlessRes.authoredDark).toBe(false);

    const browserLayoutDoc = makeDoc(overriddenDarkHtml);
    mockRect(browserLayoutDoc.documentElement, 600, 800);
    mockRect(browserLayoutDoc.body, 600, 800);
    const browserLayoutRes = applyDarkEmail(browserLayoutDoc, {
      rawHtml: overriddenDarkHtml,
      theme: "dark",
      mode: "needed",
    });
    expect(browserLayoutRes.state).toBe("adapted");
    expect(browserLayoutRes.authoredDark).toBe(false);
  });

  it("applies cached adaptation via applyDarkEmail and applyDarkEmailAsync with zero getComputedStyle calls (AC #30)", async () => {
    const html =
      '<html><body style="background:#ffffff"><div style="background:#f7f3ec"><p style="color:#333">Reopened message</p></div></body></html>';
    const doc1 = makeDoc(html);
    const first = applyDarkEmail(doc1, {
      rawHtml: html,
      theme: "dark",
      mode: "needed",
      messageId: "reopen-1",
    });
    expect(first.state).toBe("adapted");
    expect(first.fromCache).toBeFalsy();

    // Reopen in a fresh iframe document via applyDarkEmail: 0 getComputedStyle & 0 getBoundingClientRect calls
    const doc2 = makeDoc(html);
    const csSpy = vi.spyOn(doc2.defaultView!, "getComputedStyle");
    const rectSpy = vi.spyOn(doc2.body, "getBoundingClientRect");
    const second = applyDarkEmail(doc2, {
      rawHtml: html,
      theme: "dark",
      mode: "needed",
      messageId: "reopen-1",
    });
    expect(second.state).toBe("adapted");
    expect(second.fromCache).toBe(true);
    expect(csSpy).not.toHaveBeenCalled();
    expect(rectSpy).not.toHaveBeenCalled();
    expect(doc2.getElementById(DARK_EMAIL_STYLE_ID)?.textContent).toBe(
      doc1.getElementById(DARK_EMAIL_STYLE_ID)?.textContent,
    );

    // Reopen via applyDarkEmailAsync: also 0 getComputedStyle calls
    const doc3 = makeDoc(html);
    const csSpy3 = vi.spyOn(doc3.defaultView!, "getComputedStyle");
    const third = await applyDarkEmailAsync(doc3, {
      rawHtml: html,
      theme: "dark",
      mode: "needed",
      messageId: "reopen-1",
    });
    expect(third.state).toBe("adapted");
    expect(third.fromCache).toBe(true);
    expect(csSpy3).not.toHaveBeenCalled();

    // Switching mode ("always" vs "needed") does not collide on a dark-aware message
    const docDark = makeDoc(darkAwareHtml);
    const alwaysRes = applyDarkEmail(docDark, {
      rawHtml: darkAwareHtml,
      theme: "dark",
      mode: "always",
      messageId: "dark-mode-switch",
    });
    expect(alwaysRes.state).toBe("adapted");

    const docDark2 = makeDoc(darkAwareHtml);
    const neededRes = applyDarkEmail(docDark2, {
      rawHtml: darkAwareHtml,
      theme: "dark",
      mode: "needed",
      messageId: "dark-mode-switch",
    });
    expect(neededRes.state).toBe("authored");
  });

  it("refreshes stale cache when bypassCache is true (e.g. after async inline logo decode) and caches the updated chip", () => {
    const html =
      '<html><body style="background:#ffffff"><img id="logo" src="data:image/png;base64,iVBORw0KGgo=" alt="Logo"><p style="color:#222">Hello</p></body></html>';
    const doc = makeDoc(html);
    const logo = doc.getElementById("logo") as HTMLImageElement;

    const origCreateElement = doc.createElement.bind(doc);
    vi.spyOn(doc, "createElement").mockImplementation(((tagName: string) => {
      const el = origCreateElement(tagName);
      if (tagName.toLowerCase() === "canvas") {
        (el as HTMLCanvasElement).getContext = (() => ({
          drawImage: () => {},
          getImageData: () => {
            const pixels = new Uint8ClampedArray(32 * 32 * 4);
            for (let i = 0; i < 32 * 32; i += 1) {
              const o = i * 4;
              if (i < 614) {
                pixels[o + 3] = 0;
              } else {
                pixels[o] = 20;
                pixels[o + 1] = 22;
                pixels[o + 2] = 26;
                pixels[o + 3] = 255;
              }
            }
            return { data: pixels };
          },
        })) as unknown as HTMLCanvasElement["getContext"];
      }
      return el;
    }) as typeof doc.createElement);

    // 1. Before image decodes (rect is 0x0): cached without logo chip
    mockRect(logo, 0, 0);
    const initial = applyDarkEmail(doc, {
      rawHtml: html,
      theme: "dark",
      mode: "needed",
      messageId: "logo-decode-1",
    });
    expect(initial.state).toBe("adapted");
    expect(initial.fromCache).toBeFalsy();
    expect(extractRuleForEl(doc, logo)).toBe("");

    // 2. Image finishes decoding (180x40): re-run with bypassCache: true refreshes chip & cache
    mockRect(logo, 180, 40);
    const refreshed = applyDarkEmail(doc, {
      rawHtml: html,
      theme: "dark",
      mode: "needed",
      messageId: "logo-decode-1",
      bypassCache: true,
    });
    expect(refreshed.state).toBe("adapted");
    expect(refreshed.fromCache).toBeFalsy();
    expect(extractRuleForEl(doc, logo)).toContain("background:#eceef1 !important");

    // 3. Subsequent reopen hits updated cache WITH the logo chip and zero getComputedStyle calls
    const docReopen = makeDoc(html);
    const csSpy = vi.spyOn(docReopen.defaultView!, "getComputedStyle");
    const reopened = applyDarkEmail(docReopen, {
      rawHtml: html,
      theme: "dark",
      mode: "needed",
      messageId: "logo-decode-1",
    });
    expect(reopened.state).toBe("adapted");
    expect(reopened.fromCache).toBe(true);
    expect(csSpy).not.toHaveBeenCalled();
    expect(extractRuleForEl(docReopen, docReopen.getElementById("logo")!)).toContain(
      "background:#eceef1 !important",
    );
  });

  it("toggles adapted emails between dark and original in place via setOriginalView / setEnabled", () => {
    const doc = makeDoc(lightHtml);
    const adaptedRes = applyDarkEmail(doc, { rawHtml: lightHtml, theme: "dark", mode: "needed" });
    expect(adaptedRes.state).toBe("adapted");

    const styleEl = doc.getElementById(DARK_EMAIL_STYLE_ID) as HTMLStyleElement;
    expect(styleEl.disabled).toBe(false);

    const t0 = performance.now();
    const origRes = setOriginalView(doc, true, adaptedRes);
    const elapsed = performance.now() - t0;
    expect(elapsed).toBeLessThan(100);
    expect(origRes.state).toBe("original");
    expect(origRes.canvas).toBe("light");
    expect(styleEl.disabled).toBe(true);

    const darkAgain = setOriginalView(doc, false, origRes);
    expect(darkAgain.state).toBe("adapted");
    expect(darkAgain.canvas).toBe("dark");
    expect(styleEl.disabled).toBe(false);

    // Direct setEnabled + remove
    setEnabled(doc, false);
    expect(styleEl.disabled).toBe(true);
    remove(doc);
    expect(doc.getElementById(DARK_EMAIL_STYLE_ID)).toBeNull();
  });
});

// ---------- 9. Synthetic email fixtures (all addresses @example.com) ----------

describe("synthetic email fixtures", () => {
  const FIXTURES: Array<{ id: string; html: string; expectAuthored?: boolean }> = [
    {
      id: "newsletter",
      html: `<!doctype html><html><head><style>
        body{margin:0;background:#f4f4f2;font-family:Georgia,serif;color:#222}
        .wrap{max-width:600px;margin:0 auto;background:#ffffff}
        .pad{padding:28px 36px}
        h1{font-size:28px;margin:0 0 12px}
        p{font-size:16px;color:#3a3a3a}
        .muted{color:#767676;font-size:13px}
        .btn{display:inline-block;background:#1f6feb;color:#ffffff;padding:12px 22px;font-weight:bold}
        .btn2{display:inline-block;background:#ffffff;color:#c2410c;border:2px solid #c2410c;padding:10px 18px;font-weight:bold}
        .card{background:#f7f3ec;border:1px solid #e6dfd2;padding:16px}
        a{color:#1f6feb}
        .foot{background:#eeeeee;color:#6b6b6b;font-size:12px;padding:18px 36px}
      </style></head><body><div class="wrap">
        <div class="pad">
          <h1>The quiet comeback of the paper map</h1>
          <p class="muted">By June Halvorsen · weekly@example.com</p>
          <p>Hikers are buying folded maps again. Read about <a href="https://example.com/maps">cartography</a>.</p>
          <p><a class="btn" href="https://example.com/read">Read the issue</a><a class="btn2" href="https://example.com/sub">Gift a subscription</a></p>
          <div class="card"><strong>Also in this issue</strong><p>Trail towns and flatbread recipes.</p></div>
        </div>
        <div class="foot">Sent to reader@example.com · <a href="https://example.com/unsub">Unsubscribe</a></div>
      </div></body></html>`,
    },
    {
      id: "receipt",
      html: `<html><body bgcolor="#f2f2f2">
        <table width="100%" bgcolor="#f2f2f2"><tr><td>
          <table width="560" bgcolor="#ffffff" style="color:#333333">
            <tr><td bgcolor="#1f3a5f" style="color:#ffffff;font-size:18px;font-weight:bold">Marlow Supply Co.</td></tr>
            <tr><td>
              <h2 style="font-size:20px;color:#1f3a5f">Thanks for your order, Dana</h2>
              <p style="color:#555555;font-size:14px">Order #MS-20418 for dana@example.com</p>
              <table width="100%"><tr bgcolor="#eef2f6"><th style="border-bottom:1px solid #d5dde5">Item</th><th style="border-bottom:1px solid #d5dde5">Price</th></tr>
              <tr bgcolor="#fafafa"><td style="border-bottom:1px solid #e5e5e5">Walnut desk tray</td><td style="border-bottom:1px solid #e5e5e5">$48.00</td></tr></table>
              <table><tr><td bgcolor="#2e7d32"><a href="https://example.com/track" style="display:inline-block;padding:11px 20px;color:#ffffff;font-weight:bold">Track shipment</a></td></tr></table>
              <p style="font-size:13px;color:#777777">Questions? <a href="https://example.com/help" style="color:#1f3a5f">support@example.com</a></p>
            </td></tr>
            <tr><td bgcolor="#f7f7f7" style="color:#999999;font-size:12px">Marlow Supply Co. · receipts@example.com</td></tr>
          </table>
        </td></tr></table>
      </body></html>`,
    },
    {
      id: "transactional",
      html: `<html><head><style>body{margin:0;background:#ffffff;color:#1d1f23}</style></head><body>
        <table>
          <tr><td style="font-size:22px;font-weight:600">Confirm your email</td></tr>
          <tr><td style="font-size:15px;color:#44484f">Verification for user@example.com.</td></tr>
          <tr><td style="background:#f3f4f6;font-size:32px;font-weight:700">482 913</td></tr>
          <tr><td><a href="https://example.com/verify" style="display:inline-block;background:#111827;color:#ffffff;padding:12px 20px">Verify in browser</a></td></tr>
          <tr><td style="border-top:1px solid #e5e7eb;color:#6b7280;font-size:12px">Ignore if unexpected.</td></tr>
        </table>
      </body></html>`,
    },
    {
      id: "darkaware",
      expectAuthored: true,
      html: `<!doctype html><html><head>
        <meta name="color-scheme" content="light dark">
        <meta name="supported-color-schemes" content="light dark">
        <style>
          :root{color-scheme:light dark}
          body{margin:0;background:#ffffff;color:#1f2328}
          p{color:#444c56}
          @media (prefers-color-scheme: dark){
            body{background:#0f1419 !important;color:#e6edf3 !important}
            p{color:#b1bac4 !important}
          }
        </style></head><body><h1>Harbor Digest</h1><p>Sent by notes@example.com</p></body></html>`,
    },
    {
      id: "personal",
      html: `<html><body style="background:#ffffff;color:#222">
        <div>Sounds great! Bring the thermos? <a href="https://example.com/bakery" style="color:#1a73e8">Bakery</a>
        <div>On Mon, Sam &lt;sam@example.com&gt; wrote:</div>
        <blockquote style="border-left:1px solid #ccc;color:#555">Are we still on for Saturday?</blockquote></div>
      </body></html>`,
    },
    {
      id: "pastel",
      html: `<html><head><style>
        body{margin:0;background:#fbe7ef;color:#4a2c3a}
        .wrap{background:#fbe7ef}
        .hero{background-image:linear-gradient(135deg,#f9d5e5,#e3d7f7);padding:36px}
        h1{font-size:32px;color:#6b2d5b}
        .card{background:#fff7e6;color:#5a4632}
        .card.mint{background:#e1f5ec;color:#23483a}
        .pill{display:inline-block;background:#d6336c;color:#fff;padding:12px 24px}
        .soft{color:#8a5a72}
      </style></head><body bgcolor="#fbe7ef"><div class="wrap">
        <div class="hero"><h1>Winter pastels</h1><p class="soft">hello@example.com</p></div>
        <a class="pill" href="https://example.com/shop">Shop now</a>
        <div class="card"><b>Butter-yellow throws</b> <a href="https://example.com/throws" style="color:#9a3412">See colours</a></div>
        <div class="card mint"><b>Mint ceramic mugs</b></div>
      </div></body></html>`,
    },
    {
      id: "imageheavy",
      html: `<html><body bgcolor="#ffffff">
        <table bgcolor="#ffffff"><tr><td><img src="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" width="600" height="300" alt="Poster"></td></tr>
        <tr><td style="font-size:14px;color:#333">Reserve seats via <a href="https://example.com/tickets" style="color:#b5651d">club@example.com</a></td></tr></table>
      </body></html>`,
    },
    {
      id: "broken",
      html: `<html><body bgcolor="#ffffff" style="color:#222"><table bgcolor="#ffffff"><tr><td style="background:#ffffff">
        <h2 style="color:#1a3d8f">Your ticket</h2>
        <p>Hi Robin (robin@example.com), see you at <b>Winter Mixer</b>.
        <div style="background:#eef3ff;color:#1a3d8f">Code: CE-7731<table><tr><td style="color:#333">Doors open 7 PM`,
    },
  ];

  for (const fixture of FIXTURES) {
    it(`handles synthetic fixture "${fixture.id}" cleanly`, () => {
      const doc = makeDoc(fixture.html);
      const res = applyDarkEmail(doc, {
        rawHtml: fixture.html,
        theme: "dark",
        mode: "needed",
        messageId: `fixture-${fixture.id}`,
      });

      if (fixture.expectAuthored) {
        expect(res.state).toBe("authored");
        expect(res.canvas).toBe("sender-dark");
        expect(res.canToggle).toBe(true);
      } else {
        expect(res.state).toBe("adapted");
        expect(res.canvas).toBe("dark");
        expect(res.canToggle).toBe(true);
        const style = doc.getElementById(DARK_EMAIL_STYLE_ID);
        expect(style).not.toBeNull();
        expect(style!.textContent).toContain("color-scheme:dark !important");
      }
    });
  }

  it("maintains panel direction in newsletter: white .wrap lighter than grey body, grey .foot darker than .wrap", () => {
    const newsletter = FIXTURES.find((f) => f.id === "newsletter")!;
    const doc = makeDoc(newsletter.html);
    const stats = adapt(doc);
    const canvasL = rgbToOklch(parseColor(stats.canvas)!).L;
    const wrapColor = extractDeclColor(extractRuleForEl(doc, doc.querySelector(".wrap")!), "background-color")!;
    const footColor = extractDeclColor(extractRuleForEl(doc, doc.querySelector(".foot")!), "background-color")!;

    expect(rgbToOklch(wrapColor).L).toBeGreaterThan(canvasL);
    expect(rgbToOklch(footColor).L).toBeLessThan(rgbToOklch(wrapColor).L);
  });

  it("maps nested light panels to ascending canvas -> surface -> raised tiers (AC #18)", () => {
    const doc = makeDoc(`<html><body style="background:#ffffff">
      <div id="outer" style="background:#ffffff">
        <div id="card" style="background:#ffffff">
          <div id="callout" style="background:#ffffff"><p style="color:#222">Nested</p></div>
        </div>
      </div>
    </body></html>`);

    const stats = adapt(doc);
    const canvasL = rgbToOklch(parseColor(stats.canvas)!).L;
    const cardColor = extractDeclColor(extractRuleForEl(doc, doc.getElementById("card")!), "background-color")!;
    const calloutColor = extractDeclColor(extractRuleForEl(doc, doc.getElementById("callout")!), "background-color")!;

    expect(canvasL).toBeLessThanOrEqual(0.25);
    expect(rgbToOklch(cardColor).L).toBeGreaterThan(canvasL);
    expect(rgbToOklch(calloutColor).L).toBeGreaterThan(rgbToOklch(cardColor).L);
  });

  it("achieves 0 WCAG contrast failures across all adapted synthetic fixtures (AC #9)", () => {
    const adaptedFixtures = FIXTURES.filter((f) => !f.expectAuthored);
    for (const fixture of adaptedFixtures) {
      const doc = makeDoc(fixture.html);
      const stats = adapt(doc);
      const canvasColor = parseColor(stats.canvas)!;

      // Resolve effective adapted background for any element from injected rules + original dark bgs
      const effectiveBg = (el: Element): RgbaColor => {
        for (let n: Element | null = el; n; n = n.parentElement) {
          const rule = extractRuleForEl(doc, n);
          const mapped = extractDeclColor(rule, "background-color");
          if (mapped && mapped.a >= 0.99) return mapped;
          const orig = parseColor(doc.defaultView!.getComputedStyle(n).backgroundColor);
          if (orig && orig.a >= 0.99 && rgbToOklch(orig).L < 0.5) return orig;
          if (n === doc.body) break;
        }
        return canvasColor;
      };

      const all = [doc.body, ...Array.from(doc.body.querySelectorAll("*"))];
      for (const el of all) {
        let hasText = false;
        for (let n = el.firstChild; n; n = n.nextSibling) {
          if (n.nodeType === 3 && n.nodeValue && n.nodeValue.trim()) {
            hasText = true;
            break;
          }
        }
        if (!hasText) continue;

        const cs = doc.defaultView!.getComputedStyle(el);
        const rule = extractRuleForEl(doc, el);
        const fg =
          extractDeclColor(rule, "color") ??
          parseColor(cs.color) ??
          parseColor(DEFAULT_TARGETS.text)!;
        const bg = effectiveBg(el);
        const size = Number.parseFloat(cs.fontSize) || 14;
        const bold = cs.fontWeight === "bold" || Number.parseInt(cs.fontWeight, 10) >= 700;
        const minRatio = size >= 24 || (size >= 18.66 && bold) ? 3.0 : 4.5;
        expect(
          contrast(fg, bg),
          `contrast failure in "${fixture.id}" on <${el.tagName.toLowerCase()}> "${el.textContent?.trim().slice(0, 30)}"`,
        ).toBeGreaterThanOrEqual(minRatio);
      }
    }
  });
});
