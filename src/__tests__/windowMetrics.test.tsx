// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useWindowMetrics } from "../windowMetrics";

const metrics = vi.hoisted(() => ({
  isFullscreen: vi.fn(async () => false),
  scaleFactor: vi.fn(async () => 2),
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => metrics }));

function WindowProbe({ zoom }: { zoom: number }) {
  useWindowMetrics(true, zoom);
  return null;
}

it("keeps physical titlebar clearance and hairlines stable and removes fullscreen clearance", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const style = document.documentElement.style;
  try {
    for (const zoom of [0.75, 1, 1.25, 1.5]) {
      await act(async () => root.render(<WindowProbe zoom={zoom} />));
      expect(parseFloat(style.getPropertyValue("--titlebar-inset")) * zoom).toBeCloseTo(88);
      expect(parseFloat(style.getPropertyValue("--hairline")) * zoom * 2).toBeCloseTo(1);
    }
    metrics.isFullscreen.mockResolvedValue(true);
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    expect(style.getPropertyValue("--titlebar-inset")).toBe("0px");
    expect(document.documentElement.dataset.fullscreen).toBe("true");
  } finally {
    delete document.documentElement.dataset.fullscreen;
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
