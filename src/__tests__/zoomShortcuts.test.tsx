// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { HEARTH_EVENTS, hearthApi, type AppConfig } from "../contracts";
import {
  BROWSER_DEMO_ACCOUNTS,
  BROWSER_DEMO_CATEGORIES,
  BROWSER_DEMO_CONFIG,
  BROWSER_DEMO_FETCHED,
  BROWSER_DEMO_THREADS,
} from "../demoFallback";
import { App } from "../App";
import { PopoutHost } from "../ui/popout/PopoutHost";
import { HtmlEmailBody } from "../ui/thread/HtmlEmailBody";
import { setPlatformOverrideForTest } from "../ui/shared/platform";
import {
  ZOOM_STORAGE_KEY,
  clampZoomFactor,
  createZoomActionDeduper,
  isWindowsTopRowAccountDigit,
  readStoredZoomFactor,
  resolveZoomShortcut,
  stepZoomFactor,
} from "../ui/shared/zoom";

const windowHandlers = vi.hoisted(
  () => new Map<string, (event: { payload: unknown }) => void>(),
);

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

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
    innerSize: async () => ({ width: 1200, height: 800 }),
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

function stubTauriApis(
  config: AppConfig = { ...BROWSER_DEMO_CONFIG, onboarding: { completed: true } },
) {
  Object.defineProperty(window, "__TAURI_INTERNALS__", {
    configurable: true,
    value: {},
  });
  const setZoomSpy = vi
    .spyOn(hearthApi, "setZoom")
    .mockImplementation(async (factor) => clampZoomFactor(factor));
  vi.spyOn(hearthApi, "listAccounts").mockResolvedValue(BROWSER_DEMO_ACCOUNTS);
  vi.spyOn(hearthApi, "listAccountTabSources").mockResolvedValue([]);
  vi.spyOn(hearthApi, "listCategories").mockResolvedValue(BROWSER_DEMO_CATEGORIES);
  vi.spyOn(hearthApi, "listThreads").mockResolvedValue(BROWSER_DEMO_THREADS);
  vi.spyOn(hearthApi, "getThread").mockImplementation(async (id) => {
    const found = BROWSER_DEMO_FETCHED[id];
    if (!found) throw new Error("not found");
    return found;
  });
  vi.spyOn(hearthApi, "getConfig").mockResolvedValue(config);
  vi.spyOn(hearthApi, "saveConfig").mockImplementation(async (next) => next);
  vi.spyOn(hearthApi, "listNetworkLog").mockResolvedValue([]);
  vi.spyOn(hearthApi, "listSenderRules").mockResolvedValue([]);
  vi.spyOn(hearthApi, "listSenderBundlePrefs").mockResolvedValue([]);
  vi.spyOn(hearthApi, "setContactSelfAliases").mockResolvedValue([]);
  vi.spyOn(hearthApi, "getUpdateStatus").mockResolvedValue({
    status: "idle",
    current_version: "0.12.5",
  });
  vi.spyOn(hearthApi, "getWhatsNewState").mockResolvedValue({
    current_version: "0.12.5",
    last_seen_version: "0.12.5",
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
  vi.spyOn(hearthApi, "listOutbox").mockResolvedValue([]);
  vi.spyOn(hearthApi, "listUnresolvedOps").mockResolvedValue([]);
  vi.spyOn(hearthApi, "setWindowMenuVisible").mockResolvedValue(false);
  vi.spyOn(hearthApi, "toggleWindowMenu").mockResolvedValue(false);
  return { setZoomSpy };
}

describe("resolveZoomShortcut (unit mapping)", () => {
  it("maps all Windows main-row, shifted, numpad, and non-US layout zoom chords while keeping Ctrl+0..9 for accounts", () => {
    // US main-row = / Shift+= / -
    expect(
      resolveZoomShortcut({ key: "=", code: "Equal", ctrlKey: true }, "windows"),
    ).toBe("in");
    expect(
      resolveZoomShortcut(
        { key: "+", code: "Equal", ctrlKey: true, shiftKey: true },
        "windows",
      ),
    ).toBe("in");
    expect(
      resolveZoomShortcut({ key: "-", code: "Minus", ctrlKey: true }, "windows"),
    ).toBe("out");

    // Numpad Add / Subtract / 0 (NumLock on & off)
    expect(
      resolveZoomShortcut({ key: "+", code: "NumpadAdd", ctrlKey: true }, "windows"),
    ).toBe("in");
    expect(
      resolveZoomShortcut(
        { key: "-", code: "NumpadSubtract", ctrlKey: true },
        "windows",
      ),
    ).toBe("out");
    expect(
      resolveZoomShortcut({ key: "0", code: "Numpad0", ctrlKey: true }, "windows"),
    ).toBe("reset");
    expect(
      resolveZoomShortcut(
        { key: "Insert", code: "Numpad0", ctrlKey: true },
        "windows",
      ),
    ).toBe("reset");

    // Ctrl+Shift+0 reset across US, AZERTY, and German/Nordic/Spanish (where Shift+0 produces "=")
    expect(
      resolveZoomShortcut(
        { key: ")", code: "Digit0", ctrlKey: true, shiftKey: true },
        "windows",
      ),
    ).toBe("reset");
    expect(
      resolveZoomShortcut(
        { key: "0", code: "Digit0", ctrlKey: true, shiftKey: true },
        "windows",
      ),
    ).toBe("reset");
    expect(
      resolveZoomShortcut(
        { key: "=", code: "Digit0", ctrlKey: true, shiftKey: true },
        "windows",
      ),
    ).toBe("reset");

    // Non-US layouts: German (+ on BracketRight, - on Slash), Nordic (+ on Minus, - on Slash),
    // French AZERTY (= on Equal, - on Digit6), and non-Latin physical Equal/Minus fallback
    expect(
      resolveZoomShortcut(
        { key: "+", code: "BracketRight", ctrlKey: true },
        "windows",
      ),
    ).toBe("in");
    expect(
      resolveZoomShortcut({ key: "-", code: "Slash", ctrlKey: true }, "windows"),
    ).toBe("out");
    expect(
      resolveZoomShortcut({ key: "+", code: "Minus", ctrlKey: true }, "windows"),
    ).toBe("in");
    expect(
      resolveZoomShortcut({ key: "-", code: "Digit6", ctrlKey: true }, "windows"),
    ).toBe("out");
    expect(
      resolveZoomShortcut(
        { key: "Unidentified", code: "Equal", ctrlKey: true },
        "windows",
      ),
    ).toBe("in");
    expect(
      resolveZoomShortcut(
        { key: "Unidentified", code: "Minus", ctrlKey: true },
        "windows",
      ),
    ).toBe("out");

    // Top-row unshifted Ctrl+0..9 stay account switching (never zoom reset)
    for (let d = 0; d <= 9; d += 1) {
      const event = { key: String(d), code: `Digit${d}`, ctrlKey: true };
      expect(resolveZoomShortcut(event, "windows")).toBeNull();
      expect(isWindowsTopRowAccountDigit(event, "windows")).toBe(true);
    }
    expect(
      isWindowsTopRowAccountDigit(
        { key: "0", code: "Numpad0", ctrlKey: true },
        "windows",
      ),
    ).toBe(false);

    // Guards: Meta, Alt/AltGr, composing, bare keys
    expect(
      resolveZoomShortcut({ key: "=", code: "Equal", metaKey: true }, "windows"),
    ).toBeNull();
    expect(
      resolveZoomShortcut(
        { key: "=", code: "Equal", ctrlKey: true, altKey: true },
        "windows",
      ),
    ).toBeNull();
    expect(
      resolveZoomShortcut(
        {
          key: "+",
          code: "BracketRight",
          ctrlKey: true,
          getModifierState: (m) => m === "AltGraph",
        },
        "windows",
      ),
    ).toBeNull();
    expect(
      resolveZoomShortcut(
        { key: "=", code: "Equal", ctrlKey: true, isComposing: true },
        "windows",
      ),
    ).toBeNull();
  });

  it("maps macOS Cmd zoom chords identically while leaving Ctrl chords untouched", () => {
    expect(
      resolveZoomShortcut({ key: "=", code: "Equal", metaKey: true }, "macos"),
    ).toBe("in");
    expect(
      resolveZoomShortcut(
        { key: "+", code: "Equal", metaKey: true, shiftKey: true },
        "macos",
      ),
    ).toBe("in");
    expect(
      resolveZoomShortcut({ key: "-", code: "Minus", metaKey: true }, "macos"),
    ).toBe("out");
    expect(
      resolveZoomShortcut({ key: "0", code: "Digit0", metaKey: true }, "macos"),
    ).toBe("reset");
    expect(
      resolveZoomShortcut({ key: "+", code: "NumpadAdd", metaKey: true }, "macos"),
    ).toBe("in");
    expect(
      resolveZoomShortcut(
        { key: "-", code: "NumpadSubtract", metaKey: true },
        "macos",
      ),
    ).toBe("out");
    expect(
      resolveZoomShortcut({ key: "0", code: "Numpad0", metaKey: true }, "macos"),
    ).toBe("reset");
    // Non-US layout on macOS (e.g. Nordic + on Minus, AZERTY Cmd+Shift+0)
    expect(
      resolveZoomShortcut({ key: "+", code: "Minus", metaKey: true }, "macos"),
    ).toBe("in");
    expect(
      resolveZoomShortcut(
        { key: "0", code: "Digit0", metaKey: true, shiftKey: true },
        "macos",
      ),
    ).toBe("reset");

    // Ctrl chords on macOS never zoom (Ctrl+0..9 stay account switching)
    expect(
      resolveZoomShortcut({ key: "=", code: "Equal", ctrlKey: true }, "macos"),
    ).toBeNull();
    expect(
      resolveZoomShortcut({ key: "-", code: "Minus", ctrlKey: true }, "macos"),
    ).toBeNull();
    expect(
      resolveZoomShortcut({ key: "0", code: "Digit0", ctrlKey: true }, "macos"),
    ).toBeNull();
  });
});

describe("createZoomActionDeduper", () => {
  it("applies zoom once when keydown and native menu fire for the same keypress in either order", () => {
    let now = 1000;
    const deduper = createZoomActionDeduper(250, () => now);

    // Keydown first, then companion menu event 10ms later -> once
    expect(deduper.shouldApply("keydown", "in")).toBe(true);
    now += 10;
    expect(deduper.shouldApply("menu", "in")).toBe(false);

    // Rapid second keypress 30ms later (both keydown + menu) -> once more
    now += 30;
    expect(deduper.shouldApply("keydown", "in")).toBe(true);
    now += 10;
    expect(deduper.shouldApply("menu", "in")).toBe(false);

    // Reverse order: menu first, then companion keydown 15ms later -> once
    now += 40;
    expect(deduper.shouldApply("menu", "out")).toBe(true);
    now += 15;
    expect(deduper.shouldApply("keydown", "out")).toBe(false);

    // Consecutive same-source events (rapid taps / key repeat / menu clicks) all apply
    now += 20;
    expect(deduper.shouldApply("keydown", "in")).toBe(true);
    now += 20;
    expect(deduper.shouldApply("keydown", "in")).toBe(true);
    now += 300;
    expect(deduper.shouldApply("menu", "in")).toBe(true);
    now += 20;
    expect(deduper.shouldApply("menu", "in")).toBe(true);

    // Different action within window is not suppressed
    now += 10;
    expect(deduper.shouldApply("keydown", "reset")).toBe(true);
  });

  it("clamps and steps zoom factors cleanly and ignores empty/corrupt stored values", () => {
    expect(stepZoomFactor(1, "in")).toBe(1.1);
    expect(stepZoomFactor(1.5, "in")).toBe(1.5);
    expect(stepZoomFactor(0.75, "out")).toBe(0.75);
    expect(stepZoomFactor(1.3, "reset")).toBe(1);
    expect(readStoredZoomFactor({ getItem: () => "" })).toBe(1);
    expect(readStoredZoomFactor({ getItem: () => "not-a-number" })).toBe(1);
    expect(readStoredZoomFactor({ getItem: () => "1.3" })).toBe(1.3);
    expect(readStoredZoomFactor({ getItem: () => "4.0" })).toBe(1.5);
  });
});

describe("zoom integration across main window, pop-out, and email iframe", () => {
  let container: HTMLDivElement;
  let root: Root;
  let store: Map<string, string>;

  beforeEach(() => {
    store = new Map<string, string>();
    vi.stubGlobal("indexedDB", new IDBFactory());
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, String(value));
      },
      removeItem: (key: string) => {
        store.delete(key);
      },
      clear: () => {
        store.clear();
      },
    });
    windowHandlers.clear();
    window.history.replaceState({}, "", "/");
    document.body.innerHTML = '<div id="app"></div>';
    container = document.getElementById("app") as HTMLDivElement;
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    setPlatformOverrideForTest(null);
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    window.history.replaceState({}, "", "/");
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("handles plain Ctrl+=, Ctrl+Shift+=, Ctrl+-, numpad, reset, and dedupes paired menu events in Windows Tauri App", async () => {
    setPlatformOverrideForTest("windows");
    const { setZoomSpy } = stubTauriApis();

    await act(async () => {
      root.render(<App />);
    });
    const zoomMenuHandler = windowHandlers.get(HEARTH_EVENTS.ZOOM);
    expect(zoomMenuHandler).toBeDefined();
    setZoomSpy.mockClear();

    // Plain Ctrl+= zooms in once (1 -> 1.1) even in Tauri on Windows
    const eqEvent = await dispatchKey("=", { ctrlKey: true, code: "Equal" });
    expect(eqEvent.defaultPrevented).toBe(true);
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1.1");
    expect(setZoomSpy).toHaveBeenLastCalledWith(1.1);

    // If native hearth://zoom "in" ALSO fires for the same keypress, zoom stays 1.1 (changes once)
    await act(async () => {
      zoomMenuHandler!({ payload: "in" });
    });
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1.1");

    // Ctrl+Shift+= (Ctrl+Plus) zooms in once (1.1 -> 1.2)
    const plusEvent = await dispatchKey("+", {
      ctrlKey: true,
      shiftKey: true,
      code: "Equal",
    });
    expect(plusEvent.defaultPrevented).toBe(true);
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1.2");

    // Plain Ctrl+- zooms out once (1.2 -> 1.1)
    const minusEvent = await dispatchKey("-", { ctrlKey: true, code: "Minus" });
    expect(minusEvent.defaultPrevented).toBe(true);
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1.1");

    // Paired menu "out" event right after Ctrl+- does not double-step
    await act(async () => {
      zoomMenuHandler!({ payload: "out" });
    });
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1.1");

    // Numpad Add / Subtract / 0
    await dispatchKey("+", { ctrlKey: true, code: "NumpadAdd" });
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1.2");
    await dispatchKey("-", { ctrlKey: true, code: "NumpadSubtract" });
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1.1");

    // Top-row Ctrl+1 then Ctrl+0 keep account switching and never reset zoom
    await dispatchKey("1", { ctrlKey: true, code: "Digit1" });
    const topRow0 = await dispatchKey("0", { ctrlKey: true, code: "Digit0" });
    expect(topRow0.defaultPrevented).toBe(true);
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1.1");

    // Ctrl+Numpad0 resets zoom to 1
    await dispatchKey("0", { ctrlKey: true, code: "Numpad0" });
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1");

    // Zoom in, then Ctrl+Shift+0 resets to 1
    await dispatchKey("=", { ctrlKey: true, code: "Equal" });
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1.1");
    await dispatchKey(")", { ctrlKey: true, shiftKey: true, code: "Digit0" });
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1");
  });

  it("keeps macOS Cmd zoom parity and dedupes menu + keydown events in Tauri App", async () => {
    setPlatformOverrideForTest("macos");
    stubTauriApis();

    await act(async () => {
      root.render(<App />);
    });
    const zoomMenuHandler = windowHandlers.get(HEARTH_EVENTS.ZOOM);
    expect(zoomMenuHandler).toBeDefined();

    // Native menu event followed by webview Cmd+= keydown steps zoom exactly once (1 -> 1.1)
    await act(async () => {
      zoomMenuHandler!({ payload: "in" });
    });
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1.1");
    const cmdEq = await dispatchKey("=", { metaKey: true, code: "Equal" });
    expect(cmdEq.defaultPrevented).toBe(true);
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1.1");

    // Cmd+Shift+= steps 1.1 -> 1.2
    await dispatchKey("+", { metaKey: true, shiftKey: true, code: "Equal" });
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1.2");

    // Cmd+- steps 1.2 -> 1.1
    await dispatchKey("-", { metaKey: true, code: "Minus" });
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1.1");

    // Ctrl+0 on macOS stays account switching (does not reset zoom)
    await dispatchKey("0", { ctrlKey: true, code: "Digit0" });
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1.1");

    // Cmd+0 resets zoom to 1
    await dispatchKey("0", { metaKey: true, code: "Digit0" });
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1");
  });

  it("restores persisted zoomFactor from localStorage on startup and applies it via setZoom", async () => {
    setPlatformOverrideForTest("windows");
    store.set(ZOOM_STORAGE_KEY, "1.3");
    const { setZoomSpy } = stubTauriApis();

    await act(async () => {
      root.render(<App />);
    });
    expect(setZoomSpy).toHaveBeenCalledWith(1.3);
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1.3");
  });

  it("forwards Ctrl+= and Ctrl+- from a focused HtmlEmailBody iframe to the host zoom handler", async () => {
    setPlatformOverrideForTest("windows");
    const zoomHost = document.createElement("div");
    document.body.appendChild(zoomHost);
    const frameRoot = createRoot(zoomHost);
    const actions: string[] = [];
    const onHostKeyDown = (event: KeyboardEvent) => {
      const action = resolveZoomShortcut(event, "windows");
      if (action) {
        event.preventDefault();
        actions.push(action);
      }
    };
    window.addEventListener("keydown", onHostKeyDown, true);

    try {
      await act(async () => {
        frameRoot.render(
          <HtmlEmailBody html="<p>Hello from example.com test message</p>" />,
        );
      });
      const iframe = zoomHost.querySelector("iframe") as HTMLIFrameElement | null;
      expect(iframe).not.toBeNull();
      const doc = iframe!.contentDocument!;
      doc.open();
      doc.write(
        '<!doctype html><html data-hearth-frame="1"><body><p>Hello from example.com</p></body></html>',
      );
      doc.close();
      await act(async () => {
        iframe!.dispatchEvent(new Event("load"));
      });

      const eqEvent = new KeyboardEvent("keydown", {
        key: "=",
        code: "Equal",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      const minusEvent = new KeyboardEvent("keydown", {
        key: "-",
        code: "Minus",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        doc.body.dispatchEvent(eqEvent);
        doc.body.dispatchEvent(minusEvent);
      });

      expect(actions).toEqual(["in", "out"]);
      expect(eqEvent.defaultPrevented).toBe(true);
      expect(minusEvent.defaultPrevented).toBe(true);
    } finally {
      window.removeEventListener("keydown", onHostKeyDown, true);
      await act(async () => {
        frameRoot.unmount();
      });
      zoomHost.remove();
    }
  });

  it("handles plain Ctrl+=, Ctrl+-, numpad, reset, dedupe, and startup persistence in PopoutHost", async () => {
    setPlatformOverrideForTest("windows");
    store.set(ZOOM_STORAGE_KEY, "1.2");
    const { setZoomSpy } = stubTauriApis();

    await act(async () => {
      root.render(
        <PopoutHost
          route={{
            kind: "thread",
            id: BROWSER_DEMO_THREADS[0].id,
            accountId: BROWSER_DEMO_ACCOUNTS[0].id,
          }}
        />,
      );
    });

    // Restored zoom applied on startup
    expect(setZoomSpy).toHaveBeenCalledWith(1.2);
    const zoomMenuHandler = windowHandlers.get(HEARTH_EVENTS.ZOOM);
    expect(zoomMenuHandler).toBeDefined();

    // Plain Ctrl+= zooms 1.2 -> 1.3 once and dedupes companion menu event
    const eqEvent = await dispatchKey("=", { ctrlKey: true, code: "Equal" });
    expect(eqEvent.defaultPrevented).toBe(true);
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1.3");
    await act(async () => {
      zoomMenuHandler!({ payload: "in" });
    });
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1.3");

    // Plain Ctrl+- zooms 1.3 -> 1.2
    const minusEvent = await dispatchKey("-", { ctrlKey: true, code: "Minus" });
    expect(minusEvent.defaultPrevented).toBe(true);
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1.2");

    // Top-row Ctrl+0 prevents default and does NOT reset zoom
    const topRow0 = await dispatchKey("0", { ctrlKey: true, code: "Digit0" });
    expect(topRow0.defaultPrevented).toBe(true);
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1.2");

    // Ctrl+Numpad0 resets to 1
    await dispatchKey("0", { ctrlKey: true, code: "Numpad0" });
    expect(store.get(ZOOM_STORAGE_KEY)).toBe("1");
  });
});
