import { isAltGraph, isWindows, type AltGraphEventLike, type HearthPlatform } from "./platform";

export type ZoomAction = "in" | "out" | "reset";
export type ZoomEventSource = "keydown" | "menu";

export const ZOOM_STORAGE_KEY = "hearth.zoomFactor";
export const ZOOM_MIN = 0.75;
export const ZOOM_MAX = 1.5;
export const ZOOM_STEP = 0.1;
export const ZOOM_SHORTCUT_DEDUPE_MS = 250;

export function clampZoomFactor(value: number): number {
  if (!Number.isFinite(value)) return 1;
  const clamped = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value));
  return Math.round(clamped * 100) / 100;
}

export function stepZoomFactor(current: number, action: ZoomAction): number {
  if (action === "reset") return 1;
  return clampZoomFactor(current + (action === "in" ? ZOOM_STEP : -ZOOM_STEP));
}

export function readStoredZoomFactor(
  storage: Pick<Storage, "getItem"> | null | undefined = typeof window !== "undefined"
    ? window.localStorage
    : null,
): number {
  if (!storage) return 1;
  try {
    const raw = storage.getItem(ZOOM_STORAGE_KEY);
    if (!raw) return 1;
    const parsed = Number.parseFloat(raw);
    return clampZoomFactor(parsed);
  } catch {
    return 1;
  }
}

