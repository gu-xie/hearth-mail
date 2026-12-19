// @vitest-environment jsdom
// @ts-expect-error Vite supplies the raw source for this startup script.
import appearanceScript from "../../public/appearance.js?raw";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mockIPC, mockWindows, clearMocks } from "@tauri-apps/api/mocks";
import { IDBFactory } from "fake-indexeddb";
import { BROWSER_DEMO_ACCOUNTS, BROWSER_DEMO_CONFIG, BROWSER_DEMO_THREADS } from "../demoFallback";
import { App } from "../App";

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
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.palette;
  window.history.replaceState({}, "", "/");
});

afterEach(() => {
  document.body.replaceChildren();
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.palette;
  window.history.replaceState({}, "", "/");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("applies cached appearance synchronously with system default and zero data-palette", () => {
  const run = (preference: string | null, systemLight: boolean) => {
    delete document.documentElement.dataset.theme;
    delete document.documentElement.dataset.palette;
    if (preference === null) localStorage.removeItem("hearth.appearance");
    else localStorage.setItem("hearth.appearance", preference);
    vi.stubGlobal("matchMedia", () => ({ matches: systemLight }));
    window.eval(appearanceScript);
    return { ...document.documentElement.dataset };
  };
  expect(run(null, true)).toEqual({ theme: "light" });
  expect(run(null, false)).toEqual({ theme: "dark" });
  expect(run(JSON.stringify({ theme: "system", palette: "pine" }), true)).toEqual({ theme: "light" });
  expect(run(JSON.stringify({ theme: "dark", palette: "hearth" }), true)).toEqual({ theme: "dark" });
  expect(run("broken", false)).toEqual({ theme: "dark" });
  expect(document.documentElement.hasAttribute("data-palette")).toBe(false);
});

it("defaults to system theme, persists L toggle without data-palette, and wires /, Cmd+K, ?, A/F, and AI privacy badge", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  let root = createRoot(host);
  const sync = vi.fn(() => ({ synced_at: "2026-12-14T10:00:00Z" }));
  const press = async (key: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
    await act(async () => { (document.activeElement ?? document.body).dispatchEvent(event); });
    return event;
  };
  try {
    await act(async () => root.render(<App />));
    expect(document.documentElement.hasAttribute("data-palette")).toBe(false);
    expect(host.querySelector("[data-palette]")).toBeNull();
    expect(JSON.parse(localStorage.getItem("hearth.appearance")!)).toEqual({ theme: "system" });

    // Moment-of-action AI classification privacy badge in reader header
    const aiPrivacyDot = host.querySelector<HTMLElement>(".thread-ai-pill .thread-privacy-indicator");
    expect(aiPrivacyDot).not.toBeNull();
    expect(aiPrivacyDot?.dataset.privacyScope).toBe("on_this_mac");

    // L toggles dark/light and persists without palette
    const initial = document.documentElement.dataset.theme;
    await press("l");
    const next = initial === "dark" ? "light" : "dark";
    expect(document.documentElement.dataset.theme).toBe(next);
    expect(document.documentElement.hasAttribute("data-palette")).toBe(false);
    expect(JSON.parse(localStorage.getItem("hearth.appearance")!)).toEqual({ theme: next });
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(<App />));
    expect(document.documentElement.dataset.theme).toBe(next);
    expect(document.documentElement.hasAttribute("data-palette")).toBe(false);

    // / opens Mail Search and Escape closes it
    await press("/");
    expect(host.querySelector(".mail-search-backdrop.is-open")).not.toBeNull();
    await press("Escape");
    expect(host.querySelector(".mail-search-backdrop.is-open")).toBeNull();
    const exitingSearch = host.querySelector<HTMLElement>(".mail-search-backdrop");
    if (exitingSearch) {
      await act(async () => {
        exitingSearch.dispatchEvent(new Event("animationend", { bubbles: true }));
      });
    }
    expect(host.querySelector(".mail-search")).toBeNull();

    // Cmd+K opens Command Palette and Escape closes it
    await press("k", { metaKey: true });
    expect(host.querySelector(".command-palette-overlay.is-open")).not.toBeNull();
    await press("Escape");
    expect(host.querySelector(".command-palette-overlay.is-open")).toBeNull();
    const exitingOverlay = host.querySelector<HTMLElement>(".command-palette-overlay");
    if (exitingOverlay) {
      await act(async () => {
        exitingOverlay.dispatchEvent(new Event("animationend", { bubbles: true }));
      });
    }
    expect(host.querySelector(".command-palette")).toBeNull();

    // ? opens Shortcuts HUD and Escape closes it
    await press("?", { shiftKey: true });
    expect(host.querySelector(".shortcuts-hud-overlay.is-open")).not.toBeNull();
    await press("Escape");
    expect(host.querySelector(".shortcuts-hud-overlay.is-open")).toBeNull();
    const exitingHud = host.querySelector<HTMLElement>(".shortcuts-hud-overlay");
    if (exitingHud) {
      await act(async () => {
        exitingHud.dispatchEvent(new Event("animationend", { bubbles: true }));
      });
    }
    expect(host.querySelector(".shortcuts-hud")).toBeNull();

    // A opens Reply All mode; F opens Forward mode
    const settleUntil = async (done: () => boolean) => {
      const deadline = Date.now() + 2000;
      while (!done() && Date.now() < deadline) {
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
      }
      expect(done()).toBe(true);
    };
    await press("a");
    await settleUntil(() => !!host.querySelector<HTMLSelectElement>("#reply-mode"));
    expect(host.querySelector<HTMLSelectElement>("#reply-mode")?.value).toBe("replyAll");
    const discardBtn = [...host.querySelectorAll<HTMLButtonElement>(".ai-draft-card button")]
      .find((btn) => btn.textContent?.trim() === "Discard")!;
    await act(async () => { discardBtn.click(); });
    await settleUntil(() => !host.querySelector("#reply-mode"));
    await press("f");
    await settleUntil(() => !!host.querySelector<HTMLSelectElement>("#reply-mode"));
    expect(host.querySelector<HTMLSelectElement>("#reply-mode")?.value).toBe("forward");

    // Tauri runtime: Cmd+R triggers sync once in inbox and when compose is open
    await act(async () => root.unmount());
    mockWindows("main");
    mockIPC((cmd) => {
      if (cmd === "list_accounts") return BROWSER_DEMO_ACCOUNTS.slice(0, 1);
      if (cmd === "get_config") return BROWSER_DEMO_CONFIG;
      if (cmd === "trigger_sync") return sync();
      if (cmd === "plugin:window|scale_factor") return 1;
      if (cmd.startsWith("list_")) return [];
      return null;
    }, { shouldMockEvents: true });
    root = createRoot(host);
    await act(async () => root.render(<App />));
    expect((await press("r", { metaKey: true })).defaultPrevented).toBe(true);
    expect(sync).toHaveBeenCalledTimes(1);
    await press("c");
    for (let i = 0; i < 50 && !host.querySelector(".compose-modal"); i += 1) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
    }
    expect(host.querySelector(".compose-modal")).not.toBeNull();
    sync.mockClear();
    expect((await press("r", { metaKey: true })).defaultPrevented).toBe(true);
    expect(sync).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => root.unmount());
    clearMocks();
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    host.remove();
  }
});

