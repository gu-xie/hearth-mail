import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { HEARTH_COMMANDS } from "../../contracts/commands";
import { isWindows } from "./platform";

export interface WindowDragMouseDownEvent {
  button: number;
  detail: number;
  clientX: number;
  clientY: number;
  target: EventTarget | null;
  preventDefault?: () => void;
  nativeEvent?: {
    stopPropagation?: () => void;
  };
}

export interface WindowDragDoubleClickEvent {
  target: EventTarget | null;
  clientX?: number;
  clientY?: number;
  preventDefault?: () => void;
}

const NO_DRAG_SELECTOR =
  'button, a, input, select, textarea, label, [role="button"], [contenteditable="true"], [data-no-drag], [data-tauri-drag-region="false"]';

const DOUBLE_CLICK_DEDUPE_MS = 250;
let lastDoubleClickMaximizeAt = 0;

/** Test-only helper to clear the double-click maximize dedupe timestamp. */
export function resetWindowDragStateForTest(): void {
  lastDoubleClickMaximizeAt = 0;
}

interface TauriInternalsLike {
  invoke?: unknown;
}

function getTauriInternals(): TauriInternalsLike | null {
  if (typeof window === "undefined") {
    return null;
  }
  const internals = (
    window as unknown as { __TAURI_INTERNALS__?: TauriInternalsLike }
  ).__TAURI_INTERNALS__;
  return internals ?? null;
}

function isTauriRuntime(): boolean {
  return Boolean(getTauriInternals());
}

function hasNativeTauriInvoke(): boolean {
  return typeof getTauriInternals()?.invoke === "function";
}

function fallbackStartDragging(): void {
  const win = getCurrentWindow();
  if (typeof win.startDragging === "function") {
    void Promise.resolve(win.startDragging()).catch(() => {});
  }
}

/**
 * Starts a native OS window drag.
 *
 * On macOS inside the Tauri runtime, invokes Hearth Mail's `start_window_drag` command
 * (which uses a local `NSEvent` monitor to pass the real hardware `LeftMouseDown` event
 * to `performWindowDragWithEvent:`, avoiding `tao`'s `NSApp.currentEvent` race after
 * WKWebView's async XPC/IPC round-trip), falling back to `getCurrentWindow().startDragging()`.
 */
export function invokeWindowDrag(): void {
  if (!isWindows() && hasNativeTauriInvoke()) {
    void Promise.resolve(invoke(HEARTH_COMMANDS.START_WINDOW_DRAG)).catch(() => {
      fallbackStartDragging();
    });
    return;
  }
  fallbackStartDragging();
}

function resolveEventElement(target: EventTarget | null): Element | null {
  if (target instanceof Element) return target;
  if (typeof Node !== "undefined" && target instanceof Node) {
    return target.parentElement;
  }
  return null;
}

function invokeToggleMaximize(): void {
  const win = getCurrentWindow();
  if (typeof win.toggleMaximize === "function") {
    void Promise.resolve(win.toggleMaximize()).catch(() => {});
  }
}

export function startWindowDragOnMouseDown(event: WindowDragMouseDownEvent): void {
  if (!isTauriRuntime()) {
    return;
  }
  if (event.button !== 0) {
    return;
  }
  if (
    !isWindows() &&
    event.clientX >= 0 &&
    event.clientX < 76 &&
    event.clientY >= 0 &&
    event.clientY < 48
  ) {
    return;
  }
  const el = resolveEventElement(event.target);
  if (el?.closest(NO_DRAG_SELECTOR)) {
    return;
  }
  if (event.detail === 1) {
    event.preventDefault?.();
    // Stop propagation to `document` so Tauri's injected drag.js listener does not
    // invoke `plugin:window|start_dragging` a second time on direct drag-region hits.
    event.nativeEvent?.stopPropagation?.();
    invokeWindowDrag();
    return;
  }
  if (event.detail === 2 && isWindows()) {
    event.preventDefault?.();
    // Stop propagation to `document` so Tauri's injected drag.js listener does not
    // invoke `internal_toggle_maximize` a second time on direct drag-region hits.
    event.nativeEvent?.stopPropagation?.();
    lastDoubleClickMaximizeAt = Date.now();
    invokeToggleMaximize();
  }
}

export function toggleWindowMaximizeOnDoubleClick(
  event: WindowDragDoubleClickEvent,
): void {
  if (!isTauriRuntime() || !isWindows()) {
    return;
  }
  const el = resolveEventElement(event.target);
  if (el?.closest(NO_DRAG_SELECTOR)) {
    return;
  }
  const now = Date.now();
  if (now - lastDoubleClickMaximizeAt < DOUBLE_CLICK_DEDUPE_MS) {
    return;
  }
  event.preventDefault?.();
  lastDoubleClickMaximizeAt = now;
  invokeToggleMaximize();
}
