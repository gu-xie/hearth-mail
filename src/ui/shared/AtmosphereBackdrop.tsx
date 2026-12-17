import { useEffect, useState } from "react";
import type { ActiveBackdropRender } from "./atmospheres";

export interface AtmosphereBackdropProps {
  render: ActiveBackdropRender;
}

/**
 * Full-window fixed backdrop layer rendered strictly behind Hearth Mail's glass panes.
 * Renders nothing when the default Graphite & Mist preset is active so native OS
 * window vibrancy stays completely untouched.
 */
export function AtmosphereBackdrop({ render }: AtmosphereBackdropProps) {
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (!render.active || typeof document === "undefined") return;
    const sync = () => {
      setPaused(document.hidden || (typeof document.hasFocus === "function" && !document.hasFocus()));
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("blur", sync);
    window.addEventListener("focus", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("blur", sync);
      window.removeEventListener("focus", sync);
    };
  }, [render.active]);

  if (!render.active) return null;

  const backgroundImage = render.imageUrl
    ? `url("${render.imageUrl}"), ${render.fallback}`
    : render.fallback;

  return (
    <div
      className="hearth-atmosphere-layer"
      aria-hidden="true"
      data-testid="atmosphere-backdrop"
      data-preset={render.presetId}
    >
      <div
        className="hearth-atmosphere-media"
        data-procedural={render.procedural ? render.presetId : undefined}
        style={{
          backgroundImage,
          backgroundPosition: render.position,
          animationPlayState: paused ? "paused" : undefined,
        }}
      />
      {render.solarOverlay !== "transparent" && (
        <div className="hearth-atmosphere-solar" />
      )}
      <div className="hearth-atmosphere-scrim" />
    </div>
  );
}
