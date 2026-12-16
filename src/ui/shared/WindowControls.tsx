import { getCurrentWindow } from "@tauri-apps/api/window";
import { useCallback, useEffect, useState } from "react";
import { WindowCaptionIcon } from "./Icon";
import { isWindows } from "./platform";
import "./windowControls.css";

export interface WindowControlsProps {
  className?: string;
  /** Render as a top-right overlay inside a positioned shell (used by SplitInboxView). */
  overlay?: boolean;
}

export function isWindowsCustomChromeActive(): boolean {
  return (
    isWindows() &&
    typeof window !== "undefined" &&
    Boolean(
      (window as unknown as { __TAURI_INTERNALS__?: unknown })
        .__TAURI_INTERNALS__,
    )
  );
}

/**
 * Windows 10/11 custom caption buttons (Minimize, Maximize/Restore, Close) merged
 * into the right edge of Hearth Mail's 44px topbar.
 *
 * Strictly gated to Windows + Tauri runtime; returns `null` on macOS and in browser preview.
 */
export function WindowControls({
  className,
  overlay = false,
}: WindowControlsProps) {
  const active = isWindowsCustomChromeActive();
  const [maximized, setMaximized] = useState(false);

  const syncMaximized = useCallback(async () => {
    if (!active) return;
    try {
      const win = getCurrentWindow();
      if (typeof win.isMaximized === "function") {
        const next = await win.isMaximized();
        setMaximized(Boolean(next));
      }
    } catch {
      // Keep last known state if the native window handle is unavailable.
    }
  }, [active]);

  useEffect(() => {
    if (!active) return;
    let mounted = true;
    let unlistenResize: (() => void) | undefined;

    const refresh = async () => {
      try {
        const win = getCurrentWindow();
        if (typeof win.isMaximized === "function") {
          const next = await win.isMaximized();
          if (mounted) {
            setMaximized(Boolean(next));
          }
        }
      } catch {
        // Ignore transient native query errors.
      }
    };

    void refresh();

    try {
      const win = getCurrentWindow();
      if (typeof win.onResized === "function") {
        void Promise.resolve(
          win.onResized(() => {
            void refresh();
          }),
        )
          .then((unlisten) => {
            if (mounted) {
              unlistenResize = unlisten;
            } else if (typeof unlisten === "function") {
              unlisten();
            }
          })
          .catch(() => {});
      }
    } catch {
      // Ignore if resize subscription is unavailable in tests.
    }

    const handleWindowResize = () => {
      void refresh();
    };
    window.addEventListener("resize", handleWindowResize);

    return () => {
      mounted = false;
      unlistenResize?.();
      window.removeEventListener("resize", handleWindowResize);
    };
  }, [active]);

  if (!active) {
    return null;
  }

  const handleMinimize = () => {
    try {
      const win = getCurrentWindow();
      if (typeof win.minimize === "function") {
        void Promise.resolve(win.minimize()).catch(() => {});
      }
    } catch {
      // Ignore if native window is unavailable.
    }
  };

  const handleToggleMaximize = () => {
    try {
      const win = getCurrentWindow();
      if (typeof win.toggleMaximize === "function") {
        void Promise.resolve(win.toggleMaximize())
          .then(() => syncMaximized())
          .catch(() => {});
      }
    } catch {
      // Ignore if native window is unavailable.
    }
  };

  const handleClose = () => {
    try {
      // Intentionally call `close()` (never `destroy()`) so Tauri dispatches the
      // exact same `WindowEvent::CloseRequested` path as the native Windows X button:
      // hides to the system tray when `keep_running_in_tray` is enabled, or runs the
      // in-flight / queued send quit guard when disabled.
      const win = getCurrentWindow();
      if (typeof win.close === "function") {
        void Promise.resolve(win.close()).catch(() => {});
      }
    } catch {
      // Ignore if native window is unavailable.
    }
  };

  const maximizeLabel = maximized ? "Restore" : "Maximize";
  const classes = [
    "win-caption-controls",
    overlay ? "is-overlay" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={classes}
      role="group"
      aria-label="Window controls"
      data-tauri-drag-region="false"
      data-no-drag="true"
      data-testid="window-controls"
    >
      <button
        type="button"
        className="win-caption-btn win-caption-btn-minimize"
        aria-label="Minimize"
        title="Minimize"
        data-tauri-drag-region="false"
        data-no-drag="true"
        data-testid="window-control-minimize"
        onClick={handleMinimize}
      >
        <WindowCaptionIcon glyph="minimize" />
      </button>

      <button
        type="button"
        className="win-caption-btn win-caption-btn-maximize"
        aria-label={maximizeLabel}
        title={maximizeLabel}
        data-maximized={maximized ? "true" : "false"}
        data-tauri-drag-region="false"
        data-no-drag="true"
        data-testid="window-control-maximize"
        onClick={handleToggleMaximize}
      >
        <WindowCaptionIcon glyph={maximized ? "restore" : "maximize"} />
      </button>

      <button
        type="button"
        className="win-caption-btn win-caption-btn-close"
        aria-label="Close"
        title="Close"
        data-tauri-drag-region="false"
        data-no-drag="true"
        data-testid="window-control-close"
        onClick={handleClose}
      >
        <WindowCaptionIcon glyph="close" />
      </button>
    </div>
  );
}
