/**
 * Hearth Mail dark-email adaptation engine.
 *
 * Runs in the app (parent) context and injects a single override `<style>` into the
 * sandboxed, same-origin email iframe document. Fully local: no network requests, no
 * cross-origin canvas reads, and no script execution inside the email frame.
 */

export const ENGINE_VERSION = "1";
export const DARK_EMAIL_STYLE_ID = "hearth-dark-email";
export const HEARTH_BASE_STYLE_ATTR = "data-hearth-base";
export const MAX_CACHE_ENTRIES = 200;
export const LARGE_EMAIL_THRESHOLD = 5000;
export const ASYNC_BUDGET_MS = 150;

export interface RgbaColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

export interface OklchColor {
  L: number;
  C: number;
  h: number;
}

export interface MappedButtonColor extends RgbaColor {
  lifted?: boolean;
}

export interface DarkEmailTargets {
  canvas: string;
  surface: string;
  raised: string;
  text: string;
  textMuted: string;
  border: string;
  link: string;
}

export type DarkEmailMode = "always" | "needed" | "off";
export type DarkEmailSenderPref = "original" | "dark";
export type DarkEmailDisplayState =
  | "plain"
  | "light"
  | "off"
  | "already-dark"
  | "adapted"
  | "authored"
  | "original";
export type DarkEmailCanvas = "dark" | "sender-dark" | "light";

export interface DarkEmailResult {
  state: DarkEmailDisplayState;
  canvas: DarkEmailCanvas;
  canToggle: boolean;
  authoredDark: boolean;
  fromCache?: boolean;
  ms?: number;
}

export interface DarkSupportDetection {
  supported: boolean;
  via: string | null;
}

export interface AnalyzeResult {
  lightArea: number;
  darkArea: number;
  imgArea: number;
  bodyArea: number;
  imageHeavy: boolean;
  alreadyDark: boolean;
}

export interface AdaptStats {
  elements: number;
  backgrounds: number;
  texts: number;
  borders: number;
  buttons: number;
  chips: number;
  gradients: number;
  ms: number;
  canvas: string;
  rules: number;
  fromCache?: boolean;
  aborted?: boolean;
}

export interface DarkEmailCacheKeyInput {
  messageId?: string;
  rawHtml: string;
  remoteImagesLoaded?: boolean;
  dimImages?: boolean;
  mode?: DarkEmailMode;
  targets?: Partial<DarkEmailTargets>;
}

export interface AdaptOptions {
  targets?: Partial<DarkEmailTargets>;
  dimImages?: boolean;
  cacheKey?: DarkEmailCacheKeyInput;
  /** Skip reading from the LRU cache while still writing the fresh result into it. */
  bypassCache?: boolean;
  /** Optional wall-time budget in ms (defaults to 150 ms when element count exceeds 5,000). */
  budgetMs?: number;
}

export interface AdaptAsyncOptions extends AdaptOptions {
  /** Number of elements processed per idle chunk for large emails (default 400). */
  chunkSize?: number;
  /** Element threshold above which chunked idle processing is used (default 5,000). */
  largeThreshold?: number;
  /** Optional abort signal if the frame is unmounted or navigated away. */
  signal?: AbortSignal;
}

export interface ApplyDarkEmailOptions {
  rawHtml: string;
  theme: "dark" | "light";
  mode: DarkEmailMode;
  dimImages?: boolean;
  showOriginal?: boolean;
  messageId?: string;
  remoteImagesLoaded?: boolean;
  targets?: Partial<DarkEmailTargets>;
  isPlainText?: boolean;
  /** Skip reading from the LRU cache while still writing the fresh result into it. */
  bypassCache?: boolean;
  budgetMs?: number;
}

export const DEFAULT_TARGETS: Readonly<DarkEmailTargets> = {
  canvas: "#17191d",
  surface: "#1f2228",
  raised: "#282c34",
  text: "#e6e9ee",
  textMuted: "#aeb6c2",
  border: "#343941",
  link: "#8ab4ff",
};

const NEUTRAL_C = 0.035;

const SKIP_TAGS = new Set([
  "script",
  "style",
  "head",
  "meta",
  "link",
  "title",
  "img",
  "picture",
  "source",
  "svg",
  "video",
  "canvas",
  "br",
  "wbr",
  "noscript",
]);

const BGCOLOR_ATTR_TAGS = new Set([
  "body",
  "table",
  "tr",
  "td",
  "th",
  "thead",
  "tbody",
  "tfoot",
]);

const NAMED_COLORS: Readonly<Record<string, string>> = {
  aliceblue: "#f0f8ff",
  antiquewhite: "#faebd7",
  aqua: "#00ffff",
  aquamarine: "#7fffd4",
  azure: "#f0ffff",
  beige: "#f5f5dc",
  bisque: "#ffe4c4",
  black: "#000000",
  blanchedalmond: "#ffebcd",
  blue: "#0000ff",
  blueviolet: "#8a2be2",
  brown: "#a52a2a",
  burlywood: "#deb887",
  cadetblue: "#5f9ea0",
  chartreuse: "#7fff00",
  chocolate: "#d2691e",
  coral: "#ff7f50",
  cornflowerblue: "#6495ed",
  cornsilk: "#fff8dc",
  crimson: "#dc143c",
  cyan: "#00ffff",
  darkblue: "#00008b",
  darkcyan: "#008b8b",
  darkgoldenrod: "#b8860b",
  darkgray: "#a9a9a9",
  darkgreen: "#006400",
  darkgrey: "#a9a9a9",
  darkkhaki: "#bdb76b",
  darkmagenta: "#8b008b",
  darkolivegreen: "#556b2f",
  darkorange: "#ff8c00",
  darkorchid: "#9932cc",
  darkred: "#8b0000",
  darksalmon: "#e9967a",
  darkseagreen: "#8fbc8f",
  darkslateblue: "#483d8b",
  darkslategray: "#2f4f4f",
  darkslategrey: "#2f4f4f",
  darkturquoise: "#00ced1",
  darkviolet: "#9400d3",
  deeppink: "#ff1493",
  deepskyblue: "#00bfff",
  dimgray: "#696969",
  dimgrey: "#696969",
  dodgerblue: "#1e90ff",
  firebrick: "#b22222",
  floralwhite: "#fffaf0",
  forestgreen: "#228b22",
  fuchsia: "#ff00ff",
  gainsboro: "#dcdcdc",
  ghostwhite: "#f8f8ff",
  gold: "#ffd700",
  goldenrod: "#daa520",
  gray: "#808080",
  green: "#008000",
  greenyellow: "#adff2f",
  grey: "#808080",
  honeydew: "#f0fff0",
  hotpink: "#ff69b4",
  indianred: "#cd5c5c",
  indigo: "#4b0082",
  ivory: "#fffff0",
  khaki: "#f0e68c",
  lavender: "#e6e6fa",
  lavenderblush: "#fff0f5",
  lawngreen: "#7cfc00",
  lemonchiffon: "#fffacd",
  lightblue: "#add8e6",
  lightcoral: "#f08080",
  lightcyan: "#e0ffff",
  lightgoldenrodyellow: "#fafad2",
  lightgray: "#d3d3d3",
  lightgreen: "#90ee90",
  lightgrey: "#d3d3d3",
  lightpink: "#ffb6c1",
  lightsalmon: "#ffa07a",
  lightseagreen: "#20b2aa",
  lightskyblue: "#87cefa",
  lightslategray: "#778899",
  lightslategrey: "#778899",
  lightsteelblue: "#b0c4de",
  lightyellow: "#ffffe0",
  lime: "#00ff00",
  limegreen: "#32cd32",
  linen: "#faf0e6",
  magenta: "#ff00ff",
  maroon: "#800000",
  mediumaquamarine: "#66cdaa",
  mediumblue: "#0000cd",
  mediumorchid: "#ba55d3",
  mediumpurple: "#9370db",
  mediumseagreen: "#3cb371",
  mediumslateblue: "#7b68ee",
  mediumspringgreen: "#00fa9a",
  mediumturquoise: "#48d1cc",
  mediumvioletred: "#c71585",
  midnightblue: "#191970",
  mintcream: "#f5fffa",
  mistyrose: "#ffe4e1",
  moccasin: "#ffe4b5",
  navajowhite: "#ffdead",
  navy: "#000080",
  oldlace: "#fdf5e6",
  olive: "#808000",
  olivedrab: "#6b8e23",
  orange: "#ffa500",
  orangered: "#ff4500",
  orchid: "#da70d6",
  palegoldenrod: "#eee8aa",
  palegreen: "#98fb98",
  paleturquoise: "#afeeee",
  palevioletred: "#db7093",
  papayawhip: "#ffefd5",
  peachpuff: "#ffdab9",
  peru: "#cd853f",
  pink: "#ffc0cb",
  plum: "#dda0dd",
  powderblue: "#b0e0e6",
  purple: "#800080",
  rebeccapurple: "#663399",
  red: "#ff0000",
  rosybrown: "#bc8f8f",
  royalblue: "#4169e1",
  saddlebrown: "#8b4513",
  salmon: "#fa8072",
  sandybrown: "#f4a460",
  seagreen: "#2e8b57",
  seashell: "#fff5ee",
  sienna: "#a0522d",
  silver: "#c0c0c0",
  skyblue: "#87ceeb",
  slateblue: "#6a5acd",
  slategray: "#708090",
  slategrey: "#708090",
  snow: "#fffafa",
  springgreen: "#00ff7f",
  steelblue: "#4682b4",
  tan: "#d2b48c",
  teal: "#008080",
  thistle: "#d8bfd8",
  tomato: "#ff6347",
  turquoise: "#40e0d0",
  violet: "#ee82ee",
  wheat: "#f5deb3",
  white: "#ffffff",
  whitesmoke: "#f5f5f5",
  yellow: "#ffff00",
  yellowgreen: "#9acd32",
};

// ---------- colour math ----------

function clamp(x: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, x));
}

function s2l(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function l2s(c: number): number {
  return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

function parseChannel255(token: string): number {
  if (token === "none") return 0;
  if (token.endsWith("%")) {
    const pct = Number.parseFloat(token.slice(0, -1));
    return Number.isFinite(pct) ? clamp(Math.round((pct / 100) * 255), 0, 255) : 0;
  }
  const n = Number.parseFloat(token);
  return Number.isFinite(n) ? clamp(n, 0, 255) : 0;
}

function parseUnitChannel(token: string): number {
  if (token === "none") return 0;
  if (token.endsWith("%")) {
    const pct = Number.parseFloat(token.slice(0, -1));
    return Number.isFinite(pct) ? clamp(Math.round((pct / 100) * 255), 0, 255) : 0;
  }
  const n = Number.parseFloat(token);
  return Number.isFinite(n) ? clamp(Math.round(clamp(n, 0, 1) * 255), 0, 255) : 0;
}

function parseAlpha(token: string | undefined): number {
  if (token == null) return 1;
  if (token === "none") return 0;
  const val = token.endsWith("%")
    ? Number.parseFloat(token.slice(0, -1)) / 100
    : Number.parseFloat(token);
  return Number.isFinite(val) ? clamp(val, 0, 1) : 1;
}

const RGB_RE =
  /^rgba?\(\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?%?|none)[\s,]+([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?%?|none)[\s,]+([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?%?|none)(?:\s*[,/]\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?%?|none))?\s*\)$/;

const COLOR_SRGB_RE =
  /^color\(\s*srgb\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?%?|none)\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?%?|none)\s+([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?%?|none)(?:\s*\/\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?%?|none))?\s*\)$/;

const HEX_RE = /^#([0-9a-f]{3,8})$/;

export function parseColor(str: string | null | undefined): RgbaColor | null {
  if (!str) return null;
  const s = String(str).trim().toLowerCase();
  if (!s) return null;
  if (s === "transparent") return { r: 0, g: 0, b: 0, a: 0 };

  let m = RGB_RE.exec(s);
  if (m) {
    return {
      r: parseChannel255(m[1]),
      g: parseChannel255(m[2]),
      b: parseChannel255(m[3]),
      a: parseAlpha(m[4]),
    };
  }

  m = COLOR_SRGB_RE.exec(s);
  if (m) {
    return {
      r: parseUnitChannel(m[1]),
      g: parseUnitChannel(m[2]),
      b: parseUnitChannel(m[3]),
      a: parseAlpha(m[4]),
    };
  }

  m = HEX_RE.exec(s);
  if (m) {
    let h = m[1];
    if (h.length !== 3 && h.length !== 4 && h.length !== 6 && h.length !== 8) {
      return null;
    }
    if (h.length === 3 || h.length === 4) {
      h = h
        .split("")
        .map((c) => c + c)
        .join("");
    }
    return {
      r: Number.parseInt(h.slice(0, 2), 16),
      g: Number.parseInt(h.slice(2, 4), 16),
      b: Number.parseInt(h.slice(4, 6), 16),
      a: h.length === 8 ? Number.parseInt(h.slice(6, 8), 16) / 255 : 1,
    };
  }

  const namedHex = NAMED_COLORS[s];
  if (namedHex) return parseColor(namedHex);
  return null;
}

export function rgbToOklch({ r, g, b }: RgbColor): OklchColor {
  const R = s2l(r / 255);
  const G = s2l(g / 255);
  const B = s2l(b / 255);
  const l = Math.cbrt(0.4122214708 * R + 0.5363325363 * G + 0.0514459929 * B);
  const m = Math.cbrt(0.2119034982 * R + 0.6806995451 * G + 0.1073969566 * B);
  const s = Math.cbrt(0.0883024619 * R + 0.2817188376 * G + 0.6299787005 * B);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const BB = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  let h = (Math.atan2(BB, A) * 180) / Math.PI;
  if (h < 0) h += 360;
  return { L, C: Math.hypot(A, BB), h };
}

