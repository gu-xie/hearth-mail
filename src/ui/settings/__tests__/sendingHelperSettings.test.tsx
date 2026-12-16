// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig, BackgroundSendHelperStatus } from "../../../contracts";
import { setPlatformOverrideForTest } from "../../shared/platform";
import {
  DEFAULT_APP_CONFIG,
  resolveBackgroundSendHelperEnabled,
  resolveScheduledSendNoticeSeen,
  stripSecretsFromConfig,
} from "../configUtils";
import {
  SendingSettings,
  type BackgroundSendHelperApi,
} from "../SendingSettings";

describe("Settings → Sending background helper control (AC 105)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    setPlatformOverrideForTest("macos");
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setPlatformOverrideForTest(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("defaults background_send_helper_enabled to true and scheduled_send_notice_seen to false", () => {
    expect(DEFAULT_APP_CONFIG.sending?.background_send_helper_enabled).toBe(true);
    expect(DEFAULT_APP_CONFIG.sending?.scheduled_send_notice_seen).toBe(false);
    expect(resolveBackgroundSendHelperEnabled(DEFAULT_APP_CONFIG)).toBe(true);
    expect(resolveScheduledSendNoticeSeen(DEFAULT_APP_CONFIG)).toBe(false);

    const legacyConfig: AppConfig = { ...DEFAULT_APP_CONFIG };
    delete legacyConfig.sending;
    expect(resolveBackgroundSendHelperEnabled(legacyConfig)).toBe(true);
    expect(resolveScheduledSendNoticeSeen(legacyConfig)).toBe(false);
    expect(stripSecretsFromConfig(legacyConfig).sending).toEqual({
      delay_seconds: 10,
      background_send_helper_enabled: true,
      scheduled_send_notice_seen: false,
    });
  });

  it("shows macOS login item status, toggles helper off/on, and preserves delay_seconds", async () => {
    let enabled = true;
    const api: BackgroundSendHelperApi = {
      getStatus: vi.fn(async (): Promise<BackgroundSendHelperStatus> => ({
        platform: "macos",
        enabled,
        state: enabled ? "registered" : "disabled_by_user",
        registered: enabled,
        os_disabled: false,
        detail: null,
      })),
      setEnabled: vi.fn(async (next: boolean): Promise<BackgroundSendHelperStatus> => {
        enabled = next;
        return {
          platform: "macos",
          enabled,
          state: enabled ? "registered" : "disabled_by_user",
          registered: enabled,
          os_disabled: false,
          detail: null,
        };
      }),
      openOsSettings: vi.fn(async () => {}),
    };

    let currentConfig: AppConfig = {
      ...DEFAULT_APP_CONFIG,
      sending: {
        delay_seconds: 30,
        background_send_helper_enabled: true,
        scheduled_send_notice_seen: true,
      },
    };
    const onChange = vi.fn((next: AppConfig) => {
      currentConfig = next;
    });

    await act(async () => {
      root.render(
        <SendingSettings
          config={currentConfig}
          onChange={onChange}
          backgroundHelperApi={api}
        />,
      );
    });

    const card = container.querySelector('[data-testid="sending-scheduled-card"]')!;
    expect(card).not.toBeNull();
    expect(card.textContent).toContain("Send scheduled messages while Hearth is closed");
    expect(card.textContent).toContain("this Mac");
    expect(
      container.querySelector('[data-testid="sending-background-helper-status"]')?.textContent,
    ).toContain("On · helper registered as a login item.");

    const toggle = container.querySelector<HTMLButtonElement>(
      '[data-testid="sending-background-helper-toggle"]',
    )!;
    expect(toggle.getAttribute("aria-checked")).toBe("true");

    await act(async () => {
      toggle.click();
    });

    expect(api.setEnabled).toHaveBeenCalledWith(false);
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        sending: {
          delay_seconds: 30,
          background_send_helper_enabled: false,
          scheduled_send_notice_seen: true,
        },
      }),
    );

    await act(async () => {
      root.render(
        <SendingSettings
          config={currentConfig}
          onChange={onChange}
          backgroundHelperApi={api}
        />,
      );
    });

    expect(
      container.querySelector('[data-testid="sending-background-helper-status"]')?.textContent,
    ).toContain("Off · scheduled messages send the next time you open Hearth.");
    expect(
      container
        .querySelector('[data-testid="sending-background-helper-toggle"]')
        ?.getAttribute("aria-checked"),
    ).toBe("false");
  });

  it("shows Windows scheduled task wording, detects OS-disabled state, opens Startup Apps, and refreshes on window focus", async () => {
    setPlatformOverrideForTest("windows");
    let osDisabled = true;
    const api: BackgroundSendHelperApi = {
      getStatus: vi.fn(async (): Promise<BackgroundSendHelperStatus> => ({
        platform: "windows",
        enabled: true,
        state: osDisabled ? "disabled_in_os" : "registered",
        registered: !osDisabled,
        os_disabled: osDisabled,
        detail: null,
      })),
      setEnabled: vi.fn(async (next: boolean): Promise<BackgroundSendHelperStatus> => ({
        platform: "windows",
        enabled: next,
        state: next ? "registered" : "disabled_by_user",
        registered: next,
        os_disabled: false,
        detail: null,
      })),
      openOsSettings: vi.fn(async () => {}),
    };

    await act(async () => {
      root.render(
        <SendingSettings
          config={DEFAULT_APP_CONFIG}
          onChange={vi.fn()}
          backgroundHelperApi={api}
        />,
      );
    });

    const card = container.querySelector('[data-testid="sending-scheduled-card"]')!;
    expect(card.textContent).toContain("this PC");
    const status = container.querySelector('[data-testid="sending-background-helper-status"]')!;
    expect(status.textContent).toContain("Off in system settings");
    const openBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="sending-open-os-settings"]',
    )!;
    expect(openBtn).not.toBeNull();
    expect(openBtn.textContent).toBe("Open Startup Apps");

    await act(async () => {
      openBtn.click();
    });
    expect(api.openOsSettings).toHaveBeenCalledTimes(1);

    // User re-enables in OS and returns to Hearth -> window focus refreshes status
    osDisabled = false;
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });

    expect(api.getStatus).toHaveBeenCalledTimes(2);
    expect(
      container.querySelector('[data-testid="sending-background-helper-status"]')?.textContent,
    ).toContain("On · helper registered as a scheduled task.");
  });
});
