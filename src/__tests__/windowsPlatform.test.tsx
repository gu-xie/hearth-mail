// @vitest-environment jsdom
import { act, createRef } from "react";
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
import { useWindowMetrics } from "../windowMetrics";
import {
  altKeyLabel,
  applyPlatformAttribute,
  formatAccountShortcut,
  formatShortcut,
  formatUpdatesSubShortcut,
  getPlatform,
  isAltGraph,
  isMac,
  isWindows,
  matchesPlatformModAltKey,
  modKeyLabel,
  setPlatformOverrideForTest,
} from "../ui/shared/platform";
import {
  ALL_ACCOUNT_ID,
  DEFAULT_SPLIT_CATEGORIES,
  ShortcutsHud,
  SplitInboxView,
  buildCommandPaletteItems,
} from "../ui/inbox";
import { ComposeModal } from "../ui/compose";
import { RichTextEditor, type RichTextEditorHandle } from "../ui/compose/RichTextEditor";
import { SelectionToolbar } from "../ui/compose/SelectionToolbar";
import {
  NetworkLogView,
  PrivacyBadge,
  classifyEndpointPrivacy,
  offlinePrivacyBadge,
} from "../ui/privacy";
import {
  KeychainSecretControl,
  LayoutSettings,
  NotificationsSettings,
  PrivacyControlsSettings,
  SettingsPanel,
} from "../ui/settings";
import { GmailClientSetup } from "../ui/onboarding/GmailClientSetup";
import * as popoutModule from "../ui/popout/popout";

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
    innerSize: async () => ({ width: 1280, height: 800 }),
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
  vi.spyOn(hearthApi, "getUpdateStatus").mockResolvedValue({
    status: "idle",
    current_version: "0.11.23",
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

describe("Windows platform support", () => {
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
    delete document.documentElement.dataset.theme;
    delete document.documentElement.dataset.tauri;
    document.documentElement.style.removeProperty("--titlebar-inset");
    document.documentElement.style.removeProperty("--hairline");
    document.body.replaceChildren();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("detects Windows from navigator.platform/userAgent and formats shortcuts per platform", () => {
    const platformSpy = vi
      .spyOn(window.navigator, "platform", "get")
      .mockReturnValue("Win32");
    expect(isWindows()).toBe(true);
    expect(isMac()).toBe(false);
    expect(getPlatform()).toBe("windows");
    expect(modKeyLabel()).toBe("Ctrl");
    expect(altKeyLabel()).toBe("Alt");
    expect(formatShortcut({ mod: true, key: "K" })).toBe("Ctrl+K");
    expect(formatShortcut({ mod: true, key: "," })).toBe("Ctrl+,");
    expect(formatShortcut({ mod: true, alt: true, key: "S" })).toBe("Ctrl+Alt+S");
    expect(formatShortcut({ mod: true, shift: true, key: "N" })).toBe("Ctrl+Shift+N");
    expect(formatShortcut({ mod: true, shift: true, key: "O" })).toBe("Ctrl+Shift+O");
    expect(formatShortcut({ mod: true, key: "Enter" })).toBe("Ctrl+Enter");
    expect(formatAccountShortcut(0)).toBe("Ctrl+0");
    expect(formatUpdatesSubShortcut(2)).toBe("Alt+2");
    expect(applyPlatformAttribute()).toBe("windows");
    expect(document.documentElement.dataset.platform).toBe("windows");

    platformSpy.mockReturnValue("MacIntel");
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    );
    expect(isWindows()).toBe(false);
    expect(isMac()).toBe(true);
    expect(getPlatform()).toBe("macos");
    expect(modKeyLabel()).toBe("⌘");
    expect(altKeyLabel()).toBe("⌥");
    expect(formatShortcut({ mod: true, key: "K" })).toBe("⌘K");
    expect(formatShortcut({ mod: true, key: "," })).toBe("⌘,");
    expect(formatShortcut({ mod: true, alt: true, key: "S" })).toBe("⌘⌥S");
    expect(formatShortcut({ mod: true, shift: true, key: "N" })).toBe("⌘⇧N");
    expect(formatShortcut({ mod: true, shift: true, key: "O" })).toBe("⌘⇧O");
    expect(formatShortcut({ mod: true, key: "Enter" })).toBe("⌘↵");
    expect(formatAccountShortcut(0)).toBe("⌃0");
    expect(formatUpdatesSubShortcut(2)).toBe("⌥2");
    expect(applyPlatformAttribute()).toBe("macos");
    expect(document.documentElement.dataset.platform).toBe("macos");
  });

  it("sets data-platform=windows, keeps --titlebar-inset at 0px on Windows, and preserves 88px on macOS", async () => {
    function MetricsProbe({ zoom }: { zoom: number }) {
      useWindowMetrics(true, zoom);
      return null;
    }

    setPlatformOverrideForTest("windows");
    applyPlatformAttribute();
    expect(document.documentElement.dataset.platform).toBe("windows");
    for (const zoom of [0.75, 1, 1.25, 1.5]) {
      await act(async () => root!.render(<MetricsProbe zoom={zoom} />));
      expect(document.documentElement.style.getPropertyValue("--titlebar-inset")).toBe("0px");
    }

    setPlatformOverrideForTest("macos");
    applyPlatformAttribute();
    expect(document.documentElement.dataset.platform).toBe("macos");
    await act(async () => root!.render(<MetricsProbe zoom={1} />));
    expect(document.documentElement.style.getPropertyValue("--titlebar-inset")).toBe("88px");
  });

  it("defines Windows Segoe UI fonts, 0px inset, and WCAG AA (>= 4.5:1) contrast over solid canvas and Mica", async () => {
    const fsMod = "node:fs";
    const pathMod = "node:path";
    const { readFileSync } = (await import(/* @vite-ignore */ fsMod)) as {
      readFileSync: (path: string, encoding: "utf8") => string;
    };
    const { resolve } = (await import(/* @vite-ignore */ pathMod)) as {
      resolve: (...parts: string[]) => string;
    };
    const tokensCss = readFileSync(resolve("src/ui/shared/tokens.css"), "utf8");
    expect(tokensCss).toContain(':root[data-platform="windows"]');
    expect(tokensCss).toContain('"Segoe UI Variable", "Segoe UI", system-ui, sans-serif');
    expect(tokensCss).toContain("--titlebar-inset: 0px;");
    expect(tokensCss).toContain("--titlebar-inset: 88px;");

    const extractDecls = (selector: string): Record<string, string> => {
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const match = tokensCss.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
      expect(match, `Missing CSS block ${selector}`).not.toBeNull();
      return Object.fromEntries(
        [...match![1].matchAll(/([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]),
      );
    };
    const darkTokens = {
      ...extractDecls(':root,\n[data-theme="dark"]'),
      ...extractDecls(
        ':root[data-platform="windows"],\n:root[data-platform="windows"][data-theme="dark"],\n[data-platform="windows"] [data-theme="dark"]',
      ),
    };
    const lightTokens = {
      ...extractDecls('[data-theme="light"]'),
      ...extractDecls(
        ':root[data-platform="windows"][data-theme="light"],\n[data-platform="windows"] [data-theme="light"]',
      ),
    };

    // Nested [data-theme] containers (e.g. .hearth-settings-root) must inherit Windows calibration
    // rather than reverting to macOS faint-text tokens, while macOS tokens remain unchanged.
    const macDarkTokens = extractDecls(':root,\n[data-theme="dark"]');
    const macLightTokens = extractDecls('[data-theme="light"]');
    expect(macDarkTokens["--text-faint"]).toBe("#6e7684");
    expect(macLightTokens["--text-faint"]).toBe("#7e8694");
    expect(darkTokens["--text-faint"]).toBe("#8a93a2");
    expect(lightTokens["--text-faint"]).toBe("#59616e");
    expect(tokensCss.indexOf('[data-platform="windows"] [data-theme="dark"]')).toBeGreaterThan(
      tokensCss.indexOf(':root,\n[data-theme="dark"]'),
    );
    expect(tokensCss.indexOf('[data-platform="windows"] [data-theme="light"]')).toBeGreaterThan(
      tokensCss.indexOf('[data-theme="light"]'),
    );

    // Verify nested SettingsPanel [data-theme] elements match the scoped Windows selectors on
    // Windows and do not match on macOS.
    setPlatformOverrideForTest("windows");
    applyPlatformAttribute();
    await act(async () =>
      root!.render(
        <SettingsPanel
          config={{
            ...BROWSER_DEMO_CONFIG,
            layout: { ...BROWSER_DEMO_CONFIG.layout, theme: "light" },
          }}
          onSave={async (c) => c}
        />,
      ),
    );
    const lightSettingsRoot = document.querySelector<HTMLElement>(".hearth-settings-root")!;
    expect(lightSettingsRoot.getAttribute("data-theme")).toBe("light");
    expect(lightSettingsRoot.matches('[data-platform="windows"] [data-theme="light"]')).toBe(true);
    expect(lightSettingsRoot.matches('[data-platform="windows"] [data-theme="dark"]')).toBe(false);

    await act(async () =>
      root!.render(
        <SettingsPanel
          config={{
            ...BROWSER_DEMO_CONFIG,
            layout: { ...BROWSER_DEMO_CONFIG.layout, theme: "dark" },
          }}
          onSave={async (c) => c}
        />,
      ),
    );
    const darkSettingsRoot = document.querySelector<HTMLElement>(".hearth-settings-root")!;
    expect(darkSettingsRoot.getAttribute("data-theme")).toBe("dark");
    expect(darkSettingsRoot.matches('[data-platform="windows"] [data-theme="dark"]')).toBe(true);
    expect(darkSettingsRoot.matches('[data-platform="windows"] [data-theme="light"]')).toBe(false);

    setPlatformOverrideForTest("macos");
    applyPlatformAttribute();
    expect(darkSettingsRoot.matches('[data-platform="windows"] [data-theme="dark"]')).toBe(false);
    expect(darkSettingsRoot.matches('[data-platform="windows"] [data-theme="light"]')).toBe(false);

    type Rgb = [number, number, number];
    const parseColor = (val: string, backdrop?: Rgb): Rgb => {
      const hexMatch = /^#([0-9a-f]{6})$/i.exec(val);
      if (hexMatch) {
        return [
          parseInt(hexMatch[1].slice(0, 2), 16),
          parseInt(hexMatch[1].slice(2, 4), 16),
          parseInt(hexMatch[1].slice(4, 6), 16),
        ];
      }
      const rgbaMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(val);
      if (!rgbaMatch) throw new Error(`Unexpected color: ${val}`);
      const fg: Rgb = [Number(rgbaMatch[1]), Number(rgbaMatch[2]), Number(rgbaMatch[3])];
      const alpha = rgbaMatch[4] === undefined ? 1 : Number(rgbaMatch[4]);
      if (alpha >= 1 || !backdrop) return fg;
      return [
        fg[0] * alpha + backdrop[0] * (1 - alpha),
        fg[1] * alpha + backdrop[1] * (1 - alpha),
        fg[2] * alpha + backdrop[2] * (1 - alpha),
      ];
    };
    const lum = (rgb: Rgb) =>
      rgb.reduce((sum, ch, idx) => {
        const v = ch / 255;
        return (
          sum +
          [0.2126, 0.7152, 0.0722][idx] *
            (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
        );
      }, 0);
    const ratio = (a: Rgb, b: Rgb) => {
      const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
      return (hi + 0.05) / (lo + 0.05);
    };

    const surfaceKeys = [
      "--bg-sidebar",
      "--bg-list",
      "--bg-reader",
      "--bg-surface",
      "--bg-elevated",
      "--bg-input",
      "--bg-canvas",
    ] as const;
    const textKeys = ["--text-primary", "--text-secondary", "--text-muted", "--text-faint"] as const;

    const darkBackdrops: Rgb[] = [parseColor(darkTokens["--bg-canvas"]), [32, 32, 32], [48, 50, 56]];
    for (const fgKey of textKeys) {
      const fg = parseColor(darkTokens[fgKey]);
      for (const backdrop of darkBackdrops) {
        for (const bgKey of surfaceKeys) {
          const bg = parseColor(darkTokens[bgKey], backdrop);
          expect(ratio(fg, bg), `dark ${fgKey} on ${bgKey}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }

    const lightBackdrops: Rgb[] = [parseColor(lightTokens["--bg-canvas"]), [243, 243, 243], [218, 224, 232]];
    for (const fgKey of textKeys) {
      const fg = parseColor(lightTokens[fgKey]);
      for (const backdrop of lightBackdrops) {
        for (const bgKey of surfaceKeys) {
          const bg = parseColor(lightTokens[bgKey], backdrop);
          expect(ratio(fg, bg), `light ${fgKey} on ${bgKey}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it("opens Settings with Ctrl+, on Windows in Tauri (and dedupes with hearth://menu)", async () => {
    setPlatformOverrideForTest("windows");
    stubTauriApis();

    await act(async () => root!.render(<App />));
    expect(document.documentElement.dataset.platform).toBe("windows");
    expect(document.querySelector(".hearth-settings-root")).toBeNull();

    const event = await dispatchKey(",", { ctrlKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(document.querySelector(".hearth-settings-root")).not.toBeNull();

    // Subsequent menu event within dedupe window should not break or reopen
    const menuHandler = windowHandlers.get(HEARTH_EVENTS.MENU);
    expect(menuHandler).toBeDefined();
    await act(async () => {
      menuHandler!({ payload: "settings" });
    });
    expect(document.querySelectorAll(".hearth-settings-root")).toHaveLength(1);
  });

  it("toggles sidebar with Ctrl+Alt+S on Windows", async () => {
    setPlatformOverrideForTest("windows");
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });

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

    const shell = document.querySelector(".app-shell")!;
    expect(shell.getAttribute("data-sidebar")).toBe("expanded");

    const collapseEvent = await dispatchKey(
      "s",
      { ctrlKey: true, altKey: true, code: "KeyS" },
      document,
    );
    expect(collapseEvent.defaultPrevented).toBe(true);
    expect(shell.getAttribute("data-sidebar")).toBe("rail");

    const expandEvent = await dispatchKey(
      "s",
      { ctrlKey: true, altKey: true, code: "KeyS" },
      document,
    );
    expect(expandEvent.defaultPrevented).toBe(true);
    expect(shell.getAttribute("data-sidebar")).toBe("expanded");
  });

  it("ignores AltGr chords and event.code fallback on Windows while preserving Mac ⌘⌥ matching", () => {
    const altGrS = new KeyboardEvent("keydown", {
      key: "ś",
      code: "KeyS",
      ctrlKey: true,
      altKey: true,
      modifierAltGraph: true,
    });
    const altGrKeyS = new KeyboardEvent("keydown", {
      key: "s",
      code: "KeyS",
      ctrlKey: true,
      altKey: true,
      modifierAltGraph: true,
    });
    const codeOnlyS = new KeyboardEvent("keydown", {
      key: "ś",
      code: "KeyS",
      ctrlKey: true,
      altKey: true,
    });
    const plainCtrlAltS = new KeyboardEvent("keydown", {
      key: "s",
      code: "KeyS",
      ctrlKey: true,
      altKey: true,
    });
    const altGrC = new KeyboardEvent("keydown", {
      key: "ć",
      code: "KeyC",
      ctrlKey: true,
      altKey: true,
      modifierAltGraph: true,
    });
    const altGrKeyC = new KeyboardEvent("keydown", {
      key: "c",
      code: "KeyC",
      ctrlKey: true,
      altKey: true,
      modifierAltGraph: true,
    });
    const codeOnlyC = new KeyboardEvent("keydown", {
      key: "ć",
      code: "KeyC",
      ctrlKey: true,
      altKey: true,
    });
    const cedillaWinC = new KeyboardEvent("keydown", {
      key: "ç",
      code: "KeyC",
      ctrlKey: true,
      altKey: true,
    });
    const plainCtrlAltC = new KeyboardEvent("keydown", {
      key: "c",
      code: "KeyC",
      ctrlKey: true,
      altKey: true,
    });

    expect(isAltGraph(altGrS)).toBe(true);
    expect(isAltGraph(plainCtrlAltS)).toBe(false);
    expect(isAltGraph({})).toBe(false);

    // Windows path: ignore AltGraph and match strictly on event.key (no event.code or macKeys fallback)
    setPlatformOverrideForTest("windows");
    expect(matchesPlatformModAltKey(altGrS, { key: "s", code: "KeyS" })).toBe(false);
    expect(matchesPlatformModAltKey(altGrKeyS, { key: "s", code: "KeyS" })).toBe(false);
    expect(matchesPlatformModAltKey(codeOnlyS, { key: "s", code: "KeyS" })).toBe(false);
    expect(matchesPlatformModAltKey(plainCtrlAltS, { key: "s", code: "KeyS" })).toBe(true);

    const codeBlockOpts = {
      key: "c",
      code: "KeyC",
      macKeys: ["ç"],
      allowCtrlOnMac: true,
    } as const;
    expect(matchesPlatformModAltKey(altGrC, codeBlockOpts)).toBe(false);
    expect(matchesPlatformModAltKey(altGrKeyC, codeBlockOpts)).toBe(false);
    expect(matchesPlatformModAltKey(codeOnlyC, codeBlockOpts)).toBe(false);
    expect(matchesPlatformModAltKey(cedillaWinC, codeBlockOpts)).toBe(false);
    expect(matchesPlatformModAltKey(plainCtrlAltC, codeBlockOpts)).toBe(true);

    // macOS path: unchanged ⌘⌥ matching (including Option-produced glyphs and event.code fallback)
    setPlatformOverrideForTest("macos");
    const macCmdOptS = new KeyboardEvent("keydown", {
      key: "ß",
      code: "KeyS",
      metaKey: true,
      altKey: true,
    });
    const macOptOnlyS = new KeyboardEvent("keydown", {
      key: "ß",
      code: "KeyS",
      altKey: true,
    });
    const macCmdOptC = new KeyboardEvent("keydown", {
      key: "ç",
      code: "KeyC",
      metaKey: true,
      altKey: true,
    });
    const macOptOnlyC = new KeyboardEvent("keydown", {
      key: "ç",
      code: "KeyC",
      altKey: true,
    });
    expect(matchesPlatformModAltKey(macCmdOptS, { key: "s", code: "KeyS" })).toBe(true);
    expect(matchesPlatformModAltKey(macOptOnlyS, { key: "s", code: "KeyS" })).toBe(false);
    expect(matchesPlatformModAltKey(macCmdOptC, codeBlockOpts)).toBe(true);
    expect(matchesPlatformModAltKey(macOptOnlyC, codeBlockOpts)).toBe(false);
  });

  it("lets AltGr+S pass untouched in SplitInboxView and search on Windows while keeping Ctrl+Alt+S and macOS ⌘⌥S working", async () => {
    setPlatformOverrideForTest("windows");
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });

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

    const shell = document.querySelector(".app-shell")!;
    expect(shell.getAttribute("data-sidebar")).toBe("expanded");

    // Polish AltGr+S ("ś") on document must NOT toggle sidebar or preventDefault
    const docAltGrS = await dispatchKey(
      "ś",
      { ctrlKey: true, altKey: true, code: "KeyS", modifierAltGraph: true },
      document,
    );
    expect(docAltGrS.defaultPrevented).toBe(false);
    expect(shell.getAttribute("data-sidebar")).toBe("expanded");

    // Even when event.key is "s" with AltGraph active, it must NOT trigger
    const docAltGrAsciiS = await dispatchKey(
      "s",
      { ctrlKey: true, altKey: true, code: "KeyS", modifierAltGraph: true },
      document,
    );
    expect(docAltGrAsciiS.defaultPrevented).toBe(false);
    expect(shell.getAttribute("data-sidebar")).toBe("expanded");

    // Even without modifierAltGraph, event.code fallback is disabled on Windows so "ś" passes through
    const docCodeOnlyS = await dispatchKey(
      "ś",
      { ctrlKey: true, altKey: true, code: "KeyS" },
      document,
    );
    expect(docCodeOnlyS.defaultPrevented).toBe(false);
    expect(shell.getAttribute("data-sidebar")).toBe("expanded");

    // Open search ("/") and verify AltGr+S inside the search input is never swallowed
    await dispatchKey("/", {}, document);
    const searchInput = document.querySelector<HTMLInputElement>(".mail-search-main-input");
    expect(searchInput).not.toBeNull();
    searchInput!.focus();

    const searchAltGrS = await dispatchKey(
      "ś",
      { ctrlKey: true, altKey: true, code: "KeyS", modifierAltGraph: true },
      searchInput!,
    );
    expect(searchAltGrS.defaultPrevented).toBe(false);
    expect(shell.getAttribute("data-sidebar")).toBe("expanded");

    const searchAltGrC = await dispatchKey(
      "ć",
      { ctrlKey: true, altKey: true, code: "KeyC", modifierAltGraph: true },
      searchInput!,
    );
    expect(searchAltGrC.defaultPrevented).toBe(false);

    // Plain Ctrl+Alt+S (without AltGraph) still toggles the sidebar on Windows
    const plainWinToggle = await dispatchKey(
      "s",
      { ctrlKey: true, altKey: true, code: "KeyS" },
      document,
    );
    expect(plainWinToggle.defaultPrevented).toBe(true);
    expect(shell.getAttribute("data-sidebar")).toBe("rail");

    // macOS behavior remains untouched: ⌘⌥S (with key "ß" + code "KeyS") still toggles, ⌥S does not
    setPlatformOverrideForTest("macos");
    const macOptS = await dispatchKey(
      "ß",
      { altKey: true, code: "KeyS" },
      document,
    );
    expect(macOptS.defaultPrevented).toBe(false);
    expect(shell.getAttribute("data-sidebar")).toBe("rail");

    const macCmdOptS = await dispatchKey(
      "ß",
      { metaKey: true, altKey: true, code: "KeyS" },
      document,
    );
    expect(macCmdOptS.defaultPrevented).toBe(true);
    expect(shell.getAttribute("data-sidebar")).toBe("expanded");
  });

  it("lets AltGr+C and AltGr+S pass untouched in RichTextEditor and SlashMenu on Windows while preserving Ctrl+Alt+C and macOS ⌘⌥C", async () => {
    setPlatformOverrideForTest("windows");
    const editorRef = createRef<RichTextEditorHandle>();

    await act(async () =>
      root!.render(
        <RichTextEditor
          ref={editorRef}
          ariaLabel="Message body"
          initialText="Polish text test"
        />,
      ),
    );

    const editorEl = container!.querySelector<HTMLElement>(".rich-text-editor-content")!;
    expect(editorEl).not.toBeNull();

    // AltGr+C ("ć") must NOT toggle code block and must NOT call preventDefault
    const altGrC = await dispatchKey(
      "ć",
      { ctrlKey: true, altKey: true, code: "KeyC", modifierAltGraph: true },
      editorEl,
    );
    expect(altGrC.defaultPrevented).toBe(false);
    expect(editorRef.current!.getHtml()).not.toContain("<pre><code>");

    // AltGr+C with key "c" and AltGraph active must also bypass TipTap's Mod-Alt-c keymap
    const altGrAsciiC = await dispatchKey(
      "c",
      { ctrlKey: true, altKey: true, code: "KeyC", modifierAltGraph: true },
      editorEl,
    );
    expect(altGrAsciiC.defaultPrevented).toBe(false);
    expect(editorRef.current!.getHtml()).not.toContain("<pre><code>");

    // Even without AltGraph modifier state, event.code fallback is disabled on Windows so "ć" passes through
    const codeOnlyC = await dispatchKey(
      "ć",
      { ctrlKey: true, altKey: true, code: "KeyC" },
      editorEl,
    );
    expect(codeOnlyC.defaultPrevented).toBe(false);
    expect(editorRef.current!.getHtml()).not.toContain("<pre><code>");

    // Open SlashMenu and verify AltGr+S ("ś") and AltGr+C ("ć") pass through untouched
    await act(async () => {
      editorRef.current!.replaceWithPlainText("/");
    });
    expect(container!.querySelector('[data-testid="slash-menu"]')).not.toBeNull();

    const slashAltGrS = await dispatchKey(
      "ś",
      { ctrlKey: true, altKey: true, code: "KeyS", modifierAltGraph: true },
      editorEl,
    );
    expect(slashAltGrS.defaultPrevented).toBe(false);

    const slashAltGrC = await dispatchKey(
      "ć",
      { ctrlKey: true, altKey: true, code: "KeyC", modifierAltGraph: true },
      editorEl,
    );
    expect(slashAltGrC.defaultPrevented).toBe(false);
    expect(editorRef.current!.getHtml()).not.toContain("<pre><code>");
    expect(container!.querySelector('[data-testid="slash-menu"]')).not.toBeNull();

    // Plain Ctrl+Alt+C (without AltGraph) still toggles code block on Windows
    await act(async () => {
      editorRef.current!.replaceWithPlainText("const ok = true;");
    });
    const plainWinC = await dispatchKey(
      "c",
      { ctrlKey: true, altKey: true, code: "KeyC" },
      editorEl,
    );
    expect(plainWinC.defaultPrevented).toBe(true);
    expect(editorRef.current!.getHtml()).toContain("<pre><code>");

    // Toggle back to paragraph on Windows
    const plainWinToggleOff = await dispatchKey(
      "c",
      { ctrlKey: true, altKey: true, code: "KeyC" },
      editorEl,
    );
    expect(plainWinToggleOff.defaultPrevented).toBe(true);
    expect(editorRef.current!.getHtml()).not.toContain("<pre><code>");

    // macOS behavior remains untouched: Option+C ("ç") passes through, ⌘⌥C toggles code block
    setPlatformOverrideForTest("macos");
    const macOptC = await dispatchKey(
      "ç",
      { altKey: true, code: "KeyC" },
      editorEl,
    );
    expect(macOptC.defaultPrevented).toBe(false);
    expect(editorRef.current!.getHtml()).not.toContain("<pre><code>");

    const macCmdOptC = await dispatchKey(
      "ç",
      { metaKey: true, altKey: true, code: "KeyC" },
      editorEl,
    );
    expect(macCmdOptC.defaultPrevented).toBe(true);
    expect(editorRef.current!.getHtml()).toContain("<pre><code>");
  });

  it("switches accounts with Ctrl+0..9 on Windows, prevents default on Ctrl+0, and never resets zoom", async () => {
    setPlatformOverrideForTest("windows");
    await act(async () => root!.render(<App />));

    // Zoom in with Ctrl+= on Windows
    const zoomInEvent = await dispatchKey("=", { ctrlKey: true });
    expect(zoomInEvent.defaultPrevented).toBe(true);
    expect(localStorage.getItem("hearth.zoomFactor")).toBe("1.1");

    // Ctrl+1 switches to first account
    const acct1Btn = () =>
      document.querySelector<HTMLButtonElement>(
        `[data-testid="sidebar-account-${BROWSER_DEMO_ACCOUNTS[0].id}"]`,
      )!;
    const allAcctBtn = () =>
      document.querySelector<HTMLButtonElement>('[data-testid="sidebar-account-all"]')!;

    const switch1 = await dispatchKey("1", { ctrlKey: true });
    expect(switch1.defaultPrevented).toBe(true);
    expect(acct1Btn().getAttribute("aria-pressed")).toBe("true");

    // Ctrl+0 switches back to All Accounts, calls preventDefault(), and keeps zoom at 1.1
    const switch0 = await dispatchKey("0", { ctrlKey: true });
    expect(switch0.defaultPrevented).toBe(true);
    expect(allAcctBtn().getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("hearth.zoomFactor")).toBe("1.1");

    // Even inside Settings (outside inbox shortcuts), Ctrl+0 still calls preventDefault() and keeps zoom at 1.1
    await dispatchKey(",", { ctrlKey: true });
    expect(document.querySelector(".hearth-settings-root")).not.toBeNull();
    const settingsCtrl0 = await dispatchKey("0", { ctrlKey: true });
    expect(settingsCtrl0.defaultPrevented).toBe(true);
    expect(localStorage.getItem("hearth.zoomFactor")).toBe("1.1");

    // Ctrl+- zooms back down to 1 on Windows
    const zoomOutEvent = await dispatchKey("-", { ctrlKey: true });
    expect(zoomOutEvent.defaultPrevented).toBe(true);
    expect(localStorage.getItem("hearth.zoomFactor")).toBe("1");
  });

  it("preserves Cmd+0 zoom reset and Ctrl+0 account switch on macOS", async () => {
    setPlatformOverrideForTest("macos");
    await act(async () => root!.render(<App />));

    await dispatchKey("=", { metaKey: true });
    expect(localStorage.getItem("hearth.zoomFactor")).toBe("1.1");

    const ctrl0 = await dispatchKey("0", { ctrlKey: true });
    expect(ctrl0.defaultPrevented).toBe(true);
    expect(localStorage.getItem("hearth.zoomFactor")).toBe("1.1");

    const cmd0 = await dispatchKey("0", { metaKey: true });
    expect(cmd0.defaultPrevented).toBe(true);
    expect(localStorage.getItem("hearth.zoomFactor")).toBe("1");
  });

  it("handles Ctrl+K, Ctrl+N, Ctrl+Shift+N, Ctrl+Shift+O, and Ctrl+Enter on Windows", async () => {
    setPlatformOverrideForTest("windows");
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: {},
    });
    const onCompose = vi.fn();
    const openPopoutSpy = vi
      .spyOn(popoutModule, "openPopout")
      .mockResolvedValue(undefined);

    await act(async () =>
      root!.render(
        <SplitInboxView
          categories={DEFAULT_SPLIT_CATEGORIES}
          accounts={BROWSER_DEMO_ACCOUNTS}
          threads={BROWSER_DEMO_THREADS}
          enableTauriEvents={true}
          onCompose={onCompose}
          api={{ enqueueOp: vi.fn(), undoOp: vi.fn() }}
        />,
      ),
    );

    // Ctrl+N opens inline compose
    const ctrlN = await dispatchKey("n", { ctrlKey: true });
    expect(ctrlN.defaultPrevented).toBe(true);
    expect(onCompose).toHaveBeenCalledTimes(1);

    // Ctrl+Shift+N opens pop-out compose
    const ctrlShiftN = await dispatchKey("N", { ctrlKey: true, shiftKey: true });
    expect(ctrlShiftN.defaultPrevented).toBe(true);
    expect(openPopoutSpy).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "compose" }),
    );

    // Ctrl+Shift+O opens selected thread in pop-out window
    const ctrlShiftO = await dispatchKey("O", { ctrlKey: true, shiftKey: true });
    expect(ctrlShiftO.defaultPrevented).toBe(true);
    expect(openPopoutSpy).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "thread" }),
    );

    // Ctrl+K opens Command Palette
    const ctrlK = await dispatchKey("k", { ctrlKey: true });
    expect(ctrlK.defaultPrevented).toBe(true);
    expect(document.querySelector(".command-palette-overlay.is-open")).not.toBeNull();
    await dispatchKey("Escape");

    // Ctrl+Enter triggers explicit send confirmation in ComposeModal
    const sendSpy = vi.fn().mockResolvedValue({
      provider_message_id: "msg-1",
      provider_thread_id: "thr-1",
      sent_at: "2026-12-15T12:00:00Z",
    });
    await act(async () =>
      root!.render(
        <ComposeModal
          isOpen={true}
          accounts={BROWSER_DEMO_ACCOUNTS}
          initialAccountId={BROWSER_DEMO_ACCOUNTS[0].id}
          initialTo="recipient@example.com"
          initialSubject="Windows check"
          initialBody="Hello from Windows"
          onClose={() => {}}
          onSend={sendSpy}
        />,
      ),
    );
    const modal = document.querySelector(".compose-modal")!;
    expect(modal.textContent).toContain("Ctrl ↵");
    expect(modal.querySelector<HTMLButtonElement>(".btn-send-explicit")?.title).toContain(
      "Ctrl+Enter",
    );
    expect(modal.textContent).not.toContain("⌘");

    await dispatchKey("Enter", { ctrlKey: true }, modal);
    expect(sendSpy).toHaveBeenCalledTimes(1);
  });

  it("renders Ctrl/Alt/Shift shortcut hints and never ⌘ on Windows, while keeping ⌘ on macOS", () => {
    setPlatformOverrideForTest("windows");
    const winHud = renderToStaticMarkup(<ShortcutsHud open={true} onClose={() => {}} />);
    expect(winHud).toContain("Ctrl+K");
    expect(winHud).toContain("Ctrl+,");
    expect(winHud).toContain("Ctrl+R");
    expect(winHud).toContain("Ctrl+A");
    expect(winHud).toContain("Ctrl+Alt+S");
    expect(winHud).toContain("Ctrl+0–9");
    expect(winHud).toContain("Alt+0–4");
    expect(winHud).toContain("Hold Ctrl");
    expect(winHud).toContain("Inbox tabs (Primary–Updates)");
    expect(winHud).toContain("Needs Reply / Forums / Spam");
    expect(winHud).toContain(">1–4<");
    expect(winHud).toContain(">5<");
    expect(winHud).toContain(">6<");
    expect(winHud).not.toMatch(/[⌘⌥⌃⇧]/);

    const winLayout = renderToStaticMarkup(
      <LayoutSettings config={BROWSER_DEMO_CONFIG} onChange={() => {}} />,
    );
    expect(winLayout).toContain("Ctrl+K");
    expect(winLayout).toContain("Ctrl+,");
    expect(winLayout).toContain("Ctrl+R");
    expect(winLayout).toContain("Ctrl+Enter");
    expect(winLayout).toContain("Ctrl+=");
    expect(winLayout).toContain("Ctrl++");
    expect(winLayout).toContain("Ctrl+-");
    expect(winLayout).toContain("Ctrl+Numpad0");
    expect(winLayout).toContain("Ctrl+Shift+0");
    expect(winLayout).toContain("F5");
    expect(winLayout).toContain("Ctrl+F");
    expect(winLayout).toContain("Inbox tabs (Primary–Updates) / All");
    expect(winLayout).toContain("Needs Reply / Forums / Spam");
    expect(winLayout).toContain("Follows Windows appearance automatically");
    expect(winLayout).toContain("Zoom In / Out / Reset");
    expect(winLayout).not.toMatch(/[⌘⌥⌃⇧]/);

    const winPaletteItems = buildCommandPaletteItems({
      categories: DEFAULT_SPLIT_CATEGORIES,
      accounts: BROWSER_DEMO_ACCOUNTS,
      selectedThread: BROWSER_DEMO_THREADS[0],
      canUndo: false,
      onCompose: () => {},
      onReply: () => {},
      onArchive: () => {},
      onTrash: () => {},
      onToggleStar: () => {},
      onToggleUnread: () => {},
      onUndo: () => {},
      onSwitchCategory: () => {},
      onSwitchUpdatesSubCategory: () => {},
      onSwitchAccount: () => {},
      onOpenSettings: () => {},
      onToggleTheme: () => {},
    });
    expect(winPaletteItems.find((i) => i.id === "select-all")?.hint).toBe("Ctrl+A");
    expect(winPaletteItems.find((i) => i.id === "sync-now")?.hint).toBe("Ctrl+R");
    expect(winPaletteItems.find((i) => i.id === "open-settings")?.hint).toBe("Ctrl+,");
    expect(winPaletteItems.find((i) => i.id === "acct-all")?.hint).toBe("Ctrl+0");
    expect(winPaletteItems.find((i) => i.id === "cat-needs-reply")?.hint).toBe("5");
    expect(winPaletteItems.find((i) => i.id === "cat-forums")?.hint).toBe("6");
    expect(winPaletteItems.some((i) => /[⌘⌥⌃⇧]/.test(`${i.label} ${i.hint ?? ""}`))).toBe(false);

    const winToolbar = renderToStaticMarkup(
      <SelectionToolbar
        editor={null}
        visible={true}
        onOpenLinkEditor={() => {}}
        onRunAiRewrite={() => {}}
        onOpenCustomAsk={() => {}}
      />,
    );
    expect(winToolbar).toContain("Bold (Ctrl+B)");
    expect(winToolbar).toContain("Strikethrough (Ctrl+Shift+S)");
    expect(winToolbar).toContain("Ask AI to rewrite selection (Ctrl+J)");
    expect(winToolbar).not.toContain("⌘");

    const winInbox = renderToStaticMarkup(
      <SplitInboxView
        categories={DEFAULT_SPLIT_CATEGORIES}
        accounts={BROWSER_DEMO_ACCOUNTS}
        threads={BROWSER_DEMO_THREADS}
      />,
    );
    expect(winInbox).toContain("Open Command Palette (Ctrl+K)");
    expect(winInbox).toContain("Open Settings (Ctrl+,)");
    expect(winInbox).toContain("Collapse sidebar (Ctrl+Alt+S)");
    expect(winInbox).toContain("All Accounts (Ctrl+0)");
    expect(winInbox).not.toMatch(/[⌘⌥⌃⇧]/);

    // Switch back to macOS and verify symbols remain untouched
    setPlatformOverrideForTest("macos");
    const macHud = renderToStaticMarkup(<ShortcutsHud open={true} onClose={() => {}} />);
    expect(macHud).toContain("⌘K");
    expect(macHud).toContain("⌘,");
    expect(macHud).toContain("⌘⌥S");
    expect(macHud).toContain("⌃0–⌃9");
    expect(macHud).toContain("Hold ⌃");
    expect(macHud).toContain("Inbox tabs (Primary–Updates)");
    expect(macHud).toContain("Needs Reply / Forums / Spam");
    expect(macHud).toContain(">1–4<");
    expect(macHud).toContain(">5<");
    expect(macHud).toContain(">6<");

    const macLayout = renderToStaticMarkup(
      <LayoutSettings config={BROWSER_DEMO_CONFIG} onChange={() => {}} />,
    );
    expect(macLayout).toContain("⌘K");
    expect(macLayout).toContain("⌘0");
    expect(macLayout).toContain("Inbox tabs (Primary–Updates) / All");
    expect(macLayout).toContain("Needs Reply / Forums / Spam");
    expect(macLayout).toContain("Follows macOS appearance automatically");
  });

  it("renders PC and Windows Credential Manager copy on Windows while preserving macOS copy on macOS", () => {
    setPlatformOverrideForTest("windows");

    const winNetLog = renderToStaticMarkup(
      <NetworkLogView entries={[]} autoSync={false} />,
    );
    expect(winNetLog).toContain("What Left My PC");
    expect(winNetLog).toContain("On This PC");
    expect(winNetLog).not.toContain("What Left My Mac");
    expect(winNetLog).not.toContain("On This Mac");

    const winPrivacy = renderToStaticMarkup(
      <PrivacyControlsSettings
        config={BROWSER_DEMO_CONFIG}
        onChange={() => {}}
      />,
    );
    expect(winPrivacy).toContain("What Left My PC");
    expect(winPrivacy).toContain("Windows Credential Manager");
    expect(winPrivacy).toContain("Credential Manager Hygiene");
    expect(winPrivacy).toContain("locally on your PC");
    expect(winPrivacy).not.toContain("What Left My Mac");
    expect(winPrivacy).not.toContain("macOS Keychain");

    const winSettings = renderToStaticMarkup(
      <SettingsPanel
        config={BROWSER_DEMO_CONFIG}
        onSave={async (c) => c}
        initialTab="privacy_controls"
      />,
    );
    expect(winSettings).toContain("What Left My PC");
    expect(winSettings).not.toContain("What Left My Mac");

    expect(classifyEndpointPrivacy("http://127.0.0.1:11434").label).toBe("Stays on this PC");
    expect(offlinePrivacyBadge().label).toBe("Stays on this PC");
    const normalizedBackendBadge = renderToStaticMarkup(
      <PrivacyBadge
        badge={{
          scope: "on_this_mac",
          host: "127.0.0.1",
          label: "Stays on this Mac",
          leaves_device: false,
          is_cloud: false,
        }}
      />,
    );
    expect(normalizedBackendBadge).toContain("Stays on this PC");
    expect(normalizedBackendBadge).toContain("stays strictly on this PC");
    expect(normalizedBackendBadge).not.toContain("Mac");

    const winKeychain = renderToStaticMarkup(
      <KeychainSecretControl
        itemKey="hearth.jev"
        suggestedItemKey="hearth.jev"
        initialHasSecret={true}
      />,
    );
    expect(winKeychain).toContain("Stored in Credential Manager");
    expect(winKeychain).toContain("Save to Credential Manager");
    expect(winKeychain).not.toContain("Keychain");

    const winGmailSetup = renderToStaticMarkup(
      <GmailClientSetup
        initialStatus={{
          configured: false,
          source: "none",
          client_id_hint: null,
          has_client_secret: false,
          project_id: null,
          hearth_oauth_available: true,
        }}
        checklistOpen={true}
      />,
    );
    expect(winGmailSetup).toContain("straight to Credential Manager");
    expect(winGmailSetup).toContain("directly from this PC");
    expect(winGmailSetup).not.toContain("Keychain");
    expect(winGmailSetup).not.toContain("this Mac");

    const winNotif = renderToStaticMarkup(
      <NotificationsSettings config={BROWSER_DEMO_CONFIG} onChange={() => {}} />,
    );
    expect(winNotif).toContain("native Windows notifications");
    expect(winNotif).not.toContain("macOS");

    // Verify macOS copy remains untouched on macOS
    setPlatformOverrideForTest("macos");
    const macNetLog = renderToStaticMarkup(
      <NetworkLogView entries={[]} autoSync={false} />,
    );
    expect(macNetLog).toContain("What Left My Mac");
    expect(macNetLog).toContain("On This Mac");

    const macPrivacy = renderToStaticMarkup(
      <PrivacyControlsSettings
        config={BROWSER_DEMO_CONFIG}
        onChange={() => {}}
      />,
    );
    expect(macPrivacy).toContain("What Left My Mac");
    expect(macPrivacy).toContain("macOS Keychain");
    expect(classifyEndpointPrivacy("http://127.0.0.1:11434").label).toBe("Stays on this Mac");
    expect(ALL_ACCOUNT_ID).toBe("all");
  });
});
