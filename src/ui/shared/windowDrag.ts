import { getCurrentWindow } from "@tauri-apps/api/window";
import { isWindows } from "./platform";

export interface WindowDragMouseDownEvent {
  button: number;
  detail: number;
  clientX: number;
  clientY: number;
  target: EventTarget | null;
}

const NO_DRAG_SELECTOR =
  'button, a, input, select, textarea, label, [role="button"], [contenteditable="true"], [data-no-drag]';

export function startWindowDragOnMouseDown(event: WindowDragMouseDownEvent): void {
  if (
    typeof window === "undefined" ||
    !(window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__
  ) {
    return;
  }
  if (event.button !== 0 || event.detail > 1) {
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
  if (event.target instanceof Element && event.target.closest(NO_DRAG_SELECTOR)) {
    return;
  }
  void getCurrentWindow().startDragging().catch(() => {});
}
