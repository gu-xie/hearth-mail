// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { App } from "../App";
import { HEARTH_COMMANDS, hearthApi, type AppConfig } from "../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_CATEGORIES,
  BROWSER_DEMO_CONFIG,
  BROWSER_DEMO_THREADS,
} from "../demoFallback";
import { useWindowMetrics } from "../windowMetrics";
import { SplitInboxView, DEFAULT_SPLIT_CATEGORIES } from "../ui/inbox";
import { FirstRunWizard } from "../ui/onboarding";
import { SettingsPanel } from "../ui/settings";
import { PopoutHost } from "../ui/popout/PopoutHost";
import { WindowControls } from "../ui/shared/WindowControls";
import { setPlatformOverrideForTest } from "../ui/shared/platform";
import { useWindowsMenuBar, type WindowsMenuBarApi } from "../ui/shared/useWindowsMenuBar";
import {
  resetWindowDragStateForTest,
  startWindowDragOnMouseDown,
  toggleWindowMaximizeOnDoubleClick,
} from "../ui/shared/windowDrag";

const mockEvents = vi.hoisted(() => {
  const listeners = new Map<string, Array<(event: { payload: unknown }) => void>>();
  return {
    reset() {
      listeners.clear();
    },
    listen: vi.fn(async (eventName: string, handler: (event: { payload: unknown }) => void) => {
      const list = listeners.get(eventName) ?? [];
      list.push(handler);
      listeners.set(eventName, list);
      return () => {
        const current = listeners.get(eventName) ?? [];
        listeners.set(
          eventName,
          current.filter((entry) => entry !== handler),
        );
      };
    }),
    emit(eventName: string, payload: unknown) {
      for (const handler of listeners.get(eventName) ?? []) {
        handler({ payload });
      }
    },
  };
});

const mockWin = vi.hoisted(() => {
  let maximized = false;
  let resizeListener: (() => void) | null = null;
  return {
    get maximized() {
      return maximized;
    },
    set maximized(next: boolean) {
      maximized = next;
    },
    triggerResized() {
      resizeListener?.();
    },
    reset() {
      maximized = false;
      resizeListener = null;
      this.minimize.mockClear();
      this.toggleMaximize.mockClear();
      this.close.mockClear();
      this.destroy.mockClear();
      this.isMaximized.mockClear();
      this.onResized.mockClear();
      this.startDragging.mockClear();
      this.isFullscreen.mockClear();
      this.scaleFactor.mockClear();
      this.setTitle.mockClear();
    },
    label: "main",
    minimize: vi.fn(async () => {}),
    toggleMaximize: vi.fn(async () => {
      maximized = !maximized;
    }),
    close: vi.fn(async () => {}),
    destroy: vi.fn(async () => {}),
    isMaximized: vi.fn(async () => maximized),
    onResized: vi.fn(async (cb: () => void) => {
      resizeListener = cb;
      return () => {
        if (resizeListener === cb) resizeListener = null;
      };
    }),
    startDragging: vi.fn(async () => {}),
    isFullscreen: vi.fn(async () => false),
    scaleFactor: vi.fn(async () => 1),
    innerSize: vi.fn(async () => ({ width: 1280, height: 800 })),
    setTitle: vi.fn(async () => {}),
    onScaleChanged: vi.fn(async () => () => {}),
    onCloseRequested: vi.fn(async () => () => {}),
    listen: vi.fn(async () => () => {}),
  };
});

vi.mock("@tauri-apps/api/event", () => ({
  listen: mockEvents.listen,
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => mockWin,
}));

function enableTauriRuntime() {
  Object.defineProperty(window, "__TAURI_INTERNALS__", {
    configurable: true,
    value: {},
  });
}