function oklchToLinear(L: number, C: number, h: number): [number, number, number] {
  const rad = (h * Math.PI) / 180;
  const a = C * Math.cos(rad);
  const b = C * Math.sin(rad);
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ];
}

function inGamut(rgb: [number, number, number]): boolean {
  return (
    rgb[0] >= -0.0005 &&
    rgb[0] <= 1.0005 &&
    rgb[1] >= -0.0005 &&
    rgb[1] <= 1.0005 &&
    rgb[2] >= -0.0005 &&
    rgb[2] <= 1.0005
  );
}

export function oklchToRgb(L: number, C: number, h: number): RgbColor {
  let rgb = oklchToLinear(L, C, h);
  if (!inGamut(rgb)) {
    let lo = 0;
    let hi = C;
    for (let i = 0; i < 14; i += 1) {
      const mid = (lo + hi) / 2;
      if (inGamut(oklchToLinear(L, mid, h))) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    rgb = oklchToLinear(L, lo, h);
  }
  return {
    r: Math.round(clamp(l2s(clamp(rgb[0], 0, 1)), 0, 1) * 255),
    g: Math.round(clamp(l2s(clamp(rgb[1], 0, 1)), 0, 1) * 255),
    b: Math.round(clamp(l2s(clamp(rgb[2], 0, 1)), 0, 1) * 255),
  };
}

export function relLum({ r, g, b }: RgbColor): number {
  return 0.2126 * s2l(r / 255) + 0.7152 * s2l(g / 255) + 0.0722 * s2l(b / 255);
}

export function contrast(c1: RgbColor, c2: RgbColor): number {
  const a = relLum(c1);
  const b = relLum(c2);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

export function over(fg: RgbaColor, bg: RgbColor): RgbaColor {
  const alpha = clamp(fg.a, 0, 1);
  return {
    r: fg.r * alpha + bg.r * (1 - alpha),
    g: fg.g * alpha + bg.g * (1 - alpha),
    b: fg.b * alpha + bg.b * (1 - alpha),
    a: 1,
  };
}

function toCssColor(c: RgbaColor): string {
  const r = Math.round(clamp(c.r, 0, 255));
  const g = Math.round(clamp(c.g, 0, 255));
  const b = Math.round(clamp(c.b, 0, 255));
  if (c.a < 1) {
    return `rgba(${r},${g},${b},${+c.a.toFixed(3)})`;
  }
  return `rgb(${r},${g},${b})`;
}

function toHex(c: RgbColor): string {
  return (
    "#" +
    [c.r, c.g, c.b]
      .map((x) => Math.round(clamp(x, 0, 255)).toString(16).padStart(2, "0"))
      .join("")
  );
}

function relStep(L: number): number {
  return clamp((Math.min(L, 0.97) - 0.97) * 0.45, -0.045, 0);
}

function resolveTargets(partial?: Partial<DarkEmailTargets>): DarkEmailTargets {
  return { ...DEFAULT_TARGETS, ...partial };
}

/**
 * Maps a light or mid background color into the dark palette, preserving hue for chromatic colors.
 * Returns `null` when the color is already dark (`L < 0.5`).
 */
export function mapBackground(
  c: RgbaColor,
  depth: number,
  targets: DarkEmailTargets = DEFAULT_TARGETS,
): RgbaColor | null {
  const o = rgbToOklch(c);
  const neutral = o.C < (o.L >= 0.8 ? 0.02 : NEUTRAL_C);
  const tierHex = depth <= 0 ? targets.canvas : depth === 1 ? targets.surface : targets.raised;
  const tier = parseColor(tierHex) ?? { r: 23, g: 25, b: 29, a: 1 };
  const tL = rgbToOklch(tier).L;

  if (o.L >= 0.8) {
    if (neutral) {
      return {
        ...oklchToRgb(tL + relStep(o.L), Math.min(o.C, 0.012), o.h),
        a: c.a,
      };
    }
    return {
      ...oklchToRgb(
        clamp(tL + 0.035 + relStep(o.L), 0.2, 0.33),
        clamp(o.C * 0.6, 0.025, 0.07),
        o.h,
      ),
      a: c.a,
    };
  }
  if (o.L >= 0.5) {
    const L = clamp(tL + 0.06 + (o.L - 0.5) * 0.12, 0.2, 0.4);
    return {
      ...oklchToRgb(L, neutral ? Math.min(o.C, 0.012) : o.C * 0.8, o.h),
      a: c.a,
    };
  }
  return null;
}

/**
 * Maps a button background color. Brand-colored buttons keep hue and chroma; dark buttons
 * with contrast < 1.6 against the surface behind them are lifted with `lifted: true`.
 */
export function mapButton(c: RgbaColor, behind: RgbColor): MappedButtonColor | null {
  const o = rgbToOklch(c);
  const bL = rgbToOklch(behind).L;
  if (o.L >= 0.5) {
    const L = o.C < NEUTRAL_C ? 0.36 : clamp(o.L - 0.1, 0.46, 0.64);
    return {
      ...oklchToRgb(L, o.C < NEUTRAL_C ? Math.min(o.C, 0.012) : o.C, o.h),
      a: c.a,
    };
  }
  if (contrast(c, behind) < 1.6) {
    const L = clamp(Math.max(o.L + 0.14, bL + 0.13), 0.34, 0.5);
    return { ...oklchToRgb(L, o.C, o.h), a: c.a, lifted: true };
  }
  return null;
}

/** Computes target lightness separation mirroring the original panel-vs-parent contrast. */
export function sepTarget(orig: RgbColor, parentOrig: RgbColor): number {
  const d = Math.abs(rgbToOklch(orig).L - rgbToOklch(parentOrig).L);
  if (d < 0.012) return 0;
  return clamp(0.028 + d * 0.25, 0.03, 0.065);
}

/** Ensures a mapped surface stays separated from `behind` by `target` in direction `dir` (+1 or -1). */
export function separated(
  mapped: RgbaColor,
  behind: RgbColor,
  target: number,
  dir: number,
): RgbaColor {
  if (!target) return mapped;
  const m = rgbToOklch(mapped);
  const b = rgbToOklch(behind);
  const signedDiff = (m.L - b.L) * (dir >= 0 ? 1 : -1);
  if (signedDiff >= target - 0.002) return mapped;
  const L = clamp(b.L + (dir >= 0 ? 1 : -1) * target, 0.15, 0.37);
  return { ...oklchToRgb(L, m.C, m.h), a: mapped.a };
}

/** Preserves original panel-vs-parent lightness separation in the same direction. */
export function keepSeparation(
  mapped: RgbaColor,
  behind: RgbColor,
  orig: RgbColor,
  parentOrig: RgbColor,
): RgbaColor {
  const target = sepTarget(orig, parentOrig);
  const dir = rgbToOklch(orig).L >= rgbToOklch(parentOrig).L ? 1 : -1;
  return separated(mapped, behind, target, dir);
}

/**
 * Adjusts text lightness in OKLCH until it reaches `target` contrast on `bg`, preserving hue.
 * Returns `null` if the color already meets `target`.
 */
export function ensureContrast(
  fg: RgbaColor,
  bg: RgbColor,
  target: number,
  preferLight: boolean,
): RgbaColor | null {
  const effectiveFg = fg.a < 1 ? over(fg, bg) : fg;
  if (contrast(effectiveFg, bg) >= target) return null;

  const o = rgbToOklch(effectiveFg);
  const dir = preferLight ? 1 : -1;
  let L = o.L;

  for (let i = 0; i < 70; i += 1) {
    L = clamp(L + dir * 0.015, 0, 1);
    const cur: RgbaColor = { ...oklchToRgb(L, o.C, o.h), a: fg.a };
    const vis = cur.a < 1 ? over(cur, bg) : cur;
    if (contrast(vis, bg) >= target) return cur;
    if (L === 0 || L === 1) break;
  }

  const nearWhite: RgbaColor = { r: 240, g: 242, b: 245, a: 1 };
  const nearBlack: RgbaColor = { r: 17, g: 19, b: 22, a: 1 };
  return contrast(nearWhite, bg) >= contrast(nearBlack, bg) ? nearWhite : nearBlack;
}

// ---------- detection (runs on RAW html, before DOMPurify strips <meta>) ----------

export function detectDarkSupport(rawHtml: string | null | undefined): DarkSupportDetection {
  const s = String(rawHtml ?? "");
  if (!s) return { supported: false, via: null };

  const metaRe = /<meta\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = metaRe.exec(s))) {
    const tag = m[0];
    const nameMatch = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    if (!nameMatch) continue;
    const nameVal = (nameMatch[1] ?? nameMatch[2] ?? nameMatch[3] ?? "").trim().toLowerCase();
    if (nameVal !== "color-scheme" && nameVal !== "supported-color-schemes") continue;
    const contentMatch = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const content = (contentMatch?.[1] ?? contentMatch?.[2] ?? contentMatch?.[3] ?? "").trim();
    if (/\bdark\b/i.test(content) && !/^\s*light\s+only\s*$/i.test(content)) {
      return { supported: true, via: `meta ${nameVal}` };
    }
  }

  if (/prefers-color-scheme\s*:\s*dark/i.test(s)) {
    return { supported: true, via: "@media prefers-color-scheme: dark" };
  }

  const csRe = /(?:^|[;{\s"'])color-scheme\s*:\s*([^;}"']+)/gi;
  while ((m = csRe.exec(s))) {
    const val = m[1].trim();
    if (/\bdark\b/i.test(val) && !/^\s*light\s+only\s*$/i.test(val)) {
      return { supported: true, via: "color-scheme property" };
    }
  }

  if (/\[data-(ogsc|ogsb)\b/i.test(s)) {
    return { supported: false, via: null };
  }

  return { supported: false, via: null };
}

function stripCssImportant(raw: string): { value: string; important: boolean } {
  const m = /\s*!\s*important\s*$/i.exec(raw);
  if (m) {
    return { value: raw.slice(0, m.index).trim(), important: true };
  }
  return { value: raw.trim(), important: false };
}

function parseColorFromShorthand(raw: string): RgbaColor | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (bgImageKind(trimmed) === "gradient") {
    const st = gradientColors(trimmed);
    if (st.length > 0) return avgColor(st);
  }
  const direct = parseColor(trimmed);
  if (direct) return direct;

  // Remove url(...) fragments before scanning for a color token.
  const withoutUrls = trimmed.replace(/url\((?:"[^"]*"|'[^']*'|[^)]*)\)/gi, " ").trim();
  if (!withoutUrls) return null;

  const funcMatch = /(rgba?\([^)]*\)|color\(\s*srgb\s+[^)]*\))/i.exec(withoutUrls);
  if (funcMatch) {
    const parsed = parseColor(funcMatch[1]);
    if (parsed) return parsed;
  }

  const tokens = withoutUrls.split(/\s+/);
  for (const tok of tokens) {
    const clean = tok.replace(/[,;]+$/g, "");
    if (!clean) continue;
    const parsed = parseColor(clean);
    if (parsed) return parsed;
  }
  return null;
}

function splitCssDeclarations(styleText: string): string[] {
  const decls: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < styleText.length; i += 1) {
    const ch = styleText[i];
    if (quote) {
      if (ch === quote && styleText[i - 1] !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")" && depth > 0) {
      depth -= 1;
    } else if (ch === ";" && depth === 0) {
      decls.push(styleText.slice(start, i));
      start = i + 1;
    }
  }
  if (start < styleText.length) {
    decls.push(styleText.slice(start));
  }
  return decls;
}

function parseBgFromInlineStyleText(styleText: string): { found: boolean; color: RgbaColor | null } {
  let found = false;
  let color: RgbaColor | null = null;
  let colorImportant = false;

  for (const rawDecl of splitCssDeclarations(styleText)) {
    const colon = rawDecl.indexOf(":");
    if (colon === -1) continue;
    const prop = rawDecl.slice(0, colon).trim().toLowerCase();
    if (prop !== "background-color" && prop !== "background") continue;
    const { value, important } = stripCssImportant(rawDecl.slice(colon + 1));
    if (!value) continue;
    if (colorImportant && !important) continue;

    if (prop === "background-color") {
      const parsed = parseColor(value);
      if (parsed) {
        found = true;
        color = parsed;
        colorImportant = important;
      }
    } else {
      const parsed = parseColorFromShorthand(value);
      if (parsed) {
        found = true;
        color = parsed;
        colorImportant = important;
      } else if (/^(?:none|transparent|initial|unset)$/i.test(value)) {
        found = true;
        color = { r: 0, g: 0, b: 0, a: 0 };
        colorImportant = important;
      }
    }
  }

  return { found, color };
}

function extractAttrFromTag(tagAttrs: string, attrName: string): string | null {
  const re = new RegExp(
    `(?:^|\\s)${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'=<>` + "`" + `]+))`,
    "i",
  );
  const m = re.exec(tagAttrs);
  if (!m) return null;
  return (m[1] ?? m[2] ?? m[3] ?? "").trim();
}

/**
 * Extracts a `<body bgcolor="...">` or `<body style="...background(-color)...">` color from
 * raw email HTML before DOMPurify / `prepareEmailHtml` strips attributes from `<body>`.
 */
export function extractRawBodyBackground(rawHtml: string | null | undefined): RgbaColor | null {
  const s = String(rawHtml ?? "");
  if (!s || !/<body\b/i.test(s)) return null;

  // Strip comments, <style>, and <script> blocks so we match the real opening <body> tag.
  const stripped = s
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "");

  const bodyTagMatch = /<body\b((?:[^>"']|"[^"]*"|'[^']*')*)>/i.exec(stripped);
  if (!bodyTagMatch) return null;
  const attrs = bodyTagMatch[1] ?? "";

  const styleAttr = extractAttrFromTag(attrs, "style");
  if (styleAttr) {
    const fromStyle = parseBgFromInlineStyleText(styleAttr);
    if (fromStyle.found) {
      return fromStyle.color;
    }
  }

  const bgcolorAttr = extractAttrFromTag(attrs, "bgcolor");
  if (bgcolorAttr) {
    return parseBgcolorAttr(bgcolorAttr);
  }

  return null;
}

// ---------- authored dark-mode media query control ----------

interface AuthoredMediaRecord {
  media: MediaList;
  originalText: string;
  kind: "dark" | "light";
}

interface SavedInlineBg {
  backgroundColor: string;
  backgroundColorPriority: string;
}

interface AuthoredDocState {
  records: AuthoredMediaRecord[];
  seenMedia: Set<MediaList>;
  prevColorScheme: string;
  prevColorSchemePriority: string;
  hasCapturedColorScheme: boolean;
  prevHtmlBg: SavedInlineBg | null;
  prevBodyBg: SavedInlineBg | null;
  appliedAuthoredHtmlBg: boolean;
  appliedAlreadyDarkBg: boolean;
  lastTargets?: Partial<DarkEmailTargets>;
}

const authoredStateMap = new WeakMap<Document, AuthoredDocState>();

function getOrCreateAuthoredState(doc: Document): AuthoredDocState {
  let state = authoredStateMap.get(doc);
  if (!state) {
    state = {
      records: [],
      seenMedia: new Set(),
      prevColorScheme: "",
      prevColorSchemePriority: "",
      hasCapturedColorScheme: false,
      prevHtmlBg: null,
      prevBodyBg: null,
      appliedAuthoredHtmlBg: false,
      appliedAlreadyDarkBg: false,
    };
    authoredStateMap.set(doc, state);
  }
  return state;
}

function captureInlineBg(el: HTMLElement): SavedInlineBg {
  return {
    backgroundColor: el.style.getPropertyValue("background-color"),
    backgroundColorPriority: el.style.getPropertyPriority("background-color"),
  };
}

function restoreInlineBg(el: HTMLElement, saved: SavedInlineBg): void {
  if (saved.backgroundColor) {
    el.style.setProperty("background-color", saved.backgroundColor, saved.backgroundColorPriority);
  } else {
    el.style.removeProperty("background-color");
  }
}

function paintElementBg(el: HTMLElement, color: RgbaColor): void {
  const css = toCssColor({ ...color, a: 1 });
  el.style.setProperty("background-color", css, "important");
}

function restoreEnginePaintedBg(doc: Document): void {
  const state = authoredStateMap.get(doc);
  if (!state) return;
  if (state.prevHtmlBg && doc.documentElement) {
    restoreInlineBg(doc.documentElement, state.prevHtmlBg);
    state.prevHtmlBg = null;
  }
  if (state.prevBodyBg && doc.body) {
    restoreInlineBg(doc.body, state.prevBodyBg);
    state.prevBodyBg = null;
  }
  state.appliedAuthoredHtmlBg = false;
  state.appliedAlreadyDarkBg = false;
}

function paintAlreadyDarkBg(doc: Document, color: RgbaColor, paintBody: boolean): void {
  const state = getOrCreateAuthoredState(doc);
  if (doc.documentElement) {
    if (!state.prevHtmlBg) {
      state.prevHtmlBg = captureInlineBg(doc.documentElement);
    }
    paintElementBg(doc.documentElement, color);
  }
  if (paintBody && doc.body) {
    if (!state.prevBodyBg) {
      state.prevBodyBg = captureInlineBg(doc.body);
    }
    paintElementBg(doc.body, color);
  }
  state.appliedAlreadyDarkBg = true;
}

function resolveAuthoredDarkPageColor(
  doc: Document,
  targets?: Partial<DarkEmailTargets>,
): RgbaColor {
  const fallback =
    parseColor(resolveTargets(targets).canvas) ??
    parseColor(DEFAULT_TARGETS.canvas) ?? { r: 23, g: 25, b: 29, a: 1 };
  const win = doc.defaultView;
  if (!win || !doc.body || !doc.documentElement) return fallback;

  // 1. Computed body background after forcing authored dark.
  const bodyBg = elementBgColor(doc.body, getComputed(win, doc.body));
  if (bodyBg && bodyBg.a >= 0.5 && rgbToOklch(bodyBg).L < 0.7) {
    return bodyBg;
  }

  // 2. Sender-authored dark background on html/:root (never Hearth's BASE_STYLE white).
  if (hasSenderHtmlBackground(doc, win)) {
    const htmlBg = elementBgColor(doc.documentElement, getComputed(win, doc.documentElement));
    if (htmlBg && htmlBg.a >= 0.5 && rgbToOklch(htmlBg).L < 0.7) {
      return htmlBg;
    }
  }

  const bodyRect = doc.body.getBoundingClientRect();
  const rawBodyArea = Math.max(0, bodyRect.width) * Math.max(0, bodyRect.height);

  // 3. Headless/jsdom fallback for rewritten @media (prefers-color-scheme: dark) rules.
  if (rawBodyArea === 0) {
    const authoredRoot = activeAuthoredRootBg(doc);
    if (authoredRoot && rgbToOklch(authoredRoot).L < 0.7) {
      return authoredRoot;
    }
  }

  // 4. Largest dark painted descendant when body is transparent.
  if (rawBodyArea > 0) {
    let bestDark: RgbaColor | null = null;
    let bestArea = 0;
    const descendants = doc.body.querySelectorAll("*");
    for (let i = 0; i < descendants.length; i += 1) {
      const el = descendants[i];
      const tag = el.tagName.toLowerCase();
      if (SKIP_TAGS.has(tag)) continue;
      const r = el.getBoundingClientRect();
      const area = Math.max(0, r.width) * Math.max(0, r.height);
      if (area < 400 || area < bestArea) continue;
      const c = elementBgColor(el, getComputed(win, el));
      if (c && c.a >= 0.5 && rgbToOklch(c).L < 0.7) {
        bestDark = c;
        bestArea = area;
      }
    }
    if (bestDark) return bestDark;
  } else {
    const wrapperBg = findHeadlessWrapperBg(doc, win);
    if (wrapperBg && rgbToOklch(wrapperBg).L < 0.7) {
      return wrapperBg;
    }
  }

  return fallback;
}

function paintAuthoredHtmlBg(doc: Document, targets?: Partial<DarkEmailTargets>): void {
  if (!doc.documentElement) return;
  const state = getOrCreateAuthoredState(doc);
  if (targets !== undefined) {
    state.lastTargets = targets;
  }
  const darkColor = resolveAuthoredDarkPageColor(doc, targets ?? state.lastTargets);
  if (!state.prevHtmlBg) {
    state.prevHtmlBg = captureInlineBg(doc.documentElement);
  }
  paintElementBg(doc.documentElement, darkColor);
  state.appliedAuthoredHtmlBg = true;
}

function captureColorScheme(doc: Document, state: AuthoredDocState): void {
  if (state.hasCapturedColorScheme || !doc.documentElement) return;
  state.prevColorScheme = doc.documentElement.style.getPropertyValue("color-scheme");
  state.prevColorSchemePriority = doc.documentElement.style.getPropertyPriority("color-scheme");
  state.hasCapturedColorScheme = true;
}

function collectAuthoredMediaRules(doc: Document, state: AuthoredDocState): void {
  const walk = (rules: CSSRuleList) => {
    for (let i = 0; i < rules.length; i += 1) {
      const rule = rules[i] as CSSRule & {
        media?: MediaList;
        conditionText?: string;
        cssRules?: CSSRuleList;
      };
      if (rule.media) {
        const text = rule.conditionText || rule.media.mediaText || "";
        if (!state.seenMedia.has(rule.media)) {
          if (/prefers-color-scheme\s*:\s*dark/i.test(text)) {
            state.seenMedia.add(rule.media);
            state.records.push({ media: rule.media, originalText: text, kind: "dark" });
          } else if (/prefers-color-scheme\s*:\s*light/i.test(text)) {
            state.seenMedia.add(rule.media);
            state.records.push({ media: rule.media, originalText: text, kind: "light" });
          }
        }
      }
      if (rule.cssRules) {
        try {
          walk(rule.cssRules);
        } catch {
          // Ignore inaccessible nested rules.
        }
      }
    }
  };

  const sheets = doc.styleSheets;
  if (!sheets) return;
  for (let i = 0; i < sheets.length; i += 1) {
    const sheet = sheets[i];
    const owner = sheet.ownerNode as Element | null;
    if (owner && owner.id === DARK_EMAIL_STYLE_ID) continue;
    try {
      if (sheet.cssRules) walk(sheet.cssRules);
    } catch {
      // Cross-origin or inaccessible stylesheet.
    }
  }
}

/**
 * Forces the sender's `@media (prefers-color-scheme: dark)` rules ON (`all`) and `light`
 * rules OFF (`not all`), setting `color-scheme: dark` on `documentElement`.
 * Stores original media text in a WeakMap so `showAuthoredLight` / `restoreAuthoredMedia`
 * can switch cleanly in place without reloading.
 */
export function forceAuthoredDark(doc: Document): number {
  const state = getOrCreateAuthoredState(doc);
  captureColorScheme(doc, state);
  collectAuthoredMediaRules(doc, state);

  let changed = 0;
  for (const rec of state.records) {
    try {
      const next = rec.kind === "dark" ? "all" : "not all";
      if (rec.media.mediaText !== next) {
        rec.media.mediaText = next;
      }
      changed += 1;
    } catch {
      // Ignore read-only MediaList implementations.
    }
  }
  doc.documentElement?.style.setProperty("color-scheme", "dark");
  return changed;
}

/**
 * Turns the sender's dark rules OFF (`not all`), restores light media rules, and forces
 * `color-scheme: light` even when the OS appearance is dark.
 */
export function showAuthoredLight(doc: Document): void {
  const state = getOrCreateAuthoredState(doc);
  captureColorScheme(doc, state);
  collectAuthoredMediaRules(doc, state);

  for (const rec of state.records) {
    try {
      rec.media.mediaText = rec.kind === "dark" ? "not all" : rec.originalText;
    } catch {
      // Ignore read-only MediaList implementations.
    }
  }
  doc.documentElement?.style.setProperty("color-scheme", "light");
  restoreEnginePaintedBg(doc);
}

/** Restores all rewritten media rules, painted backgrounds, and `color-scheme` back to pre-engine values. */
export function restoreAuthoredMedia(doc: Document): void {
  const state = authoredStateMap.get(doc);
  if (!state) return;

  for (const rec of state.records) {
    try {
      rec.media.mediaText = rec.originalText;
    } catch {
      // Ignore read-only MediaList implementations.
    }
  }
  if (state.hasCapturedColorScheme && doc.documentElement) {
    if (state.prevColorScheme) {
      doc.documentElement.style.setProperty(
        "color-scheme",
        state.prevColorScheme,
        state.prevColorSchemePriority,
      );
    } else {
      doc.documentElement.style.removeProperty("color-scheme");
    }
    state.hasCapturedColorScheme = false;
  }
  restoreEnginePaintedBg(doc);
}

// ---------- DOM & style helpers ----------

type BgImageKind = "image" | "gradient" | "other" | null;

const GRADIENT_COLOR_RE =
  /(rgba?\([^)]*\)|color\(\s*srgb\s+[^)]*\)|#[0-9a-f]{3,8}\b)/gi;

function bgImageKind(bgImage: string | null | undefined): BgImageKind {
  const bi = bgImage || "none";
  if (bi === "none") return null;
  if (/url\(/i.test(bi)) return "image";
  if (/gradient\(/i.test(bi)) return "gradient";
  return "other";
}

function parseBgcolorAttr(raw: string | null): RgbaColor | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const direct = parseColor(trimmed);
  if (direct) return direct;
  if (/^[0-9a-f]{6}$/i.test(trimmed) || /^[0-9a-f]{3}$/i.test(trimmed)) {
    return parseColor(`#${trimmed}`);
  }
  return null;
}

function ownBg(el: Element, cs: CSSStyleDeclaration): RgbaColor | null {
  const c = parseColor(cs.backgroundColor);
  if (c && c.a > 0) return c;
  const tag = el.tagName.toLowerCase();
  if (BGCOLOR_ATTR_TAGS.has(tag)) {
    const inlineBg = (el as HTMLElement).style?.backgroundColor;
    if (!inlineBg) {
      const attrBg = parseBgcolorAttr(el.getAttribute("bgcolor"));
      if (attrBg) return attrBg;
    }
  }
  return c;
}

function avgColor(list: RgbaColor[]): RgbaColor {
  let r = 0;
  let g = 0;
  let b = 0;
  let a = 0;
  for (const c of list) {
    r += c.r;
    g += c.g;
    b += c.b;
    a += c.a;
  }
  const n = list.length || 1;
  return { r: r / n, g: g / n, b: b / n, a: a / n };
}

function gradientColors(bi: string): RgbaColor[] {
  const out: RgbaColor[] = [];
  GRADIENT_COLOR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = GRADIENT_COLOR_RE.exec(bi))) {
    const c = parseColor(m[1]);
    if (c) out.push(c);
  }
  return out;
}

function hasDirectText(el: Element): boolean {
  for (let n = el.firstChild; n; n = n.nextSibling) {
    if (n.nodeType === 3 && n.nodeValue && n.nodeValue.trim().length > 0) {
      return true;
    }
  }
  return false;
}

function parseFontWeight(raw: string | null | undefined): number {
  if (!raw) return 400;
  const s = raw.trim().toLowerCase();
  if (s === "bold" || s === "bolder") return 700;
  if (s === "normal" || s === "lighter") return 400;
  const n = Number.parseInt(s, 10);
  return Number.isFinite(n) ? n : 400;
}

function getComputed(win: Window, el: Element): CSSStyleDeclaration {
  return win.getComputedStyle(el);
}

function elementBgColor(el: Element, cs: CSSStyleDeclaration): RgbaColor | null {
  let c = ownBg(el, cs);
  if (bgImageKind(cs.backgroundImage) === "gradient") {
    const st = gradientColors(cs.backgroundImage);
    if (st.length) c = avgColor(st);
  }
  return c;
}

function styleDeclHasPaintedBg(style: CSSStyleDeclaration): boolean {
  const biKind = bgImageKind(style.backgroundImage);
  if (biKind === "gradient" || biKind === "image") return true;
  const bgc = parseColor(style.backgroundColor);
  if (bgc && bgc.a >= 0.5) return true;
  if (style.background) {
    const shorthandKind = bgImageKind(style.background);
    if (shorthandKind === "gradient" || shorthandKind === "image") return true;
    const parsed = parseColorFromShorthand(style.background);
    if (parsed && parsed.a >= 0.5) return true;
  }
  return false;
}

function mediaTextMatches(win: Window, mediaText: string): boolean {
  const trimmed = mediaText.trim().toLowerCase();
  if (!trimmed || trimmed === "all" || trimmed === "screen") return true;
  if (trimmed === "not all" || trimmed === "print") return false;
  try {
    if (typeof win.matchMedia === "function") {
      return win.matchMedia(mediaText).matches;
    }
  } catch {
    // Ignore unsupported media queries.
  }
  return false;
}

/**
 * Returns true when `<html>` has a sender-authored painted background rather than only
 * Hearth's `BASE_STYLE` (`<style data-hearth-base="1">html { background: #ffffff; }</style>`)
 * or a transparent default.
 */
function hasSenderHtmlBackground(doc: Document, win: Window): boolean {
  const root = doc.documentElement;
  if (!root) return false;

  const state = authoredStateMap.get(doc);
  const enginePaintedHtml = Boolean(state && (state.appliedAuthoredHtmlBg || state.appliedAlreadyDarkBg));
  if (!enginePaintedHtml && styleDeclHasPaintedBg(root.style)) {
    return true;
  }

  const hasBaseStyle = Boolean(doc.querySelector(`style[${HEARTH_BASE_STYLE_ATTR}]`));
  const htmlCs = getComputed(win, root);
  const htmlBg = elementBgColor(root, htmlCs);
  const htmlBgKind = bgImageKind(htmlCs.backgroundImage);

  if (!hasBaseStyle) {
    if (enginePaintedHtml) return false;
    return Boolean(
      (htmlBg && htmlBg.a >= 0.5) || htmlBgKind === "gradient" || htmlBgKind === "image",
    );
  }

  // Hearth's BASE_STYLE sets `html { background: #ffffff }`. Any gradient/image or non-white
  // computed background (when not painted by our own engine) must have come from the sender.
  if (!enginePaintedHtml) {
    if (htmlBgKind === "gradient" || htmlBgKind === "image") return true;
    if (
      htmlBg &&
      htmlBg.a >= 0.5 &&
      !(htmlBg.r === 255 && htmlBg.g === 255 && htmlBg.b === 255 && htmlBg.a === 1)
    ) {
      return true;
    }
  }

  // Check sender stylesheets (excluding Hearth's base style and injected dark-email override).
  const scanRules = (rules: CSSRuleList): boolean => {
    for (let i = 0; i < rules.length; i += 1) {
      const rule = rules[i] as CSSRule & {
        media?: MediaList;
        cssRules?: CSSRuleList;
        selectorText?: string;
        style?: CSSStyleDeclaration;
      };
      if (rule.media && rule.cssRules) {
        if (mediaTextMatches(win, rule.media.mediaText || "")) {
          if (scanRules(rule.cssRules)) return true;
        }
      } else if (rule.selectorText && rule.style) {
        let matchesRoot = false;
        try {
          matchesRoot = root.matches(rule.selectorText);
        } catch {
          matchesRoot = false;
        }
        if (matchesRoot && styleDeclHasPaintedBg(rule.style)) {
          return true;
        }
      } else if (rule.cssRules) {
        try {
          if (scanRules(rule.cssRules)) return true;
        } catch {
          // Ignore inaccessible nested rules.
        }
      }
    }
    return false;
  };

  const scannedSheets = new Set<CSSStyleSheet>();
  const styleEls = doc.querySelectorAll("style");
  for (let i = 0; i < styleEls.length; i += 1) {
    const styleEl = styleEls[i] as HTMLStyleElement;
    if (
      styleEl.id === DARK_EMAIL_STYLE_ID ||
      styleEl.hasAttribute(HEARTH_BASE_STYLE_ATTR)
    ) {
      if (styleEl.sheet) scannedSheets.add(styleEl.sheet);
      continue;
    }
    const sheet = styleEl.sheet;
    if (!sheet) continue;
    scannedSheets.add(sheet);
    try {
      if (sheet.cssRules && scanRules(sheet.cssRules)) return true;
    } catch {
      // Cross-origin or inaccessible stylesheet.
    }
  }

  const sheets = doc.styleSheets;
  if (sheets) {
    for (let i = 0; i < sheets.length; i += 1) {
      const sheet = sheets[i];
      if (scannedSheets.has(sheet)) continue;
      const owner = sheet.ownerNode as Element | null;
      if (!owner) continue;
      if (
        owner.id === DARK_EMAIL_STYLE_ID ||
        owner.hasAttribute(HEARTH_BASE_STYLE_ATTR)
      ) {
        continue;
      }
      try {
        if (sheet.cssRules && scanRules(sheet.cssRules)) return true;
      } catch {
        // Cross-origin or inaccessible stylesheet.
      }
    }
  }

  return false;
}

/**
 * Headless/jsdom fallback when `getBoundingClientRect()` returns 0x0: walks single-container
 * outer layout wrappers (e.g. `<body><table width="100%" bgcolor="#111"><tr><td>...`) to find
 * a painted full-page wrapper background.
 */
function findHeadlessWrapperBg(doc: Document, win: Window): RgbaColor | null {
  if (!doc.body) return null;
  let cur: Element | null = doc.body;
  for (let depth = 0; depth < 6 && cur; depth += 1) {
    const visibleChildren: Element[] = [];
    for (let i = 0; i < cur.children.length; i += 1) {
      const child = cur.children[i];
      const tag = child.tagName.toLowerCase();
      if (SKIP_TAGS.has(tag)) continue;
      const cs = getComputed(win, child);
      if (cs.display === "none") continue;
      visibleChildren.push(child);
    }
    if (visibleChildren.length !== 1) break;
    const only = visibleChildren[0];
    const c = elementBgColor(only, getComputed(win, only));
    if (c && c.a >= 0.5) return c;
    const tag = only.tagName.toLowerCase();
    if (
      tag === "table" ||
      tag === "tbody" ||
      tag === "thead" ||
      tag === "tr" ||
      tag === "td" ||
      tag === "div" ||
      tag === "center"
    ) {
      cur = only;
    } else {
      break;
    }
  }
  return null;
}

function bodyHasDomBg(doc: Document, win: Window | null): boolean {
  if (!doc.body || !win) return false;
  const c = elementBgColor(doc.body, getComputed(win, doc.body));
  return Boolean(c && c.a >= 0.5);
}

type AreaPolarity = "light" | "dark" | "mid";

function findPaintedAncestorPolarity(
  el: Element,
  paintedMap: Map<Element, AreaPolarity>,
): AreaPolarity | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const polarity = paintedMap.get(p);
    if (polarity !== undefined) return polarity;
  }
  return null;
}

// ---------- analysis ----------

export function analyze(doc: Document): AnalyzeResult {
  const win = doc.defaultView;
  if (!win || !doc.body || !doc.documentElement) {
    return {
      lightArea: 0,
      darkArea: 0,
      imgArea: 0,
      bodyArea: 1,
      imageHeavy: false,
      alreadyDark: false,
    };
  }

  let lightArea = 0;
  let darkArea = 0;
  let imgArea = 0;
  let coveredArea = 0;
  let best: RgbaColor | null = null;
  let bestArea = 0;

  const htmlHasSenderBg = hasSenderHtmlBackground(doc, win);
  const bodyDomBg = elementBgColor(doc.body, getComputed(win, doc.body));
  const bodyHasPaintedDomBg = Boolean(bodyDomBg && bodyDomBg.a >= 0.5);
  const bodyRect = doc.body.getBoundingClientRect();
  const rawBodyArea = Math.max(0, bodyRect.width) * Math.max(0, bodyRect.height);
  const bodyArea = Math.max(1, rawBodyArea);
  const els: Element[] = htmlHasSenderBg
    ? [doc.documentElement, doc.body, ...Array.from(doc.body.querySelectorAll("*"))]
    : [doc.body, ...Array.from(doc.body.querySelectorAll("*"))];

  const paintedMap = new Map<Element, AreaPolarity>();

  for (const el of els) {
    const tag = el.tagName.toLowerCase();
    const r = el.getBoundingClientRect();
    const area = Math.max(0, r.width) * Math.max(0, r.height);
    if (tag === "img") {
      imgArea += area;
      continue;
    }
    if ((SKIP_TAGS.has(tag) && el !== doc.body && el !== doc.documentElement) || area < 400) {
      continue;
    }
    const cs = getComputed(win, el);
    const c = elementBgColor(el, cs);
    if (!c || c.a < 0.5) continue;
    if (area >= bodyArea * 0.5 && area >= bestArea) {
      best = c;
      bestArea = area;
    }
    const L = rgbToOklch(c).L;
    const polarity: AreaPolarity = L >= 0.7 ? "light" : L < 0.5 ? "dark" : "mid";
    const ancestorPolarity = findPaintedAncestorPolarity(el, paintedMap);
    paintedMap.set(el, polarity);
    if (ancestorPolarity === null && el !== doc.documentElement && el !== doc.body) {
      coveredArea += Math.min(bodyArea, area);
    }
    if (ancestorPolarity !== polarity) {
      if (polarity === "light") lightArea += area;
      else if (polarity === "dark") darkArea += area;
    }
  }

  if (rawBodyArea > 0 && !htmlHasSenderBg && !bodyHasPaintedDomBg) {
    const unpaintedArea = Math.max(0, bodyArea - Math.min(bodyArea, coveredArea));
    lightArea += unpaintedArea;
  }

  let alreadyDark =
    (darkArea > lightArea * 1.5 && darkArea > bodyArea * 0.35) ||
    (best !== null && rgbToOklch(best).L < 0.5);

  // Fallback when layout metrics are unavailable (e.g., headless DOM without layout rects).
  if (rawBodyArea === 0 && lightArea === 0 && darkArea === 0) {
    const bodyBg = elementBgColor(doc.body, getComputed(win, doc.body));
    const htmlBg = htmlHasSenderBg
      ? elementBgColor(doc.documentElement, getComputed(win, doc.documentElement))
      : null;
    const rootBg =
      (bodyBg && bodyBg.a >= 0.5 ? bodyBg : null) ??
      (htmlBg && htmlBg.a >= 0.5 ? htmlBg : null) ??
      findHeadlessWrapperBg(doc, win);
    if (rootBg && rgbToOklch(rootBg).L < 0.5) {
      alreadyDark = true;
    }
  }

  return {
    lightArea,
    darkArea,
    imgArea,
    bodyArea,
    imageHeavy: imgArea / bodyArea > 0.6,
    alreadyDark,
  };
}

function activeAuthoredRootBg(doc: Document): RgbaColor | null {
  const state = authoredStateMap.get(doc);
  if (!state || !doc.body || !doc.documentElement) return null;
  const sheets = doc.styleSheets;
  if (!sheets) return null;

  const bodyHasInlineBg = Boolean(
    doc.body.style.backgroundColor || doc.body.style.background,
  );
  const htmlHasInlineBg = Boolean(
    doc.documentElement.style.backgroundColor || doc.documentElement.style.background,
  );

  let matched: RgbaColor | null = null;
  const scanRules = (rules: CSSRuleList, insideActiveAllMedia: boolean) => {
    for (let i = 0; i < rules.length; i += 1) {
      const rule = rules[i] as CSSRule & {
        media?: MediaList;
        cssRules?: CSSRuleList;
        selectorText?: string;
        style?: CSSStyleDeclaration;
      };
      if (rule.media && rule.cssRules) {
        const text = (rule.media.mediaText || "").trim().toLowerCase();
        if (text === "all") {
          scanRules(rule.cssRules, true);
        }
      } else if (insideActiveAllMedia && rule.selectorText && rule.style) {
        let matchesBody = false;
        let matchesHtml = false;
        try {
          matchesBody = doc.body.matches(rule.selectorText);
          matchesHtml = doc.documentElement.matches(rule.selectorText);
        } catch {
          matchesBody = false;
          matchesHtml = false;
        }
        if (matchesBody || matchesHtml) {
          const isImportant =
            rule.style.getPropertyPriority("background-color") === "important" ||
            rule.style.getPropertyPriority("background") === "important";
          const blockedByInline =
            !isImportant &&
            ((matchesBody && bodyHasInlineBg) || (!matchesBody && matchesHtml && htmlHasInlineBg));
          if (!blockedByInline) {
            const raw =
              rule.style.backgroundColor ||
              (rule.style.background ? rule.style.background.split(/\s+/)[0] : "");
            const parsed = parseColor(raw);
            if (parsed && parsed.a >= 0.5) {
              matched = parsed;
            }
          }
        }
      } else if (rule.cssRules) {
        try {
          scanRules(rule.cssRules, insideActiveAllMedia);
        } catch {
          // Ignore inaccessible nested rules.
        }
      }
    }
  };

  for (let i = 0; i < sheets.length; i += 1) {
    const sheet = sheets[i];
    const owner = sheet.ownerNode as Element | null;
    if (owner && owner.id === DARK_EMAIL_STYLE_ID) continue;
    try {
      if (sheet.cssRules) scanRules(sheet.cssRules, false);
    } catch {
      // Cross-origin or inaccessible stylesheet.
    }
  }
  return matched;
}

function rootComputedBg(doc: Document, win: Window): RgbaColor | null {
  const bodyBg = elementBgColor(doc.body, getComputed(win, doc.body));
  if (bodyBg && bodyBg.a >= 0.5) return bodyBg;

  if (hasSenderHtmlBackground(doc, win)) {
    const htmlBg = elementBgColor(doc.documentElement, getComputed(win, doc.documentElement));
    if (htmlBg && htmlBg.a >= 0.5) return htmlBg;
  }
  return null;
}

/**
 * Single-pass measurement combining `pageLightness` and `alreadyDark` checks so
 * `applyDarkEmail` avoids walking the DOM twice on cache misses.
 * For very large emails (> 5,000 elements), checks only root elements (O(1)) so
 * `applyDarkEmailAsync` can start chunked processing immediately.
 */
function measureDocumentLightnessAndDarkness(
  doc: Document,
  skipFullWalk = false,
  rawBodyBg: RgbaColor | null = null,
): { lightness: number; alreadyDark: boolean; pageColor: RgbaColor | null } {
  const win = doc.defaultView;
  if (!win || !doc.body || !doc.documentElement) {
    return { lightness: 1, alreadyDark: false, pageColor: null };
  }

  const base: RgbaColor = { r: 255, g: 255, b: 255, a: 1 };
  const htmlHasSenderBg = hasSenderHtmlBackground(doc, win);
  const bodyDomBg = elementBgColor(doc.body, getComputed(win, doc.body));
  const bodyHasPaintedDomBg = Boolean(bodyDomBg && bodyDomBg.a >= 0.5);
  const effectiveBodyBg = bodyHasPaintedDomBg
    ? bodyDomBg
    : rawBodyBg && rawBodyBg.a >= 0.5
      ? rawBodyBg
      : null;

  const bodyRect = doc.body.getBoundingClientRect();
  const rawBodyArea = Math.max(0, bodyRect.width) * Math.max(0, bodyRect.height);
  const bodyArea = Math.max(1, rawBodyArea);

  let best: RgbaColor | null = null;
  let bestArea = 0;
  let bestDescendant: RgbaColor | null = null;
  let bestDescendantArea = 0;
  let lightArea = 0;
  let darkArea = 0;
  let coveredArea = 0;

  let lightWrapperOverridesRawBody = false;

  if (rawBodyArea > 0 && !skipFullWalk) {
    const els: Element[] = htmlHasSenderBg
      ? [doc.documentElement, doc.body, ...Array.from(doc.body.querySelectorAll("*"))]
      : [doc.body, ...Array.from(doc.body.querySelectorAll("*"))];
    const paintedMap = new Map<Element, AreaPolarity>();
    for (const el of els) {
      const tag = el.tagName.toLowerCase();
      if (SKIP_TAGS.has(tag) && el !== doc.body && el !== doc.documentElement) continue;
      const r = el.getBoundingClientRect();
      const area = Math.max(0, r.width) * Math.max(0, r.height);
      if (area < 400 && area < bodyArea * 0.5) continue;
      const cs = getComputed(win, el);
      let c = elementBgColor(el, cs);
      if (el === doc.body && (!c || c.a < 0.5) && rawBodyBg && rawBodyBg.a >= 0.5) {
        c = rawBodyBg;
      }
      if (!c || c.a < 0.5) continue;

      if (area >= bodyArea * 0.5 && area >= bestArea) {
        best = c;
        bestArea = area;
      }
      if (
        el !== doc.documentElement &&
        el !== doc.body &&
        area >= bodyArea * 0.5 &&
        area >= bestDescendantArea
      ) {
        bestDescendant = c;
        bestDescendantArea = area;
      }
      if (area >= 400) {
        const L = rgbToOklch(c).L;
        const polarity: AreaPolarity = L >= 0.7 ? "light" : L < 0.5 ? "dark" : "mid";
        const ancestorPolarity = findPaintedAncestorPolarity(el, paintedMap);
        paintedMap.set(el, polarity);
        if (ancestorPolarity === null && el !== doc.documentElement && el !== doc.body) {
          coveredArea += Math.min(bodyArea, area);
        }
        if (ancestorPolarity !== polarity) {
          if (polarity === "light") lightArea += area;
          else if (polarity === "dark") darkArea += area;
        }
      }
    }

    if (!htmlHasSenderBg && !bodyHasPaintedDomBg && !(rawBodyBg && rawBodyBg.a >= 0.5)) {
      const unpaintedArea = Math.max(0, bodyArea - Math.min(bodyArea, coveredArea));
      lightArea += unpaintedArea;
    }

    // If a dark raw <body bgcolor>/<body style> is overridden by a light wrapper covering >= 50%
    // of body (e.g. dark gutter + white newsletter card), let the light wrapper win.
    if (
      bestDescendant &&
      rgbToOklch(bestDescendant).L >= 0.5 &&
      !bodyHasPaintedDomBg &&
      rawBodyBg &&
      rawBodyBg.a >= 0.5 &&
      rgbToOklch(rawBodyBg).L < 0.5
    ) {
      lightWrapperOverridesRawBody = true;
      best = bestDescendant;
    }
  }

  if (!best) {
    const headlessWrapper =
      rawBodyArea === 0 && !skipFullWalk ? findHeadlessWrapperBg(doc, win) : null;
    if (
      headlessWrapper &&
      rgbToOklch(headlessWrapper).L >= 0.5 &&
      !bodyHasPaintedDomBg &&
      rawBodyBg &&
      rawBodyBg.a >= 0.5 &&
      rgbToOklch(rawBodyBg).L < 0.5
    ) {
      lightWrapperOverridesRawBody = true;
      best = headlessWrapper;
    } else {
      best = effectiveBodyBg ?? rootComputedBg(doc, win) ?? headlessWrapper ?? base;
    }
  }

  let L = rgbToOklch(best).L;
  // Headless/jsdom fallback only: real browsers (rawBodyArea > 0) already evaluate rewritten @media rules.
  if (rawBodyArea === 0 && L >= 0.7) {
    const authoredBg = activeAuthoredRootBg(doc);
    if (authoredBg) {
      best = authoredBg;
      L = rgbToOklch(authoredBg).L;
    }
  }

  const lightness = +L.toFixed(3);
  const alreadyDark =
    rawBodyArea > 0 && !skipFullWalk
      ? !lightWrapperOverridesRawBody &&
        (lightness < 0.5 || (darkArea > lightArea * 1.5 && darkArea > bodyArea * 0.35))
      : lightness < 0.5;

  // Prefer body's own dark color (or dark rawBodyBg) over an inner card when painting html/body.
  const pageColor =
    effectiveBodyBg && rgbToOklch(effectiveBodyBg).L < 0.5
      ? effectiveBodyBg
      : best;

  return { lightness, alreadyDark, pageColor };
}

export function pageLightness(doc: Document): number {
  const win = doc.defaultView;
  if (!win || !doc.body || !doc.documentElement) return 1;

  let best: RgbaColor | null = null;
  let bestArea = 0;
  const htmlHasSenderBg = hasSenderHtmlBackground(doc, win);
  const bodyRect = doc.body.getBoundingClientRect();
  const rawBodyArea = Math.max(0, bodyRect.width) * Math.max(0, bodyRect.height);
  const bodyArea = Math.max(1, rawBodyArea);

  if (rawBodyArea > 0) {
    const els: Element[] = htmlHasSenderBg
      ? [doc.documentElement, doc.body, ...Array.from(doc.body.querySelectorAll("*"))]
      : [doc.body, ...Array.from(doc.body.querySelectorAll("*"))];
    for (const el of els) {
      const tag = el.tagName.toLowerCase();
      if (SKIP_TAGS.has(tag) && el !== doc.body && el !== doc.documentElement) continue;
      const r = el.getBoundingClientRect();
      const area = Math.max(0, r.width) * Math.max(0, r.height);
      if (area < bodyArea * 0.5) continue;
      const cs = getComputed(win, el);
      const c = elementBgColor(el, cs);
      if (c && c.a >= 0.5 && area >= bestArea) {
        best = c;
        bestArea = area;
      }
    }
  }

  if (!best) {
    best =
      rootComputedBg(doc, win) ??
      (rawBodyArea === 0 ? findHeadlessWrapperBg(doc, win) : null) ??
      { r: 255, g: 255, b: 255, a: 1 };
  }

  let L = rgbToOklch(best).L;
  // Headless/jsdom fallback only: real browsers (rawBodyArea > 0) already evaluate rewritten @media rules.
  if (rawBodyArea === 0 && L >= 0.7) {
    const authoredBg = activeAuthoredRootBg(doc);
    if (authoredBg) {
      L = rgbToOklch(authoredBg).L;
    }
  }
  return +L.toFixed(3);
}

// ---------- LRU cache ----------

interface CachedAdaptation {
  cssText: string;
  marks: Array<{ index: number; id: string }>;
  bgImgIndices: number[];
  elementCount: number;
  canvas: string;
  stats: Omit<AdaptStats, "ms" | "fromCache">;
}

const adaptationCache = new Map<string, CachedAdaptation>();

/** Fast deterministic 64-bit (dual FNV-1a) hex hash for HTML cache keys. */
export function hashHtml(str: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < str.length; i += 1) {
    const ch = str.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
}

function buildTargetsKey(targets?: Partial<DarkEmailTargets>): string {
  const T = resolveTargets(targets);
  return `${T.canvas},${T.surface},${T.raised},${T.text},${T.textMuted},${T.border},${T.link}`;
}

export function buildDarkEmailCacheKey(input: DarkEmailCacheKeyInput): string {
  const msg = input.messageId ?? "";
  const htmlHash = hashHtml(input.rawHtml);
  const remote = input.remoteImagesLoaded ? "1" : "0";
  const dim = input.dimImages ? "1" : "0";
  const mode = input.mode ?? "";
  const tKey = buildTargetsKey(input.targets);
  return `${msg}|${htmlHash}|${remote}|${dim}|${mode}|${ENGINE_VERSION}|${tKey}`;
}

function cacheGet(key: string): CachedAdaptation | undefined {
  const entry = adaptationCache.get(key);
  if (!entry) return undefined;
  // Promote to most-recently-used.
  adaptationCache.delete(key);
  adaptationCache.set(key, entry);
  return entry;
}

function cacheSet(key: string, entry: CachedAdaptation): void {
  if (adaptationCache.has(key)) {
    adaptationCache.delete(key);
  }
  adaptationCache.set(key, entry);
  while (adaptationCache.size > MAX_CACHE_ENTRIES) {
    const oldest = adaptationCache.keys().next().value;
    if (oldest !== undefined) {
      adaptationCache.delete(oldest);
    } else {
      break;
    }
  }
}

export function clearDarkEmailCache(): void {
  adaptationCache.clear();
}

export function getDarkEmailCacheSize(): number {
  return adaptationCache.size;
}

// ---------- inline image inspection ----------

interface ImageLuminanceInfo {
  transparent: number;
  meanLum: number;
}

function inspectInlineImage(img: HTMLImageElement, doc: Document): ImageLuminanceInfo | null {
  try {
    const w = 32;
    const h = 32;
    const canvas = doc.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    if (!data || data.length === 0) return null;
    let transparent = 0;
    let lum = 0;
    let opaque = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 40) {
        transparent += 1;
        continue;
      }
      opaque += 1;
      lum += relLum({ r: data[i], g: data[i + 1], b: data[i + 2] });
    }
    const total = data.length / 4;
    return {
      transparent: transparent / total,
      meanLum: opaque > 0 ? lum / opaque : 1,
    };
  } catch {
    return null;
  }
}

