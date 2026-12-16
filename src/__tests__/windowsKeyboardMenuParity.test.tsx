// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { HEARTH_EVENTS, hearthApi, type AppConfig } from "../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_CATEGORIES,
  BROWSER_DEMO_CONFIG,
  BROWSER_DEMO_THREADS,
} from "../demoFallback";
import { App } from "../App";
import {
  WINDOWS_CTRL_HOLD_DELAY_MS,
  formatCompactAccountShortcut,
  formatCompactShortcut,
  setPlatformOverrideForTest,
} from "../ui/shared/platform";
import {
  DEFAULT_SPLIT_CATEGORIES,
  ShortcutsHud,
  SplitInboxView,
  buildCommandPaletteItems,
} from "../ui/inbox";
import { HtmlEmailBody } from "../ui/thread/HtmlEmailBody";
import { LayoutSettings } from "../ui/settings";

const windowHandlers = vi.hoisted(
  () => new Map<string, (event: { payload: unknown }) => void>(),
);

vi.mock("@tauri-apps/api/event", () => ({
  listen: async () => () => {},
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    label: "main",
    listen: async (
      name: string,
      handler: (event: { payload: unknown }) => void,
    ) => {
      windowHandlers.set(name, handler);
      return () => {
        if (windowHandlers.get(name) === handler) windowHandlers.delete(name);
      };
    },
    isFullscreen: async () => false,
    scaleFactor: async () => 1,
    innerSize: async () => ({ width: 960, height: 700 }),
    setTitle: async () => {},
    onResized: async () => () => {},
    onScaleChanged: async () => () => {},
  }),
}));

async function dispatchKey(
  key: string,
  init: KeyboardEventInit = {},
  target: EventTarget = document.activeElement ?? document.body,
) {
  const event = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
}

