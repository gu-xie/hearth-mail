// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../../../contracts";
import {
  DEFAULT_APP_CONFIG,
  DEFAULT_SEND_DELAY_SECONDS,
  SEND_DELAY_OPTIONS,
  SendingSettings,
  SettingsPanel,
  resolveSendingDelaySeconds,
  stripSecretsFromConfig,
  validateAppConfig,
} from "../index";

describe("SendingSettings and send-delay config defaults (Product Decision #3)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("defaults to 10 seconds on fresh config and on legacy config missing sending", () => {
    expect(DEFAULT_SEND_DELAY_SECONDS).toBe(10);
    expect(DEFAULT_APP_CONFIG.sending?.delay_seconds).toBe(10);
    expect(resolveSendingDelaySeconds(DEFAULT_APP_CONFIG)).toBe(10);

    const legacyConfig: AppConfig = { ...DEFAULT_APP_CONFIG };
    delete legacyConfig.sending;

    expect(resolveSendingDelaySeconds(legacyConfig)).toBe(10);
    expect(stripSecretsFromConfig(legacyConfig).sending).toEqual({
      delay_seconds: 10,
      background_send_helper_enabled: true,
      scheduled_send_notice_seen: false,
    });
    expect(validateAppConfig(legacyConfig)).toEqual([]);
  });

  it("renders all 6 delay pills without a redundant select, defaults legacy config to 10 s, and persists selected delay", async () => {
    const legacyConfig: AppConfig = { ...DEFAULT_APP_CONFIG };
    delete legacyConfig.sending;

    const onSave = vi.fn(async (cfg: AppConfig) => cfg);
    const onConfigChange = vi.fn();

    await act(async () => {
      root.render(
        <SettingsPanel
          config={legacyConfig}
          initialTab="sending"
          onConfigChange={onConfigChange}
          onSave={onSave}
          autoSave={true}
        />,
      );
    });

    // Sending tab appears under the General group
    const navGroups = Array.from(
      container.querySelectorAll<HTMLElement>(".hearth-nav-group"),
    );
    const generalGroup = navGroups.find(
      (g) => g.querySelector(".hearth-nav-label")?.textContent === "General",
    )!;
    expect(generalGroup).toBeDefined();
    expect(generalGroup.textContent).toContain("Sending");

    expect(
      container.querySelector('[data-testid="sending-delay-select"]'),
    ).toBeNull();

    const pillValues = [0, 5, 10, 30, 60, 300] as const;
    const expectedLabels = ["Off", "5 s", "10 s", "30 s", "1 min", "5 min"];
    const pills = pillValues.map(
      (v) =>
        container.querySelector<HTMLButtonElement>(
          `[data-testid="sending-delay-pill-${v}"]`,
        )!,
    );
    expect(pills.every((p) => p !== null)).toBe(true);
    expect(pills.map((p) => p.textContent)).toEqual(expectedLabels);
    expect(pills[2].getAttribute("aria-pressed")).toBe("true");
    expect(SEND_DELAY_OPTIONS).toHaveLength(6);

    // Select 30 s pill and verify it persists via saveConfig/onSave
    await act(async () => {
      pills[3].click();
    });

    expect(onConfigChange).toHaveBeenCalledWith(
      expect.objectContaining({
        sending: expect.objectContaining({ delay_seconds: 30 }),
      }),
    );
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        sending: expect.objectContaining({ delay_seconds: 30 }),
      }),
    );
  });

  it("updates to Off (0) cleanly in standalone SendingSettings and renders custom config delays as a custom pill", () => {
    const onChange = vi.fn();
    act(() => {
      root.render(
        <SendingSettings config={DEFAULT_APP_CONFIG} onChange={onChange} />,
      );
    });

    expect(
      container.querySelector('[data-testid="sending-delay-select"]'),
    ).toBeNull();
    const pill10 = container.querySelector<HTMLButtonElement>(
      '[data-testid="sending-delay-pill-10"]',
    )!;
    expect(pill10.getAttribute("aria-pressed")).toBe("true");

    const pill0 = container.querySelector<HTMLButtonElement>(
      '[data-testid="sending-delay-pill-0"]',
    )!;
    act(() => {
      pill0.click();
    });

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        sending: expect.objectContaining({ delay_seconds: 0 }),
      }),
    );

    const customConfig: AppConfig = {
      ...DEFAULT_APP_CONFIG,
      sending: {
        ...DEFAULT_APP_CONFIG.sending!,
        delay_seconds: 45,
      },
    };
    act(() => {
      root.render(<SendingSettings config={customConfig} onChange={onChange} />);
    });

    const customPill = container.querySelector<HTMLButtonElement>(
      '[data-testid="sending-delay-pill-custom"]',
    )!;
    expect(customPill).not.toBeNull();
    expect(customPill.getAttribute("aria-pressed")).toBe("true");
    expect(customPill.textContent).toBe("45 s (custom)");
  });
});
