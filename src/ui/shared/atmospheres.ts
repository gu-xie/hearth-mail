/**
 * Hearth Mail — Atmospheres & Paper & Ink
 *
 * 100% offline personalization engine for backdrops, glass depth, OKLCH accent
 * harmony, local wall-clock solar drift (zero GPS), and local email reading paper.
 * Never mutates stored email HTML, never adds styles to outbound messages, and
 * never performs any network request.
 */

import alpineDuskUrl from "../../assets/atmospheres/alpine-dusk.webp";
import auroraDriftUrl from "../../assets/atmospheres/aurora-drift.webp";
import fujiDawnUrl from "../../assets/atmospheres/fuji-dawn.webp";
import mistyDolomitesUrl from "../../assets/atmospheres/misty-dolomites.webp";
import mossFernUrl from "../../assets/atmospheres/moss-fern.webp";
import redwoodFogUrl from "../../assets/atmospheres/redwood-fog.webp";
import stillFjordUrl from "../../assets/atmospheres/still-fjord.webp";
import warmDuneUrl from "../../assets/atmospheres/warm-dune.webp";
import type {
  AccentHarmony,
  AppearanceConfig,
  EmailPaper,
} from "../../contracts";
import type { DarkEmailTargets } from "../thread/darkEmail";

export const APPEARANCE_PREVIEW_EVENT = "hearth:appearance-preview";
export const CUSTOM_BACKDROP_EVENT = "hearth:custom-backdrop-changed";

export type ResolvedTheme = "dark" | "light";

export type AtmosphereCategory =
  | "minimal"
  | "peaks"
  | "woodland"
  | "water"
  | "hearth";

export interface AtmospherePreset {
  id: string;
  name: string;
  subtitle: string;
  category: AtmosphereCategory;
  /** Bundled offline WebP asset URL, or `null` for default / pure-CSS / custom presets. */
  imageUrl: string | null;
  /** Default image focal point (`object-position` / `background-position`). */
  position?: string;
  /** CSS preview/backdrop gradient for dark mode (also used as instant fallback under image). */
  fallbackDark: string;
  /** CSS preview/backdrop gradient for light mode (also used as instant fallback under image). */
  fallbackLight: string;
  /** Calm OKLCH hue (0..359) for `accent: "auto"` and `email_paper: "match"`. */
  hue: number;
  /** Companion OKLCH hue (0..359) for the 2px top accent gradient hairline. */
  secondaryHue?: number;
  /** Base tone of the artwork so scrims calibrate automatically for light/dark readability. */
  tone: "dark" | "light" | "neutral";
  /** Whether this preset supports procedural CSS styling (`ember-ash`, `pacific-gradient`, `topo-ink`). */
  procedural?: boolean;
  /** Include in offline Daily Rotation shuffle. */
  rotatable?: boolean;
  /** Optional default accent chroma override (kept subtle for calm chrome). */
  chroma?: number;
}

export const ATMOSPHERE_CATEGORIES: readonly {
  id: "all" | AtmosphereCategory;
  label: string;
}[] = [
  { id: "all", label: "All" },
  { id: "minimal", label: "Minimal" },
  { id: "peaks", label: "Peaks" },
  { id: "woodland", label: "Woodland" },
  { id: "water", label: "Water & Sky" },
  { id: "hearth", label: "Hearth" },
];