export function writeStoredZoomFactor(
  factor: number,
  storage: Pick<Storage, "setItem"> | null | undefined = typeof window !== "undefined"
    ? window.localStorage
    : null,
): void {
  if (!storage) return;
  try {
    storage.setItem(ZOOM_STORAGE_KEY, String(clampZoomFactor(factor)));
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export interface ZoomShortcutEventLike extends AltGraphEventLike {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
}

/**
 * Resolves a DOM keydown event to a zoom action (`"in"`, `"out"`, `"reset"`), or `null`.
 *
 * - Windows: uses `Ctrl` (never `Meta` or `Alt`/`AltGr`). Supports main-row `Ctrl+=`,
 *   `Ctrl+Shift+=` (`Ctrl++`), `Ctrl+-`, numpad `Ctrl+NumpadAdd`, `Ctrl+NumpadSubtract`,
 *   `Ctrl+Numpad0`, `Ctrl+Shift+0`, and non-US keyboard layouts (where `+`/`=`/`-` sit on
 *   different physical keys or `Shift+Digit0` produces `=`). Never matches unshifted top-row
 *   `Ctrl+0..9`, which stay bound to account switching.
 * - macOS: uses `Cmd` (`metaKey && !ctrlKey`). Supports `Cmd+=`, `Cmd+Shift+=` (`Cmd++`),
 *   `Cmd+-`, `Cmd+0`, numpad `Cmd+NumpadAdd`/`NumpadSubtract`/`Numpad0`, and non-US layouts.
 *   Never matches `Ctrl+0..9` (account switching).
 */
export function resolveZoomShortcut(
  event: ZoomShortcutEventLike,
  platform?: HearthPlatform,
): ZoomAction | null {
  if (event.isComposing || event.altKey || isAltGraph(event)) {
    return null;
  }

  const win = platform ? platform === "windows" : isWindows();
  const hasPlatformMod = win
    ? Boolean(event.ctrlKey && !event.metaKey)
    : Boolean(event.metaKey && !event.ctrlKey);
  if (!hasPlatformMod) {
    return null;
  }

  const code = event.code ?? "";
  const key = event.key ?? "";
  const shift = Boolean(event.shiftKey);

  // 1. Numpad physical codes are unambiguous across keyboard layouts (even with NumLock off).
  if (code === "Numpad0") return "reset";
  if (code === "NumpadAdd") return "in";
  if (code === "NumpadSubtract") return "out";

  // 2. Reset chords must be checked BEFORE "=" / "+" because Shift+Digit0 produces "=" on
  // German, Spanish, Italian, and Nordic keyboard layouts.
  if (win) {
    if (shift && (code === "Digit0" || key === ")" || key === "0")) {
      return "reset";
    }
  } else if (key === "0" || (!shift && code === "Digit0")) {
    return "reset";
  }

  // 3. Layout-aware logical key matches (covers US, UK, German, Nordic, French AZERTY,
  // Spanish, Italian, Dvorak, etc. before physical-code fallbacks).
  if (key === "+" || key === "=") return "in";
  if (key === "-") return "out";

  // 4. Physical key code fallbacks for US / non-Latin / IME layouts where event.key may not
  // report ASCII "=", "+", or "-".
  if (code === "Equal") return "in";
  if (code === "Minus") return "out";

  return null;
}

/**
 * Returns true for unshifted top-row `Ctrl+0..9` on Windows, which are reserved for account
 * switching and must call `preventDefault()` so WebView2 never resets zoom on `Ctrl+0`.
 */
export function isWindowsTopRowAccountDigit(
  event: ZoomShortcutEventLike,
  platform?: HearthPlatform,
): boolean {
  const win = platform ? platform === "windows" : isWindows();
  if (!win || event.isComposing || !event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
    return false;
  }
  if (isAltGraph(event)) {
    return false;
  }
  if (event.code === "Numpad0") {
    return false;
  }
  return /^[0-9]$/.test(event.key ?? "");
}

export interface ZoomActionDeduper {
  shouldApply: (source: ZoomEventSource, action: ZoomAction) => boolean;
  reset: () => void;
}

interface PendingZoomStamp {
  action: ZoomAction;
  at: number;
}

/**
 * Deduplicates paired `"keydown"` and native `"menu"` (`hearth://zoom`) events for the same
 * keypress within `windowMs`, in either arrival order, while allowing consecutive same-source
 * events (rapid taps, key repeat, repeated menu clicks) to step zoom normally.
 */
export function createZoomActionDeduper(
  windowMs: number = ZOOM_SHORTCUT_DEDUPE_MS,
  now: () => number = () => Date.now(),
): ZoomActionDeduper {
  let lastKeydown: PendingZoomStamp | null = null;
  let lastMenu: PendingZoomStamp | null = null;

  return {
    shouldApply(source: ZoomEventSource, action: ZoomAction): boolean {
      const ts = now();
      if (source === "keydown") {
        if (lastMenu && lastMenu.action === action && ts - lastMenu.at < windowMs) {
          lastMenu = null;
          return false;
        }
        lastKeydown = { action, at: ts };
        return true;
      }

      if (lastKeydown && lastKeydown.action === action && ts - lastKeydown.at < windowMs) {
        lastKeydown = null;
        return false;
      }
      lastMenu = { action, at: ts };
      return true;
    },
    reset() {
      lastKeydown = null;
      lastMenu = null;
    },
  };
}

export type ZoomActionOverrideHandler = (action: ZoomAction) => void;

const zoomActionOverrides: ZoomActionOverrideHandler[] = [];

/**
 * Registers a temporary handler (e.g. an open image preview lightbox) that intercepts
 * app-level zoom actions (`Cmd/Ctrl+`/`-`/`0` and native `View > Zoom` menu events).
 * Returns an unregister callback.
 */
export function registerZoomActionOverride(
  handler: ZoomActionOverrideHandler,
): () => void {
  zoomActionOverrides.push(handler);
  return () => {
    const idx = zoomActionOverrides.lastIndexOf(handler);
    if (idx !== -1) zoomActionOverrides.splice(idx, 1);
  };
}

/**
 * Dispatches a zoom action to the topmost active override handler, if any.
 * Returns true when consumed so the caller skips changing whole-window zoom.
 */
export function dispatchZoomActionOverride(action: ZoomAction): boolean {
  const active = zoomActionOverrides[zoomActionOverrides.length - 1];
  if (!active) return false;
  active(action);
  return true;
}
