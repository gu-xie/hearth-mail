// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import {
  HEARTH_EVENTS,
  hearthApi,
  type AppConfig,
  type MenuAction,
  type UpdateCheckResult,
} from "../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_CATEGORIES,
  BROWSER_DEMO_CONFIG,
  BROWSER_DEMO_THREADS,
} from "../demoFallback";
import { App } from "../App";

const windowHandlers = vi.hoisted(
  () => new Map<string, (event: { payload: unknown }) => void>(),
);
const globalHandlers = vi.hoisted(
  () => new Map<string, (event: { payload: unknown }) => void>(),
);

vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
    globalHandlers.set(name, handler);
    return () => {
      if (globalHandlers.get(name) === handler) globalHandlers.delete(name);
    };
  },
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: "main",
    listen: async (name: string, handler: (event: { payload: unknown }) => void) => {
      windowHandlers.set(name, handler);
      return () => {
        if (windowHandlers.get(name) === handler) windowHandlers.delete(name);
      };
    },
    scaleFactor: async () => 1,
    innerSize: async () => ({ width: 1280, height: 800 }),
    setTitle: async () => {},
    onResized: async () => () => {},
    onScaleChanged: async () => () => {},
  }),
}));

function activeSettingsTabLabel(): string | null {
  return (
    document
      .querySelector<HTMLButtonElement>('.hearth-settings-tab[aria-current="page"] .hearth-settings-tab-label')
      ?.textContent?.trim() ?? null
  );
}

function findSettingsTabButton(label: string): HTMLButtonElement {
  const btn = [...document.querySelectorAll<HTMLButtonElement>(".hearth-settings-tab")].find(
    (el) => el.querySelector(".hearth-settings-tab-label")?.textContent?.trim() === label,
  );
  expect(btn, `Settings tab "${label}" should exist`).toBeTruthy();
  return btn!;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2));
    });
  }
  expect(predicate()).toBe(true);
}

async function dispatchKey(key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  await act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(event);
  });
  return event;
}

async function emitMenuAction(action: MenuAction) {
  const handler = windowHandlers.get(HEARTH_EVENTS.MENU);
  expect(handler, "hearth://menu listener should be registered on main window").toBeDefined();
  await act(async () => {
    handler!({ payload: action });
  });
}

function countSettingsRootMounts(container: HTMLElement) {
  let count = 0;
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof HTMLElement) {
          if (node.classList.contains("hearth-settings-root") || node.querySelector(".hearth-settings-root")) {
            count += 1;
          }
        }
      }
    }
  });
  observer.observe(container, { childList: true, subtree: true });
  return {
    get count() {
      return count;
    },
    reset() {
      count = 0;
    },
    disconnect() {
      observer.disconnect();
    },
  };
}

