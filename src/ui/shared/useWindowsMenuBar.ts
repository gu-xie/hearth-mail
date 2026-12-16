import { useEffect } from "react";
import { hearthApi } from "../../contracts";
import { isWindows } from "./platform";

export interface WindowsMenuBarApi {
  toggleWindowMenu: () => Promise<boolean>;
  setWindowMenuVisible: (visible: boolean) => Promise<boolean>;
}

function isAltGrOrModifiedAlt(event: KeyboardEvent): boolean {
  if (event.key === "AltGraph") return true;
  if (typeof event.getModifierState === "function" && event.getModifierState("AltGraph")) {
    return true;
  }
  return Boolean(event.ctrlKey || event.metaKey || event.shiftKey);
}

/**
 * Standard Windows bare-Alt menu bar controller (Windows + Tauri only).
 *
 * - Pressing and releasing bare `Alt` (with no other key, pointer press, blur, or AltGr)
 *   toggles the native Win32 menu bar via `toggle_window_menu`.
 * - Chorded shortcuts (`Alt+1`, `Alt+Left`, `Alt+F4`, `Ctrl+Alt+S`, etc.) disarm the
 *   bare-Alt gesture and pass through untouched.
 * - Pressing `Escape` or clicking inside the webview hides the menu bar via
 *   `set_window_menu_visible({ visible: false })`.
 * - Does NOT hide on WebView2 DOM `blur` (clicking the native Win32 menu bar blurs the
 *   webview; top-level window deactivation is handled natively in Rust via
 *   `WindowEvent::Focused(false)`).
 * - Completely inactive on macOS and outside Tauri.
 */
export function useWindowsMenuBar(
  enabled: boolean,
  api: WindowsMenuBarApi = hearthApi,
): void {
  useEffect(() => {
    if (!enabled || !isWindows() || typeof window === "undefined") {
      return;
    }

    let active = true;
    let altArmed = false;
    let menuVisible = false;
    let blurredWhileVisible = false;
    let seq = 0;

    const hideMenu = () => {
      if (!menuVisible) return;
      menuVisible = false;
      blurredWhileVisible = false;
      const requestId = ++seq;
      if (typeof api.setWindowMenuVisible !== "function") return;
      void Promise.resolve(api.setWindowMenuVisible(false))
        .then((visible) => {
          if (active && requestId === seq) {
            menuVisible = Boolean(visible);
          }
        })
        .catch(() => {
          if (active && requestId === seq) {
            menuVisible = false;
          }
        });
    };

    const toggleMenu = () => {
      blurredWhileVisible = false;
      menuVisible = !menuVisible;
      const requestId = ++seq;
      if (typeof api.toggleWindowMenu !== "function") return;
      void Promise.resolve(api.toggleWindowMenu())
        .then((visible) => {
          if (active && requestId === seq) {
            menuVisible = Boolean(visible);
          }
        })
        .catch(() => {
          if (active && requestId === seq) {
            menuVisible = false;
          }
        });
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing) {
        altArmed = false;
        return;
      }

      if (event.key === "Alt") {
        if (isAltGrOrModifiedAlt(event)) {
          altArmed = false;
          return;
        }
        if (!event.repeat) {
          altArmed = true;
        }
        return;
      }

      // Any non-Alt key pressed while Alt is held cancels bare-Alt menu toggle
      // (preserves Alt+0..4, Alt+Left, Alt+F4, Ctrl+Alt+S, Alt-codes, etc.).
      altArmed = false;

      if (event.key === "Escape" && menuVisible) {
        event.preventDefault();
        event.stopPropagation();
        hideMenu();
      }
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.key === "Alt") {
        const wasArmed = altArmed;
        altArmed = false;
        if (wasArmed && !isAltGrOrModifiedAlt(event)) {
          event.preventDefault();
          toggleMenu();
        }
        return;
      }
      if (event.key === "AltGraph") {
        altArmed = false;
      }
    };

    const onPointerOrMouseDown = () => {
      altArmed = false;
      if (menuVisible) {
        hideMenu();
      }
    };

    const onBlur = () => {
      altArmed = false;
      if (menuVisible) {
        blurredWhileVisible = true;
      }
    };

    const onFocus = () => {
      if (blurredWhileVisible) {
        blurredWhileVisible = false;
        if (menuVisible) {
          hideMenu();
        }
      }
    };

    const onContextMenu = () => {
      altArmed = false;
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("pointerdown", onPointerOrMouseDown, true);
    window.addEventListener("mousedown", onPointerOrMouseDown, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    window.addEventListener("contextmenu", onContextMenu, true);

    return () => {
      active = false;
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("pointerdown", onPointerOrMouseDown, true);
      window.removeEventListener("mousedown", onPointerOrMouseDown, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("contextmenu", onContextMenu, true);
    };
  }, [enabled, api]);
}