// ---------- adaptation engine (batched reads -> single write) ----------

const BORDER_SIDES = [
  ["top", "borderTopWidth", "borderTopStyle", "borderTopColor"],
  ["right", "borderRightWidth", "borderRightStyle", "borderRightColor"],
  ["bottom", "borderBottomWidth", "borderBottomStyle", "borderBottomColor"],
  ["left", "borderLeftWidth", "borderLeftStyle", "borderLeftColor"],
] as const;

interface ElementSnapshot {
  el: Element;
  index: number;
  tag: string;
  skip: boolean;
  bg: RgbaColor | null;
  bgImage: string;
  bgKind: BgImageKind;
  color: RgbaColor | null;
  fontSize: number;
  fontWeight: number;
  borders: Array<{ side: string; color: RgbaColor }>;
  isTextCandidate: boolean;
  isButtonLike: boolean;
  bulletproofLink: Element | null;
}

interface ImageReadInfo {
  img: HTMLImageElement;
  index: number;
  info: ImageLuminanceInfo;
}

interface RemoteLogoReadInfo {
  img: HTMLImageElement;
  index: number;
}

interface AdaptRunState {
  doc: Document;
  win: Window;
  T: DarkEmailTargets;
  dimImages: boolean;
  t0: number;
  budgetMs: number | null;
  all: Element[];
  indexByEl: Map<Element, number>;
  csCache: Map<Element, CSSStyleDeclaration>;
  snapshots: ElementSnapshot[];
  canvasColor: RgbaColor;
  bgAfter: Map<Element, RgbaColor | null>;
  origBg: Map<Element, RgbaColor>;
  lightDepthMap: Map<Element, number>;
  hasLightBg: Set<Element>;
  bgImgSet: Set<Element>;
  bgImgIndices: number[];
  buttonElSet: Set<Element>;
  markMap: Map<Element, string>;
  marks: Array<{ index: number; id: string }>;
  declsByMark: Map<string, string[]>;
  uid: number;
  stats: AdaptStats;
  imageReads: ImageReadInfo[];
  remoteLogoReads: RemoteLogoReadInfo[];
}