export const ATMOSPHERE_PRESETS: readonly AtmospherePreset[] = [
  {
    id: "default",
    name: "Graphite & Mist",
    subtitle: "Hearth’s classic neutral glass",
    category: "minimal",
    imageUrl: null,
    fallbackDark:
      "radial-gradient(ellipse 85% 60% at 15% 0%, rgba(164, 176, 196, 0.22), transparent 62%), linear-gradient(160deg, #171a20 0%, #0c0d0f 100%)",
    fallbackLight:
      "radial-gradient(ellipse 85% 60% at 15% 0%, rgba(255, 255, 255, 0.92), transparent 62%), linear-gradient(160deg, #dfe4ec 0%, #cfd6e1 100%)",
    hue: 250,
    secondaryHue: 230,
    tone: "neutral",
    chroma: 0.015,
    rotatable: false,
  },
  {
    id: "alpine-dusk",
    name: "Alpine Dusk",
    subtitle: "Twilight ridges with quiet alpenglow",
    category: "peaks",
    imageUrl: alpineDuskUrl,
    position: "36% 48%",
    fallbackDark: "linear-gradient(160deg, #1b2234 0%, #2d2a38 52%, #141720 100%)",
    fallbackLight: "linear-gradient(160deg, #9aa6be 0%, #c8b6b4 52%, #596070 100%)",
    hue: 24,
    secondaryHue: 258,
    chroma: 0.11,
    tone: "dark",
    rotatable: true,
  },
  {
    id: "misty-dolomites",
    name: "Misty Dolomites",
    subtitle: "Limestone peaks in soft morning fog",
    category: "peaks",
    imageUrl: mistyDolomitesUrl,
    position: "50% 48%",
    fallbackDark: "linear-gradient(160deg, #27303a 0%, #3a444f 50%, #1c2229 100%)",
    fallbackLight: "linear-gradient(160deg, #d7e0e8 0%, #e7ecf0 55%, #b8c3cd 100%)",
    hue: 234,
    secondaryHue: 212,
    chroma: 0.09,
    tone: "light",
    rotatable: true,
  },
  {
    id: "fuji-dawn",
    name: "Fuji Dawn",
    subtitle: "Still reflection at rose-gold sunrise",
    category: "peaks",
    imageUrl: fujiDawnUrl,
    position: "50% 46%",
    fallbackDark: "linear-gradient(160deg, #232838 0%, #44373c 55%, #191d28 100%)",
    fallbackLight: "linear-gradient(160deg, #cfd6e3 0%, #ead5cc 55%, #9ca7b8 100%)",
    hue: 20,
    secondaryHue: 238,
    chroma: 0.105,
    tone: "light",
    rotatable: true,
  },
  {
    id: "redwood-fog",
    name: "Redwood Fog",
    subtitle: "Coastal conifers fading into silver mist",
    category: "woodland",
    imageUrl: redwoodFogUrl,
    position: "50% 52%",
    fallbackDark: "linear-gradient(160deg, #202927 0%, #313f3a 55%, #141a18 100%)",
    fallbackLight: "linear-gradient(160deg, #d5dedb 0%, #b5c3bd 55%, #6d7d76 100%)",
    hue: 162,
    secondaryHue: 184,
    chroma: 0.105,
    tone: "neutral",
    rotatable: true,
  },
  {
    id: "moss-fern",
    name: "Moss & Fern",
    subtitle: "Overcast Pacific cedar hillside",
    category: "woodland",
    imageUrl: mossFernUrl,
    position: "48% 58%",
    fallbackDark: "linear-gradient(160deg, #21281d 0%, #38422d 55%, #161a13 100%)",
    fallbackLight: "linear-gradient(160deg, #d4dbd0 0%, #9ca688 55%, #5b634b 100%)",
    hue: 128,
    secondaryHue: 156,
    chroma: 0.095,
    tone: "neutral",
    rotatable: true,
  },
  {
    id: "still-fjord",
    name: "Still Fjord",
    subtitle: "Mirror-calm Nordic water at dawn",
    category: "water",
    imageUrl: stillFjordUrl,
    position: "50% 54%",
    fallbackDark: "linear-gradient(160deg, #1b2530 0%, #2c3c4c 55%, #111820 100%)",
    fallbackLight: "linear-gradient(160deg, #cfd8e2 0%, #9cb0c4 55%, #4d6276 100%)",
    hue: 228,
    secondaryHue: 198,
    chroma: 0.105,
    tone: "neutral",
    rotatable: true,
  },
  {
    id: "aurora-drift",
    name: "Aurora Drift",
    subtitle: "Quiet northern night over snowy hills",
    category: "water",
    imageUrl: auroraDriftUrl,
    position: "56% 42%",
    fallbackDark: "linear-gradient(160deg, #0b141e 0%, #163338 55%, #0c121b 100%)",
    fallbackLight: "linear-gradient(160deg, #3f5866 0%, #5c8a86 55%, #2f4150 100%)",
    hue: 174,
    secondaryHue: 232,
    chroma: 0.105,
    tone: "dark",
    rotatable: true,
  },
  {
    id: "warm-dune",
    name: "Warm Dune",
    subtitle: "Sweeping desert sand at golden hour",
    category: "hearth",
    imageUrl: warmDuneUrl,
    position: "52% 56%",
    fallbackDark: "linear-gradient(160deg, #2b211a 0%, #523b2c 55%, #1c1510 100%)",
    fallbackLight: "linear-gradient(160deg, #e7d6c5 0%, #c7a284 55%, #7c5c43 100%)",
    hue: 44,
    secondaryHue: 68,
    chroma: 0.105,
    tone: "neutral",
    rotatable: true,
  },
  {
    id: "ember-ash",
    name: "Ember & Ash",
    subtitle: "Soft charcoal with a warm hearth glow",
    category: "hearth",
    imageUrl: null,
    fallbackDark:
      "radial-gradient(ellipse 90% 65% at 22% 84%, rgba(224, 118, 56, 0.52), transparent 64%), radial-gradient(ellipse 75% 60% at 86% 18%, rgba(186, 112, 74, 0.28), transparent 60%), linear-gradient(165deg, #231a15 0%, #16110e 52%, #0e0b09 100%)",
    fallbackLight:
      "radial-gradient(ellipse 90% 65% at 22% 84%, rgba(220, 128, 68, 0.62), transparent 64%), radial-gradient(ellipse 75% 60% at 86% 18%, rgba(178, 124, 92, 0.36), transparent 60%), linear-gradient(165deg, #3c2b21 0%, #6d4b37 52%, #2a1e18 100%)",
    hue: 38,
    secondaryHue: 18,
    chroma: 0.115,
    tone: "dark",
    procedural: true,
    rotatable: true,
  },
  {
    id: "pacific-gradient",
    name: "Pacific Overcast",
    subtitle: "Muted coastal slate gradient",
    category: "water",
    imageUrl: null,
    fallbackDark:
      "radial-gradient(ellipse 90% 65% at 24% 20%, rgba(114, 162, 202, 0.48), transparent 66%), radial-gradient(ellipse 80% 60% at 82% 86%, rgba(84, 140, 158, 0.42), transparent 64%), linear-gradient(165deg, #1b2836 0%, #131d27 52%, #0d141c 100%)",
    fallbackLight:
      "radial-gradient(ellipse 90% 65% at 24% 20%, rgba(132, 178, 212, 0.68), transparent 66%), radial-gradient(ellipse 80% 60% at 82% 86%, rgba(88, 142, 162, 0.52), transparent 64%), linear-gradient(165deg, #2d4254 0%, #4e6b82 52%, #223342 100%)",
    hue: 218,
    secondaryHue: 194,
    chroma: 0.095,
    tone: "dark",
    procedural: true,
    rotatable: true,
  },
  {
    id: "topo-ink",
    name: "Topographic Ink",
    subtitle: "Minimal elevation contours",
    category: "minimal",
    imageUrl: null,
    fallbackDark:
      "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='640' height='640' viewBox='0 0 640 640'%3E%3Cg fill='none' stroke='%23ffffff' stroke-opacity='0.16' stroke-width='1.2'%3E%3Cpath d='M-40 120 C 120 40, 260 220, 440 140 S 600 40, 700 130'/%3E%3Cpath d='M-40 180 C 130 95, 250 275, 450 190 S 610 95, 700 185'/%3E%3Cpath d='M-40 245 C 140 160, 260 330, 460 245 S 620 155, 700 245'/%3E%3Cpath d='M-40 320 C 110 250, 290 405, 470 315 S 620 230, 700 320'/%3E%3Cpath d='M-40 405 C 120 340, 280 490, 480 395 S 620 315, 700 405'/%3E%3Cpath d='M-40 495 C 140 435, 290 565, 490 480 S 625 405, 700 495'/%3E%3Cellipse cx='190' cy='180' rx='95' ry='52'/%3E%3Cellipse cx='190' cy='180' rx='54' ry='28'/%3E%3Cellipse cx='490' cy='430' rx='112' ry='62'/%3E%3Cellipse cx='490' cy='430' rx='66' ry='34'/%3E%3C/g%3E%3C/svg%3E\"), linear-gradient(155deg, #1a1f27 0%, #232a35 55%, #12161c 100%)",
    fallbackLight:
      "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='640' height='640' viewBox='0 0 640 640'%3E%3Cg fill='none' stroke='%23ffffff' stroke-opacity='0.18' stroke-width='1.2'%3E%3Cpath d='M-40 120 C 120 40, 260 220, 440 140 S 600 40, 700 130'/%3E%3Cpath d='M-40 180 C 130 95, 250 275, 450 190 S 610 95, 700 185'/%3E%3Cpath d='M-40 245 C 140 160, 260 330, 460 245 S 620 155, 700 245'/%3E%3Cpath d='M-40 320 C 110 250, 290 405, 470 315 S 620 230, 700 320'/%3E%3Cpath d='M-40 405 C 120 340, 280 490, 480 395 S 620 315, 700 405'/%3E%3Cpath d='M-40 495 C 140 435, 290 565, 490 480 S 625 405, 700 495'/%3E%3Cellipse cx='190' cy='180' rx='95' ry='52'/%3E%3Cellipse cx='190' cy='180' rx='54' ry='28'/%3E%3Cellipse cx='490' cy='430' rx='112' ry='62'/%3E%3Cellipse cx='490' cy='430' rx='66' ry='34'/%3E%3C/g%3E%3C/svg%3E\"), linear-gradient(155deg, #323946 0%, #485263 55%, #232933 100%)",
    hue: 242,
    secondaryHue: 218,
    chroma: 0.07,
    tone: "dark",
    procedural: true,
    rotatable: true,
  },
];