function stubMainAppTauriApis(
  config: AppConfig = { ...BROWSER_DEMO_CONFIG, onboarding: { completed: true } },
) {
  enableTauriRuntime();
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
    current_version: "0.12.0",
  });
  vi.spyOn(hearthApi, "getInstallLocationStatus").mockResolvedValue({
    kind: "applications",
    current_path: "C:\\Users\\alex\\AppData\\Local\\Hearth Mail\\hearth-mail.exe",
    target_path: "C:\\Users\\alex\\AppData\\Local\\Hearth Mail\\hearth-mail.exe",
    should_offer_move: false,
    read_only_location: false,
  });
  vi.spyOn(hearthApi, "getConnectionsHealth").mockResolvedValue({
    accounts: [],
    gmail_client: { hearth_oauth_available: true },
    demo_mode: false,
    checked_at: "2026-12-15T12:00:00Z",
  });
  vi.spyOn(hearthApi, "getGmailOAuthClientStatus").mockResolvedValue({ hearth_oauth_available: true });
  vi.spyOn(hearthApi, "listImapAccountConfigs").mockResolvedValue([]);
  vi.spyOn(hearthApi, "openMainSettings").mockResolvedValue(undefined);
  vi.spyOn(hearthApi, "listOutbox").mockResolvedValue([]);
  vi.spyOn(hearthApi, "takePendingMailtoLinks").mockResolvedValue([]);
  vi.spyOn(hearthApi, "getWhatsNewState").mockResolvedValue({
    current_version: "0.12.0",
    last_seen_version: "0.12.0",
  });
}

