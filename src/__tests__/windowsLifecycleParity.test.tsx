// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HEARTH_EVENTS, hearthApi, type AppConfig } from "../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_CATEGORIES,
  BROWSER_DEMO_CONFIG,
  BROWSER_DEMO_FETCHED,
  BROWSER_DEMO_THREADS,
} from "../demoFallback";
import { defaultInboxApi } from "../ui/inbox";
import {
  DEFAULT_APP_CONFIG,
  LayoutSettings,
  resolveKeepRunningInTray,
  stripSecretsFromConfig,
  validateAppConfig,
} from "../ui/settings";
import {
  setPlatformOverrideForTest,
  type HearthPlatform,
} from "../ui/shared/platform";

const eventListeners = new Map<string, Array<(ev: { payload: unknown }) => void>>();
const windowListeners = new Map<string, Array<(ev: { payload: unknown }) => void>>();

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (event: string, cb: (ev: { payload: unknown }) => void) => {
    const list = eventListeners.get(event) ?? [];
    list.push(cb);
    eventListeners.set(event, list);
    return () => {
      const arr = eventListeners.get(event);
      if (arr) {
        const idx = arr.indexOf(cb);
        if (idx >= 0) arr.splice(idx, 1);
      }
    };
  },
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: "main",
    startDragging: async () => undefined,
    listen: async (event: string, cb: (ev: { payload: unknown }) => void) => {
      const list = windowListeners.get(event) ?? [];
      list.push(cb);
      windowListeners.set(event, list);
      return () => {
        const arr = windowListeners.get(event);
        if (arr) {
          const idx = arr.indexOf(cb);
          if (idx >= 0) arr.splice(idx, 1);
        }
      };
    },
    isFullscreen: async () => false,
    scaleFactor: async () => 1,
    innerSize: async () => ({ width: 1280, height: 800 }),
    setTitle: async () => {},
    onResized: async () => () => {},
    onScaleChanged: async () => () => {},
  }),
}));

import { App } from "../App";

function emitEvent(event: string, payload: unknown) {
  const list = eventListeners.get(event) ?? [];
  for (const cb of [...list]) {
    cb({ payload });
  }
}

function emitWindowEvent(event: string, payload: unknown) {
  const list = windowListeners.get(event) ?? [];
  for (const cb of [...list]) {
    cb({ payload });
  }
}

async function settleUntil(check: () => boolean, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
  }
  expect(check()).toBe(true);
}