export const CUSTOM_PRESET_ID = "custom";
export const CUSTOM_BACKDROP_STORAGE_KEY = "hearth.customBackdrop";
export const MAX_CUSTOM_BACKDROP_BYTES = 1_500_000;
export const MAX_CUSTOM_BACKDROP_DIM = 1920;

export const PRESET_BY_ID: ReadonlyMap<string, AtmospherePreset> = new Map(
  ATMOSPHERE_PRESETS.map((preset) => [preset.id, preset]),
);

export const ROTATABLE_PRESETS: readonly AtmospherePreset[] =
  ATMOSPHERE_PRESETS.filter((preset) => preset.rotatable);

export function getAtmospherePreset(id: string | null | undefined): AtmospherePreset {
  if (!id) return ATMOSPHERE_PRESETS[0];
  return PRESET_BY_ID.get(id.trim().toLowerCase()) ?? ATMOSPHERE_PRESETS[0];
}

/** Deterministic offline daily pick keyed by local YYYY-MM-DD. */
export function pickDailyPresetId(now: Date = new Date()): string {
  if (ROTATABLE_PRESETS.length === 0) return "default";
  const key = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
  let hash = 2166136261;
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const index = (hash >>> 0) % ROTATABLE_PRESETS.length;
  return ROTATABLE_PRESETS[index].id;
}

export function resolveEffectivePresetId(
  appearance: Pick<AppearanceConfig, "preset" | "daily_rotation">,
  now: Date = new Date(),
  hasCustomBackdrop = false,
): string {
  const raw = (appearance.preset ?? "default").trim().toLowerCase();
  if (raw === CUSTOM_PRESET_ID) {
    return hasCustomBackdrop ? CUSTOM_PRESET_ID : "default";
  }
  if (appearance.daily_rotation && raw !== "default") {
    return pickDailyPresetId(now);
  }
  return PRESET_BY_ID.has(raw) ? raw : "default";
}

export function getNextPresetId(currentId: string, now: Date = new Date()): string {
  const normalized = currentId.trim().toLowerCase();
  const cycle = ATMOSPHERE_PRESETS.map((p) => p.id);
  const idx = cycle.indexOf(normalized);
  if (idx === -1) return pickDailyPresetId(now);
  return cycle[(idx + 1) % cycle.length];
}

// ---------------------------------------------------------------------------
// OKLCH -> sRGB hex conversion (exact Björn Ottosson matrices, gamut clamped)
// ---------------------------------------------------------------------------

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function linearToSrgbByte(c: number): number {
  const clamped = clamp01(c);
  const srgb =
    clamped <= 0.0031308
      ? 12.92 * clamped
      : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return Math.round(clamp01(srgb) * 255);
}