function initRunState(doc: Document, opts?: AdaptOptions): AdaptRunState | null {
  const win = doc.defaultView;
  if (!win || !doc.body || !doc.documentElement) return null;

  const t0 = performance.now();
  const T = resolveTargets(opts?.targets);
  const dimImages = Boolean(opts?.dimImages);

  const all: Element[] = [doc.body, ...Array.from(doc.body.querySelectorAll("*"))];
  const indexByEl = new Map<Element, number>();
  for (let i = 0; i < all.length; i += 1) {
    indexByEl.set(all[i], i);
  }

  const csCache = new Map<Element, CSSStyleDeclaration>();
  const readCs = (el: Element): CSSStyleDeclaration => {
    let cs = csCache.get(el);
    if (!cs) {
      cs = getComputed(win, el);
      csCache.set(el, cs);
    }
    return cs;
  };

  const baseWhite: RgbaColor = { r: 255, g: 255, b: 255, a: 1 };
  const htmlCs = readCs(doc.documentElement);
  const bodyCs = readCs(doc.body);
  let pageBg = ownBg(doc.body, bodyCs);
  if (!pageBg || pageBg.a < 0.5) pageBg = ownBg(doc.documentElement, htmlCs);
  if (!pageBg || pageBg.a < 0.5) pageBg = baseWhite;

  const mappedPage = mapBackground({ ...pageBg, a: 1 }, 0, T) ?? { ...pageBg, a: 1 };

  const budgetMs =
    opts?.budgetMs != null
      ? opts.budgetMs
      : all.length > LARGE_EMAIL_THRESHOLD
        ? ASYNC_BUDGET_MS
        : null;

  return {
    doc,
    win,
    T,
    dimImages,
    t0,
    budgetMs,
    all,
    indexByEl,
    csCache,
    snapshots: new Array<ElementSnapshot>(all.length),
    canvasColor: mappedPage,
    bgAfter: new Map(),
    origBg: new Map(),
    lightDepthMap: new Map(),
    hasLightBg: new Set(),
    bgImgSet: new Set(),
    bgImgIndices: [],
    buttonElSet: new Set(),
    markMap: new Map(),
    marks: [],
    declsByMark: new Map(),
    uid: 0,
    stats: {
      elements: all.length,
      backgrounds: 0,
      texts: 0,
      borders: 0,
      buttons: 0,
      chips: 0,
      gradients: 0,
      ms: 0,
      canvas: toHex(mappedPage),
      rules: 0,
    },
    imageReads: [],
    remoteLogoReads: [],
  };
}

