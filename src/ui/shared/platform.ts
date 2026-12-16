export type HearthPlatform = "macos" | "windows";

let platformOverride: HearthPlatform | null = null;

/** Test-only override to force macOS or Windows platform detection in Vitest. */
export function setPlatformOverrideForTest(
  platform: HearthPlatform | null,
): void {
  platformOverride = platform;
}

/**
 * Detects whether Hearth Mail is running on Windows.
 * Checks `navigator.userAgentData.platform`, `navigator.platform`, and `navigator.userAgent`.
 * Defaults to macOS in headless/SSR/non-Windows test environments unless overridden.
 */
export function isWindows(): boolean {
  if (platformOverride !== null) {
    return platformOverride === "windows";
  }
  if (typeof navigator === "undefined") {
    return false;
  }
  const nav = navigator as Navigator & {
    userAgentData?: { platform?: string };
  };
  const uaPlatform = nav.userAgentData?.platform ?? "";
  if (/^win/i.test(uaPlatform)) {
    return true;
  }
  const platform = navigator.platform ?? "";
  if (/^win/i.test(platform)) {
    return true;
  }
  const ua = navigator.userAgent ?? "";
  return /\bWindows\b/i.test(ua);
}

/** Returns true on macOS (the default non-Windows desktop platform). */
export function isMac(): boolean {
  return !isWindows();
}

export function getPlatform(): HearthPlatform {
  return isWindows() ? "windows" : "macos";
}

/**
 * Sets `data-platform="windows"` or `data-platform="macos"` on `document.documentElement`.
 * Safe in SSR/jsdom and idempotent across renders.
 */
export function applyPlatformAttribute(
  root: HTMLElement | null = typeof document !== "undefined"
    ? document.documentElement
    : null,
): HearthPlatform {
  const platform = getPlatform();
  if (root) {
    root.dataset.platform = platform;
  }
  return platform;
}

/** Primary command modifier label: "⌘" on macOS, "Ctrl" on Windows. */
export function modKeyLabel(): string {
  return isWindows() ? "Ctrl" : "⌘";
}

/** Alt / Option modifier label: "⌥" on macOS, "Alt" on Windows. */
export function altKeyLabel(): string {
  return isWindows() ? "Alt" : "⌥";
}

/** Control modifier label: "⌃" on macOS, "Ctrl" on Windows. */
export function ctrlKeyLabel(): string {
  return isWindows() ? "Ctrl" : "⌃";
}

/** Shift modifier label: "⇧" on macOS, "Shift" on Windows. */
export function shiftKeyLabel(): string {
  return isWindows() ? "Shift" : "⇧";
}

/** Enter / Return key label: "↵" on macOS, "Enter" on Windows. */
export function enterKeyLabel(): string {
  return isWindows() ? "Enter" : "↵";
}

export interface ShortcutSpec {
  /** Primary platform modifier: ⌘ on macOS, Ctrl on Windows. */
  mod?: boolean;
  /** Literal Control key: ⌃ on macOS, Ctrl on Windows. */
  ctrl?: boolean;
  /** Option on macOS, Alt on Windows. */
  alt?: boolean;
  /** Shift modifier: ⇧ on macOS, Shift on Windows. */
  shift?: boolean;
  /** Key label (e.g. "K", ",", "S", "Enter", "0–9", "Space"). */
  key: string;
}

/**
 * Formats a keyboard shortcut for the active platform.
 * macOS uses compact Apple glyphs ("⌘K", "⌘⌥S", "⌘⇧N", "⌘↵", "⌃0", "⌥1", "⇧Space").
 * Windows uses explicit "+"-joined labels ("Ctrl+K", "Ctrl+Alt+S", "Ctrl+Shift+N", "Ctrl+Enter", "Ctrl+0", "Alt+1", "Shift+Space").
 */
export function formatShortcut(spec: ShortcutSpec): string {
  const win = isWindows();
  const normalizedKey =
    spec.key === "Enter" || spec.key === "↵"
      ? win
        ? "Enter"
        : "↵"
      : spec.key;

  if (win) {
    const parts: string[] = [];
    if (spec.mod || spec.ctrl) parts.push("Ctrl");
    if (spec.alt) parts.push("Alt");
    if (spec.shift) parts.push("Shift");
    parts.push(normalizedKey);
    return parts.join("+");
  }

  let prefix = "";
  if (spec.ctrl) prefix += "⌃";
  if (spec.mod) prefix += "⌘";
  if (spec.alt) prefix += "⌥";
  if (spec.shift) prefix += "⇧";
  return `${prefix}${normalizedKey}`;
}

/** Formats an account-switching shortcut digit ("⌃0" on macOS, "Ctrl+0" on Windows). */
export function formatAccountShortcut(digit: number | string): string {
  return formatShortcut({ ctrl: true, key: String(digit) });
}

/**
 * Formats a compact account-switching chip for the hold-Ctrl sidebar overlay.
 * macOS keeps "⌃0"–"⌃9"; Windows uses "^0"–"^9" so account names are not truncated.
 */
export function formatCompactAccountShortcut(digit: number | string): string {
  return isWindows() ? `^${digit}` : formatAccountShortcut(digit);
}

/**
 * Formats a compact inline keycap for tight chrome (e.g. list header and Send button at 960px).
 * macOS keeps its exact symbols ("⌘K", "⌘↵"); Windows uses compact "Ctrl K" / "Ctrl ↵" labels.
 */