describe("App menu events and Cmd+, shortcut gate", () => {
  let root: ReturnType<typeof createRoot>;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("indexedDB", new IDBFactory());
    const data = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
      removeItem: (key: string) => data.delete(key),
      clear: () => data.clear(),
    });
    windowHandlers.clear();
    globalHandlers.clear();
    window.history.replaceState({}, "", "/");
    document.body.innerHTML = '<div id="app"></div>';
    container = document.getElementById("app") as HTMLDivElement;
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    window.history.replaceState({}, "", "/");
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function stubTauriApis(config: AppConfig = { ...BROWSER_DEMO_CONFIG, onboarding: { completed: true } }) {
    Object.defineProperty(window, "__TAURI_INTERNALS__", { configurable: true, value: {} });
    vi.spyOn(hearthApi, "listAccounts").mockResolvedValue(BROWSER_DEMO_ACCOUNTS);
    vi.spyOn(hearthApi, "listAccountTabSources").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listCategories").mockResolvedValue(BROWSER_DEMO_CATEGORIES);
    vi.spyOn(hearthApi, "listThreads").mockResolvedValue(BROWSER_DEMO_THREADS);
    vi.spyOn(hearthApi, "getConfig").mockResolvedValue(config);
    vi.spyOn(hearthApi, "saveConfig").mockImplementation(async (next) => next);
    vi.spyOn(hearthApi, "listNetworkLog").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listSenderRules").mockResolvedValue([]);
    vi.spyOn(hearthApi, "listSenderBundlePrefs").mockResolvedValue([]);
    vi.spyOn(hearthApi, "setZoom").mockResolvedValue(1);
    vi.spyOn(hearthApi, "setContactSelfAliases").mockResolvedValue([]);
    vi.spyOn(hearthApi, "getUpdateStatus").mockResolvedValue({
      status: "idle",
      current_version: "0.11.12",
    });
    vi.spyOn(hearthApi, "getInstallLocationStatus").mockResolvedValue({
      kind: "applications",
      current_path: "/Applications/Hearth Mail.app",
      target_path: "/Applications/Hearth Mail.app",
      should_offer_move: false,
      read_only_location: false,
    });
    vi.spyOn(hearthApi, "getConnectionsHealth").mockResolvedValue({
      accounts: [],
      gmail_client: {
        configured: false,
        source: "none",
        client_id_hint: null,
        has_client_secret: false,
        project_id: null,
        hearth_oauth_available: true,
      },
      demo_mode: false,
      checked_at: "2026-12-15T12:00:00Z",
    });
    vi.spyOn(hearthApi, "getGmailOAuthClientStatus").mockResolvedValue({
      configured: false,
      source: "none",
      client_id_hint: null,
      has_client_secret: false,
      project_id: null,
      hearth_oauth_available: true,
    });
    vi.spyOn(hearthApi, "listImapAccountConfigs").mockResolvedValue([]);
    vi.spyOn(hearthApi, "openMainSettings").mockResolvedValue(undefined);
  }

  it("opens Settings on Accounts via hearth://menu, resets tab when open on another tab, and closes on Escape", async () => {
    stubTauriApis();
    await act(async () => {
      root.render(<App />);
    });

    expect(document.querySelector(".hearth-settings-root")).toBeNull();

    await emitMenuAction("settings");
    expect(document.querySelector(".hearth-settings-root")).not.toBeNull();
    expect(activeSettingsTabLabel()).toBe("Accounts & Connections");

    // Switch to another tab, then trigger Settings… again
    await act(async () => {
      findSettingsTabButton("Updates").click();
    });
    expect(activeSettingsTabLabel()).toBe("Updates");

    await emitMenuAction("settings");
    expect(activeSettingsTabLabel()).toBe("Accounts & Connections");

    // Escape still closes Settings back to inbox
    await dispatchKey("Escape");
    expect(document.querySelector(".hearth-settings-root")).toBeNull();
  });

  async function expectShortcutOpensSettingsFromAllContexts(
    shortcutInit: KeyboardEventInit,
  ) {
    stubTauriApis();
    const mounts = countSettingsRootMounts(container);
    try {
      await act(async () => {
        root.render(<App />);
      });

      // 1. From the inbox with no hearth://menu event
      const inboxEvent = await dispatchKey(",", shortcutInit);
      expect(inboxEvent.defaultPrevented).toBe(true);
      expect(document.querySelector(".hearth-settings-root")).not.toBeNull();
      expect(activeSettingsTabLabel()).toBe("Accounts & Connections");
      expect(mounts.count).toBe(1);

      await dispatchKey("Escape");
      expect(document.querySelector(".hearth-settings-root")).toBeNull();

      // 2. With focus inside the search input
      await dispatchKey("/");
      const searchInput = document.querySelector<HTMLInputElement>(".mail-search-main-input");
      expect(searchInput, "Search input should be rendered").not.toBeNull();
      searchInput!.focus();
      expect(document.activeElement).toBe(searchInput);

      mounts.reset();
      const searchEvent = await dispatchKey(",", shortcutInit);
      expect(searchEvent.defaultPrevented).toBe(true);
      expect(document.querySelector(".hearth-settings-root")).not.toBeNull();
      expect(activeSettingsTabLabel()).toBe("Accounts & Connections");
      expect(mounts.count).toBe(1);

      await dispatchKey("Escape");
      expect(document.querySelector(".hearth-settings-root")).toBeNull();
      // Close Mail Search before opening Compose
      await dispatchKey("Escape");
      const exitingSearch = document.querySelector<HTMLElement>(".mail-search-backdrop");
      if (exitingSearch) {
        await act(async () => {
          exitingSearch.dispatchEvent(new Event("animationend", { bubbles: true }));
        });
      }
      expect(document.querySelector(".mail-search")).toBeNull();

      // 3. With focus inside the compose rich-text editor
      await dispatchKey("c");
      expect(document.querySelector(".compose-modal")).not.toBeNull();
      await waitFor(
        () =>
          document.querySelector<HTMLElement>("#compose-body")?.getAttribute("contenteditable") ===
          "true",
      );
      const editor = document.querySelector<HTMLElement>("#compose-body");
      expect(editor, "Compose rich-text editor should be rendered").not.toBeNull();
      editor!.focus();
      expect(document.activeElement).toBe(editor);

      mounts.reset();
      const composeEvent = await dispatchKey(",", shortcutInit);
      expect(composeEvent.defaultPrevented).toBe(true);
      expect(document.querySelector(".hearth-settings-root")).not.toBeNull();
      expect(activeSettingsTabLabel()).toBe("Accounts & Connections");
      expect(mounts.count).toBe(1);

      // Escape closes Settings; Alt modifier must not open Settings
      await dispatchKey("Escape");
      expect(document.querySelector(".hearth-settings-root")).toBeNull();
      mounts.reset();
      const altEvent = await dispatchKey(",", { ...shortcutInit, altKey: true });
      expect(altEvent.defaultPrevented).toBe(false);
      expect(document.querySelector(".hearth-settings-root")).toBeNull();
      expect(mounts.count).toBe(0);
    } finally {
      mounts.disconnect();
    }
  }

  it("opens Settings on Accounts via Cmd+, in Tauri without a hearth://menu event from inbox, search input, and compose editor", async () => {
    await expectShortcutOpensSettingsFromAllContexts({ metaKey: true });
  });

  it("opens Settings on Accounts via Ctrl+, in Tauri without a hearth://menu event from inbox, search input, and compose editor", async () => {
    await expectShortcutOpensSettingsFromAllContexts({ ctrlKey: true });
  });

  it("deduplicates Cmd+, keydown and hearth://menu settings event in both orders to one Settings mount", async () => {
    stubTauriApis();
    const mounts = countSettingsRootMounts(container);
    try {
      await act(async () => {
        root.render(<App />);
      });

      // Order 1: webview keydown arrives first, then native hearth://menu "settings" arrives
      await act(async () => {
        const event = new KeyboardEvent("keydown", {
          key: ",",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        });
        (document.activeElement ?? document.body).dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
        windowHandlers.get(HEARTH_EVENTS.MENU)!({ payload: "settings" });
      });
      expect(document.querySelector(".hearth-settings-root")).not.toBeNull();
      expect(activeSettingsTabLabel()).toBe("Accounts & Connections");
      expect(mounts.count).toBe(1);

      // Switch tabs and repeat keydown -> menu order
      await act(async () => {
        findSettingsTabButton("Appearance & Shortcuts").click();
      });
      expect(activeSettingsTabLabel()).toBe("Appearance & Shortcuts");

      mounts.reset();
      await act(async () => {
        (document.activeElement ?? document.body).dispatchEvent(
          new KeyboardEvent("keydown", {
            key: ",",
            metaKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
        windowHandlers.get(HEARTH_EVENTS.MENU)!({ payload: "settings" });
      });
      expect(activeSettingsTabLabel()).toBe("Accounts & Connections");
      expect(mounts.count).toBe(1);

      await dispatchKey("Escape");
      expect(document.querySelector(".hearth-settings-root")).toBeNull();

      // Order 2: native hearth://menu "settings" arrives first, then webview keydown arrives
      mounts.reset();
      await act(async () => {
        windowHandlers.get(HEARTH_EVENTS.MENU)!({ payload: "settings" });
        const event = new KeyboardEvent("keydown", {
          key: ",",
          metaKey: true,
          bubbles: true,
          cancelable: true,
        });
        (document.activeElement ?? document.body).dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
      });
      expect(document.querySelector(".hearth-settings-root")).not.toBeNull();
      expect(activeSettingsTabLabel()).toBe("Accounts & Connections");
      expect(mounts.count).toBe(1);

      // Switch tabs and repeat menu -> keydown order
      await act(async () => {
        findSettingsTabButton("Updates").click();
      });
      expect(activeSettingsTabLabel()).toBe("Updates");

      mounts.reset();
      await act(async () => {
        windowHandlers.get(HEARTH_EVENTS.MENU)!({ payload: "settings" });
        const event = new KeyboardEvent("keydown", {
          key: ",",
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
        });
        (document.activeElement ?? document.body).dispatchEvent(event);
        expect(event.defaultPrevented).toBe(true);
      });
      expect(activeSettingsTabLabel()).toBe("Accounts & Connections");
      expect(mounts.count).toBe(1);
    } finally {
      mounts.disconnect();
    }
  });

  it("keeps Cmd+, working in the browser preview where no native menu exists", async () => {
    const mounts = countSettingsRootMounts(container);
    try {
      await act(async () => {
        root.render(<App />);
      });

      expect(document.querySelector(".hearth-settings-root")).toBeNull();

      const openEvent = await dispatchKey(",", { metaKey: true });
      expect(openEvent.defaultPrevented).toBe(true);
      expect(document.querySelector(".hearth-settings-root")).not.toBeNull();
      expect(activeSettingsTabLabel()).toBe("Accounts & Connections");
      expect(mounts.count).toBe(1);

      // Switch to another tab, then press Cmd+, to return to Accounts once
      await act(async () => {
        findSettingsTabButton("Updates").click();
      });
      expect(activeSettingsTabLabel()).toBe("Updates");

      mounts.reset();
      const resetEvent = await dispatchKey(",", { metaKey: true });
      expect(resetEvent.defaultPrevented).toBe(true);
      expect(activeSettingsTabLabel()).toBe("Accounts & Connections");
      expect(mounts.count).toBe(1);

      // Escape returns to inbox
      await dispatchKey("Escape");
      expect(document.querySelector(".hearth-settings-root")).toBeNull();
    } finally {
      mounts.disconnect();
    }
  });

  it("opens Settings -> Updates on check_updates, runs one manual check even with auto_check off, and never installs automatically", async () => {
    const manualOnlyConfig: AppConfig = {
      ...BROWSER_DEMO_CONFIG,
      onboarding: { completed: true },
      updates: { auto_check: false },
    };
    stubTauriApis(manualOnlyConfig);

    let resolveCheck!: (result: UpdateCheckResult) => void;
    const checkSpy = vi.spyOn(hearthApi, "checkForUpdate").mockImplementation(
      () =>
        new Promise<UpdateCheckResult>((resolve) => {
          resolveCheck = resolve;
        }),
    );
    const installSpy = vi.spyOn(hearthApi, "installUpdate").mockResolvedValue(undefined);
    const relaunchSpy = vi.spyOn(hearthApi, "relaunchApp").mockResolvedValue(undefined);

    await act(async () => {
      root.render(<App />);
    });

    await emitMenuAction("check_updates");

    expect(activeSettingsTabLabel()).toBe("Updates");
    expect(checkSpy).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[role="status"]')?.textContent).toContain("Checking for updates…");

    // Outcome 1: up to date
    await act(async () => {
      resolveCheck({
        status: "up_to_date",
        current_version: "0.11.12",
        checked_at: "2026-12-15T12:00:00Z",
      });
    });
    expect(document.querySelector('[role="status"]')?.textContent).toContain(
      "Hearth Mail v0.11.12 is up to date.",
    );
    expect(installSpy).not.toHaveBeenCalled();
    expect(relaunchSpy).not.toHaveBeenCalled();

    // Outcome 2: update available shows Download & Restart but never installs on its own
    checkSpy.mockResolvedValueOnce({
      status: "available",
      current_version: "0.11.12",
      available_version: "0.12.0",
      checked_at: "2026-12-15T12:01:00Z",
    });
    await emitMenuAction("check_updates");
    expect(checkSpy).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[role="status"]')?.textContent).toContain(
      "Version v0.12.0 is available (you have v0.11.12).",
    );
    expect(document.body.textContent).toContain("Download & Restart (v0.12.0)");
    expect(installSpy).not.toHaveBeenCalled();
    expect(relaunchSpy).not.toHaveBeenCalled();

    // Outcome 3: offline / error
    checkSpy.mockResolvedValueOnce({
      status: "error",
      current_version: "0.11.12",
      error: "offline",
      checked_at: "2026-12-15T12:02:00Z",
    });
    await emitMenuAction("check_updates");
    expect(checkSpy).toHaveBeenCalledTimes(3);
    expect(document.querySelector('[role="status"]')?.textContent).toContain(
      "Could not check for updates: offline.",
    );
    expect(installSpy).not.toHaveBeenCalled();
    expect(relaunchSpy).not.toHaveBeenCalled();
  });

  it("shows the local-only status on check_updates when local-only mode is on", async () => {
    const localOnlyConfig: AppConfig = {
      ...BROWSER_DEMO_CONFIG,
      onboarding: { completed: true },
      privacy: { ...BROWSER_DEMO_CONFIG.privacy, local_only_mode: true },
    };
    stubTauriApis(localOnlyConfig);
    vi.spyOn(hearthApi, "checkForUpdate").mockResolvedValue({
      status: "disabled",
      current_version: "0.11.12",
      checked_at: "2026-12-15T12:00:00Z",
    });
    const installSpy = vi.spyOn(hearthApi, "installUpdate").mockResolvedValue(undefined);

    await act(async () => {
      root.render(<App />);
    });

    await emitMenuAction("check_updates");
    expect(activeSettingsTabLabel()).toBe("Updates");
    expect(document.querySelector('[role="status"]')?.textContent).toContain(
      "Update checks are off while local-only mode is on.",
    );
    const downloadButtons = [...document.querySelectorAll("button")].filter((btn) =>
      btn.textContent?.includes("Download & Restart"),
    );
    expect(downloadButtons).toHaveLength(0);
    expect(installSpy).not.toHaveBeenCalled();
  });

  it("routes Cmd+, and Ctrl+, in a pop-out window to openMainSettings without registering hearth://menu or mounting Settings locally", async () => {
    stubTauriApis();
    window.history.replaceState({}, "", `/?popout=thread&id=${BROWSER_DEMO_THREADS[0].id}`);

    await act(async () => {
      root.render(<App />);
    });

    expect(windowHandlers.has(HEARTH_EVENTS.MENU)).toBe(false);
    const cmdEvent = await dispatchKey(",", { metaKey: true });
    expect(cmdEvent.defaultPrevented).toBe(true);
    expect(hearthApi.openMainSettings).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".hearth-settings-root")).toBeNull();

    const ctrlEvent = await dispatchKey(",", { ctrlKey: true });
    expect(ctrlEvent.defaultPrevented).toBe(true);
    expect(hearthApi.openMainSettings).toHaveBeenCalledTimes(2);
    expect(document.querySelector(".hearth-settings-root")).toBeNull();

    const altEvent = await dispatchKey(",", { metaKey: true, altKey: true });
    expect(altEvent.defaultPrevented).toBe(false);
    expect(hearthApi.openMainSettings).toHaveBeenCalledTimes(2);
  });
});