async function dispatchKeyUp(
  key: string,
  init: KeyboardEventInit = {},
  target: EventTarget = document.activeElement ?? document.body,
) {
  const event = new KeyboardEvent("keyup", {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
}

function stubTauriApis(
  config: AppConfig = { ...BROWSER_DEMO_CONFIG, onboarding: { completed: true } },
) {
  Object.defineProperty(window, "__TAURI_INTERNALS__", {
    configurable: true,
    value: {},
  });
  vi.spyOn(hearthApi, "listAccounts").mockResolvedValue(BROWSER_DEMO_ACCOUNTS);
  vi.spyOn(hearthApi, "listAccountTabSources").mockResolvedValue([]);
  vi.spyOn(hearthApi, "listCategories").mockResolvedValue(
    BROWSER_DEMO_CATEGORIES,
  );
  vi.spyOn(hearthApi, "listThreads").mockResolvedValue(BROWSER_DEMO_THREADS);
  vi.spyOn(hearthApi, "getConfig").mockResolvedValue(config);
  vi.spyOn(hearthApi, "saveConfig").mockImplementation(async (next) => next);
  vi.spyOn(hearthApi, "listNetworkLog").mockResolvedValue([]);
  vi.spyOn(hearthApi, "listSenderRules").mockResolvedValue([]);
  vi.spyOn(hearthApi, "listSenderBundlePrefs").mockResolvedValue([]);
  vi.spyOn(hearthApi, "setZoom").mockResolvedValue(1);
  vi.spyOn(hearthApi, "setContactSelfAliases").mockResolvedValue([]);
  vi.spyOn(hearthApi, "triggerSync").mockResolvedValue({
    account_id: BROWSER_DEMO_ACCOUNTS[0].id,
    threads_upserted: 1,
    messages_upserted: 1,
    synced_at: "2026-12-15T12:00:00Z",
  });
  vi.spyOn(hearthApi, "getUpdateStatus").mockResolvedValue({
    status: "idle",
    current_version: "0.12.0",
  });
  vi.spyOn(hearthApi, "getWhatsNewState").mockResolvedValue({
    current_version: "0.12.0",
    last_seen_version: "0.12.0",
  });
  vi.spyOn(hearthApi, "getReleaseNotes").mockResolvedValue({
    entries: [
      {
        version: "0.12.0",
        tag_name: "v0.12.0",
        name: "Hearth Mail v0.12.0",
        body: "- Windows keyboard and menu parity.",
        published_at: "2026-12-15T12:00:00Z",
        html_url: "https://github.com/gu-xie/hearth-mail/releases/tag/v0.12.0",
      },
    ],
    source: "github_api",
    release_url: "https://github.com/gu-xie/hearth-mail/releases/tag/v0.12.0",
    skipped_earlier_versions: false,
    rate_limited: false,
    error: null,
  });
  vi.spyOn(hearthApi, "getInstallLocationStatus").mockResolvedValue({
    kind: "applications",
    current_path: "C:\\Users\\test\\AppData\\Local\\Hearth Mail\\hearth-mail.exe",
    target_path: "C:\\Users\\test\\AppData\\Local\\Hearth Mail\\hearth-mail.exe",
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

describe("Windows keyboard and menu parity (#176)", () => {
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
    windowHandlers.clear();
    setPlatformOverrideForTest(null);
    delete document.documentElement.dataset.platform;
    delete document.documentElement.dataset.theme;
    delete document.documentElement.dataset.tauri;
    window.history.replaceState({}, "", "/");
    document.body.innerHTML = '<div id="app"></div>';
    container = document.getElementById("app") as HTMLDivElement;
    root = createRoot(container);
  });

  afterEach(() => {
    vi.useRealTimers();
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    setPlatformOverrideForTest(null);
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    delete document.documentElement.dataset.platform;
    delete document.documentElement.dataset.theme;
    delete document.documentElement.dataset.tauri;
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("Gap 6: delays hold-Ctrl sidebar chips by 500ms on Windows, cancels on any shortcut key, uses compact ^0/^1 chips, and keeps Mac immediate", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    setPlatformOverrideForTest("windows");

    await act(async () =>
      root!.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          accounts={BROWSER_DEMO_ACCOUNTS}
          threads={BROWSER_DEMO_THREADS}
          api={{ enqueueOp: vi.fn(), undoOp: vi.fn() }}
        />,
      ),
    );

    const allAcctBtn = () =>
      document.querySelector<HTMLButtonElement>('[data-testid="sidebar-account-all"]')!;
    const firstAcctBtn = () =>
      document.querySelector<HTMLButtonElement>(
        `[data-testid="sidebar-account-${BROWSER_DEMO_ACCOUNTS[0].id}"]`,
      )!;

    // Press Ctrl, then press C before 500ms: chips must never flash
    await dispatchKey("Control", { ctrlKey: true }, window);
    expect(allAcctBtn().querySelector("kbd")).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(WINDOWS_CTRL_HOLD_DELAY_MS - 100);
    });
    expect(allAcctBtn().querySelector("kbd")).toBeNull();
    await dispatchKey("c", { ctrlKey: true }, window);
    await act(async () => {
      vi.advanceTimersByTime(WINDOWS_CTRL_HOLD_DELAY_MS + 200);
    });
    expect(allAcctBtn().querySelector("kbd")).toBeNull();
    await dispatchKeyUp("Control", { ctrlKey: false }, window);

    // Hold Ctrl alone (with keydown repeat) for >= 500ms: compact ^0 / ^1 chips appear
    await dispatchKey("Control", { ctrlKey: true }, window);
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    await dispatchKey("Control", { ctrlKey: true, repeat: true }, window);
    expect(allAcctBtn().querySelector("kbd")).toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(250);
    });
    expect(allAcctBtn().querySelector("kbd")?.textContent).toBe("^0");
    expect(firstAcctBtn().querySelector("kbd")?.textContent).toBe("^1");
    expect(allAcctBtn().textContent).not.toContain("Ctrl+0");

    // Pressing another key while chips are shown dismisses them immediately
    await dispatchKey("1", { ctrlKey: true }, window);
    expect(allAcctBtn().querySelector("kbd")).toBeNull();
    await dispatchKeyUp("Control", { ctrlKey: false }, window);

    // Releasing Ctrl after chips appear also hides them
    await dispatchKey("Control", { ctrlKey: true }, window);
    await act(async () => {
      vi.advanceTimersByTime(WINDOWS_CTRL_HOLD_DELAY_MS);
    });
    expect(allAcctBtn().querySelector("kbd")?.textContent).toBe("^0");
    await dispatchKeyUp("Control", { ctrlKey: false }, window);
    expect(allAcctBtn().querySelector("kbd")).toBeNull();

    // macOS path remains unchanged: immediate reveal with ⌃0 / ⌃1
    setPlatformOverrideForTest("macos");
    await act(async () =>
      root!.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          accounts={BROWSER_DEMO_ACCOUNTS}
          threads={BROWSER_DEMO_THREADS}
          api={{ enqueueOp: vi.fn(), undoOp: vi.fn() }}
        />,
      ),
    );
    // Re-mount effect by toggling a prop isn't needed if we unmount & remount cleanly
    await act(async () => root!.unmount());
    root = createRoot(container!);
    await act(async () =>
      root!.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          accounts={BROWSER_DEMO_ACCOUNTS}
          threads={BROWSER_DEMO_THREADS}
          api={{ enqueueOp: vi.fn(), undoOp: vi.fn() }}
        />,
      ),
    );
    await dispatchKey("Control", { ctrlKey: true }, window);
    expect(allAcctBtn().querySelector("kbd")?.textContent).toBe("⌃0");
    expect(firstAcctBtn().querySelector("kbd")?.textContent).toBe("⌃1");
    await dispatchKeyUp("Control", { ctrlKey: false }, window);
    expect(allAcctBtn().querySelector("kbd")).toBeNull();
  });

  it("Gap 9: handles Windows Help menu actions (about and release_notes) in App", async () => {
    setPlatformOverrideForTest("windows");
    stubTauriApis();

    await act(async () => root!.render(<App />));
    const menuHandler = windowHandlers.get(HEARTH_EVENTS.MENU);
    expect(menuHandler).toBeDefined();

    // Help -> About Hearth Mail opens AboutDialog
    await act(async () => {
      menuHandler!({ payload: "about" });
    });
    const aboutDialog = document.querySelector('[data-modal-layer="about-dialog"]');
    expect(aboutDialog).not.toBeNull();
    expect(aboutDialog!.textContent).toContain("About Hearth Mail");
    expect(aboutDialog!.textContent).toContain("v0.12.0");
    expect(aboutDialog!.textContent).toContain("PC");

    // Escape closes AboutDialog
    await dispatchKey("Escape");
    expect(document.querySelector('[data-modal-layer="about-dialog"]')).toBeNull();

    // Help -> Release Notes opens WhatsNewSheet
    await act(async () => {
      menuHandler!({ payload: "release_notes" });
    });
    const whatsNewSheet = document.querySelector('[data-modal-layer="whats-new-sheet"]');
    expect(whatsNewSheet).not.toBeNull();
    expect(whatsNewSheet!.textContent).toContain("v0.12.0");
  });

  it("Gap 10: supports Ctrl++, Ctrl+NumpadAdd, Ctrl+Numpad0, Ctrl+Shift+0, and Command Palette Actual Size on Windows while keeping Ctrl+0 as All Accounts and Mac unchanged", async () => {
    setPlatformOverrideForTest("windows");
    stubTauriApis();

    await act(async () => root!.render(<App />));

    // Ctrl++ (Ctrl+Shift+=) zooms in even in Tauri on Windows
    const plusEvent = await dispatchKey("+", {
      ctrlKey: true,
      shiftKey: true,
      code: "Equal",
    });
    expect(plusEvent.defaultPrevented).toBe(true);
    expect(localStorage.getItem("hearth.zoomFactor")).toBe("1.1");

    // Ctrl+NumpadAdd zooms in again
    const numAddEvent = await dispatchKey("+", {
      ctrlKey: true,
      code: "NumpadAdd",
    });
    expect(numAddEvent.defaultPrevented).toBe(true);
    expect(localStorage.getItem("hearth.zoomFactor")).toBe("1.2");

    // Ctrl+NumpadSubtract zooms out
    const numSubEvent = await dispatchKey("-", {
      ctrlKey: true,
      code: "NumpadSubtract",
    });
    expect(numSubEvent.defaultPrevented).toBe(true);
    expect(localStorage.getItem("hearth.zoomFactor")).toBe("1.1");

    // Top-row Ctrl+1 then Ctrl+0 still switches accounts and does NOT reset zoom
    await dispatchKey("1", { ctrlKey: true, code: "Digit1" });
    const topRowCtrl0 = await dispatchKey("0", { ctrlKey: true, code: "Digit0" });
    expect(topRowCtrl0.defaultPrevented).toBe(true);
    expect(localStorage.getItem("hearth.zoomFactor")).toBe("1.1");

    // Ctrl+Numpad0 resets zoom to 1
    const numpad0Event = await dispatchKey("0", {
      ctrlKey: true,
      code: "Numpad0",
    });
    expect(numpad0Event.defaultPrevented).toBe(true);
    expect(localStorage.getItem("hearth.zoomFactor")).toBe("1");

    // Zoom in again, then Ctrl+Shift+0 resets zoom to 1
    await dispatchKey("+", { ctrlKey: true, shiftKey: true, code: "Equal" });
    expect(localStorage.getItem("hearth.zoomFactor")).toBe("1.1");
    const ctrlShift0 = await dispatchKey(")", {
      ctrlKey: true,
      shiftKey: true,
      code: "Digit0",
    });
    expect(ctrlShift0.defaultPrevented).toBe(true);
    expect(localStorage.getItem("hearth.zoomFactor")).toBe("1");

    // Command Palette includes Actual Size and resets zoom
    const onResetZoom = vi.fn();
    const winPalette = buildCommandPaletteItems({
      categories: DEFAULT_SPLIT_CATEGORIES,
      accounts: BROWSER_DEMO_ACCOUNTS,
      selectedThread: BROWSER_DEMO_THREADS[0],
      canUndo: false,
      onCompose: () => {},
      onReply: () => {},
      onArchive: () => {},
      onToggleStar: () => {},
      onToggleUnread: () => {},
      onUndo: () => {},
      onSwitchCategory: () => {},
      onSwitchAccount: () => {},
      onOpenSettings: () => {},
      onToggleTheme: () => {},
      onResetZoom,
    });
    const actualSizeItem = winPalette.find((item) => item.id === "zoom-reset");
    expect(actualSizeItem).toBeDefined();
    expect(actualSizeItem?.label).toContain("Actual Size");
    expect(actualSizeItem?.hint).toBe("Ctrl+Numpad0");
    actualSizeItem!.run();
    expect(onResetZoom).toHaveBeenCalledTimes(1);

    // macOS Command Palette keeps ⌘0 hint
    setPlatformOverrideForTest("macos");
    const macPalette = buildCommandPaletteItems({
      categories: DEFAULT_SPLIT_CATEGORIES,
      accounts: BROWSER_DEMO_ACCOUNTS,
      selectedThread: BROWSER_DEMO_THREADS[0],
      canUndo: false,
      onCompose: () => {},
      onReply: () => {},
      onArchive: () => {},
      onToggleStar: () => {},
      onToggleUnread: () => {},
      onUndo: () => {},
      onSwitchCategory: () => {},
      onSwitchAccount: () => {},
      onOpenSettings: () => {},
      onToggleTheme: () => {},
      onResetZoom,
    });
    expect(macPalette.find((item) => item.id === "zoom-reset")?.hint).toBe("⌘0");
  });

  it("Gap 14: opens ThreadContextMenu via ContextMenu key and Shift+F10 on Windows, and leaves macOS unchanged", async () => {
    setPlatformOverrideForTest("windows");

    await act(async () =>
      root!.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          accounts={BROWSER_DEMO_ACCOUNTS}
          threads={BROWSER_DEMO_THREADS}
          api={{ enqueueOp: vi.fn(), undoOp: vi.fn() }}
        />,
      ),
    );

    expect(document.querySelector('[role="menu"]')).toBeNull();

    // ContextMenu (Menu/Apps) key opens ThreadContextMenu on Windows
    const menuKeyEvent = await dispatchKey("ContextMenu", {}, window);
    expect(menuKeyEvent.defaultPrevented).toBe(true);
    expect(document.querySelector('[role="menu"]')).not.toBeNull();

    // Close menu with Escape
    await dispatchKey("Escape", {}, document.activeElement ?? window);
    expect(document.querySelector('[role="menu"]')).toBeNull();

    // Shift+F10 opens ThreadContextMenu on Windows
    const shiftF10Event = await dispatchKey("F10", { shiftKey: true }, window);
    expect(shiftF10Event.defaultPrevented).toBe(true);
    expect(document.querySelector('[role="menu"]')).not.toBeNull();

    // Close menu
    await dispatchKey("Escape", {}, document.activeElement ?? window);
    expect(document.querySelector('[role="menu"]')).toBeNull();

    // macOS leaves ContextMenu and Shift+F10 unbound
    setPlatformOverrideForTest("macos");
    const macMenuKey = await dispatchKey("ContextMenu", {}, window);
    expect(macMenuKey.defaultPrevented).toBe(false);
    expect(document.querySelector('[role="menu"]')).toBeNull();

    const macShiftF10 = await dispatchKey("F10", { shiftKey: true }, window);
    expect(macShiftF10.defaultPrevented).toBe(false);
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it("Gap 15: maps Ctrl+F to Hearth search on Windows (including from HtmlEmailBody iframe) and leaves macOS Cmd+F untouched", async () => {
    setPlatformOverrideForTest("windows");

    await act(async () =>
      root!.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          accounts={BROWSER_DEMO_ACCOUNTS}
          threads={BROWSER_DEMO_THREADS}
          api={{ enqueueOp: vi.fn(), undoOp: vi.fn() }}
        />,
      ),
    );

    expect(document.querySelector(".mail-search-backdrop.is-open")).toBeNull();

    // Ctrl+F opens Hearth MailSearch on Windows
    const winCtrlF = await dispatchKey("f", { ctrlKey: true }, document);
    expect(winCtrlF.defaultPrevented).toBe(true);
    const searchInput = document.querySelector<HTMLInputElement>(".mail-search-main-input");
    expect(searchInput).not.toBeNull();

    // Pressing Ctrl+F again inside open search prevents WebView2 find bar and keeps focus
    const repeatCtrlF = await dispatchKey("f", { ctrlKey: true }, searchInput!);
    expect(repeatCtrlF.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(searchInput);

    // Close search
    await dispatchKey("Escape", {}, searchInput!);

    // HtmlEmailBody forwards Ctrl+F on Windows, keeps Ctrl+C inside iframe
    await act(async () =>
      root!.render(<HtmlEmailBody html="<p>Hello Windows</p>" />),
    );
    const iframe = container!.querySelector("iframe")!;
    const doc = iframe.contentDocument!;
    doc.open();
    doc.write('<html data-hearth-frame="1"><body><p>Hello Windows</p></body></html>');
    doc.close();
    await act(async () => {
      iframe.dispatchEvent(new Event("load"));
    });

    const hostKeys: string[] = [];
    const onHostKeyDown = (event: KeyboardEvent) => {
      hostKeys.push(event.key);
      event.preventDefault();
    };
    document.addEventListener("keydown", onHostKeyDown);

    const winIframeCtrlF = new KeyboardEvent("keydown", {
      key: "f",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    const winIframeCtrlC = new KeyboardEvent("keydown", {
      key: "c",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      doc.body.dispatchEvent(winIframeCtrlF);
      doc.body.dispatchEvent(winIframeCtrlC);
    });
    expect(hostKeys).toEqual(["f"]);
    expect(winIframeCtrlF.defaultPrevented).toBe(true);

    // macOS keeps Cmd+F inside the iframe (does not forward) and does not open MailSearch
    hostKeys.length = 0;
    setPlatformOverrideForTest("macos");
    const macIframeCmdF = new KeyboardEvent("keydown", {
      key: "f",
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      doc.body.dispatchEvent(macIframeCmdF);
    });
    expect(hostKeys).toEqual([]);
    document.removeEventListener("keydown", onHostKeyDown);

    await act(async () =>
      root!.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          accounts={BROWSER_DEMO_ACCOUNTS}
          threads={BROWSER_DEMO_THREADS}
          api={{ enqueueOp: vi.fn(), undoOp: vi.fn() }}
        />,
      ),
    );
    const macCmdF = await dispatchKey("f", { metaKey: true }, document);
    expect(macCmdF.defaultPrevented).toBe(false);
    expect(document.querySelector(".mail-search-backdrop.is-open")).toBeNull();
  });

  it("Gap 16: binds F5 to sync alongside Ctrl+R on Windows while keeping macOS F5 unbound", async () => {
    setPlatformOverrideForTest("windows");
    const onSyncNow = vi.fn();

    await act(async () =>
      root!.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          accounts={BROWSER_DEMO_ACCOUNTS}
          threads={BROWSER_DEMO_THREADS}
          onSyncNow={onSyncNow}
          api={{ enqueueOp: vi.fn(), undoOp: vi.fn() }}
        />,
      ),
    );

    const f5Event = await dispatchKey("F5", {}, document);
    expect(f5Event.defaultPrevented).toBe(true);
    expect(onSyncNow).toHaveBeenCalledTimes(1);

    const ctrlREvent = await dispatchKey("r", { ctrlKey: true }, document);
    expect(ctrlREvent.defaultPrevented).toBe(true);
    expect(onSyncNow).toHaveBeenCalledTimes(2);

    // Windows ShortcutsHud and LayoutSettings list F5 alongside Ctrl+R
    const winHud = renderToStaticMarkup(<ShortcutsHud open={true} onClose={() => {}} />);
    expect(winHud).toContain("Ctrl+R");
    expect(winHud).toContain("F5");
    expect(winHud).toContain("Ctrl+F");

    // macOS leaves F5 unbound and does not show F5 in ShortcutsHud or LayoutSettings
    setPlatformOverrideForTest("macos");
    const macF5 = await dispatchKey("F5", {}, document);
    expect(macF5.defaultPrevented).toBe(false);
    expect(onSyncNow).toHaveBeenCalledTimes(2);

    const macHud = renderToStaticMarkup(<ShortcutsHud open={true} onClose={() => {}} />);
    expect(macHud).not.toContain("F5");
    expect(macHud).not.toContain("Ctrl+F");
    const macLayout = renderToStaticMarkup(
      <LayoutSettings config={BROWSER_DEMO_CONFIG} onChange={() => {}} />,
    );
    expect(macLayout).not.toContain("F5");
    expect(macLayout).not.toContain("Ctrl+F");
  });

  it("Gap 19: uses compact keycaps (Ctrl K, Ctrl ↵, ^1) on Windows while keeping macOS glyphs unchanged", () => {
    setPlatformOverrideForTest("windows");
    expect(formatCompactShortcut({ mod: true, key: "K" })).toBe("Ctrl K");
    expect(formatCompactShortcut({ mod: true, key: "Enter" })).toBe("Ctrl ↵");
    expect(formatCompactAccountShortcut(1)).toBe("^1");

    const winInbox = renderToStaticMarkup(
      <SplitInboxView
        categories={DEFAULT_SPLIT_CATEGORIES}
        accounts={BROWSER_DEMO_ACCOUNTS}
        threads={BROWSER_DEMO_THREADS}
      />,
    );
    expect(winInbox).toContain('<kbd class="kbd kbd-compact">Ctrl K</kbd>');
    expect(winInbox).toContain('aria-label="Open Command Palette (Ctrl+K)"');
    expect(winInbox).not.toMatch(/[⌘⌥⌃⇧]/);

    setPlatformOverrideForTest("macos");
    expect(formatCompactShortcut({ mod: true, key: "K" })).toBe("⌘K");
    expect(formatCompactShortcut({ mod: true, key: "Enter" })).toBe("⌘↵");
    expect(formatCompactAccountShortcut(1)).toBe("⌃1");

    const macInbox = renderToStaticMarkup(
      <SplitInboxView
        categories={DEFAULT_SPLIT_CATEGORIES}
        accounts={BROWSER_DEMO_ACCOUNTS}
        threads={BROWSER_DEMO_THREADS}
      />,
    );
    expect(macInbox).toContain('<kbd class="kbd kbd-compact">⌘K</kbd>');
    expect(macInbox).toContain('aria-label="Open Command Palette (⌘K)"');
  });
});