function getCachedCs(state: AdaptRunState, el: Element): CSSStyleDeclaration {
  let cs = state.csCache.get(el);
  if (!cs) {
    cs = getComputed(state.win, el);
    state.csCache.set(el, cs);
  }
  return cs;
}

function detectButtonLike(
  state: AdaptRunState,
  el: Element,
  tag: string,
  cs: CSSStyleDeclaration,
  own: RgbaColor | null,
  ownKind: BgImageKind,
): { isButton: boolean; bulletproofLink: Element | null } {
  if (tag === "button") return { isButton: true, bulletproofLink: null };

  let a: Element | null = tag === "a" ? el : el.closest("a");
  let bulletproofLink: Element | null = null;

  if (!a && (tag === "td" || tag === "span" || tag === "div" || tag === "p")) {
    const links = el.querySelectorAll("a");
    if (links.length === 1) {
      const elText = (el.textContent ?? "").trim();
      const linkText = (links[0].textContent ?? "").trim();
      if (elText.length > 0 && elText.length <= 40 && elText === linkText) {
        a = links[0];
        bulletproofLink = links[0];
      }
    }
  }
  if (!a) return { isButton: false, bulletproofLink: null };

  const acs = a === el ? cs : getCachedCs(state, a);
  const pad =
    (Number.parseFloat(acs.paddingLeft) || 0) +
    (Number.parseFloat(acs.paddingRight) || 0) +
    (Number.parseFloat(acs.paddingTop) || 0) +
    (Number.parseFloat(acs.paddingBottom) || 0);
  const aBg = ownBg(a, acs);
  const aKind = bgImageKind(acs.backgroundImage);
  const filled =
    (aBg != null && aBg.a > 0.5) ||
    aKind === "gradient" ||
    (a !== el && ((own != null && own.a > 0.5) || ownKind === "gradient"));
  const inlineBlock = /inline-block|block|inline-flex|flex/.test(acs.display || "");
  const borderTop = Number.parseFloat(acs.borderTopWidth) || 0;
  const isButton = (filled && (pad >= 8 || inlineBlock)) || (pad >= 12 && borderTop > 0);
  return { isButton, bulletproofLink: isButton ? bulletproofLink : null };
}