describe("Windows lifecycle parity (#174)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    setPlatformOverrideForTest(null);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("indexedDB", new IDBFactory());
    eventListeners.clear();
    windowListeners.clear();
    if (!globalThis.ResizeObserver) {
      globalThis.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    }

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    setPlatformOverrideForTest(null);
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("WindowConfig defaults & sanitization", () => {
    it("defaults keep_running_in_tray to true and preserves explicit false through stripSecretsFromConfig", () => {
      expect(DEFAULT_APP_CONFIG.window).toEqual({ keep_running_in_tray: true });
      expect(resolveKeepRunningInTray(DEFAULT_APP_CONFIG)).toBe(true);
      expect(resolveKeepRunningInTray(null)).toBe(true);
      expect(resolveKeepRunningInTray(undefined)).toBe(true);

      const legacyConfig: AppConfig = { ...DEFAULT_APP_CONFIG };
      delete legacyConfig.window;
      expect(resolveKeepRunningInTray(legacyConfig)).toBe(true);
      expect(stripSecretsFromConfig(legacyConfig).window).toEqual({
        keep_running_in_tray: true,
      });

      const disabledConfig: AppConfig = {
        ...DEFAULT_APP_CONFIG,
        window: { keep_running_in_tray: false },
      };
      expect(resolveKeepRunningInTray(disabledConfig)).toBe(false);
      expect(stripSecretsFromConfig(disabledConfig).window).toEqual({
        keep_running_in_tray: false,
      });
      expect(validateAppConfig(disabledConfig)).toEqual([]);
    });
  });

  describe("Gap 2 — Windows-only tray toggle in LayoutSettings", () => {
    it("renders 'Keep Hearth running in the tray when closed' on Windows, defaults ON, and toggles window.keep_running_in_tray", () => {
      setPlatformOverrideForTest("windows");
      const onChange = vi.fn();

      const legacyConfig: AppConfig = { ...DEFAULT_APP_CONFIG };
      delete legacyConfig.window;

      act(() => {
        root.render(<LayoutSettings config={legacyConfig} onChange={onChange} />);
      });

      expect(container.textContent).toContain(
        "Keep Hearth running in the tray when closed",
      );
      const toggle = container.querySelector<HTMLButtonElement>(
        'button[role="switch"][aria-label="Keep Hearth running in the tray when closed"]',
      );
      expect(toggle).not.toBeNull();
      expect(toggle?.getAttribute("aria-checked")).toBe("true");

      act(() => {
        toggle!.click();
      });

      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenCalledWith(
        expect.objectContaining({
          window: { keep_running_in_tray: false },
        }),
      );

      // Re-render with false and toggle back ON
      const disabledConfig: AppConfig = {
        ...DEFAULT_APP_CONFIG,
        window: { keep_running_in_tray: false },
      };
      act(() => {
        root.render(<LayoutSettings config={disabledConfig} onChange={onChange} />);
      });
      const toggleOff = container.querySelector<HTMLButtonElement>(
        'button[role="switch"][aria-label="Keep Hearth running in the tray when closed"]',
      );
      expect(toggleOff?.getAttribute("aria-checked")).toBe("false");

      act(() => {
        toggleOff!.click();
      });
      expect(onChange).toHaveBeenCalledTimes(2);
      expect(onChange).toHaveBeenLastCalledWith(
        expect.objectContaining({
          window: { keep_running_in_tray: true },
        }),
      );
    });

    it("does NOT render the tray toggle on macOS (Mac Settings unchanged)", () => {
      setPlatformOverrideForTest("macos");

      act(() => {
        root.render(
          <LayoutSettings config={DEFAULT_APP_CONFIG} onChange={() => {}} />,
        );
      });

      expect(container.textContent).not.toContain(
        "Keep Hearth running in the tray when closed",
      );
      expect(
        container.querySelector(
          'button[role="switch"][aria-label="Keep Hearth running in the tray when closed"]',
        ),
      ).toBeNull();
      expect(
        container.querySelector('[data-testid="windows-tray-settings-card"]'),
      ).toBeNull();
    });
  });

  describe("Gap 3 & Gap 4 — Quit-while-sending dialog, quit-with-queued, and notification thread opening", () => {
    function stubTauriAppApis() {
      Object.defineProperty(window, "__TAURI_INTERNALS__", {
        value: {},
        configurable: true,
        writable: true,
      });

      const syntheticAccounts = [
        {
          ...BROWSER_DEMO_ACCOUNTS[0],
          email: "alex@example.com",
        },
      ];

      vi.spyOn(hearthApi, "listAccounts").mockResolvedValue(syntheticAccounts);
      vi.spyOn(hearthApi, "listCategories").mockResolvedValue(
        BROWSER_DEMO_CATEGORIES,
      );
      vi.spyOn(hearthApi, "listThreads").mockResolvedValue(BROWSER_DEMO_THREADS);
      const getThreadSpy = vi
        .spyOn(
          defaultInboxApi as Required<Pick<typeof defaultInboxApi, "getThread">>,
          "getThread",
        )
        .mockImplementation(async (id: string) => {
          return (
            BROWSER_DEMO_FETCHED[id] ?? {
              thread:
                BROWSER_DEMO_THREADS.find((t) => t.id === id) ??
                BROWSER_DEMO_THREADS[0],
              labels: [],
              messages: [],
            }
          );
        });
      vi.spyOn(hearthApi, "getConfig").mockResolvedValue({
        ...BROWSER_DEMO_CONFIG,
        sending: { delay_seconds: 10 },
        window: { keep_running_in_tray: true },
        onboarding: { completed: true },
      });
      vi.spyOn(hearthApi, "listOutbox").mockResolvedValue([]);
      vi.spyOn(hearthApi, "listNetworkLog").mockResolvedValue([]);
      vi.spyOn(hearthApi, "listSenderRules").mockResolvedValue([]);
      vi.spyOn(hearthApi, "listAccountTabSources").mockResolvedValue([]);
      vi.spyOn(hearthApi, "listSenderBundlePrefs").mockResolvedValue([]);
      vi.spyOn(hearthApi, "listUnresolvedOps").mockResolvedValue([]);
      vi.spyOn(hearthApi, "setZoom").mockResolvedValue(1);
      vi.spyOn(hearthApi, "setContactSelfAliases").mockResolvedValue([]);
      vi.spyOn(hearthApi, "getGmailOAuthClientStatus").mockResolvedValue({
        configured: true,
        source: "keychain",
        has_client_secret: true,
        hearth_oauth_available: true,
      });
      vi.spyOn(hearthApi, "getConnectionsHealth").mockResolvedValue({
        accounts: [],
        gmail_client: {
          configured: true,
          source: "keychain",
          has_client_secret: true,
          hearth_oauth_available: true,
        },
        demo_mode: false,
        checked_at: "2026-12-15T12:00:00Z",
      });
      vi.spyOn(hearthApi, "getUpdateStatus").mockResolvedValue({
        status: "idle",
        current_version: "0.11.17",
      });
      vi.spyOn(hearthApi, "getInstallLocationStatus").mockResolvedValue({
        kind: "applications",
        current_path: "/Applications/Hearth Mail.app",
        target_path: "/Applications/Hearth Mail.app",
        should_offer_move: false,
        read_only_location: false,
      });
      vi.spyOn(hearthApi, "getContactSourcesStatus").mockResolvedValue({
        macos_contacts: {
          supported: true,
          enabled: false,
          permission: "not_determined",
          synced_count: 0,
        },
        google_people: [],
        google_contacts_reconnect_prompt: {
          should_show: false,
          dismissed: false,
          accounts: [],
        },
      });
      const confirmQuitSpy = vi
        .spyOn(hearthApi, "confirmQuitWithQueued")
        .mockResolvedValue({
          choice: "keep_queued",
          exiting: true,
          send_summary: null,
        });

      return { getThreadSpy, confirmQuitSpy };
    }

    it.each<HearthPlatform>(["macos", "windows"])(
      "shows in-flight quit dialog on %s, dismisses on button & Escape, and keeps quit-with-queued working",
      async (platform) => {
        setPlatformOverrideForTest(platform);
        const { confirmQuitSpy } = stubTauriAppApis();

        await act(async () => {
          root.render(<App />);
        });
        await settleUntil(() =>
          eventListeners.has(HEARTH_EVENTS.QUIT_REQUESTED_WITH_IN_FLIGHT),
        );

        // Emit in-flight quit notice with custom payload message
        await act(async () => {
          emitEvent(HEARTH_EVENTS.QUIT_REQUESTED_WITH_IN_FLIGHT, {
            in_flight_count: 1,
            message:
              "1 message is still sending. Wait for delivery to finish before quitting.",
          });
        });

        const dialog = container.querySelector(
          '[data-testid="quit-with-in-flight-dialog"]',
        );
        expect(dialog).not.toBeNull();
        expect(dialog?.getAttribute("role")).toBe("alertdialog");
        expect(dialog?.textContent).toContain("1 message is still sending");
        expect(dialog?.textContent).toContain(
          "Wait for delivery to finish before quitting.",
        );
        // No "Quit anyway" button when delivery is already in progress
        expect(dialog?.textContent).not.toContain("Quit anyway");

        // Dismiss via button
        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="quit-in-flight-dismiss"]',
            )!
            .click();
        });
        expect(
          container.querySelector('[data-testid="quit-with-in-flight-dialog"]'),
        ).toBeNull();

        // Emit with empty message -> falls back to standard plural message, Escape dismisses
        await act(async () => {
          emitEvent(HEARTH_EVENTS.QUIT_REQUESTED_WITH_IN_FLIGHT, {
            in_flight_count: 2,
            message: "",
          });
        });
        const fallbackDialog = container.querySelector(
          '[data-testid="quit-with-in-flight-dialog"]',
        );
        expect(fallbackDialog).not.toBeNull();
        expect(fallbackDialog?.textContent).toContain(
          "2 messages are still sending",
        );
        expect(fallbackDialog?.textContent).toContain(
          "2 messages are still sending. Wait for delivery to finish before quitting.",
        );

        await act(async () => {
          window.dispatchEvent(
            new KeyboardEvent("keydown", { key: "Escape", cancelable: true }),
          );
        });
        expect(
          container.querySelector('[data-testid="quit-with-in-flight-dialog"]'),
        ).toBeNull();

        // Queued-send quit dialog continues to work unchanged on both platforms
        await act(async () => {
          emitEvent(HEARTH_EVENTS.QUIT_REQUESTED_WITH_QUEUED, {
            queued_count: 2,
          });
        });
        expect(
          container.querySelector('[data-testid="quit-with-queued-dialog"]'),
        ).not.toBeNull();

        await act(async () => {
          container
            .querySelector<HTMLButtonElement>(
              '[data-testid="quit-dialog-keep-queued"]',
            )!
            .click();
        });
        await settleUntil(
          () =>
            container.querySelector('[data-testid="quit-with-queued-dialog"]') ===
            null,
        );
        expect(confirmQuitSpy).toHaveBeenCalledWith("keep_queued");
      },
    );

    it.each<HearthPlatform>(["macos", "windows"])(
      "opens the target thread when NOTIFICATION_OPEN_THREAD fires on %s (even from Settings)",
      async (platform) => {
        setPlatformOverrideForTest(platform);
        const { getThreadSpy } = stubTauriAppApis();

        await act(async () => {
          root.render(<App />);
        });
        await settleUntil(
          () =>
            eventListeners.has(HEARTH_EVENTS.NOTIFICATION_OPEN_THREAD) &&
            container.querySelectorAll(".thread-row").length > 0,
        );

        // Navigate to Settings first via window menu event to confirm notification switches back to Inbox
        await act(async () => {
          emitWindowEvent(HEARTH_EVENTS.MENU, "settings");
        });
        await settleUntil(() =>
          Boolean(container.querySelector(".hearth-settings-root")),
        );

        const targetThread = BROWSER_DEMO_THREADS[1] ?? BROWSER_DEMO_THREADS[0];
        getThreadSpy.mockClear();

        await act(async () => {
          emitEvent(HEARTH_EVENTS.NOTIFICATION_OPEN_THREAD, {
            thread_id: targetThread.id,
            account_id: targetThread.account_id,
          });
        });

        await settleUntil(
          () =>
            container.querySelector(".hearth-settings-root") === null &&
            getThreadSpy.mock.calls.some(([id]) => id === targetThread.id) &&
            Boolean(
              container
                .querySelector(".thread-reader, .reader-pane")
                ?.textContent?.includes(targetThread.subject),
            ),
        );
        expect(getThreadSpy).toHaveBeenCalledWith(targetThread.id);
      },
    );
  });
});
