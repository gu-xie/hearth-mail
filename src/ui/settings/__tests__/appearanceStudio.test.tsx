// @vitest-environment jsdom
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppearanceConfig } from "../../../contracts";
import {
  APPEARANCE_PREVIEW_EVENT,
  AppearanceStudio,
} from "../AppearanceStudio";
import { LayoutSettings } from "../LayoutSettings";
import {
  DEFAULT_APP_CONFIG,
  DEFAULT_APPEARANCE_CONFIG,
} from "../configUtils";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("AppearanceStudio", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
  });

  function renderStudio(
    appearance: Required<AppearanceConfig> = { ...DEFAULT_APPEARANCE_CONFIG },
    onChange = vi.fn(),
    resolvedTheme: "dark" | "light" = "dark",
  ) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        <AppearanceStudio
          appearance={appearance}
          resolvedTheme={resolvedTheme}
          onChange={onChange}
        />,
      );
    });
    return { container, onChange };
  }

  it("filters collections and selects a preset", () => {
    const { container, onChange } = renderStudio();
    const peaksTab = Array.from(container.querySelectorAll('[role="tab"]')).find(
      (el) => el.textContent === "Peaks",
    ) as HTMLButtonElement;
    expect(peaksTab).toBeTruthy();

    act(() => peaksTab.click());
    expect(container.querySelector('[data-testid="atmosphere-preset-alpine-dusk"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="atmosphere-preset-redwood-fog"]')).toBeNull();

    const alpine = container.querySelector(
      '[data-testid="atmosphere-preset-alpine-dusk"]',
    ) as HTMLButtonElement;
    act(() => alpine.click());
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ preset: "alpine-dusk" }),
    );
  });

  it("emits live preview event on hover and clears on leave", () => {
    const { container } = renderStudio();
    const events: Array<Required<AppearanceConfig> | null> = [];
    const listener = (e: Event) => {
      events.push((e as CustomEvent<Required<AppearanceConfig> | null>).detail);
    };
    window.addEventListener(APPEARANCE_PREVIEW_EVENT, listener);

    const card = container.querySelector(
      '[data-testid="atmosphere-preset-fuji-dawn"]',
    ) as HTMLButtonElement;
    act(() => {
      card.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(events[events.length - 1]?.preset).toBe("fuji-dawn");

    act(() => {
      card.blur();
      const grid = container.querySelector(".hearth-atmo-grid") as HTMLDivElement;
      grid.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: document.body }));
    });
    expect(events[events.length - 1]).toBeNull();

    window.removeEventListener(APPEARANCE_PREVIEW_EVENT, listener);
  });

  it("opens tune drawer and updates glass, accent, and Paper & Ink", () => {
    const { container, onChange } = renderStudio({
      ...DEFAULT_APPEARANCE_CONFIG,
      preset: "redwood-fog",
    });

    const toggle = container.querySelector(
      '[data-testid="atmosphere-tune-toggle"]',
    ) as HTMLButtonElement;
    act(() => toggle.click());

    const pine = container.querySelector(
      '[data-testid="accent-swatch-pine"]',
    ) as HTMLButtonElement;
    act(() => pine.click());
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ accent: "pine" }));

    const newsprint = container.querySelector(
      '[data-testid="email-paper-newsprint"]',
    ) as HTMLButtonElement;
    act(() => newsprint.click());
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ email_paper: "newsprint" }),
    );
  });

  it("does not trigger an infinite render loop when parent re-renders on preview event", () => {
    let previewEvents = 0;
    function AppLikeHost() {
      const [config, setConfig] = useState(DEFAULT_APP_CONFIG);
      const [, setPreview] = useState<Required<AppearanceConfig> | null>(null);
      useEffect(() => {
        const onPreview = (event: Event) => {
          previewEvents += 1;
          setPreview((event as CustomEvent<Required<AppearanceConfig> | null>).detail ?? null);
        };
        window.addEventListener(APPEARANCE_PREVIEW_EVENT, onPreview);
        return () => window.removeEventListener(APPEARANCE_PREVIEW_EVENT, onPreview);
      }, []);
      return <LayoutSettings config={config} onChange={setConfig} />;
    }

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(<AppLikeHost />);
    });

    const card = container.querySelector(
      '[data-testid="atmosphere-preset-alpine-dusk"]',
    ) as HTMLButtonElement;
    expect(card).toBeTruthy();

    act(() => {
      card.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    expect(previewEvents).toBeLessThanOrEqual(2);
    expect(container.querySelector('[data-testid="atmospheres-settings-card"]')).toBeTruthy();
  });
});