function readElementSnapshot(state: AdaptRunState, index: number): void {
  const el = state.all[index];
  const tag = el.tagName.toLowerCase();
  if (SKIP_TAGS.has(tag)) {
    state.snapshots[index] = {
      el,
      index,
      tag,
      skip: true,
      bg: null,
      bgImage: "none",
      bgKind: null,
      color: null,
      fontSize: 14,
      fontWeight: 400,
      borders: [],
      isTextCandidate: false,
      isButtonLike: false,
      bulletproofLink: null,
    };
    return;
  }

  const cs = getCachedCs(state, el);
  const bgImage = cs.backgroundImage || "none";
  const bgKind = bgImageKind(bgImage);
  const bg = ownBg(el, cs);
  const isTextCandidate =
    hasDirectText(el) || tag === "input" || tag === "textarea" || tag === "select";

  const borders: Array<{ side: string; color: RgbaColor }> = [];
  for (const [side, widthProp, styleProp, colorProp] of BORDER_SIDES) {
    const w = Number.parseFloat(cs[widthProp]) || 0;
    const style = cs[styleProp];
    if (!w || style === "none" || style === "hidden") continue;
    const bc = parseColor(cs[colorProp]);
    if (!bc || bc.a === 0) continue;
    borders.push({ side, color: bc });
  }

  const btnInfo = detectButtonLike(state, el, tag, cs, bg, bgKind);

  state.snapshots[index] = {
    el,
    index,
    tag,
    skip: false,
    bg,
    bgImage,
    bgKind,
    color: isTextCandidate ? parseColor(cs.color) : null,
    fontSize: isTextCandidate ? Number.parseFloat(cs.fontSize) || 14 : 14,
    fontWeight: isTextCandidate ? parseFontWeight(cs.fontWeight) : 400,
    borders,
    isTextCandidate,
    isButtonLike: btnInfo.isButton,
    bulletproofLink: btnInfo.bulletproofLink,
  };
}

function parseHtmlDimensionAttr(raw: string | null): number {
  if (!raw) return 0;
  const trimmed = raw.trim();
  if (!/^\d+(?:\.\d+)?(?:px)?$/i.test(trimmed)) return 0;
  const n = Number.parseFloat(trimmed);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function readInlineImages(state: AdaptRunState): void {
  const imgs = Array.from(state.doc.images);
  for (const img of imgs) {
    const src = img.currentSrc || img.src || "";
    if (/^data:image\/(png|gif|webp|svg\+xml)/i.test(src)) {
      const r = img.getBoundingClientRect();
      if (r.width < 12 || r.height < 8 || r.width > 420 || r.height > 200) continue;
      const info = inspectInlineImage(img, state.doc);
      if (!info) continue;
      const index = state.indexByEl.get(img);
      if (index === undefined) continue;
      state.imageReads.push({ img, index, info });
      continue;
    }

    // Remote wordmark logo mitigation: zero network requests, never drawImage/getImageData.
    if (/^https?:\/\//i.test(src)) {
      const r = img.getBoundingClientRect();
      let width = r.width;
      let height = r.height;
      if (width <= 0 || height <= 0) {
        width = parseHtmlDimensionAttr(img.getAttribute("width"));
        height = parseHtmlDimensionAttr(img.getAttribute("height"));
      }
      if (
        width < 12 ||
        width > 420 ||
        height < 8 ||
        height > 96 ||
        width / height < 2
      ) {
        continue;
      }
      const cs = getCachedCs(state, img);
      if (cs.display === "none") continue;
      const own = parseColor(cs.backgroundColor);
      if (own && own.a > 0) continue;
      if (bgImageKind(cs.backgroundImage) !== null) continue;
      const index = state.indexByEl.get(img);
      if (index === undefined) continue;
      state.remoteLogoReads.push({ img, index });
    }
  }
}

function addDecl(state: AdaptRunState, el: Element, index: number, decl: string): void {
  let id = state.markMap.get(el);
  if (!id) {
    id = String(++state.uid);
    state.markMap.set(el, id);
    state.marks.push({ index, id });
    state.declsByMark.set(id, [decl]);
  } else {
    state.declsByMark.get(id)!.push(decl);
  }
}

function computeLightDepth(state: AdaptRunState, el: Element): number {
  const parent = el.parentElement;
  if (!parent || parent === state.doc.body || parent === state.doc.documentElement) {
    return 0;
  }
  const parentDepth = state.lightDepthMap.get(parent) ?? 0;
  return parentDepth + (state.hasLightBg.has(parent) ? 1 : 0);
}

function getBehindColor(state: AdaptRunState, el: Element): RgbaColor {
  for (let n = el.parentElement; n && n.nodeType === 1; n = n.parentElement) {
    const mapped = state.bgAfter.get(n);
    if (mapped) return mapped;
    const idx = state.indexByEl.get(n);
    const c = idx !== undefined ? state.snapshots[idx]?.bg ?? null : null;
    if (c && c.a >= 0.5 && rgbToOklch(c).L < 0.5) return c;
    if (n === state.doc.body) break;
  }
  return state.canvasColor;
}

function getParentOrigColor(state: AdaptRunState, el: Element): RgbaColor {
  for (let n = el.parentElement; n && n.nodeType === 1; n = n.parentElement) {
    const prev = state.origBg.get(n);
    if (prev) return prev;
    const idx = state.indexByEl.get(n);
    const c = idx !== undefined ? state.snapshots[idx]?.bg ?? null : null;
    if (c && c.a >= 0.5) return c;
    if (n === state.doc.documentElement) break;
  }
  return { r: 255, g: 255, b: 255, a: 1 };
}

function getBgAfterFor(
  state: AdaptRunState,
  el: Element,
): { image: true } | { image: false; color: RgbaColor } {
  const layers: RgbaColor[] = [];
  for (let n: Element | null = el; n && n.nodeType === 1; n = n.parentElement) {
    if (state.bgImgSet.has(n)) return { image: true };
    if (state.bgAfter.has(n)) {
      const mapped = state.bgAfter.get(n);
      if (mapped) {
        layers.push(mapped);
        if (mapped.a >= 1) break;
      }
    } else {
      const idx = state.indexByEl.get(n);
      const c = idx !== undefined ? state.snapshots[idx]?.bg ?? null : null;
      if (c && c.a > 0) {
        layers.push(c);
        if (c.a >= 1) break;
      }
    }
    if (n === state.doc.body) break;
  }
  let bg = state.canvasColor;
  for (let i = layers.length - 1; i >= 0; i -= 1) {
    bg = over(layers[i], bg);
  }
  return { image: false, color: bg };
}

function processPass1Range(state: AdaptRunState, start: number, end: number): void {
  const { doc, T, canvasColor } = state;

  for (let i = start; i < end; i += 1) {
    const snap = state.snapshots[i];
    if (!snap || snap.skip) continue;
    const { el, bg: c, bgImage, bgKind } = snap;
    const isRoot = el === doc.body;

    const depth = isRoot ? 0 : computeLightDepth(state, el);
    state.lightDepthMap.set(el, depth);

    // Record whether this element contributes to lightDepth for its descendants.
    if (!isRoot) {
      if (c && c.a >= 0.5 && rgbToOklch(c).L >= 0.62) {
        state.hasLightBg.add(el);
      } else if (bgKind === "gradient") {
        const st = gradientColors(bgImage);
        if (st.length > 0 && rgbToOklch(avgColor(st)).L >= 0.62) {
          state.hasLightBg.add(el);
        }
      }
    }

    const decls: string[] = [];

    if (bgKind === "gradient") {
      let touched = false;
      const finalStops: RgbaColor[] = [];
      GRADIENT_COLOR_RE.lastIndex = 0;
      const next = bgImage.replace(GRADIENT_COLOR_RE, (tok) => {
        const gc = parseColor(tok);
        if (!gc) return tok;
        const m = mapBackground({ ...gc, a: 1 }, depth, T);
        if (m) {
          touched = true;
          const mappedStop = { ...m, a: gc.a };
          finalStops.push(mappedStop);
          return toCssColor(mappedStop);
        }
        finalStops.push(gc);
        return tok;
      });
      if (touched) {
        decls.push(`background-image:${next} !important`);
        state.stats.gradients += 1;
      }
      if (finalStops.length > 0 && (!c || c.a <= 0.05)) {
        state.bgAfter.set(el, avgColor(finalStops));
      }
    }

    if (bgKind === "image") {
      state.bgImgSet.add(el);
      state.bgImgIndices.push(i);
    }

    if (isRoot) {
      decls.push(`background-color:${toCssColor(canvasColor)} !important`);
      state.bgAfter.set(el, canvasColor);
      if (c && c.a >= 0.5) state.origBg.set(el, c);
    } else if (c && c.a > 0.05 && bgKind !== "image") {
      const behind = getBehindColor(state, el);
      let mapped: MappedButtonColor | null = null;

      if (snap.isButtonLike) {
        state.buttonElSet.add(el);
        if (snap.bulletproofLink) state.buttonElSet.add(snap.bulletproofLink);
        mapped = mapButton(c, behind);
        if (mapped) state.stats.buttons += 1;
      } else {
        mapped = mapBackground(c, depth, T);
        if (mapped) {
          const po = getParentOrigColor(state, el);
          mapped = keepSeparation(mapped, behind, c, po);
        }
        state.origBg.set(el, c);
      }

      if (mapped) {
        decls.push(`background-color:${toCssColor(mapped)} !important`);
        if (mapped.lifted) {
          decls.push("box-shadow:inset 0 0 0 1px rgba(235,240,248,0.22) !important");
        }
        state.bgAfter.set(el, mapped.a < 1 ? over(mapped, behind) : mapped);
        state.stats.backgrounds += 1;
      } else {
        state.bgAfter.set(el, c.a < 1 ? null : c);
        state.origBg.set(el, c);
      }
    }

    // Borders
    const borderToken = parseColor(T.border) ?? { r: 52, g: 57, b: 65, a: 1 };
    const darkBorderToken: RgbColor = { r: 74, g: 80, b: 91 };
    for (const { side, color: bc } of snap.borders) {
      const o = rgbToOklch(bc);
      let nb: RgbColor | null = null;
      if (o.C < NEUTRAL_C && o.L >= 0.6) nb = borderToken;
      else if (o.C < NEUTRAL_C && o.L < 0.35) nb = darkBorderToken;
      else if (o.L >= 0.6) nb = oklchToRgb(0.55, o.C * 0.8, o.h);
      if (nb) {
        decls.push(`border-${side}-color:${toCssColor({ ...nb, a: bc.a })} !important`);
        state.stats.borders += 1;
      }
    }

    for (const decl of decls) {
      addDecl(state, el, i, decl);
    }
  }
}

function processPass2Range(state: AdaptRunState, start: number, end: number): void {
  const { T } = state;
  const textTokenOklch = rgbToOklch(parseColor(T.text) ?? { r: 230, g: 233, b: 238, a: 1 });
  const textMutedOklch = rgbToOklch(parseColor(T.textMuted) ?? { r: 174, g: 182, b: 194, a: 1 });
  const linkColor = parseColor(T.link) ?? { r: 138, g: 180, b: 255, a: 1 };

  for (let i = start; i < end; i += 1) {
    const snap = state.snapshots[i];
    if (!snap || snap.skip || !snap.isTextCandidate || !snap.color) continue;

    const { el, color: fg0, fontSize, fontWeight } = snap;
    const bgInfo = getBgAfterFor(state, el);
    if (bgInfo.image) continue;

    const bg = bgInfo.color;
    const bgL = rgbToOklch(bg).L;
    const large = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);
    const target = large ? 3.0 : 4.5;
    const o = rgbToOklch(fg0);
    const isLink = Boolean(el.closest("a"));
    const isBtn = snap.isButtonLike || state.buttonElSet.has(el);
    const fgOnBg = fg0.a < 1 ? over(fg0, bg) : fg0;

    let next: RgbaColor | null = null;

    if (isBtn) {
      next = ensureContrast(fgOnBg, bg, Math.max(target, 4.5), bgL < 0.6);
    } else if (o.C < NEUTRAL_C) {
      if (o.L < 0.62) {
        const tok = o.L < 0.35 ? textTokenOklch : textMutedOklch;
        const baseLight: RgbaColor = { ...oklchToRgb(tok.L, 0.005, tok.h), a: 1 };
        next = ensureContrast(baseLight, bg, target, bgL < 0.62) ?? baseLight;
      } else {
        next = ensureContrast(fgOnBg, bg, target, bgL < 0.62);
      }
    } else {
      if (isLink && o.h > 240 && o.h < 300 && o.L < 0.6) {
        next = { ...linkColor };
      }
      const candidate = next ?? fgOnBg;
      next = ensureContrast(candidate, bg, target, bgL < 0.62) ?? next;
      if (next && contrast(next.a < 1 ? over(next, bg) : next, bg) < target) {
        next = ensureContrast(next, bg, target, true);
      }
    }

    if (next && toHex(next) !== toHex(fg0)) {
      addDecl(state, el, i, `color:${toCssColor({ ...next, a: fg0.a })} !important`);
      state.stats.texts += 1;
    }
  }
}

