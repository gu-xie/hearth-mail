import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect } from "react";
import { isWindows } from "./ui/shared/platform";

/** Keep native titlebar clearance and one-device-pixel borders in CSS pixels. */
export function useWindowMetrics(tauri: boolean, zoom: number) {
  useEffect(() => {
    if (typeof window === "undefined") return;
    let active = true;
    let generation = 0;
    const update = async () => {
      const current = ++generation;
      let fullscreen = !!document.fullscreenElement;
      let scale = window.devicePixelRatio || 1;
      if (tauri) {
        try {
          const native = getCurrentWindow();
          [fullscreen, scale] = await Promise.all([native.isFullscreen(), native.scaleFactor()]);
        } catch { /* Keep the browser metrics if the native window is unavailable. */ }
      }
      if (!active || current !== generation) return;
      const style = document.documentElement.style;
      const inset = isWindows() || fullscreen ? "0px" : `${88 / zoom}px`;
      style.setProperty("--titlebar-inset", inset);
      style.setProperty("--hairline", `${1 / (scale * zoom)}px`);
      if (fullscreen) {
        document.documentElement.dataset.fullscreen = "true";
      } else {
        delete document.documentElement.dataset.fullscreen;
      }
    };
    void update();
    window.addEventListener("resize", update);
    document.addEventListener("fullscreenchange", update);
    return () => {
      active = false;
      window.removeEventListener("resize", update);
      document.removeEventListener("fullscreenchange", update);
    };
  }, [tauri, zoom]);
}