it("supports browser demo QA query hooks for PopoutHost and UpdatePill without Tauri IPC", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  let root = createRoot(host);
  try {
    // ?popout=thread renders PopoutHost with demo thread & AI privacy badge
    window.history.replaceState({}, "", `/?popout=thread&id=${BROWSER_DEMO_THREADS[0].id}`);
    await act(async () => root.render(<App />));
    for (let i = 0; i < 50 && !host.querySelector(".popout-host"); i += 1) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
    }
    expect(host.querySelector('.popout-host[data-popout-kind="thread"]')).not.toBeNull();
    expect(host.textContent).toContain(BROWSER_DEMO_THREADS[0].subject);
    expect(host.querySelector(".thread-privacy-indicator")?.getAttribute("data-privacy-scope")).toBe("on_this_mac");

    // ?popout=compose renders compose popout cleanly
    await act(async () => root.unmount());
    window.history.replaceState({}, "", `/?popout=compose&id=demo-draft&account=${BROWSER_DEMO_ACCOUNTS[0].id}`);
    root = createRoot(host);
    await act(async () => root.render(<App />));
    for (let i = 0; i < 50 && !host.querySelector('.popout-host[data-popout-kind="compose"]'); i += 1) {
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
    }
    expect(host.querySelector('.popout-host[data-popout-kind="compose"]')).not.toBeNull();
    expect(host.querySelector(".compose-modal")).not.toBeNull();

    // ?demoUpdate=available renders UpdatePill + bottom-left reminder, and Ignore dismisses only the pill
    await act(async () => root.unmount());
    window.history.replaceState({}, "", "/?demoUpdate=available");
    root = createRoot(host);
    await act(async () => root.render(<App />));
    const pill = host.querySelector(".hearth-update-pill");
    expect(pill).not.toBeNull();
    expect(pill?.textContent).toContain("Update available");
    const reminderBtn = host.querySelector<HTMLButtonElement>('[data-testid="sidebar-update-button"]');
    expect(reminderBtn).not.toBeNull();
    expect(reminderBtn?.textContent).toContain("Update ready");
    const reminderWrap = reminderBtn!.closest(".sidebar-update-wrap");
    const modeSwitch = host.querySelector(".sidebar-mode-switch-wrap");
    const sidebarFooter = host.querySelector(".sidebar-footer");
    expect(reminderWrap?.nextElementSibling).toBe(modeSwitch);
    expect(modeSwitch?.nextElementSibling).toBe(sidebarFooter);

    // Clicking Ignore dismisses the floating alert and nudges the bottom-left reminder button
    const ignoreBtn = host.querySelector<HTMLButtonElement>('[data-testid="update-pill-ignore"]');
    expect(ignoreBtn).not.toBeNull();
    await act(async () => {
      ignoreBtn!.click();
    });
    expect(host.querySelector(".hearth-update-pill")).toBeNull();
    const nudgedBtn = host.querySelector<HTMLButtonElement>('[data-testid="sidebar-update-button"]');
    expect(nudgedBtn).not.toBeNull();
    expect(nudgedBtn?.getAttribute("data-nudged")).toBe("true");

    // Clicking the bottom-left reminder button opens the UpdateSheet
    await act(async () => {
      nudgedBtn!.click();
    });
    expect(host.querySelector(".hearth-update-sheet")).not.toBeNull();

    // ?demoUpdate=ignored starts with only the bottom-left reminder button
    await act(async () => root.unmount());
    window.history.replaceState({}, "", "/?demoUpdate=ignored");
    root = createRoot(host);
    await act(async () => root.render(<App />));
    expect(host.querySelector(".hearth-update-pill")).toBeNull();
    expect(host.querySelector('[data-testid="sidebar-update-button"]')).not.toBeNull();

    // ?demoUpdate=error allows Ignore to dismiss the floating error pill while keeping SidebarUpdateButton in error state
    await act(async () => root.unmount());
    window.history.replaceState({}, "", "/?demoUpdate=error");
    root = createRoot(host);
    await act(async () => root.render(<App />));
    expect(host.querySelector(".hearth-update-pill.is-error")).not.toBeNull();
    const errorIgnoreBtn = host.querySelector<HTMLButtonElement>('[data-testid="update-pill-ignore"]');
    expect(errorIgnoreBtn).not.toBeNull();
    await act(async () => {
      errorIgnoreBtn!.click();
    });
    expect(host.querySelector(".hearth-update-pill")).toBeNull();
    const errorSidebarBtn = host.querySelector<HTMLButtonElement>('[data-testid="sidebar-update-button"]');
    expect(errorSidebarBtn?.classList.contains("is-error")).toBe(true);
    expect(errorSidebarBtn?.getAttribute("data-nudged")).toBe("true");

    // Switching to Calendar after ignoring does not replay the Ignore nudge on a fresh SidebarUpdateButton mount
    const calendarSwitch = host.querySelector<HTMLButtonElement>('[data-testid="mode-switch-calendar"]');
    expect(calendarSwitch).not.toBeNull();
    await act(async () => {
      calendarSwitch!.click();
    });
    const calendarReminderBtn = host.querySelector<HTMLButtonElement>(
      '[data-testid="calendar-workspace"] [data-testid="sidebar-update-button"]',
    );
    expect(calendarReminderBtn).not.toBeNull();
    expect(calendarReminderBtn?.getAttribute("data-nudged")).toBeNull();

    // ?demoUpdate=installing renders installing state
    await act(async () => root.unmount());
    window.history.replaceState({}, "", "/?demoUpdate=installing");
    root = createRoot(host);
    await act(async () => root.render(<App />));
    expect(host.querySelector(".hearth-update-pill.is-installing")).not.toBeNull();
    expect(host.querySelector(".sidebar-update-btn.is-installing")).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
