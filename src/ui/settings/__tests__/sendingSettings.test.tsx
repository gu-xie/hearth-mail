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

  it("renders all 6 delay options, defaults legacy config to 10 s, and persists selected delay", async () => {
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

    const select = container.querySelector<HTMLSelectElement>(
      '[data-testid="sending-delay-select"]',
    )!;
    expect(select).not.toBeNull();
    expect(select.value).toBe("10");

    const renderedOptions = Array.from(select.options).map((opt) => ({
      value: Number(opt.value),
      label: opt.textContent,
    }));
    expect(renderedOptions).toEqual([
      { value: 0, label: "Off" },
      { value: 5, label: "5 s" },
      { value: 10, label: "10 s" },
      { value: 30, label: "30 s" },
      { value: 60, label: "1 min" },
      { value: 300, label: "5 min" },
    ]);
    expect(SEND_DELAY_OPTIONS).toHaveLength(6);

    // Select 30 s and verify it persists via saveConfig/onSave
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLSelectElement.prototype,
        "value",
      )?.set;
      setter?.call(select, "30");
      select.dispatchEvent(new Event("change", { bubbles: true }));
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

  it("updates to Off (0) cleanly in standalone SendingSettings", () => {
    const onChange = vi.fn();
    act(() => {
      root.render(
        <SendingSettings config={DEFAULT_APP_CONFIG} onChange={onChange} />,
      );
    });

    const select = container.querySelector<HTMLSelectElement>(
      '[data-testid="sending-delay-select"]',
    )!;
    expect(select.value).toBe("10");

    act(() => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLSelectElement.prototype,
        "value",
      )?.set;
      setter?.call(select, "0");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        sending: expect.objectContaining({ delay_seconds: 0 }),
      }),
    );
  });
});