describe("Windows custom window chrome & Alt menu bar", () => {
  let root: ReturnType<typeof createRoot> | null = null;
  let container: HTMLDivElement | null = null;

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
    mockWin.reset();
    mockEvents.reset();
    resetWindowDragStateForTest();
    setPlatformOverrideForTest(null);
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    delete document.documentElement.dataset.platform;
    delete document.documentElement.dataset.tauri;
    document.documentElement.style.removeProperty("--titlebar-inset");
    document.documentElement.style.removeProperty("--hairline");
    window.history.replaceState({}, "", "/");
    document.body.innerHTML = '<div id="app"></div>';
    container = document.getElementById("app") as HTMLDivElement;
    root = createRoot(container);
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    setPlatformOverrideForTest(null);
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    delete document.documentElement.dataset.platform;
    delete document.documentElement.dataset.tauri;
    document.documentElement.style.removeProperty("--titlebar-inset");
    document.documentElement.style.removeProperty("--hairline");
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders Windows caption controls only on Windows in Tauri, wires actions, and syncs Maximize/Restore state", async () => {
    setPlatformOverrideForTest("windows");

    // Non-Tauri browser preview: caption buttons must NOT render
    await act(async () => root!.render(<WindowControls />));
    expect(document.querySelector('[data-testid="window-controls"]')).toBeNull();

    // Windows + Tauri: caption buttons render
    enableTauriRuntime();
    await act(async () => root!.render(<WindowControls />));

    const group = document.querySelector<HTMLElement>('[data-testid="window-controls"]');
    expect(group).not.toBeNull();
    expect(group?.getAttribute("data-tauri-drag-region")).toBe("false");
    expect(group?.getAttribute("data-no-drag")).toBe("true");

    const minBtn = document.querySelector<HTMLButtonElement>('[data-testid="window-control-minimize"]')!;
    const maxBtn = document.querySelector<HTMLButtonElement>('[data-testid="window-control-maximize"]')!;
    const closeBtn = document.querySelector<HTMLButtonElement>('[data-testid="window-control-close"]')!;

    expect(minBtn.getAttribute("aria-label")).toBe("Minimize");
    expect(maxBtn.getAttribute("aria-label")).toBe("Maximize");
    expect(maxBtn.dataset.maximized).toBe("false");
    expect(closeBtn.getAttribute("aria-label")).toBe("Close");

    // Minimize
    await act(async () => {
      minBtn.click();
    });
    expect(mockWin.minimize).toHaveBeenCalledTimes(1);

    // Toggle Maximize -> switches label & glyph to Restore
    await act(async () => {
      maxBtn.click();
    });
    expect(mockWin.toggleMaximize).toHaveBeenCalledTimes(1);
    expect(maxBtn.getAttribute("aria-label")).toBe("Restore");
    expect(maxBtn.dataset.maximized).toBe("true");

    // Native resize event restoring window updates icon back to Maximize
    mockWin.maximized = false;
    await act(async () => {
      mockWin.triggerResized();
    });
    expect(maxBtn.getAttribute("aria-label")).toBe("Maximize");
    expect(maxBtn.dataset.maximized).toBe("false");

    // Close (must call close() -> CloseRequested, never destroy())
    await act(async () => {
      closeBtn.click();
    });
    expect(mockWin.close).toHaveBeenCalledTimes(1);
    expect(mockWin.destroy).not.toHaveBeenCalled();
  });

  it("does NOT render Windows caption controls on macOS across WindowControls, SplitInboxView, FirstRunWizard, SettingsPanel, and App", async () => {
    setPlatformOverrideForTest("macos");
    enableTauriRuntime();

    await act(async () => root!.render(<WindowControls />));
    expect(document.querySelector('[data-testid="window-controls"]')).toBeNull();

    await act(async () =>
      root!.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          accounts={BROWSER_DEMO_ACCOUNTS}
          threads={BROWSER_DEMO_THREADS}
        />,
      ),
    );
    expect(document.querySelector('[data-testid="window-controls"]')).toBeNull();
    expect(document.querySelector(".app-shell")?.getAttribute("data-windows-chrome")).toBeNull();

    await act(async () =>
      root!.render(
        <FirstRunWizard
          config={BROWSER_DEMO_CONFIG}
          accounts={[]}
          onSaveConfig={async (c) => c}
          onFinish={() => {}}
          onExploreDemo={() => {}}
        />,
      ),
    );
    expect(document.querySelector('[data-testid="window-controls"]')).toBeNull();

    await act(async () =>
      root!.render(
        <SettingsPanel
          config={BROWSER_DEMO_CONFIG}
          accounts={BROWSER_DEMO_ACCOUNTS}
          onSave={async (c) => c}
        />,
      ),
    );
    expect(document.querySelector('[data-testid="window-controls"]')).toBeNull();

    // Mac titlebar inset remains 88px at 100% zoom
    function MetricsProbe() {
      useWindowMetrics(true, 1);
      return null;
    }
    await act(async () => root!.render(<MetricsProbe />));
    expect(document.documentElement.style.getPropertyValue("--titlebar-inset")).toBe("88px");
  });

  it("handles Windows drag region (including top-left), double-click maximize, and excludes buttons; preserves Mac traffic-light exclusion", async () => {
    enableTauriRuntime();

    const header = document.createElement("div");
    header.setAttribute("data-tauri-drag-region", "");
    const title = document.createElement("span");
    title.textContent = "Inbox";
    const btn = document.createElement("button");
    btn.setAttribute("data-tauri-drag-region", "false");
    header.append(title, btn);
    document.body.appendChild(header);

    // Windows: top-left single click starts drag (no macOS traffic lights to avoid)
    // and suppresses Tauri's injected drag.js so start_dragging is not double-fired.
    setPlatformOverrideForTest("windows");
    const winDragStopProp = vi.fn();
    const winDragPreventDef = vi.fn();
    startWindowDragOnMouseDown({
      button: 0,
      detail: 1,
      clientX: 20,
      clientY: 20,
      target: title,
      preventDefault: winDragPreventDef,
      nativeEvent: { stopPropagation: winDragStopProp },
    });
    expect(mockWin.startDragging).toHaveBeenCalledTimes(1);
    expect(winDragPreventDef).toHaveBeenCalledTimes(1);
    expect(winDragStopProp).toHaveBeenCalledTimes(1);

    // Clicking caption/action button NEVER drags or toggles maximize
    startWindowDragOnMouseDown({ button: 0, detail: 1, clientX: 500, clientY: 20, target: btn });
    startWindowDragOnMouseDown({ button: 0, detail: 2, clientX: 500, clientY: 20, target: btn });
    toggleWindowMaximizeOnDoubleClick({ target: btn });
    expect(mockWin.startDragging).toHaveBeenCalledTimes(1);
    expect(mockWin.toggleMaximize).not.toHaveBeenCalled();

    // Windows double-click (mousedown detail=2 followed by dblclick) toggles maximize ONCE
    const stopProp = vi.fn();
    const preventDef = vi.fn();
    startWindowDragOnMouseDown({
      button: 0,
      detail: 2,
      clientX: 300,
      clientY: 20,
      target: header,
      preventDefault: preventDef,
      nativeEvent: { stopPropagation: stopProp },
    });
    toggleWindowMaximizeOnDoubleClick({ target: header });
    expect(mockWin.toggleMaximize).toHaveBeenCalledTimes(1);
    expect(stopProp).toHaveBeenCalledTimes(1);
    expect(preventDef).toHaveBeenCalledTimes(1);

    // Direct dblclick without prior detail=2 also toggles maximize on Windows
    resetWindowDragStateForTest();
    toggleWindowMaximizeOnDoubleClick({ target: title });
    expect(mockWin.toggleMaximize).toHaveBeenCalledTimes(2);

    // macOS: top-left 76x48 traffic-light area is excluded from dragging, and JS double-click helper is inactive
    mockWin.startDragging.mockClear();
    mockWin.toggleMaximize.mockClear();
    resetWindowDragStateForTest();
    setPlatformOverrideForTest("macos");

    startWindowDragOnMouseDown({ button: 0, detail: 1, clientX: 20, clientY: 20, target: title });
    expect(mockWin.startDragging).not.toHaveBeenCalled();

    const macDragStopProp = vi.fn();
    const macDragPreventDef = vi.fn();
    startWindowDragOnMouseDown({
      button: 0,
      detail: 1,
      clientX: 200,
      clientY: 20,
      target: title,
      preventDefault: macDragPreventDef,
      nativeEvent: { stopPropagation: macDragStopProp },
    });
    expect(mockWin.startDragging).toHaveBeenCalledTimes(1);
    expect(macDragPreventDef).toHaveBeenCalledTimes(1);
    expect(macDragStopProp).toHaveBeenCalledTimes(1);

    // macOS double-click (detail === 2) must NOT stop propagation so native mouseup zoom keeps working
    const macDblStopProp = vi.fn();
    const macDblPreventDef = vi.fn();
    startWindowDragOnMouseDown({
      button: 0,
      detail: 2,
      clientX: 200,
      clientY: 20,
      target: title,
      preventDefault: macDblPreventDef,
      nativeEvent: { stopPropagation: macDblStopProp },
    });
    toggleWindowMaximizeOnDoubleClick({ target: title });
    expect(mockWin.toggleMaximize).not.toHaveBeenCalled();
    expect(macDblStopProp).not.toHaveBeenCalled();
    expect(macDblPreventDef).not.toHaveBeenCalled();

    // macOS with real Tauri invoke runtime routes through native start_window_drag command
    // and falls back to getCurrentWindow().startDragging() if start_window_drag rejects.
    mockWin.startDragging.mockClear();
    const mockInvoke = vi.fn(async () => undefined);
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: { invoke: mockInvoke },
    });
    startWindowDragOnMouseDown({ button: 0, detail: 1, clientX: 200, clientY: 20, target: title });
    expect(mockInvoke).toHaveBeenCalledWith(HEARTH_COMMANDS.START_WINDOW_DRAG, {}, undefined);
    expect(mockWin.startDragging).not.toHaveBeenCalled();

    mockInvoke.mockRejectedValueOnce(new Error("native drag unavailable"));
    startWindowDragOnMouseDown({ button: 0, detail: 1, clientX: 200, clientY: 20, target: title });
    await vi.waitFor(() => {
      expect(mockWin.startDragging).toHaveBeenCalledTimes(1);
    });
  });

  it("toggles Windows native menu bar on bare Alt, ignores Alt+key/AltGr/Alt+click, hides on Escape/pointerdown, and stays inactive on macOS", async () => {
    let nativeVisible = false;
    const api: WindowsMenuBarApi = {
      toggleWindowMenu: vi.fn(async () => {
        nativeVisible = !nativeVisible;
        return nativeVisible;
      }),
      setWindowMenuVisible: vi.fn(async (visible: boolean) => {
        nativeVisible = visible;
        return nativeVisible;
      }),
    };

    function MenuBarProbe({ enabled }: { enabled: boolean }) {
      useWindowsMenuBar(enabled, api);
      return <div data-testid="probe" />;
    }

    // macOS: completely inactive
    setPlatformOverrideForTest("macos");
    await act(async () => root!.render(<MenuBarProbe enabled={true} />));
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", altKey: false, bubbles: true, cancelable: true }));
    });
    expect(api.toggleWindowMenu).not.toHaveBeenCalled();
    expect(api.setWindowMenuVisible).not.toHaveBeenCalled();

    // Windows: active
    setPlatformOverrideForTest("windows");
    await act(async () => root!.render(<MenuBarProbe enabled={false} />));
    await act(async () => root!.render(<MenuBarProbe enabled={true} />));

    // Bare Alt keydown + keyup shows menu
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", altKey: false, bubbles: true, cancelable: true }));
    });
    expect(api.toggleWindowMenu).toHaveBeenCalledTimes(1);
    expect(nativeVisible).toBe(true);

    // Escape hides menu and consumes the key event
    const escWhileOpen = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => {
      window.dispatchEvent(escWhileOpen);
    });
    expect(api.setWindowMenuVisible).toHaveBeenCalledWith(false);
    expect(escWhileOpen.defaultPrevented).toBe(true);
    expect(nativeVisible).toBe(false);

    // Subsequent Escape when hidden does NOT call setWindowMenuVisible or preventDefault
    (api.setWindowMenuVisible as ReturnType<typeof vi.fn>).mockClear();
    const escWhileClosed = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    await act(async () => {
      window.dispatchEvent(escWhileClosed);
    });
    expect(api.setWindowMenuVisible).not.toHaveBeenCalled();
    expect(escWhileClosed.defaultPrevented).toBe(false);

    // Bare Alt shows again; clicking inside webview hides it
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", altKey: false, bubbles: true, cancelable: true }));
    });
    expect(api.toggleWindowMenu).toHaveBeenCalledTimes(2);
    expect(nativeVisible).toBe(true);

    await act(async () => {
      window.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    });
    expect(api.setWindowMenuVisible).toHaveBeenCalledWith(false);
    expect(nativeVisible).toBe(false);

    // Alt+1, Alt+Left, Alt+F4, Ctrl+Alt+S, AltGraph, Alt+mousedown, Alt+blur MUST NOT toggle menu
    (api.toggleWindowMenu as ReturnType<typeof vi.fn>).mockClear();

    // Alt+1
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", altKey: true, bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "1", altKey: true, bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", altKey: false, bubbles: true }));
    });
    // Alt+Left
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", altKey: true, bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", altKey: false, bubbles: true }));
    });
    // Alt+F4
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "F4", altKey: true, bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", altKey: false, bubbles: true }));
    });
    // AltGr (AltGraph key and Windows Ctrl+Alt synthesis)
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "AltGraph", bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "AltGraph", bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", ctrlKey: true, altKey: true, bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", ctrlKey: true, altKey: false, bubbles: true }));
    });
    // Alt+click
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }));
      window.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", altKey: false, bubbles: true }));
    });
    // Alt+Tab (blur while Alt held)
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }));
      window.dispatchEvent(new Event("blur"));
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", altKey: false, bubbles: true }));
    });
    expect(api.toggleWindowMenu).not.toHaveBeenCalled();

    // WebView2 DOM blur while menu is visible does NOT hide immediately (native menu click blurs webview),
    // and returning focus syncs/resets hidden state.
    (api.setWindowMenuVisible as ReturnType<typeof vi.fn>).mockClear();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", altKey: false, bubbles: true }));
    });
    expect(nativeVisible).toBe(true);

    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(api.setWindowMenuVisible).not.toHaveBeenCalled();

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(api.setWindowMenuVisible).toHaveBeenCalledWith(false);
    expect(nativeVisible).toBe(false);
  });

  it("keeps caption controls accessible in FirstRunWizard, SettingsPanel, and MainApp without duplicating across views, and omits them in PopoutHost", async () => {
    setPlatformOverrideForTest("windows");
    stubMainAppTauriApis({
      ...BROWSER_DEMO_CONFIG,
      onboarding: { completed: false },
    });
    vi.spyOn(hearthApi, "listAccounts").mockResolvedValue([]);
    vi.spyOn(hearthApi, "toggleWindowMenu").mockResolvedValue(true);
    vi.spyOn(hearthApi, "setWindowMenuVisible").mockResolvedValue(false);

    // Standalone FirstRunWizard on Windows + Tauri exposes caption controls & drag/dblclick
    await act(async () =>
      root!.render(
        <FirstRunWizard
          config={BROWSER_DEMO_CONFIG}
          accounts={[]}
          onSaveConfig={async (c) => c}
          onFinish={() => {}}
          onExploreDemo={() => {}}
        />,
      ),
    );
    expect(document.querySelectorAll('[data-testid="window-controls"]')).toHaveLength(1);
    const wizardHeader = document.querySelector<HTMLElement>(".hearth-first-run-topbar")!;
    expect(wizardHeader.getAttribute("data-windows-chrome")).toBe("true");
    await act(async () => {
      wizardHeader.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(mockWin.toggleMaximize).toHaveBeenCalledTimes(1);

    // Standalone SettingsPanel on Windows + Tauri exposes caption controls
    await act(async () =>
      root!.render(
        <SettingsPanel
          config={BROWSER_DEMO_CONFIG}
          accounts={BROWSER_DEMO_ACCOUNTS}
          onSave={async (c) => c}
        />,
      ),
    );
    expect(document.querySelectorAll('[data-testid="window-controls"]')).toHaveLength(1);
    expect(
      document.querySelector(".hearth-settings-topbar")?.getAttribute("data-windows-chrome"),
    ).toBe("true");

    // Full MainApp: starts in onboarding when no accounts & onboarding incomplete -> exactly 1 WindowControls
    await act(async () => root!.render(<App />));
    expect(document.querySelector(".hearth-first-run")).not.toBeNull();
    expect(document.querySelectorAll('[data-testid="window-controls"]')).toHaveLength(1);

    // Bare Alt in MainApp calls hearthApi.toggleWindowMenu
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", altKey: false, bubbles: true, cancelable: true }));
    });
    expect(hearthApi.toggleWindowMenu).toHaveBeenCalledTimes(1);

    // Switch to Inbox (via Explore demo) -> still exactly 1 WindowControls
    const exploreBtn = Array.from(document.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("Explore the demo inbox"),
    )!;
    await act(async () => {
      exploreBtn.click();
    });
    expect(document.querySelector(".hearth-first-run")).toBeNull();
    expect(document.querySelectorAll('[data-testid="window-controls"]')).toHaveLength(1);

    // Open Settings via Ctrl+, -> still exactly 1 WindowControls
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    expect(document.querySelector(".hearth-settings-root")).not.toBeNull();
    expect(document.querySelectorAll('[data-testid="window-controls"]')).toHaveLength(1);

    // PopoutHost on Windows keeps native decorations -> NO custom WindowControls rendered
    await act(async () =>
      root!.render(
        <PopoutHost route={{ kind: "compose", id: "draft-1", accountId: BROWSER_DEMO_ACCOUNTS[0].id }} />,
      ),
    );
    expect(document.querySelector('[data-testid="window-controls"]')).toBeNull();
  });

  it("preserves Alt+digit Updates sub-label shortcuts on Windows without triggering menu bar", async () => {
    setPlatformOverrideForTest("windows");
    enableTauriRuntime();
    const toggleSpy = vi.spyOn(hearthApi, "toggleWindowMenu").mockResolvedValue(true);

    function Harness() {
      useWindowsMenuBar(true);
      return (
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          accounts={BROWSER_DEMO_ACCOUNTS}
          threads={BROWSER_DEMO_THREADS}
          initialCategoryId="updates"
          api={{ enqueueOp: vi.fn(), undoOp: vi.fn() }}
        />
      );
    }

    await act(async () => root!.render(<Harness />));

    const tabs = document.querySelectorAll<HTMLButtonElement>(
      '[data-testid="updates-sublabel-bar"] button[role="tab"]',
    );
    const tab1 = tabs[1] ?? null;
    expect(tab1).not.toBeNull();
    expect(tab1?.getAttribute("aria-selected")).toBe("false");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Alt", altKey: true, bubbles: true, cancelable: true }));
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "1", code: "Digit1", altKey: true, bubbles: true, cancelable: true }),
      );
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "1", code: "Digit1", altKey: true, bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", altKey: false, bubbles: true }));
    });

    expect(toggleSpy).not.toHaveBeenCalled();
    expect(tab1?.getAttribute("aria-selected")).toBe("true");
  });

  it("exports Windows menu command names and keeps topbar chrome <= 50px with standard 46px caption buttons", async () => {
    expect(HEARTH_COMMANDS.TOGGLE_WINDOW_MENU).toBe("toggle_window_menu");
    expect(HEARTH_COMMANDS.SET_WINDOW_MENU_VISIBLE).toBe("set_window_menu_visible");

    const fsMod = "node:fs";
    const pathMod = "node:path";
    const { readFileSync } = (await import(/* @vite-ignore */ fsMod)) as {
      readFileSync: (path: string, encoding: "utf8") => string;
    };
    const { resolve } = (await import(/* @vite-ignore */ pathMod)) as {
      resolve: (...parts: string[]) => string;
    };

    const tokensCss = readFileSync(resolve("src/ui/shared/tokens.css"), "utf8");
    const topbarMatch = tokensCss.match(/--topbar-height:\s*(\d+)px;/);
    expect(topbarMatch).not.toBeNull();
    expect(Number(topbarMatch![1])).toBeLessThanOrEqual(50);
    expect(tokensCss).toContain("--win-caption-btn-width: 46px;");
    expect(tokensCss).toContain("--win-caption-width: 138px;");
    expect(tokensCss).toContain("--win-caption-close-hover-bg: #c42b1c;");

    const controlsCss = readFileSync(resolve("src/ui/shared/windowControls.css"), "utf8");
    expect(controlsCss).toContain("var(--win-caption-btn-width)");
    expect(controlsCss).toContain("var(--win-caption-close-hover-bg)");
  });

  it("routes custom Close button through window.close() (CloseRequested) so Windows tray hide and quit-guard dialogs work", async () => {
    setPlatformOverrideForTest("windows");
    stubMainAppTauriApis({
      ...BROWSER_DEMO_CONFIG,
      onboarding: { completed: true },
      window: { keep_running_in_tray: false },
    });

    await act(async () => root!.render(<App />));
    await act(async () => {
      await Promise.resolve();
    });

    const closeBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="window-control-close"]',
    );
    expect(closeBtn).not.toBeNull();

    // Simulate Rust CloseRequested handler running quit guard when tray mode is off:
    // 1) Queued sends -> prevents close and emits hearth://quit-requested-with-queued
    mockWin.close.mockImplementationOnce(async () => {
      mockEvents.emit("hearth://quit-requested-with-queued", { queued_count: 2 });
    });

    await act(async () => {
      closeBtn!.click();
    });
    expect(mockWin.close).toHaveBeenCalledTimes(1);
    expect(mockWin.destroy).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="quit-with-queued-dialog"]')).not.toBeNull();

    // Dismiss queued dialog
    const cancelBtn = document.querySelector<HTMLButtonElement>('[data-testid="quit-dialog-cancel"]')!;
    await act(async () => {
      cancelBtn.click();
    });
    expect(document.querySelector('[data-testid="quit-with-queued-dialog"]')).toBeNull();

    // 2) In-flight sends -> prevents close and emits hearth://quit-requested-with-in-flight
    mockWin.close.mockImplementationOnce(async () => {
      mockEvents.emit("hearth://quit-requested-with-in-flight", {
        in_flight_count: 1,
        message: "1 message is still sending. Wait for delivery to finish before quitting.",
      });
    });

    await act(async () => {
      closeBtn!.click();
    });
    expect(mockWin.close).toHaveBeenCalledTimes(2);
    expect(mockWin.destroy).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="quit-with-in-flight-dialog"]')).not.toBeNull();
  });
});