function srgbByteToLinear(b: number): number {
  const v = clamp01(b / 255);
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

export function oklchToHex(L: number, C: number, hDeg: number): string {
  const hRad = ((hDeg % 360) * Math.PI) / 180;
  const a = C * Math.cos(hRad);
  const b = C * Math.sin(hRad);

  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const r = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bl = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;

  const toHex = (n: number) => linearToSrgbByte(n).toString(16).padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(bl)}`;
}

export function rgbToOklchHue(r: number, g: number, b: number): number {
  const lr = srgbByteToLinear(r);
  const lg = srgbByteToLinear(g);
  const lb = srgbByteToLinear(b);

  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);

  const a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const bk = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  const chroma = Math.hypot(a, bk);
  if (chroma < 0.008) return 245;
  const deg = (Math.atan2(bk, a) * 180) / Math.PI;
  return ((Math.round(deg) % 360) + 360) % 360;
}

// ---------------------------------------------------------------------------
// Accent Harmony tokens (WCAG AA compliant on both dark and light surfaces)
// ---------------------------------------------------------------------------

export interface AccentSwatch {
  id: AccentHarmony;
  label: string;
  swatchColor: string;
  hue: number | null;
  chroma: number;
}

export const ACCENT_SWATCHES: readonly AccentSwatch[] = [
  { id: "auto", label: "Auto", swatchColor: "conic-gradient(from 45deg, #5d7f76, #5c7394, #a06b54, #8c7050, #5d7f76)", hue: null, chroma: 0.085 },
  { id: "neutral", label: "Titanium", swatchColor: "#6a7280", hue: null, chroma: 0 },
  { id: "pine", label: "Pine", swatchColor: "#3f7a68", hue: 162, chroma: 0.095 },
  { id: "slate", label: "Slate", swatchColor: "#4b6f96", hue: 242, chroma: 0.095 },
  { id: "terracotta", label: "Terracotta", swatchColor: "#a05a46", hue: 34, chroma: 0.105 },
  { id: "amber", label: "Amber", swatchColor: "#946830", hue: 68, chroma: 0.095 },
  { id: "lavender", label: "Lavender", swatchColor: "#6d5c96", hue: 292, chroma: 0.095 },
  { id: "rose", label: "Rose", swatchColor: "#964f68", hue: 356, chroma: 0.095 },
];

export interface ResolvedAccentTokens {
  accent: string;
  accentHover: string;
  accentText: string;
  accentSoft: string;
  textOnAccent: string;
}

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.replace("#", "");
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function resolveAccentHue(
  harmony: AccentHarmony,
  presetId: string,
  customAccentHue: number | null | undefined,
): { hue: number; chroma: number } | null {
  if (harmony === "neutral") return null;
  if (harmony === "auto") {
    if (presetId === "default") return null;
    if (presetId === CUSTOM_PRESET_ID) {
      return { hue: customAccentHue ?? 245, chroma: 0.08 };
    }
    const preset = getAtmospherePreset(presetId);
    return { hue: preset.hue, chroma: preset.chroma ?? 0.085 };
  }
  const swatch = ACCENT_SWATCHES.find((s) => s.id === harmony);
  if (!swatch || swatch.hue === null) return null;
  return { hue: swatch.hue, chroma: swatch.chroma };
}

export function resolveAccentTokens(
  harmony: AccentHarmony,
  presetId: string,
  theme: ResolvedTheme,
  customAccentHue?: number | null,
): ResolvedAccentTokens | null {
  const hc = resolveAccentHue(harmony, presetId, customAccentHue);
  if (!hc) return null;
  if (theme === "dark") {
    // Dark theme: L=0.49 filled button keeps >= 4.5:1 against white text across hues;
    // accentText at L=0.84 stays crisp on dark smoked glass.
    const accent = oklchToHex(0.49, hc.chroma, hc.hue);
    const accentHover = oklchToHex(0.44, hc.chroma * 1.04, hc.hue);
    const accentText = oklchToHex(0.84, Math.min(hc.chroma * 0.9, 0.09), hc.hue);
    const accentSoft = hexToRgba(oklchToHex(0.72, hc.chroma, hc.hue), 0.16);
    return { accent, accentHover, accentText, accentSoft, textOnAccent: "#ffffff" };
  }
  // Light theme: L=0.42 filled button keeps >= 6:1 against white text; accentText L=0.38 on mist.
  const accent = oklchToHex(0.42, hc.chroma, hc.hue);
  const accentHover = oklchToHex(0.36, hc.chroma * 1.05, hc.hue);
  const accentText = oklchToHex(0.38, hc.chroma * 1.02, hc.hue);
  const accentSoft = hexToRgba(oklchToHex(0.46, hc.chroma, hc.hue), 0.11);
  return { accent, accentHover, accentText, accentSoft, textOnAccent: "#ffffff" };
}

// ---------------------------------------------------------------------------
// Paper & Ink email reading palettes
// ---------------------------------------------------------------------------

export interface EmailPaperOption {
  id: EmailPaper;
  label: string;
  subtitle: string;
  previewBg: string;
  previewFg: string;
  previewBorder: string;
}

export const EMAIL_PAPER_OPTIONS: readonly EmailPaperOption[] = [
  {
    id: "auto",
    label: "Auto",
    subtitle: "Matches dark-email setting",
    previewBg: "linear-gradient(135deg, #ffffff 50%, #17191d 50%)",
    previewFg: "#16191e",
    previewBorder: "rgba(128, 136, 150, 0.35)",
  },
  {
    id: "white",
    label: "Crisp White",
    subtitle: "Pure original bright page",
    previewBg: "#ffffff",
    previewFg: "#16191e",
    previewBorder: "rgba(22, 26, 34, 0.16)",
  },
  {
    id: "newsprint",
    label: "Warm Newsprint",
    subtitle: "Soft cream daylight paper",
    previewBg: "#f6f0e4",
    previewFg: "#24201a",
    previewBorder: "rgba(92, 74, 48, 0.22)",
  },
  {
    id: "slate",
    label: "Smoked Slate",
    subtitle: "Low-glare dark reading",
    previewBg: "#17191d",
    previewFg: "#e6e9ee",
    previewBorder: "rgba(235, 240, 248, 0.16)",
  },
  {
    id: "match",
    label: "Match Scene",
    subtitle: "Subtle tint from atmosphere",
    previewBg: "linear-gradient(135deg, #e7eee9 0%, #242d2a 100%)",
    previewFg: "#e6e9ee",
    previewBorder: "rgba(120, 148, 136, 0.32)",
  },
  {
    id: "frosted",
    label: "Frosted Sheet",
    subtitle: "Translucent margins, crisp text",
    previewBg: "linear-gradient(135deg, rgba(220,232,242,0.72), rgba(255,255,255,0.88))",
    previewFg: "#16191e",
    previewBorder: "rgba(255, 255, 255, 0.55)",
  },
];

export interface ResolvedEmailPaper {
  paper: EmailPaper;
  /** Whether the email canvas should be rendered in dark polarity. */
  isDarkCanvas: boolean;
  /** Custom `DarkEmailTargets` passed to `applyDarkEmail` when dark remapping runs. */
  darkTargets?: Partial<DarkEmailTargets>;
  /** Explicit light-paper canvas styling when `isDarkCanvas` is false (and `paper !== "auto"`). */
  lightPalette?: {
    canvas: string;
    surface: string;
    text: string;
    textMuted: string;
    border: string;
    link: string;
  };
  /** Translucent frosted outer sheet wrapping plain-text or cleanly adapted mail. */
  frosted: boolean;
}

export function resolveEmailPaper(
  paper: EmailPaper,
  presetId: string,
  theme: ResolvedTheme,
  customAccentHue?: number | null,
): ResolvedEmailPaper {
  const hue =
    presetId === CUSTOM_PRESET_ID
      ? customAccentHue ?? 245
      : getAtmospherePreset(presetId).hue;

  switch (paper) {
    case "auto":
      return { paper, isDarkCanvas: theme === "dark", frosted: false };
    case "white":
      return {
        paper,
        isDarkCanvas: false,
        frosted: false,
      };
    case "newsprint":
      return {
        paper,
        isDarkCanvas: false,
        frosted: false,
        lightPalette: {
          canvas: "#f6f0e4",
          surface: "#eee6d6",
          text: "#24201a",
          textMuted: "#595146",
          border: "#d8ccb8",
          link: "#1f5a8a",
        },
      };
    case "slate":
      return {
        paper,
        isDarkCanvas: true,
        frosted: false,
      };
    case "match": {
      if (theme === "dark") {
        const c = presetId === "default" ? 0.004 : 0.014;
        return {
          paper,
          isDarkCanvas: true,
          frosted: false,
          darkTargets: {
            canvas: oklchToHex(0.20, c, hue),
            surface: oklchToHex(0.24, c * 1.15, hue),
            raised: oklchToHex(0.29, c * 1.25, hue),
            text: oklchToHex(0.93, 0.006, hue),
            textMuted: oklchToHex(0.75, 0.01, hue),
            border: oklchToHex(0.34, c * 1.2, hue),
            link: oklchToHex(0.78, 0.095, (hue + 210) % 360),
          },
        };
      }
      const c = presetId === "default" ? 0.004 : 0.012;
      return {
        paper,
        isDarkCanvas: false,
        frosted: false,
        lightPalette: {
          canvas: oklchToHex(0.968, c, hue),
          surface: oklchToHex(0.938, c * 1.25, hue),
          text: oklchToHex(0.21, 0.012, hue),
          textMuted: oklchToHex(0.43, 0.014, hue),
          border: oklchToHex(0.84, c * 1.4, hue),
          link: oklchToHex(0.44, 0.11, 245),
        },
      };
    }
    case "frosted": {
      if (theme === "dark") {
        const c = presetId === "default" ? 0.004 : 0.012;
        return {
          paper,
          isDarkCanvas: true,
          frosted: true,
          darkTargets: {
            canvas: oklchToHex(0.19, c, hue),
            surface: oklchToHex(0.23, c * 1.1, hue),
            raised: oklchToHex(0.28, c * 1.2, hue),
            text: oklchToHex(0.94, 0.005, hue),
            textMuted: oklchToHex(0.76, 0.01, hue),
            border: oklchToHex(0.34, c * 1.1, hue),
            link: "#8ab4ff",
          },
        };
      }
      return {
        paper,
        isDarkCanvas: false,
        frosted: true,
        lightPalette: {
          canvas: "#fbfcfd",
          surface: "#f2f5f8",
          text: "#181c22",
          textMuted: "#4f5662",
          border: "#d9e0e8",
          link: "#125c8c",
        },
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Wall-clock Solar Drift (zero GPS, zero network)
// ---------------------------------------------------------------------------

export type SolarPhase = "dawn" | "day" | "dusk" | "night";

export function computeSolarDrift(now: Date = new Date()): {
  phase: SolarPhase;
  filter: string;
  overlay: string;
} {
  const hour = now.getHours() + now.getMinutes() / 60;
  if (hour >= 5 && hour < 8.5) {
    return {
      phase: "dawn",
      filter: "brightness(0.94) saturate(1.06) sepia(0.08)",
      overlay: "linear-gradient(180deg, rgba(255, 198, 162, 0.14) 0%, rgba(120, 148, 196, 0.08) 100%)",
    };
  }
  if (hour >= 8.5 && hour < 17) {
    return {
      phase: "day",
      filter: "brightness(1.02) saturate(1.0)",
      overlay: "transparent",
    };
  }
  if (hour >= 17 && hour < 20.5) {
    return {
      phase: "dusk",
      filter: "brightness(0.84) saturate(1.08) sepia(0.14) hue-rotate(-6deg)",
      overlay: "linear-gradient(180deg, rgba(214, 118, 78, 0.18) 0%, rgba(36, 44, 78, 0.22) 100%)",
    };
  }
  return {
    phase: "night",
    filter: "brightness(0.68) saturate(0.88) contrast(1.06)",
    overlay: "linear-gradient(180deg, rgba(14, 22, 42, 0.34) 0%, rgba(8, 12, 24, 0.42) 100%)",
  };
}

// ---------------------------------------------------------------------------
// Custom local photo storage (EXIF stripped via offscreen canvas)
// ---------------------------------------------------------------------------

export function readCustomBackdropDataUrl(): string | null {
  try {
    const raw = localStorage.getItem(CUSTOM_BACKDROP_STORAGE_KEY);
    if (raw && raw.startsWith("data:image/")) return raw;
  } catch {
    // Ignore storage unavailability.
  }
  return null;
}

export function clearCustomBackdropDataUrl(): void {
  try {
    localStorage.removeItem(CUSTOM_BACKDROP_STORAGE_KEY);
  } catch {
    // Ignore storage unavailability.
  }
}

export interface ProcessedCustomBackdrop {
  dataUrl: string;
  accentHue: number;
  bytes: number;
}

export async function processCustomBackdropFile(
  file: File,
): Promise<ProcessedCustomBackdrop> {
  if (!file.type || !file.type.startsWith("image/")) {
    throw new Error("Please choose an image file (PNG, JPEG, WebP, or HEIC).");
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not decode that image file."));
      el.src = objectUrl;
    });

    const scale = Math.min(
      1,
      MAX_CUSTOM_BACKDROP_DIM / Math.max(img.naturalWidth || 1, img.naturalHeight || 1),
    );
    const width = Math.max(1, Math.round(img.naturalWidth * scale));
    const height = Math.max(1, Math.round(img.naturalHeight * scale));

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas rendering is unavailable.");
    // Drawing to a fresh canvas strips all EXIF / GPS / camera metadata.
    ctx.drawImage(img, 0, 0, width, height);

    let dataUrl = "";
    for (const mime of ["image/webp", "image/jpeg"]) {
      for (const quality of [0.78, 0.64, 0.5]) {
        const candidate = canvas.toDataURL(mime, quality);
        if (candidate.startsWith(`data:${mime}`) && candidate.length <= MAX_CUSTOM_BACKDROP_BYTES) {
          dataUrl = candidate;
          break;
        }
      }
      if (dataUrl) break;
    }
    if (!dataUrl) {
      throw new Error("Image is too large even after resizing. Try a smaller photo.");
    }

    // Sample average chroma-weighted dominant hue from a tiny 24x16 grid.
    const sample = document.createElement("canvas");
    sample.width = 24;
    sample.height = 16;
    const sctx = sample.getContext("2d");
    let accentHue = 245;
    if (sctx) {
      sctx.drawImage(canvas, 0, 0, 24, 16);
      const { data } = sctx.getImageData(0, 0, 24, 16);
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let weightSum = 0;
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const spread = Math.max(r, g, b) - Math.min(r, g, b);
        const w = 1 + spread / 48;
        rSum += r * w;
        gSum += g * w;
        bSum += b * w;
        weightSum += w;
      }
      if (weightSum > 0) {
        accentHue = rgbToOklchHue(rSum / weightSum, gSum / weightSum, bSum / weightSum);
      }
    }

    try {
      localStorage.setItem(CUSTOM_BACKDROP_STORAGE_KEY, dataUrl);
    } catch {
      throw new Error("Not enough local storage space to save that photo.");
    }

    return { dataUrl, accentHue, bytes: dataUrl.length };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

// ---------------------------------------------------------------------------
// DOM application
// ---------------------------------------------------------------------------

export interface ActiveBackdropRender {
  active: boolean;
  presetId: string;
  imageUrl: string | null;
  position: string;
  fallback: string;
  procedural: boolean;
  solarFilter: string;
  solarOverlay: string;
}

export function resolveBackdropRender(
  appearance: Required<AppearanceConfig>,
  theme: ResolvedTheme,
  customDataUrl: string | null,
  now: Date = new Date(),
): ActiveBackdropRender {
  const effectiveId = resolveEffectivePresetId(appearance, now, Boolean(customDataUrl));
  const solar = appearance.solar_drift
    ? computeSolarDrift(now)
    : { phase: "day" as SolarPhase, filter: "none", overlay: "transparent" };

  if (effectiveId === "default") {
    return {
      active: false,
      presetId: "default",
      imageUrl: null,
      position: "center",
      fallback: "none",
      procedural: false,
      solarFilter: "none",
      solarOverlay: "transparent",
    };
  }

  if (effectiveId === CUSTOM_PRESET_ID && customDataUrl) {
    return {
      active: true,
      presetId: CUSTOM_PRESET_ID,
      imageUrl: customDataUrl,
      position: "center",
      fallback:
        theme === "dark"
          ? "linear-gradient(160deg, #171a20 0%, #0e1014 100%)"
          : "linear-gradient(160deg, #e7ebf0 0%, #d4dbe4 100%)",
      procedural: false,
      solarFilter: solar.filter,
      solarOverlay: solar.overlay,
    };
  }

  const preset = getAtmospherePreset(effectiveId);
  return {
    active: true,
    presetId: preset.id,
    imageUrl: preset.imageUrl,
    position: preset.position ?? "center",
    fallback: theme === "dark" ? preset.fallbackDark : preset.fallbackLight,
    procedural: Boolean(preset.procedural),
    solarFilter: solar.filter,
    solarOverlay: solar.overlay,
  };
}

export interface SidebarVisualTokens {
  sidebarScrim: string;
  scrimAlphas: { top: number; mid: number; bottom: number };
  listTint: string;
  readerTint: string;
  accentGradient: string;
}

/**
 * Computes contrast-safe Scenic Sidebar scrim, subtle pane tints, and the 2px dual-hue
 * top accent gradient. Shared between `applyAppearanceToDocument` and `AppearanceStudio`
 * so the live preview matches the real workspace exactly.
 */
export function computeSidebarVisualTokens(
  appearance: Pick<AppearanceConfig, "frost" | "scrim" | "accent" | "custom_accent_hue">,
  presetId: string,
  theme: ResolvedTheme,
): SidebarVisualTokens {
  const preset = getAtmospherePreset(presetId);
  const frost = appearance.frost ?? "frosted";
  const scrimVal = appearance.scrim ?? 45;
  const frostDelta = frost === "crystal" ? -0.06 : frost === "solid" ? 0.14 : 0;
  const userDelta = ((scrimVal - 45) / 100) * 0.24;
  // Treat custom uploads conservatively like light artwork so bright photos keep AA contrast.
  const isBrightArtwork = preset.tone === "light" || presetId === CUSTOM_PRESET_ID;
  const lightPhotoBoost = isBrightArtwork ? 0.14 : 0;
  const clampAlpha = (base: number, min: number, max: number) =>
    Math.min(max, Math.max(min, base + frostDelta + userDelta + lightPhotoBoost));

  const top = clampAlpha(0.70, isBrightArtwork ? 0.63 : 0.54, 0.94);
  const mid = clampAlpha(0.52, isBrightArtwork ? 0.57 : 0.46, 0.86);
  const bottom = clampAlpha(0.80, isBrightArtwork ? 0.69 : 0.62, 0.96);

  const sidebarScrim = `linear-gradient(180deg, rgba(10, 12, 18, ${top.toFixed(3)}) 0%, rgba(10, 12, 18, ${mid.toFixed(3)}) 48%, rgba(8, 10, 16, ${bottom.toFixed(3)}) 100%)`;

  const sceneHue =
    presetId === CUSTOM_PRESET_ID ? appearance.custom_accent_hue ?? 245 : preset.hue;
  const listTint =
    theme === "dark"
      ? oklchToHex(0.195, 0.008, sceneHue)
      : oklchToHex(0.985, 0.004, sceneHue);
  const readerTint =
    theme === "dark"
      ? oklchToHex(0.215, 0.007, sceneHue)
      : oklchToHex(0.996, 0.003, sceneHue);

  const accentHarmony = appearance.accent ?? "auto";
  const chosenHc = resolveAccentHue(accentHarmony, presetId, appearance.custom_accent_hue);
  const accentGradient = chosenHc
    ? `linear-gradient(90deg, ${oklchToHex(
        theme === "dark" ? 0.68 : 0.56,
        Math.min(chosenHc.chroma * 1.15, 0.13),
        chosenHc.hue,
      )} 0%, ${oklchToHex(
        theme === "dark" ? 0.62 : 0.52,
        Math.min(chosenHc.chroma * 0.9, 0.11),
        accentHarmony === "auto"
          ? preset.secondaryHue ?? (chosenHc.hue + 36) % 360
          : (chosenHc.hue + 32) % 360,
      )} 58%, transparent 100%)`
    : "none";

  return {
    sidebarScrim,
    scrimAlphas: { top, mid, bottom },
    listTint,
    readerTint,
    accentGradient,
  };
}

function setOrRemoveProp(style: CSSStyleDeclaration, name: string, value: string | null): void {
  if (value === null) style.removeProperty(name);
  else style.setProperty(name, value);
}

function setOrRemoveAttr(el: HTMLElement, name: string, value: string | null): void {
  if (value === null) el.removeAttribute(name);
  else el.setAttribute(name, value);
}

/**
 * Applies resolved Atmosphere & Paper & Ink tokens onto `document.documentElement`.
 * When `preset === "default"` and all tuning options are at their defaults, removes
 * every override so the base `tokens.css` appearance is untouched.
 */
export function applyAppearanceToDocument(
  appearance: Required<AppearanceConfig>,
  theme: ResolvedTheme,
  customDataUrl: string | null = null,
  now: Date = new Date(),
  root: HTMLElement | null = typeof document !== "undefined" ? document.documentElement : null,
): ActiveBackdropRender {
  const render = resolveBackdropRender(appearance, theme, customDataUrl, now);
  if (!root) return render;

  const { style } = root;
  setOrRemoveAttr(root, "data-atmosphere", render.active ? render.presetId : null);
  setOrRemoveAttr(root, "data-frost", render.active ? appearance.frost : null);
  setOrRemoveAttr(
    root,
    "data-pane-style",
    appearance.pane_style === "framed" ? "framed" : null,
  );
  setOrRemoveAttr(
    root,
    "data-ambient-motion",
    render.active && appearance.ambient_motion ? "true" : null,
  );
  setOrRemoveAttr(
    root,
    "data-inbox-zero-reveal",
    render.active && appearance.inbox_zero_reveal ? "true" : null,
  );
  setOrRemoveAttr(
    root,
    "data-email-paper",
    appearance.email_paper === "auto" ? null : appearance.email_paper,
  );
  setOrRemoveAttr(
    root,
    "data-reading-font",
    appearance.reading_font === "sans" ? null : appearance.reading_font,
  );
  setOrRemoveAttr(
    root,
    "data-reading-spacing",
    appearance.reading_spacing === "cozy" ? null : appearance.reading_spacing,
  );
  setOrRemoveAttr(
    root,
    "data-reading-measure",
    appearance.reading_measure === "comfortable" ? null : appearance.reading_measure,
  );
  setOrRemoveAttr(root, "data-paper-grain", appearance.paper_grain ? "true" : null);
  setOrRemoveAttr(root, "data-focus-desk", appearance.focus_desk ? "true" : null);

  if (render.active) {
    const preset = getAtmospherePreset(render.presetId);
    // Keep base backdrop crisp for the left sidebar; apply frosted glass blur per right-hand pane.
    const bgBlurPx = Math.round((appearance.blur / 100) * 8 * 10) / 10;
    const paneBlurPx = Math.round((4 + (appearance.blur / 100) * 18) * 10) / 10;
    const baseToneBoost =
      theme === "dark" && preset.tone === "light"
        ? 0.16
        : theme === "light" && preset.tone === "dark"
          ? 0.12
          : 0;
    const scrimOpacity = Math.min(
      0.64,
      Math.max(0.08 + baseToneBoost, (appearance.scrim / 100) * 0.42 + baseToneBoost),
    );
    const scrimColor =
      theme === "dark"
        ? `rgba(10, 12, 16, ${scrimOpacity.toFixed(3)})`
        : `rgba(244, 246, 250, ${scrimOpacity.toFixed(3)})`;

    const sceneBg = render.imageUrl
      ? `url("${render.imageUrl}"), ${render.fallback}`
      : render.fallback;
    const visual = computeSidebarVisualTokens(appearance, render.presetId, theme);

    setOrRemoveProp(style, "--atmo-bg-blur", `${bgBlurPx}px`);
    setOrRemoveProp(style, "--atmo-pane-blur", `${paneBlurPx}px`);
    setOrRemoveProp(style, "--atmo-scrim", scrimColor);
    setOrRemoveProp(style, "--atmo-solar-filter", render.solarFilter);
    setOrRemoveProp(style, "--atmo-solar-overlay", render.solarOverlay);
    setOrRemoveProp(
      style,
      "--atmo-solar-overlay-layer",
      render.solarOverlay === "transparent" ? "none" : render.solarOverlay,
    );
    setOrRemoveProp(style, "--atmo-scene-bg", sceneBg);
    setOrRemoveProp(style, "--atmo-scene-pos", render.position);
    setOrRemoveProp(style, "--atmo-sidebar-scrim", visual.sidebarScrim);
    setOrRemoveProp(style, "--atmo-list-tint", visual.listTint);
    setOrRemoveProp(style, "--atmo-reader-tint", visual.readerTint);
    setOrRemoveProp(style, "--atmo-accent-gradient", visual.accentGradient);
  } else {
    setOrRemoveProp(style, "--atmo-bg-blur", null);
    setOrRemoveProp(style, "--atmo-pane-blur", null);
    setOrRemoveProp(style, "--atmo-scrim", null);
    setOrRemoveProp(style, "--atmo-solar-filter", null);
    setOrRemoveProp(style, "--atmo-solar-overlay", null);
    setOrRemoveProp(style, "--atmo-solar-overlay-layer", null);
    setOrRemoveProp(style, "--atmo-scene-bg", null);
    setOrRemoveProp(style, "--atmo-scene-pos", null);
    setOrRemoveProp(style, "--atmo-sidebar-scrim", null);
    setOrRemoveProp(style, "--atmo-list-tint", null);
    setOrRemoveProp(style, "--atmo-reader-tint", null);
    setOrRemoveProp(style, "--atmo-accent-gradient", null);
  }

  // Accent harmony overrides
  const accent = resolveAccentTokens(
    appearance.accent,
    render.presetId,
    theme,
    appearance.custom_accent_hue,
  );
  setOrRemoveAttr(root, "data-accent-custom", accent ? "true" : null);
  if (accent) {
    setOrRemoveProp(style, "--accent", accent.accent);
    setOrRemoveProp(style, "--accent-hover", accent.accentHover);
    setOrRemoveProp(style, "--accent-text", accent.accentText);
    setOrRemoveProp(style, "--accent-soft", accent.accentSoft);
    setOrRemoveProp(style, "--text-on-accent", accent.textOnAccent);
    setOrRemoveProp(style, "--atmo-accent", accent.accent);
    setOrRemoveProp(style, "--atmo-accent-hover", accent.accentHover);
    setOrRemoveProp(style, "--atmo-accent-text", accent.accentText);
    setOrRemoveProp(style, "--atmo-accent-soft", accent.accentSoft);
    setOrRemoveProp(style, "--atmo-text-on-accent", accent.textOnAccent);
  } else {
    setOrRemoveProp(style, "--accent", null);
    setOrRemoveProp(style, "--accent-hover", null);
    setOrRemoveProp(style, "--accent-text", null);
    setOrRemoveProp(style, "--accent-soft", null);
    setOrRemoveProp(style, "--text-on-accent", null);
    setOrRemoveProp(style, "--atmo-accent", null);
    setOrRemoveProp(style, "--atmo-accent-hover", null);
    setOrRemoveProp(style, "--atmo-accent-text", null);
    setOrRemoveProp(style, "--atmo-accent-soft", null);
    setOrRemoveProp(style, "--atmo-text-on-accent", null);
  }

  // Email paper overrides
  const paper = resolveEmailPaper(
    appearance.email_paper,
    render.presetId,
    theme,
    appearance.custom_accent_hue,
  );
  if (paper.lightPalette) {
    setOrRemoveProp(style, "--email-paper-canvas", paper.lightPalette.canvas);
    setOrRemoveProp(style, "--email-paper-surface", paper.lightPalette.surface);
    setOrRemoveProp(style, "--email-paper-text", paper.lightPalette.text);
    setOrRemoveProp(style, "--email-paper-text-muted", paper.lightPalette.textMuted);
    setOrRemoveProp(style, "--email-paper-border", paper.lightPalette.border);
    setOrRemoveProp(style, "--email-paper-link", paper.lightPalette.link);
  } else {
    setOrRemoveProp(style, "--email-paper-canvas", null);
    setOrRemoveProp(style, "--email-paper-surface", null);
    setOrRemoveProp(style, "--email-paper-text", null);
    setOrRemoveProp(style, "--email-paper-text-muted", null);
    setOrRemoveProp(style, "--email-paper-border", null);
    setOrRemoveProp(style, "--email-paper-link", null);
  }

  if (paper.darkTargets?.canvas) {
    setOrRemoveProp(style, "--email-dark-canvas", paper.darkTargets.canvas);
  } else {
    setOrRemoveProp(style, "--email-dark-canvas", null);
  }

  return render;
}