export function formatCompactShortcut(spec: ShortcutSpec): string {
  if (!isWindows()) {
    return formatShortcut(spec);
  }
  const normalizedKey =
    spec.key === "Enter" || spec.key === "↵" ? "↵" : spec.key;
  const parts: string[] = [];
  if (spec.mod || spec.ctrl) parts.push("Ctrl");
  if (spec.alt) parts.push("Alt");
  if (spec.shift) parts.push("Shift");
  parts.push(normalizedKey);
  return parts.join(" ");
}

/** Delay (ms) before revealing sidebar shortcut chips while holding Ctrl alone on Windows. */
export const WINDOWS_CTRL_HOLD_DELAY_MS = 500;

/** Formats an Updates sub-label shortcut digit ("⌥0" on macOS, "Alt+0" on Windows). */
export function formatUpdatesSubShortcut(digit: number | string): string {
  return formatShortcut({ alt: true, key: String(digit) });
}

/** Platform-appropriate device noun: "Mac" on macOS, "PC" on Windows. */
export function deviceNoun(): "Mac" | "PC" {
  return isWindows() ? "PC" : "Mac";
}

/** Platform-appropriate OS name: "macOS" on macOS, "Windows" on Windows. */
export function osName(): "macOS" | "Windows" {
  return isWindows() ? "Windows" : "macOS";
}

/** Platform-appropriate secret store name: "macOS Keychain" vs "Windows Credential Manager". */
export function secretStoreName(): string {
  return isWindows() ? "Windows Credential Manager" : "macOS Keychain";
}

/** Platform-appropriate secret store short name: "Keychain" vs "Credential Manager". */
export function secretStoreShortName(): string {
  return isWindows() ? "Credential Manager" : "Keychain";
}

/** "What Left My Mac" on macOS, "What Left My PC" on Windows. */
export function whatLeftMyDeviceTitle(): string {
  return isWindows() ? "What Left My PC" : "What Left My Mac";
}

/** "On This Mac" on macOS, "On This PC" on Windows. */
export function onThisDeviceTitle(): string {
  return isWindows() ? "On This PC" : "On This Mac";
}

/** "On this Mac" on macOS, "On this PC" on Windows. */
export function onThisDeviceLabel(): string {
  return isWindows() ? "On this PC" : "On this Mac";
}

/** "Stays on this Mac" on macOS, "Stays on this PC" on Windows. */
export function staysOnDeviceLabel(): string {
  return isWindows() ? "Stays on this PC" : "Stays on this Mac";
}

/** "Saved on this Mac" on macOS, "Saved on this PC" on Windows. */
export function savedOnDeviceLabel(): "Saved on this Mac" | "Saved on this PC" {
  return isWindows() ? "Saved on this PC" : "Saved on this Mac";
}

/**
 * Checks whether a KeyboardEvent carries the platform's primary command modifier
 * (metaKey without ctrlKey on macOS; ctrlKey without metaKey on Windows).
 */
export function isPlatformModOnly(event: {
  metaKey?: boolean;
  ctrlKey?: boolean;
}): boolean {
  return isWindows()
    ? Boolean(event.ctrlKey && !event.metaKey)
    : Boolean(event.metaKey && !event.ctrlKey);
}

export interface AltGraphEventLike {
  getModifierState?: (keyArg: string) => boolean;
}

/**
 * Returns true when a KeyboardEvent has the AltGraph modifier active.
 * On Windows keyboard layouts with AltGr (e.g. Polish, German, French), Chromium/WebView2
 * reports AltGr chords with both ctrlKey and altKey set to true alongside AltGraph.
 */
export function isAltGraph(event: AltGraphEventLike): boolean {
  return (
    typeof event.getModifierState === "function" &&
    Boolean(event.getModifierState("AltGraph"))
  );
}

export interface ModAltShortcutEventLike extends AltGraphEventLike {
  key: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
}

export interface ModAltShortcutOptions {
  /** Base ASCII key to match (case-insensitive), e.g. "s" or "c". */
  key: string;
  /** Physical KeyboardEvent.code fallback used on macOS (e.g. "KeyS", "KeyC"). Ignored on Windows. */
  code: string;
  /** Additional macOS Option-produced characters to match (e.g. ["ç"]). Ignored on Windows. */
  macKeys?: readonly string[];
  /**
   * When true, accepts `metaKey || ctrlKey` on macOS (preserving existing editor behavior)
   * instead of `metaKey && !ctrlKey`. On Windows always requires `ctrlKey && !metaKey`.
   */
  allowCtrlOnMac?: boolean;
}

/**
 * Matches a platform Mod+Alt+<key> shortcut (⌘⌥<key> on macOS, Ctrl+Alt+<key> on Windows).
 *
 * - On Windows: ignores the event when AltGraph is active and matches strictly on `event.key`
 *   (dropping `event.code` / macOS Option-glyph fallbacks) so AltGr text input such as Polish
 *   `ś` / `ć` reaches inputs and editors untouched.
 * - On macOS: preserves the exact existing matching behavior, including `event.code` and
 *   Option-produced glyph fallbacks.
 */
export function matchesPlatformModAltKey(
  event: ModAltShortcutEventLike,
  options: ModAltShortcutOptions,
): boolean {
  if (event.isComposing || !event.altKey || event.shiftKey) {
    return false;
  }

  const lower = event.key.toLowerCase();
  const target = options.key.toLowerCase();

  if (isWindows()) {
    if (isAltGraph(event) || !isPlatformModOnly(event)) {
      return false;
    }
    return lower === target;
  }

  const hasMacMod = options.allowCtrlOnMac
    ? Boolean(event.metaKey || event.ctrlKey)
    : isPlatformModOnly(event);
  if (!hasMacMod) {
    return false;
  }

  return (
    lower === target ||
    Boolean(options.macKeys?.some((macKey) => lower === macKey.toLowerCase())) ||
    event.code === options.code
  );
}