function processPass3Images(state: AdaptRunState): void {
  for (const { img, index, info } of state.imageReads) {
    if (info.transparent > 0.2 && info.meanLum < 0.22) {
      const behind = getBgAfterFor(state, img.parentElement ?? img);
      if (behind.image) continue;
      if (rgbToOklch(behind.color).L > 0.5) continue;
      addDecl(
        state,
        img,
        index,
        "background:#eceef1 !important;border-radius:6px !important;padding:4px 8px !important;box-sizing:content-box !important",
      );
      state.stats.chips += 1;
    }
  }

  for (const { img, index } of state.remoteLogoReads) {
    const behind = getBgAfterFor(state, img.parentElement ?? img);
    if (behind.image) continue;
    if (rgbToOklch(behind.color).L > 0.5) continue;
    addDecl(
      state,
      img,
      index,
      "background:rgba(236,238,241,0.88) !important;border-radius:6px !important;padding:3px 6px !important;box-sizing:content-box !important",
    );
    state.stats.chips += 1;
  }
}

function buildCssText(state: AdaptRunState): { cssText: string; ruleCount: number } {
  const { canvasColor, T, dimImages, declsByMark } = state;
  const rules: string[] = [];
  for (const [id, decls] of declsByMark) {
    rules.push(`[data-hdm="${id}"]{${decls.join(";")}}`);
  }
  const dimRule = dimImages ? "img{filter:brightness(0.92) !important;}" : "";
  const cssText =
    `html{background:${toCssColor(canvasColor)} !important;color-scheme:dark !important;}` +
    `body{background-color:${toCssColor(canvasColor)} !important;color:${T.text} !important;}` +
    dimRule +
    rules.join("\n");
  return { cssText, ruleCount: rules.length };
}

function commitToDom(
  doc: Document,
  all: Element[],
  marks: Array<{ index: number; id: string }>,
  bgImgIndices: number[],
  cssText: string,
): void {
  for (const { index, id } of marks) {
    const el = all[index];
    if (el) el.setAttribute("data-hdm", id);
  }
  for (const index of bgImgIndices) {
    const el = all[index];
    if (el) el.setAttribute("data-hdm-bgimg", "1");
  }
  const style = doc.createElement("style");
  style.id = DARK_EMAIL_STYLE_ID;
  style.textContent = cssText;
  const target = doc.head ?? doc.documentElement;
  target?.appendChild(style);
  style.disabled = false;
  if (style.sheet) {
    style.sheet.disabled = false;
  }
  doc.documentElement?.setAttribute("data-hearth-dark", "adapted");
}

function tryApplyFromCache(doc: Document, cacheKeyStr: string, t0: number): AdaptStats | null {
  const cached = cacheGet(cacheKeyStr);
  if (!cached || !doc.body) return null;
  const all: Element[] = [doc.body, ...Array.from(doc.body.querySelectorAll("*"))];
  if (all.length !== cached.elementCount) return null;

  remove(doc);
  commitToDom(doc, all, cached.marks, cached.bgImgIndices, cached.cssText);
  return {
    ...cached.stats,
    ms: +(performance.now() - t0).toFixed(2),
    fromCache: true,
  };
}

function emptyFallbackStats(t0: number, aborted = false): AdaptStats {
  return {
    elements: 0,
    backgrounds: 0,
    texts: 0,
    borders: 0,
    buttons: 0,
    chips: 0,
    gradients: 0,
    ms: +(performance.now() - t0).toFixed(2),
    canvas: DEFAULT_TARGETS.canvas,
    rules: 0,
    aborted,
  };
}

/**
 * Adapts a light email document to Hearth's dark palette in one batched pass.
 * All `getComputedStyle` / `getBoundingClientRect` reads complete before any DOM writes.
 * If any error throws or the large-email budget is exceeded, rolls back cleanly via `remove(doc)`.
 */
export function adapt(doc: Document, opts?: AdaptOptions): AdaptStats {
  const t0 = performance.now();
  try {
    if (!doc.body || !doc.documentElement || !doc.defaultView) {
      return emptyFallbackStats(t0);
    }

    const cacheKeyStr = opts?.cacheKey ? buildDarkEmailCacheKey(opts.cacheKey) : null;
    if (cacheKeyStr && !opts?.bypassCache) {
      const hit = tryApplyFromCache(doc, cacheKeyStr, t0);
      if (hit) return hit;
    }

    // Clear any prior adaptation before reading baseline computed styles.
    if (doc.getElementById(DARK_EMAIL_STYLE_ID) || doc.documentElement.hasAttribute("data-hearth-dark")) {
      remove(doc);
    }

    const state = initRunState(doc, opts);
    if (!state) return emptyFallbackStats(t0);

    const n = state.all.length;
    const budget = state.budgetMs;

    // Phase 1: Pure reads (computed styles + image bounds/sampling).
    for (let i = 0; i < n; i += 1) {
      readElementSnapshot(state, i);
      if (budget != null && (i & 0xff) === 0xff && performance.now() - t0 > budget) {
        remove(doc);
        return { ...state.stats, ms: +(performance.now() - t0).toFixed(2), aborted: true };
      }
    }
    readInlineImages(state);

    if (budget != null && performance.now() - t0 > budget) {
      remove(doc);
      return { ...state.stats, ms: +(performance.now() - t0).toFixed(2), aborted: true };
    }

    // Phase 2: Pure computation (backgrounds, borders, text contrast, logo chips).
    processPass1Range(state, 0, n);
    if (budget != null && performance.now() - t0 > budget) {
      remove(doc);
      return { ...state.stats, ms: +(performance.now() - t0).toFixed(2), aborted: true };
    }
    processPass2Range(state, 0, n);
    processPass3Images(state);

    const { cssText, ruleCount } = buildCssText(state);

    // Phase 3: Single batched DOM write.
    commitToDom(doc, state.all, state.marks, state.bgImgIndices, cssText);

    state.stats.ms = +(performance.now() - t0).toFixed(2);
    state.stats.rules = ruleCount;

    if (cacheKeyStr) {
      cacheSet(cacheKeyStr, {
        cssText,
        marks: state.marks,
        bgImgIndices: state.bgImgIndices,
        elementCount: n,
        canvas: state.stats.canvas,
        stats: {
          elements: state.stats.elements,
          backgrounds: state.stats.backgrounds,
          texts: state.stats.texts,
          borders: state.stats.borders,
          buttons: state.stats.buttons,
          chips: state.stats.chips,
          gradients: state.stats.gradients,
          canvas: state.stats.canvas,
          rules: state.stats.rules,
        },
      });
    }

    return state.stats;
  } catch {
    try {
      remove(doc);
    } catch {
      // Best-effort cleanup on broken documents.
    }
    return emptyFallbackStats(t0, true);
  }
}

type IdleScheduler = (cb: () => void) => void;

function getIdleScheduler(win: Window | null): IdleScheduler {
  const ric =
    (win as (Window & { requestIdleCallback?: (cb: () => void) => number }) | null)
      ?.requestIdleCallback ??
    (globalThis as { requestIdleCallback?: (cb: () => void) => number }).requestIdleCallback;
  if (typeof ric === "function") {
    return (cb) => {
      ric(cb);
    };
  }
  return (cb) => {
    setTimeout(cb, 0);
  };
}

/**
 * Chunked async adaptation for very large emails (> 5,000 elements).
 * Uses `requestIdleCallback` (with `setTimeout` fallback) and enforces a 150 ms budget cap;
 * if the cap is exceeded or any error throws, rolls back cleanly via `remove(doc)`.
 */
export async function adaptAsync(doc: Document, opts?: AdaptAsyncOptions): Promise<AdaptStats> {
  const t0 = performance.now();
  try {
    if (!doc.body || !doc.documentElement || !doc.defaultView) {
      return emptyFallbackStats(t0);
    }

    const cacheKeyStr = opts?.cacheKey ? buildDarkEmailCacheKey(opts.cacheKey) : null;
    if (cacheKeyStr && !opts?.bypassCache) {
      const hit = tryApplyFromCache(doc, cacheKeyStr, t0);
      if (hit) return hit;
    }

    const largeThreshold = opts?.largeThreshold ?? LARGE_EMAIL_THRESHOLD;
    const count = doc.body.querySelectorAll("*").length + 1;
    if (count <= largeThreshold) {
      return adapt(doc, opts);
    }

    if (doc.getElementById(DARK_EMAIL_STYLE_ID) || doc.documentElement.hasAttribute("data-hearth-dark")) {
      remove(doc);
    }

    const budgetMs = opts?.budgetMs ?? ASYNC_BUDGET_MS;
    const chunkSize = Math.max(50, opts?.chunkSize ?? 400);
    const state = initRunState(doc, { ...opts, budgetMs });
    if (!state) return emptyFallbackStats(t0);

    const schedule = getIdleScheduler(doc.defaultView);
    const waitIdle = () => new Promise<void>((resolve) => schedule(resolve));
    const n = state.all.length;

    const isOverBudget = () =>
      Boolean(opts?.signal?.aborted) || performance.now() - t0 > budgetMs;

    // Chunked read phase.
    for (let start = 0; start < n; start += chunkSize) {
      if (isOverBudget()) {
        remove(doc);
        return { ...state.stats, ms: +(performance.now() - t0).toFixed(2), aborted: true };
      }
      const end = Math.min(n, start + chunkSize);
      for (let i = start; i < end; i += 1) {
        readElementSnapshot(state, i);
      }
      if (end < n) await waitIdle();
    }

    if (isOverBudget()) {
      remove(doc);
      return { ...state.stats, ms: +(performance.now() - t0).toFixed(2), aborted: true };
    }
    readInlineImages(state);

    // Chunked compute Pass 1.
    for (let start = 0; start < n; start += chunkSize) {
      if (isOverBudget()) {
        remove(doc);
        return { ...state.stats, ms: +(performance.now() - t0).toFixed(2), aborted: true };
      }
      const end = Math.min(n, start + chunkSize);
      processPass1Range(state, start, end);
      if (end < n) await waitIdle();
    }

    // Chunked compute Pass 2.
    for (let start = 0; start < n; start += chunkSize) {
      if (isOverBudget()) {
        remove(doc);
        return { ...state.stats, ms: +(performance.now() - t0).toFixed(2), aborted: true };
      }
      const end = Math.min(n, start + chunkSize);
      processPass2Range(state, start, end);
      if (end < n) await waitIdle();
    }

    if (isOverBudget()) {
      remove(doc);
      return { ...state.stats, ms: +(performance.now() - t0).toFixed(2), aborted: true };
    }

    processPass3Images(state);
    const { cssText, ruleCount } = buildCssText(state);

    // Final single batched DOM write.
    commitToDom(doc, state.all, state.marks, state.bgImgIndices, cssText);

    state.stats.ms = +(performance.now() - t0).toFixed(2);
    state.stats.rules = ruleCount;

    if (cacheKeyStr) {
      cacheSet(cacheKeyStr, {
        cssText,
        marks: state.marks,
        bgImgIndices: state.bgImgIndices,
        elementCount: n,
        canvas: state.stats.canvas,
        stats: {
          elements: state.stats.elements,
          backgrounds: state.stats.backgrounds,
          texts: state.stats.texts,
          borders: state.stats.borders,
          buttons: state.stats.buttons,
          chips: state.stats.chips,
          gradients: state.stats.gradients,
          canvas: state.stats.canvas,
          rules: state.stats.rules,
        },
      });
    }

    return state.stats;
  } catch {
    try {
      remove(doc);
    } catch {
      // Best-effort cleanup.
    }
    return emptyFallbackStats(t0, true);
  }
}

// ---------- stylesheet lifecycle ----------

/** Removes the injected override stylesheet, painted backgrounds, and all `data-hdm*` / `data-hearth-dark` attributes. */
export function remove(doc: Document): void {
  const style = doc.getElementById(DARK_EMAIL_STYLE_ID);
  if (style) style.remove();
  doc.documentElement?.removeAttribute("data-hearth-dark");
  const marked = doc.querySelectorAll("[data-hdm], [data-hdm-bgimg]");
  for (let i = 0; i < marked.length; i += 1) {
    marked[i].removeAttribute("data-hdm");
    marked[i].removeAttribute("data-hdm-bgimg");
  }
  restoreEnginePaintedBg(doc);
}

/** Toggles the injected override stylesheet on/off without removing marks or reloading the frame. */
export function setEnabled(doc: Document, on: boolean): void {
  const style = doc.getElementById(DARK_EMAIL_STYLE_ID) as HTMLStyleElement | null;
  if (style) {
    style.disabled = !on;
    if (style.sheet) {
      style.sheet.disabled = !on;
    }
  }
  if (on) {
    doc.documentElement?.setAttribute("data-hearth-dark", "adapted");
  } else {
    doc.documentElement?.removeAttribute("data-hearth-dark");
  }
}

// ---------- high-level helpers for HtmlEmailBody ----------

/**
 * Applies the full dark-email decision flow to an email frame document.
 * Safe to re-run when theme, mode, dimImages, or remote images change.
 */
export function applyDarkEmail(doc: Document, options: ApplyDarkEmailOptions): DarkEmailResult {
  if (options.isPlainText) {
    remove(doc);
    restoreAuthoredMedia(doc);
    return { state: "plain", canvas: "light", canToggle: false, authoredDark: false };
  }

  if (options.theme === "light") {
    remove(doc);
    restoreAuthoredMedia(doc);
    return { state: "light", canvas: "light", canToggle: false, authoredDark: false };
  }

  if (options.mode === "off") {
    remove(doc);
    restoreAuthoredMedia(doc);
    return { state: "off", canvas: "light", canToggle: false, authoredDark: false };
  }

  // Dark mode + ("needed" | "always"): reset prior state cleanly.
  remove(doc);
  restoreAuthoredMedia(doc);

  const support = detectDarkSupport(options.rawHtml);
  const cacheKeyInput: DarkEmailCacheKeyInput = {
    messageId: options.messageId,
    rawHtml: options.rawHtml,
    remoteImagesLoaded: options.remoteImagesLoaded,
    dimImages: options.dimImages,
    mode: options.mode,
    targets: options.targets,
  };

  // Fast-path cache check BEFORE any style/layout walks (AC #30: zero getComputedStyle on cache hit).
  const cacheKeyStr = buildDarkEmailCacheKey(cacheKeyInput);
  const t0 = performance.now();
  const cacheHit = options.bypassCache ? null : tryApplyFromCache(doc, cacheKeyStr, t0);
  if (cacheHit) {
    if (support.supported && options.mode === "always") {
      showAuthoredLight(doc);
    }
    if (options.showOriginal) {
      setEnabled(doc, false);
      return {
        state: "original",
        canvas: "light",
        canToggle: true,
        authoredDark: false,
        fromCache: true,
        ms: cacheHit.ms,
      };
    }
    return {
      state: "adapted",
      canvas: "dark",
      canToggle: true,
      authoredDark: false,
      fromCache: true,
      ms: cacheHit.ms,
    };
  }

  if (support.supported && options.mode === "needed") {
    forceAuthoredDark(doc);
    if (pageLightness(doc) < 0.7) {
      if (options.targets !== undefined) {
        getOrCreateAuthoredState(doc).lastTargets = options.targets;
      }
      if (options.showOriginal) {
        showAuthoredLight(doc);
        doc.documentElement?.removeAttribute("data-hearth-dark");
        return { state: "original", canvas: "light", canToggle: true, authoredDark: true };
      }
      paintAuthoredHtmlBg(doc, options.targets);
      doc.documentElement?.setAttribute("data-hearth-dark", "authored");
      return { state: "authored", canvas: "sender-dark", canToggle: true, authoredDark: true };
    }
    // Declared dark support, but still rendered light -> fall through to adaptation.
    restoreAuthoredMedia(doc);
  } else if (support.supported && options.mode === "always") {
    // Ensure OS dark-mode media queries don't short-circuit Always mode.
    showAuthoredLight(doc);
  }

  const rawBodyBg = extractRawBodyBackground(options.rawHtml);
  const skipFullPreWalk = Boolean(doc.body && doc.body.querySelectorAll("*").length >= LARGE_EMAIL_THRESHOLD);
  const { lightness, alreadyDark, pageColor } = measureDocumentLightnessAndDarkness(
    doc,
    skipFullPreWalk,
    rawBodyBg,
  );
  if (lightness < 0.5 || alreadyDark) {
    const darkBg =
      (pageColor && rgbToOklch(pageColor).L < 0.5 ? pageColor : null) ??
      (rawBodyBg && rawBodyBg.a >= 0.5 && rgbToOklch(rawBodyBg).L < 0.5 ? rawBodyBg : null) ??
      parseColor(resolveTargets(options.targets).canvas) ??
      { r: 23, g: 25, b: 29, a: 1 };
    const paintBody = Boolean(
      rawBodyBg &&
        rawBodyBg.a >= 0.5 &&
        rgbToOklch(rawBodyBg).L < 0.5 &&
        !bodyHasDomBg(doc, doc.defaultView),
    );
    paintAlreadyDarkBg(doc, darkBg, paintBody);
    return { state: "already-dark", canvas: "sender-dark", canToggle: false, authoredDark: false };
  }

  const stats = adapt(doc, {
    targets: options.targets,
    dimImages: options.dimImages,
    bypassCache: options.bypassCache,
    budgetMs: options.budgetMs,
    cacheKey: cacheKeyInput,
  });

  if (stats.aborted) {
    return {
      state: "original",
      canvas: "light",
      canToggle: false,
      authoredDark: false,
      ms: stats.ms,
    };
  }

  if (options.showOriginal) {
    setEnabled(doc, false);
    return {
      state: "original",
      canvas: "light",
      canToggle: true,
      authoredDark: false,
      fromCache: stats.fromCache,
      ms: stats.ms,
    };
  }

  return {
    state: "adapted",
    canvas: "dark",
    canToggle: true,
    authoredDark: false,
    fromCache: stats.fromCache,
    ms: stats.ms,
  };
}

/**
 * Async variant of `applyDarkEmail` that uses chunked idle adaptation (`adaptAsync`) for
 * very large emails (> 5,000 elements).
 */
export async function applyDarkEmailAsync(
  doc: Document,
  options: ApplyDarkEmailOptions & { chunkSize?: number; largeThreshold?: number; signal?: AbortSignal },
): Promise<DarkEmailResult> {
  if (options.isPlainText) {
    remove(doc);
    restoreAuthoredMedia(doc);
    return { state: "plain", canvas: "light", canToggle: false, authoredDark: false };
  }

  if (options.theme === "light") {
    remove(doc);
    restoreAuthoredMedia(doc);
    return { state: "light", canvas: "light", canToggle: false, authoredDark: false };
  }

  if (options.mode === "off") {
    remove(doc);
    restoreAuthoredMedia(doc);
    return { state: "off", canvas: "light", canToggle: false, authoredDark: false };
  }

  remove(doc);
  restoreAuthoredMedia(doc);

  const support = detectDarkSupport(options.rawHtml);
  const cacheKeyInput: DarkEmailCacheKeyInput = {
    messageId: options.messageId,
    rawHtml: options.rawHtml,
    remoteImagesLoaded: options.remoteImagesLoaded,
    dimImages: options.dimImages,
    mode: options.mode,
    targets: options.targets,
  };

  // Fast-path cache check BEFORE any style/layout walks (AC #30).
  const cacheKeyStr = buildDarkEmailCacheKey(cacheKeyInput);
  const t0 = performance.now();
  const cacheHit = options.bypassCache ? null : tryApplyFromCache(doc, cacheKeyStr, t0);
  if (cacheHit) {
    if (support.supported && options.mode === "always") {
      showAuthoredLight(doc);
    }
    if (options.showOriginal) {
      setEnabled(doc, false);
      return {
        state: "original",
        canvas: "light",
        canToggle: true,
        authoredDark: false,
        fromCache: true,
        ms: cacheHit.ms,
      };
    }
    return {
      state: "adapted",
      canvas: "dark",
      canToggle: true,
      authoredDark: false,
      fromCache: true,
      ms: cacheHit.ms,
    };
  }

  if (support.supported && options.mode === "needed") {
    forceAuthoredDark(doc);
    if (pageLightness(doc) < 0.7) {
      if (options.targets !== undefined) {
        getOrCreateAuthoredState(doc).lastTargets = options.targets;
      }
      if (options.showOriginal) {
        showAuthoredLight(doc);
        doc.documentElement?.removeAttribute("data-hearth-dark");
        return { state: "original", canvas: "light", canToggle: true, authoredDark: true };
      }
      paintAuthoredHtmlBg(doc, options.targets);
      doc.documentElement?.setAttribute("data-hearth-dark", "authored");
      return { state: "authored", canvas: "sender-dark", canToggle: true, authoredDark: true };
    }
    restoreAuthoredMedia(doc);
  } else if (support.supported && options.mode === "always") {
    showAuthoredLight(doc);
  }

  const rawBodyBg = extractRawBodyBackground(options.rawHtml);
  const largeThreshold = options.largeThreshold ?? LARGE_EMAIL_THRESHOLD;
  const skipFullPreWalk = Boolean(doc.body && doc.body.querySelectorAll("*").length >= largeThreshold);
  const { lightness, alreadyDark, pageColor } = measureDocumentLightnessAndDarkness(
    doc,
    skipFullPreWalk,
    rawBodyBg,
  );
  if (lightness < 0.5 || alreadyDark) {
    const darkBg =
      (pageColor && rgbToOklch(pageColor).L < 0.5 ? pageColor : null) ??
      (rawBodyBg && rawBodyBg.a >= 0.5 && rgbToOklch(rawBodyBg).L < 0.5 ? rawBodyBg : null) ??
      parseColor(resolveTargets(options.targets).canvas) ??
      { r: 23, g: 25, b: 29, a: 1 };
    const paintBody = Boolean(
      rawBodyBg &&
        rawBodyBg.a >= 0.5 &&
        rgbToOklch(rawBodyBg).L < 0.5 &&
        !bodyHasDomBg(doc, doc.defaultView),
    );
    paintAlreadyDarkBg(doc, darkBg, paintBody);
    return { state: "already-dark", canvas: "sender-dark", canToggle: false, authoredDark: false };
  }

  const stats = await adaptAsync(doc, {
    targets: options.targets,
    dimImages: options.dimImages,
    bypassCache: options.bypassCache,
    budgetMs: options.budgetMs,
    chunkSize: options.chunkSize,
    largeThreshold: options.largeThreshold,
    signal: options.signal,
    cacheKey: cacheKeyInput,
  });

  if (stats.aborted) {
    return {
      state: "original",
      canvas: "light",
      canToggle: false,
      authoredDark: false,
      ms: stats.ms,
    };
  }

  if (options.showOriginal) {
    setEnabled(doc, false);
    return {
      state: "original",
      canvas: "light",
      canToggle: true,
      authoredDark: false,
      fromCache: stats.fromCache,
      ms: stats.ms,
    };
  }

  return {
    state: "adapted",
    canvas: "dark",
    canToggle: true,
    authoredDark: false,
    fromCache: stats.fromCache,
    ms: stats.ms,
  };
}

/**
 * Toggles an already-processed email frame between dark and original colors in place
 * without reloading the iframe or losing scroll position.
 */
export function setOriginalView(
  doc: Document,
  showOriginal: boolean,
  current: DarkEmailResult,
): DarkEmailResult {
  if (!current.canToggle) return current;

  if (current.authoredDark) {
    if (showOriginal) {
      showAuthoredLight(doc);
      doc.documentElement?.removeAttribute("data-hearth-dark");
      return { ...current, state: "original", canvas: "light" };
    }
    forceAuthoredDark(doc);
    paintAuthoredHtmlBg(doc);
    doc.documentElement?.setAttribute("data-hearth-dark", "authored");
    return { ...current, state: "authored", canvas: "sender-dark" };
  }

  setEnabled(doc, !showOriginal);
  return showOriginal
    ? { ...current, state: "original", canvas: "light" }
    : { ...current, state: "adapted", canvas: "dark" };
}
